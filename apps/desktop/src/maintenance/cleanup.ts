import { operations, type CleanupPreview, type CleanupResult } from '../operations';
import type { ToolProps } from '../shell/extensions';
import { operationId } from './common';

type Host = Pick<ToolProps, 'withSavedDrafts' | 'hasUnsaved'> & {
  api: Pick<ToolProps['api'], 'discardPreview'>;
};

export async function checkImages(host: Host, vaultId: string) {
  return host.withSavedDrafts(async () => {
    const preview = await operations.previewImageCleanup(vaultId);
    if (preview.vaultId !== vaultId) {
      await host.api.discardPreview(preview.id);
      throw new Error('知识库有变化，请重新选择。');
    }
    return { preview, dirty: host.hasUnsaved(vaultId) };
  });
}

function selectedPaths(preview: CleanupPreview, selected: Set<string>) {
  const paths = preview.candidates
    .filter((item) => selected.has(item.path))
    .map((item) => item.path);
  if (!paths.length || paths.length !== selected.size || preview.blockers.length) {
    throw new Error('请重新检查图片并勾选要移入回收站的项目。');
  }
  return paths;
}

export async function applyCleanup(
  host: Host,
  preview: CleanupPreview,
  selected: Set<string>,
  signal: AbortSignal,
) {
  const { vaultId, id, version } = preview;
  let sent = false;
  const discard = (token: string) => host.api.discardPreview(token).catch(() => {});
  try {
    return await host.withSavedDrafts(async () => {
      const paths = selectedPaths(preview, selected);
      function checkDrafts() {
        if (signal.aborted || host.hasUnsaved(vaultId))
          throw new Error('本库仍有未保存的编辑，请先处理草稿再检查。');
      }
      checkDrafts();
      // Native versions include the random preview ID. Compare eligibility,
      // then send the original token and version for the final identity check.
      const fresh = await operations.previewImageCleanup(vaultId);
      try {
        const now = new Map(fresh.candidates.map((item) => [item.path, item]));
        if (
          fresh.vaultId !== vaultId ||
          fresh.blockers.length ||
          preview.candidates.some((item) => {
            const current = now.get(item.path);
            return (
              selected.has(item.path) &&
              (!current || current.origin !== item.origin || current.bytes !== item.bytes)
            );
          })
        )
          throw new Error('图片、引用或草稿有变化。本次未移入回收站，请重新检查并勾选。');
      } finally {
        if (fresh.id !== id) await discard(fresh.id);
      }
      checkDrafts();
      const operation = operationId();
      sent = true;
      try {
        return await operations.confirmImageCleanup({
          previewId: id,
          version,
          operationId: operation,
          selected: paths,
        });
      } catch (error) {
        // A lost reply must not cause another call to the recycle service.
        const history = await operations.cleanupHistory(vaultId).catch(() => []);
        const saved = history.find(
          (item) => item.vaultId === vaultId && item.operationId === operation,
        );
        if (saved) return saved;
        throw error;
      }
    });
  } finally {
    if (!sent) await discard(id);
  }
}

export async function restoreImage(
  host: Host,
  result: CleanupResult,
  path: string,
  signal: AbortSignal,
) {
  return host.withSavedDrafts(async () => {
    const latest = await operations.cleanupHistory(result.vaultId);
    const entry = latest.find((item) => item.vaultId === result.vaultId && item.id === result.id);
    if (
      !entry?.items.some(
        (item) =>
          item.status === 'review' && item.error?.code !== 'lateReference' && item.path === path,
      ) ||
      signal.aborted ||
      host.hasUnsaved(result.vaultId)
    ) {
      throw new Error('记录或草稿有变化，请重新核对清理记录。');
    }
    await operations.restoreInterruptedImage(result.id, path);
  });
}

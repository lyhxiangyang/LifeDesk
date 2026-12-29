import type { BatchResult, NoteInfo } from '../bridge';
import { operations, type RenamePreview } from '../operations';
import type { ToolProps } from '../shell/extensions';
import { failure, operationId } from './common';

type Host = Pick<ToolProps, 'withSavedDrafts' | 'hasUnsaved'> & {
  api: Pick<ToolProps['api'], 'batches' | 'discardPreview'>;
};

export function draftIds(preview: RenamePreview, hasUnsaved: Host['hasUnsaved']) {
  const ids = new Set(preview.items.map((item) => item.noteId));
  ids.add(preview.noteId);
  const dirty = new Set([...ids].filter((id) => hasUnsaved(preview.vaultId, id)));
  for (const item of preview.items) if (item.draft) dirty.add(item.noteId);
  return dirty;
}

export function renameBatch(batches: BatchResult[], id: string) {
  return batches.find((b) => b.id === id && b.previewId?.startsWith('rename-'));
}

export async function checkRename(
  host: Host,
  note: NoteInfo | undefined,
  name: string,
  batchId?: string,
) {
  return host.withSavedDrafts(async () => {
    let preview: RenamePreview;
    if (batchId) preview = await operations.previewRenameRecovery(batchId);
    else if (note) preview = await operations.previewRename(note.vaultId, note.id, name);
    else throw new Error('未指定要改名的笔记。');
    if (!batchId && (note?.vaultId !== preview.vaultId || note.id !== preview.noteId)) {
      await host.api.discardPreview(preview.id);
      throw new Error('笔记身份有变化，请重新打开笔记。');
    }
    return { preview, dirty: draftIds(preview, host.hasUnsaved) };
  });
}

export async function applyRename(host: Host, preview: RenamePreview, signal: AbortSignal) {
  const operation = operationId();
  let sent = false;
  try {
    return await host.withSavedDrafts(async () => {
      if (signal.aborted || preview.blockers.length || draftIds(preview, host.hasUnsaved).size) {
        throw new Error('有未保存的编辑或文件无法修改，请处理后重新核对。');
      }
      sent = true;
      return operations.confirmRename(preview.id, preview.version, operation);
    });
  } catch (error) {
    if (!sent) {
      await host.api.discardPreview(preview.id).catch(() => {});
      throw error;
    }
    // A lost reply can still mean that some files have already changed.
    const { batchId } = failure(error);
    const batches = await host.api.batches().catch(() => []);
    const saved = batches.find(
      (batch) =>
        batch.previewId === preview.id &&
        batch.previewId.startsWith('rename-') &&
        (batch.operationId === operation || batch.id === batchId),
    );
    if (saved) return saved;
    throw error;
  }
}

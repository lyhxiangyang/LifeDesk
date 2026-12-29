import { useCallback, useEffect, useState } from 'react';
import type { ToolProps } from '../shell/extensions';
import type { VaultInfo } from '../bridge';
import {
  operations,
  type CleanupPreview,
  type CleanupResult,
  type ManagedImage,
} from '../operations';
import { applyCleanup, checkImages, restoreImage } from './cleanup';
import { failure, size } from './common';
import { Issues, Notice, Panel, RecordsError, usePreview, useRecords, useTask } from './shared';
import s from './maintenance.module.css';

export function ImageChoices({
  images,
  selected,
  change,
  disabled,
}: {
  images: ManagedImage[];
  selected: Set<string>;
  change: (next: Set<string>) => void;
  disabled: boolean;
}) {
  return (
    <div className={s.table}>
      <div className={s.imageHeading} aria-hidden>
        <span>图片</span>
        <span>存放位置</span>
        <span>大小</span>
      </div>
      {images.map((image) => {
        const { path, origin, bytes } = image;
        const index = path.lastIndexOf('/');
        return (
          <label className={s.image} key={path}>
            <span>
              <input
                type="checkbox"
                checked={selected.has(path)}
                disabled={disabled}
                onChange={(e) => {
                  const next = new Set(selected);
                  if (e.target.checked) next.add(path);
                  else next.delete(path);
                  change(next);
                }}
              />
              <bdi>{path.slice(index + 1)}</bdi>
            </span>
            <span>
              {origin === 'import' ? '导入' : '粘贴'} ·{' '}
              <bdi>{index < 0 ? '根目录' : path.slice(0, index)}</bdi>
            </span>
            <span>{size(bytes)}</span>
          </label>
        );
      })}
    </div>
  );
}

export function CleanupResults({
  result,
  onReview,
}: {
  result: CleanupResult;
  onReview: (path: string) => void;
}) {
  return (
    <ul className={s.list}>
      {result.items.map((item) => (
        <li key={item.path}>
          <bdi>{item.path}</bdi>
          <span>
            {{ recycled: '已移入回收站', retained: '已保留', review: '需核对' }[item.status]}
            {item.error && ' · ' + failure(item.error).message}
            {item.recycleName && (
              <small className={s.recycleName}>
                回收站文件名 · <bdi>{item.recycleName}</bdi>
              </small>
            )}
            {item.error?.code === 'lateReference' && (
              <span className={s.recycleName}>
                请在系统回收站查找这张图片，按原始路径和文件名恢复。系统可能会为重名文件改名。
              </span>
            )}
          </span>
          {item.status === 'review' && item.error?.code !== 'lateReference' && (
            <button type="button" className={s.link} onClick={() => onReview(item.path)}>
              核对中断项
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function CleanupTool(props: ToolProps) {
  const { vaults, close } = props;
  const [chosen, setChosen] = useState('');
  const vault = vaults.length === 1 ? vaults[0] : vaults.find((v) => v.id === chosen);
  if (!vaults.length)
    return (
      <Panel step="empty">
        <p>请先在本地知识库中打开一个库，再检查未引用的图片。</p>
        <footer>
          <button type="button" onClick={close}>
            返回
          </button>
        </footer>
      </Panel>
    );
  return <CleanupPanel key={vault?.id} {...props} vault={vault} choose={setChosen} />;
}

function CleanupPanel(props: ToolProps & { vault?: VaultInfo; choose: (id: string) => void }) {
  const { api, withSavedDrafts, hasUnsaved, vaults, vault, choose, close } = props;
  const id = vault?.id;
  const task = useTask(props.runTool);
  const { start } = task;
  const { preview, replace, take } = usePreview<CleanupPreview>(api.discardPreview);
  const [selected, select] = useState(new Set<string>());
  const [dirty, setDirty] = useState(false);
  const [result, setResult] = useState<CleanupResult | null>(null);
  const [review, setReview] = useState<{ entry: CleanupResult; path: string } | null>(null);
  const [restored, setRestored] = useState('');
  const [refreshFailed, setRefreshFailed] = useState(false);
  const history = useRecords(
    useCallback(
      async () =>
        id ? (await operations.cleanupHistory(id)).filter((entry) => entry.vaultId === id) : [],
      [id],
    ),
  );

  function scan() {
    if (!id) return;
    void start(async (signal) => {
      select(new Set());
      setResult(null);
      setRestored('');
      replace(null);
      const checked = await checkImages({ api, withSavedDrafts, hasUnsaved }, id);
      if (signal.aborted) {
        await api.discardPreview(checked.preview.id);
        return;
      }
      replace(checked.preview);
      setDirty(checked.dirty);
    });
  }

  useEffect(() => {
    // Only scan on entry or explicit user request, never on catalog refresh.
    let active = true;
    queueMicrotask(() => {
      if (active) scan();
    });
    return () => {
      active = false;
    };
  }, []);

  async function refresh(vaultId: string) {
    try {
      await props.refresh(vaultId);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    }
  }
  function confirm() {
    if (!preview || !selected.size || preview.blockers.length || dirty) return;
    void start(async (signal) => {
      const current = take();
      if (!current) return;
      select(new Set());
      try {
        setResult(await applyCleanup(props, current, selected, signal));
        await refresh(current.vaultId);
      } finally {
        history.reload();
      }
    });
  }

  function inspect(entry: CleanupResult, path: string) {
    replace(null);
    select(new Set());
    setReview({ entry, path });
    task.setError('');
    setRestored('');
  }
  function restore() {
    if (!review) return;
    void start(async (signal) => {
      setReview(null);
      setResult(null);
      try {
        await restoreImage(props, review.entry, review.path, signal);
        setRestored(review.path);
        await refresh(review.entry.vaultId);
      } finally {
        history.reload();
      }
    });
  }
  function back() {
    if (task.busy) return;
    if (review) {
      setReview(null);
      return;
    }
    replace(null);
    close();
  }
  const stopped = dirty || !!preview?.blockers.length;
  const records = history.items.filter((entry) => entry.id !== result?.id);
  const pending = records.filter((entry) => entry.items.some((item) => item.status === 'review'));
  const step = task.busy
    ? 'busy'
    : review
      ? 'review'
      : preview
        ? 'images'
        : result
          ? 'result'
          : 'home';
  return (
    <Panel step={step} onEscape={back}>
      {vaults.length > 1 && (
        <label>
          知识库
          <select
            disabled={task.busy || !!review}
            value={id ?? ''}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="" disabled>
              选择要检查的知识库
            </option>
            {vaults.map((v) => (
              <option value={v.id} key={v.id}>
                {v.name} · {v.root}
              </option>
            ))}
          </select>
        </label>
      )}
      {vault && <p>{vault.name} · 仅清理本库中已确认没有引用的图片。</p>}
      {task.error && <Notice warning>{task.error}</Notice>}
      {refreshFailed && id && (
        <Notice warning>
          处理结果已记录，目录刷新失败。无需重复清理或恢复。
          <button
            type="button"
            className={s.link}
            disabled={task.busy}
            onClick={() => void start(() => refresh(id))}
          >
            刷新目录
          </button>
        </Notice>
      )}
      {task.busy ? (
        <p role="status" tabIndex={-1} data-focus>
          正在核对图片、引用和草稿，请稍候…
        </p>
      ) : review ? (
        <div className={s.stack}>
          <h3 tabIndex={-1} data-focus>
            核对中断项
          </h3>
          <bdi>{review.path}</bdi>
          <p>
            请先检查原位置和系统回收站。仅当原目录中仍有匹配的临时文件时，才会恢复到原位置，不覆盖已有文件。
          </p>
        </div>
      ) : (
        <>
          {restored && (
            <Notice>
              图片已恢复原位 · <bdi>{restored}</bdi>
            </Notice>
          )}
          {result && (
            <section className={s.stack}>
              <h3 data-focus tabIndex={-1}>
                清理结果
              </h3>
              <CleanupResults result={result} onReview={(path) => inspect(result, path)} />
            </section>
          )}
          {preview && (
            <>
              <div className={s.row}>
                <h3 tabIndex={-1} data-focus>
                  未引用的图片
                </h3>
                {!stopped && <span className={s.badge}>已检查草稿和待恢复内容</span>}
              </div>
              {stopped ? (
                <Notice warning>
                  {dirty ? '本库有未保存的编辑，请先处理草稿。' : '无法核实全库引用。'}
                  已暂停清理，请处理后重新检查。
                </Notice>
              ) : (
                <p>已跳过仍被引用或无法核实的图片。移入回收站前，会再次检查引用。</p>
              )}
              <Issues title="暂不能清理" items={preview.blockers} />
              {preview.candidates.length > 0 ? (
                <ImageChoices
                  images={preview.candidates}
                  selected={selected}
                  change={select}
                  disabled={stopped}
                />
              ) : (
                !stopped && <p>没有可清理的图片。</p>
              )}
              {!!preview.retained.length && (
                <details>
                  <summary>已保留的项目 · {preview.retained.length}</summary>
                  <Issues title="保留原因" items={preview.retained} />
                </details>
              )}
            </>
          )}
          {history.error && <RecordsError error={history.error} reload={history.reload} />}
          {records.length > 0 && (
            <details open={pending.length > 0}>
              <summary>
                清理记录 · {records.length}
                {pending.length ? '（' + pending.length + ' 次需核对）' : ''}
              </summary>
              {records.map((entry) => (
                <CleanupResults
                  result={entry}
                  key={entry.id}
                  onReview={(path) => inspect(entry, path)}
                />
              ))}
            </details>
          )}
        </>
      )}
      <footer>
        <button type="button" disabled={task.busy} onClick={back}>
          {review ? '取消' : '返回'}
        </button>
        {!task.busy &&
          (review ? (
            <button type="button" className={s.primary} onClick={restore}>
              确认恢复原位
            </button>
          ) : (
            id && (
              <>
                <button type="button" className={s.link} onClick={scan}>
                  重新检查
                </button>
                {preview && !stopped && preview.candidates.length > 0 && (
                  <button
                    type="button"
                    className={s.primary}
                    disabled={!selected.size}
                    onClick={confirm}
                  >
                    移入回收站{selected.size ? '（' + selected.size + '）' : ''}
                  </button>
                )}
              </>
            )
          ))}
      </footer>
    </Panel>
  );
}

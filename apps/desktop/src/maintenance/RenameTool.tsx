import { useEffect, useId, useState } from 'react';
import type { BatchResult, NoteInfo } from '../bridge';
import type { RenamePreview } from '../operations';
import type { ToolProps } from '../shell/extensions';
import { failure, fileNameError, renameFile } from './common';
import { applyRename, checkRename, renameBatch } from './rename';
import { Issues, Notice, Panel, usePreview, useTask } from './shared';
import s from './maintenance.module.css';

type Props = ToolProps & { note?: NoteInfo; recoveryBatchId?: string };

function stale(preview: RenamePreview) {
  return preview.blockers.some(
    ({ error }) => error.code === 'conflict' || error.code === 'notFound',
  );
}

function Impacts({
  preview,
  dirty,
  catalogs,
  openNote,
}: { preview: RenamePreview; dirty: Set<string> } & Pick<Props, 'catalogs' | 'openNote'>) {
  const { vaultId, oldPath, newPath, items, blockers } = preview;
  const changes = items.reduce((sum, item) => sum + item.changes, 0);
  return (
    <>
      <div>
        <p>
          原路径 · <bdi>{oldPath}</bdi>
        </p>
        <p>
          新路径 · <bdi>{newPath}</bdi>
        </p>
        <small>
          涉及 {items.length} 篇笔记，更新 {changes} 处链接，保留自定义文字。
        </small>
      </div>
      {(dirty.size > 0 || blockers.length > 0) && (
        <Notice warning>
          {dirty.size > 0
            ? '有未保存的编辑，请先处理草稿。'
            : stale(preview)
              ? '原文或文件位置有变化，本次暂不改名。'
              : '有文件无法修改。'}
          处理后请重新核对。
        </Notice>
      )}
      <Issues title="暂不能改名" items={blockers} />
      <ul className={s.impacts}>
        {items.map((item) => {
          const unsaved = dirty.has(item.noteId);
          const note = unsaved ? catalogs[vaultId]?.notes.find((n) => n.id === item.noteId) : null;
          return (
            <li className={s.stack} key={item.noteId}>
              <div className={s.row}>
                <strong>
                  <bdi>{item.path}</bdi>
                </strong>
                {unsaved && <span className={s.draft}>有草稿</span>}
                {note && (
                  <button type="button" className={s.link} onClick={() => openNote(note)}>
                    查看草稿
                  </button>
                )}
                <small>
                  {item.noteId === preview.noteId ? '改名 · ' : ''}
                  {item.changes} 处链接
                </small>
              </div>
              {item.before !== item.after && (
                <div className={s.compare}>
                  <div>
                    <small>原文示例</small>
                    <p>{item.before}</p>
                  </div>
                  <div>
                    <small>改名后</small>
                    <p>{item.after}</p>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function RenameResult({ batch }: { batch: BatchResult }) {
  const complete = batch.status === 'completed';
  return (
    <>
      <h3 tabIndex={-1} data-focus>
        {complete ? '改名已完成' : '改名尚未全部完成'}
      </h3>
      {!complete && <p>请逐篇核对。再次确认前会检查已完成的修改和剩余引用。</p>}
      {batch.items.some((item) => item.status === 'review') && (
        <Notice warning>部分文件状态不明。可在设置的「备份与恢复」中核对原文和恢复副本。</Notice>
      )}
      <ul className={s.list}>
        {batch.items.map((item) => (
          <li key={item.id}>
            <bdi>{item.path}</bdi>
            <span>
              {{ completed: '已完成', pending: '未完成', review: '需核对' }[item.status]}
              {item.error && ' · ' + failure(item.error).message}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

export function RenameTool(props: Props) {
  return (
    <RenamePanel
      key={JSON.stringify([props.note?.vaultId, props.note?.id, props.recoveryBatchId])}
      {...props}
    />
  );
}

function RenamePanel(props: Props) {
  const { note, recoveryBatchId, api, refresh, close, catalogs, openNote, vaults } = props;
  const task = useTask(props.runTool);
  const formId = useId();
  const { preview, replace, take } = usePreview<RenamePreview>(api.discardPreview);
  const original = note?.path.split('/').pop() ?? '';
  const [name, setName] = useState(original);
  const [dirty, setDirty] = useState(new Set<string>());
  const [batch, setBatch] = useState<BatchResult | null>(null);
  const [refreshId, setRefreshId] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const recovery = batch?.id ?? recoveryBatchId;
  const { start } = task;
  useEffect(() => {
    if (!recoveryBatchId) return;
    void start(async () => {
      const found = renameBatch(await api.batches(), recoveryBatchId);
      if (!found) throw new Error('未找到改名记录，请返回恢复记录核对。');
      setBatch(found);
    });
  }, [api, recoveryBatchId, start]);

  function check() {
    if (!recovery) {
      const invalid = fileNameError(name);
      if (invalid || name.toLowerCase() === '.md' || renameFile(name) === original) {
        task.setError(invalid || '请输入不同的新文件名。');
        return;
      }
    }
    void start(async (signal) => {
      replace(null);
      if (preview && !recovery && stale(preview)) {
        await refresh(preview.vaultId);
        if (signal.aborted) return;
      }
      const checked = await checkRename(props, note, renameFile(name), recovery).catch(
        async (error) => {
          const issue = failure(error);
          if (issue.code !== 'interruptedMove' || !issue.batchId || recovery || !note) throw error;
          // A previous move can already be on disk with some links outstanding.
          // Abandon the new name and offer only that original batch for review.
          const previous = renameBatch(await api.batches().catch(() => []), issue.batchId);
          const target = previous?.items[0];
          if (previous && target?.vaultId === note.vaultId && target.noteId === note.id) {
            setBatch(previous);
          } else {
            setUncertain(true);
          }
          throw error;
        },
      );
      if (signal.aborted) {
        await api.discardPreview(checked.preview.id);
        return;
      }
      replace(checked.preview);
      setDirty(checked.dirty);
    });
  }

  async function rescan(id: string, receipt: BatchResult, signal: AbortSignal) {
    try {
      const tabs = await props.syncRename?.(receipt).then(
        () => true,
        () => false,
      );
      await refresh(id);
      if (tabs === false) {
        setRefreshId(id);
        task.setError('修改结果已记录，部分标签未能同步。请重试刷新或关闭后核对笔记。');
        return;
      }
      setRefreshId('');
    } catch {
      setRefreshId(id);
      task.setError('修改结果已记录，目录刷新失败。请仅重试刷新。');
      return;
    }
    if (receipt.status === 'completed' && !signal.aborted) close();
  }

  function confirm() {
    if (!preview || dirty.size || preview.blockers.length) return;
    void start(async (signal) => {
      const current = take();
      if (!current) return;
      try {
        const result = await applyRename(props, current, signal);
        setBatch(result);
        await rescan(current.vaultId, result, signal);
      } catch (e) {
        const issue = failure(e);
        if (issue.code === 'unavailable' || issue.code === 'unknown' || issue.batchId) {
          setUncertain(true);
          await refresh(current.vaultId).catch(() => {});
        }
        task.setError(issue.message);
      }
    });
  }

  function cancel() {
    if (task.busy) return;
    replace(null);
    close();
  }

  const blocked = dirty.size > 0 || !!preview?.blockers.length;
  const step = task.busy ? 'busy' : preview ? 'impacts' : batch ? 'result' : 'name';
  const vaultId = preview?.vaultId ?? batch?.items[0]?.vaultId ?? note?.vaultId;
  return (
    <Panel step={step} onEscape={cancel} dialog>
      <div>
        <h2 tabIndex={-1} data-focus={preview ? true : undefined}>
          {preview
            ? '核对改名影响'
            : batch?.status === 'completed'
              ? '改名结果'
              : recovery
                ? '核对中断的改名'
                : '重命名笔记'}
        </h2>
        <small>
          {vaults.find((v) => v.id === vaultId)?.name}
          {!recovery && !preview && note && ' · ' + note.path}
        </small>
      </div>
      {task.busy ? (
        <p role="status" tabIndex={-1} data-focus>
          正在核对文件和草稿，请稍候…
        </p>
      ) : (
        <>
          {task.error && <Notice warning>{task.error}</Notice>}
          {preview ? (
            <Impacts {...{ preview, dirty, catalogs, openNote }} />
          ) : batch ? (
            <RenameResult batch={batch} />
          ) : !recovery && note && !uncertain ? (
            <form
              id={formId}
              onSubmit={(event) => {
                event.preventDefault();
                check();
              }}
            >
              <label>
                新文件名
                <input
                  data-initial=""
                  data-focus
                  required
                  type="text"
                  autoComplete="off"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    task.setError('');
                  }}
                />
              </label>
              <small>保留在当前目录。省略 .md 时会自动补上。</small>
            </form>
          ) : (
            !task.error && <p>没有可核对的笔记。</p>
          )}
          {uncertain && <Notice warning>请先在设置的恢复记录中核对改名进度，避免重复修改。</Notice>}
        </>
      )}
      <footer>
        <button type="button" disabled={task.busy} onClick={cancel}>
          {batch || uncertain ? '关闭' : '取消'}
        </button>
        {!task.busy &&
          !uncertain &&
          (refreshId && batch ? (
            <button
              type="button"
              onClick={() => void start((signal) => rescan(refreshId, batch, signal))}
            >
              刷新目录
            </button>
          ) : preview ? (
            <>
              {!recovery && (
                <button className={s.link} type="button" onClick={() => replace(null)}>
                  修改名称
                </button>
              )}
              <button type="button" className={s.primary} onClick={blocked ? check : confirm}>
                {blocked ? (!recovery && stale(preview) ? '刷新并核对' : '重新核对') : '确认改名'}
              </button>
            </>
          ) : batch ? (
            batch.status !== 'completed' && (
              <button type="button" className={s.primary} onClick={check}>
                核对未完成项
              </button>
            )
          ) : (
            !recovery &&
            note && (
              <button type="submit" className={s.primary} form={formId}>
                查看影响
              </button>
            )
          ))}
      </footer>
    </Panel>
  );
}

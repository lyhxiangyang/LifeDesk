import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Draft, NoteInfo, NoteSnapshot } from '../bridge';
import { Dialog } from './controls';
import { explain, keyOf, type NoteSession } from './document';
import { draftKey, type Notebook } from './notebook';
import { createPath, parentOf } from './paths';
import type { Location, WorkbenchProps } from './types';

export type Panel =
  | { type: 'create'; location: Location; folder?: boolean; copy?: string; name?: string }
  | { type: 'close' | 'review' | 'links'; tab: NoteSession }
  | { type: 'drafts' };

interface PanelProps extends Pick<WorkbenchProps, 'api' | 'catalogs' | 'vaults'> {
  active: boolean;
  panel: Panel;
  book: Notebook;
  cancel: () => void;
  replace: (panel: Panel) => void;
  open: (note: NoteInfo, draft?: Draft) => Promise<void>;
  created: (location: Location, note?: NoteInfo) => void;
  busyChanged: (busy: boolean) => void;
}

export function Panels(props: PanelProps) {
  const { panel, cancel, book, api, catalogs, vaults, open, created, replace, busyChanged } = props;
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [error, setError] = useState('');
  const [disk, setDisk] = useState<NoteSnapshot | null>();
  const [links, setLinks] = useState<NoteInfo[]>();
  const [reload, setReload] = useState(0);
  const [folder, setFolder] = useState(panel.type === 'create' && !!panel.folder);
  const [target, setTarget] = useState<Location>(() => {
    if (panel.type !== 'create') return { vaultId: '', path: '' };
    const { vaultId, path } = panel.location;
    return { vaultId, path: catalogs[vaultId]?.directories.includes(path) ? path : '' };
  });
  const [selection, setSelection] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState(false);
  const tab = 'tab' in panel ? panel.tab : null;

  useEffect(() => {
    let alive = true;
    if (panel.type === 'review') {
      setDisk(undefined);
      void panel.tab.recheck().then((next) => {
        if (alive) setDisk(next);
      });
    }
    if (panel.type === 'links') {
      const { vaultId, id } = panel.tab.info;
      setLinks(undefined);
      void api
        .backlinks(vaultId, id)
        .then((items) => {
          if (alive) setLinks(items.filter((item) => item.vaultId === vaultId));
        })
        .catch(() => {
          if (alive) setError('反向链接读取失败，请刷新本地索引后重试。');
        });
    }
    return () => {
      alive = false;
    };
  }, [panel, api, reload]);

  async function run(work: () => Promise<boolean>) {
    if (running.current) return;
    running.current = true;
    busyChanged(true);
    setBusy(true);
    setError('');
    try {
      if (await work()) cancel();
      else setError('操作未完成。请检查草稿与文件状态后重试。');
    } catch (error) {
      setError(explain(error));
    } finally {
      running.current = false;
      busyChanged(false);
      setBusy(false);
    }
  }

  const vaultName = (id: string) => vaults.find((v) => v.id === id)?.name ?? '未知知识库';
  const label = (note: NoteInfo) => vaultName(note.vaultId) + ' / ' + note.path;
  const retry = (
    <button
      className="wb-text"
      disabled={busy}
      onClick={() => {
        setError('');
        setConfirm(false);
        setReload((n) => n + 1);
      }}
    >
      重新检查
    </button>
  );
  const cancelButton = (
    <button type="button" className="wb-action" disabled={busy} onClick={cancel}>
      取消
    </button>
  );
  const failure = error && (
    <p className="wb-alert" role="alert">
      {error}
    </p>
  );

  function show(title: string, content: ReactNode, actions?: ReactNode, wide = false) {
    return (
      <Dialog title={title} active={props.active} wide={wide} busy={busy} close={cancel}>
        <div className="wb-dialog-content">
          {tab && <p className="wb-muted">{label(tab.info)}</p>}
          {content}
          {failure}
        </div>
        {actions && <div className="wb-actions">{actions}</div>}
      </Dialog>
    );
  }

  if (panel.type === 'create') {
    const name = panel.name ?? '';
    const copying = panel.copy !== undefined;
    const path = createPath(target.path, name, folder);
    const submit = async () => {
      if (!path || !target.vaultId) return false;
      if (folder) {
        await api.createDirectory(target.vaultId, path);
        created({ vaultId: target.vaultId, path });
      } else {
        const note = await api.createNote(target.vaultId, path, panel.copy ?? '');
        created(target, note.info);
      }
      return true;
    };
    return (
      <Dialog
        title={copying ? '草稿另存为' : folder ? '新建文件夹' : '新建笔记'}
        active={props.active}
        busy={busy}
        close={cancel}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (path) void run(submit);
          }}
        >
          <fieldset className="wb-dialog-content" disabled={busy}>
            {!copying && (
              <div className="wb-segment">
                <button type="button" aria-pressed={!folder} onClick={() => setFolder(false)}>
                  笔记
                </button>
                <button type="button" aria-pressed={folder} onClick={() => setFolder(true)}>
                  文件夹
                </button>
              </div>
            )}
            <label>
              知识库
              <select
                value={target.vaultId}
                onChange={(e) => setTarget({ vaultId: e.target.value, path: '' })}
              >
                {vaults.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              所在目录
              <select
                value={target.path}
                onChange={(e) => setTarget({ ...target, path: e.target.value })}
              >
                <option value="">根目录</option>
                {(catalogs[target.vaultId]?.directories ?? []).map((path) => (
                  <option key={path} value={path}>
                    {path}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {folder ? '文件夹名称' : '笔记名称'}
              <input
                data-initial-focus
                required
                value={name}
                placeholder={folder ? '输入名称' : '自动添加 .md 扩展名'}
                onChange={(e) => {
                  replace({ ...panel, name: e.target.value });
                  setError('');
                }}
              />
            </label>
            {copying && (
              <p className="wb-muted">
                只复制正文，原文件和原草稿会保留。换目录后请核对图片和链接。
              </p>
            )}
            {name && !path && (
              <p role="alert" className="wb-alert">
                请输入有效名称，不要包含路径分隔符或保留字符。
              </p>
            )}
            {failure}
          </fieldset>
          <div className="wb-actions">
            {cancelButton}
            <button
              type="submit"
              className="wb-primary"
              disabled={busy || !path || !target.vaultId}
            >
              {copying ? '另存为' : '创建'}
            </button>
          </div>
        </form>
      </Dialog>
    );
  }

  if (panel.type === 'close') {
    const doc = panel.tab;
    return show(
      '关闭这篇笔记？',
      <>
        <p>
          {doc.unsaved
            ? '还有未保存的编辑。保留草稿后，可以从工作区重新打开。'
            : '已保存，可以关闭。'}
        </p>
        {(doc.draftError || doc.problem) && (
          <p className="wb-alert">{doc.draftError || doc.problem}</p>
        )}
      </>,
      <>
        {cancelButton}
        {doc.unsaved && (
          <button
            className="wb-action"
            disabled={busy}
            onClick={() => void run(() => book.close(doc, 'keep'))}
          >
            保留草稿并关闭
          </button>
        )}
        {(!doc.unsaved || (!doc.problem && !doc.info.readOnly)) && (
          <button
            className="wb-primary"
            disabled={busy}
            onClick={() => void run(() => book.close(doc, doc.unsaved ? 'save' : 'clean'))}
          >
            {doc.unsaved ? '保存并关闭' : '关闭笔记'}
          </button>
        )}
      </>,
    );
  }

  if (panel.type === 'review') {
    const doc = panel.tab;
    const revision = doc.revision;
    const location = { vaultId: doc.info.vaultId, path: parentOf(doc.info.path) };
    return show(
      '核对原文与草稿',
      <>
        {doc.problem && <p className="wb-alert">{doc.problem}</p>}
        <div className="wb-diff">
          <div>
            <strong>当前编辑内容</strong>
            <pre>{doc.value}</pre>
          </div>
          <div>
            <strong>磁盘原文</strong>
            <pre>{disk?.content ?? (disk === null ? '无法读取原文件。' : '正在读取…')}</pre>
          </div>
        </div>
        {confirm && (
          <p role="alert" className="wb-alert">
            使用磁盘版会丢弃当前编辑内容，确定继续吗？
          </p>
        )}
      </>,
      <>
        {cancelButton}
        {retry}
        <button
          className="wb-action"
          disabled={busy}
          onClick={() => replace({ type: 'create', location, copy: doc.value })}
        >
          另存为
        </button>
        {disk && (
          <button
            className="wb-action"
            disabled={busy}
            onClick={() => {
              if (!confirm && doc.dirty) {
                setConfirm(true);
                return;
              }
              void run(() => doc.resolve(disk, revision, 'disk'));
            }}
          >
            {confirm ? '确认丢弃草稿' : '使用磁盘版'}
          </button>
        )}
        {disk && !disk.info.readOnly && doc.dirty && (
          <button
            className="wb-primary"
            disabled={busy}
            onClick={() => void run(() => doc.resolve(disk, revision, 'draft'))}
          >
            保留草稿，继续编辑
          </button>
        )}
      </>,
      true,
    );
  }

  if (panel.type === 'links')
    return show(
      '反向链接',
      <>
        {links?.map((item) => (
          <button
            className="wb-list-row"
            key={keyOf(item)}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await open(item);
                return true;
              })
            }
          >
            {label(item)}
          </button>
        ))}
        {links?.length === 0 && <p>本库暂时没有指向这篇笔记的链接。</p>}
        {!links && !error && <p role="status">正在查找…</p>}
      </>,
      <>
        {error && retry}
        {cancelButton}
      </>,
    );

  function draftInfo(draft: Draft): NoteInfo {
    return (
      catalogs[draft.vaultId]?.notes.find((n) => n.id === draft.noteId) ?? {
        vaultId: draft.vaultId,
        id: draft.noteId,
        version: draft.baseVersion,
        path: '未定位的原文',
        readOnly: false,
      }
    );
  }
  const blocked = selection && book.tabs.has(draftKey(selection));
  return show(
    '本机草稿',
    <>
      {book.pending.map((draft, i) => (
        <button
          key={JSON.stringify([draftKey(draft), draft.tabId])}
          className="wb-list-row"
          aria-pressed={selection === draft}
          disabled={busy}
          onClick={() => {
            setSelection(draft);
            setConfirm(false);
            setError('');
          }}
        >
          {i + 1}. {label(draftInfo(draft))}
        </button>
      ))}
      {selection && <pre className="wb-preview">{selection.content}</pre>}
      {blocked && <p className="wb-muted">本篇另有草稿正在编辑，请先关闭对应标签或另存。</p>}
      {confirm && (
        <p className="wb-alert" role="alert">
          将删除选中的本机草稿，原文件不会改变。
        </p>
      )}
    </>,
    <>
      {cancelButton}
      {selection && (
        <>
          <button
            className="wb-action"
            disabled={busy}
            onClick={() => {
              if (!confirm) setConfirm(true);
              else void run(() => book.discard(selection));
            }}
          >
            {confirm ? '确认删除草稿' : '删除草稿'}
          </button>
          <button
            className="wb-action"
            disabled={busy}
            onClick={() =>
              replace({
                type: 'create',
                location: { vaultId: selection.vaultId, path: parentOf(draftInfo(selection).path) },
                copy: selection.content,
              })
            }
          >
            另存为
          </button>
          {!blocked && (
            <button
              className="wb-primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await open(draftInfo(selection), selection);
                  return true;
                })
              }
            >
              恢复草稿
            </button>
          )}
        </>
      )}
    </>,
  );
}

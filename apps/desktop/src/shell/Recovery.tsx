import { useCallback, useState } from 'react';
import type {
  DesktopApi,
  ItemResult,
  NoteInfo,
  NoteSnapshot,
  PreviewItem,
  VaultInfo,
} from '../bridge';
import { useResource, type usePendingBatches } from './resources';
import { localError } from './ui';
import s from '../App.module.css';

const itemStatus = { completed: '已完成', pending: '未完成', review: '待核对' };
const batchStatus = {
  completed: '已完成',
  blocked: '暂缓写入',
  partial: '部分完成',
  running: '处理中',
  review: '待核对',
};

export async function inspectItem(
  api: DesktopApi,
  batch: string,
  item: ItemResult,
  rename = false,
) {
  const [drafts, copy, current] = await Promise.allSettled([
    !rename && item.status === 'completed' ? Promise.resolve([]) : api.recoveryItems(batch),
    item.status === 'completed' ? Promise.resolve(null) : api.recoveryCopy(batch, item.id),
    api.readNote(item.vaultId, item.noteId),
  ]);
  const planned =
    drafts.status === 'fulfilled'
      ? drafts.value.find(
          ({ change }) =>
            change.id === item.id &&
            change.vaultId === item.vaultId &&
            change.path === item.path &&
            (!change.noteId || change.noteId === item.noteId),
        )
      : undefined;
  const disk =
    current.status === 'fulfilled' &&
    current.value.info.id === item.noteId &&
    current.value.info.vaultId === item.vaultId
      ? current.value
      : null;
  return {
    planned,
    disk,
    copy: copy.status === 'fulfilled' ? copy.value : undefined,
    missing: drafts.status === 'rejected',
  };
}

function Comparison({
  disk,
  planned,
  copy,
  item,
  openNote,
  missing,
}: {
  disk: NoteSnapshot | null;
  planned?: PreviewItem;
  copy?: string | null;
  item: ItemResult;
  openNote: (note: NoteInfo) => void;
  missing: boolean;
}) {
  const state = !disk
    ? '无法核实当前文件，请先检查目录或访问权限。'
    : disk.info.path !== item.path
      ? '文件位置与拟写路径不同，请核对文件名和内容。'
      : disk.info.version === item.targetVersion
        ? '磁盘内容与拟写版本一致，不要重复写入。'
        : disk.info.version === item.beforeVersion
          ? '磁盘内容仍是写入前版本。'
          : '磁盘内容已变化，请核对各版本。';
  return (
    <>
      <p>{state}</p>
      {disk && (
        <p>
          当前路径　<bdi>{disk.info.path}</bdi>
        </p>
      )}
      <details className={s.details}>
        <summary>核对版本</summary>
        <p>写入前　{item.beforeVersion ?? '新建文件'}</p>
        <p>拟写版本　{item.targetVersion}</p>
        <p>当前磁盘　{disk?.info.version ?? '无法读取'}</p>
      </details>
      {missing && <p role="alert">读取拟稿失败。</p>}
      {copy === undefined && <p role="alert">无法核实是否保留了竞争写入副本。</p>}
      <div className={s.comparison}>
        <section>
          <h4>写入前</h4>
          <pre>{planned?.before ?? (item.beforeVersion ? '未保留原文' : '新建文件')}</pre>
        </section>
        <section>
          <h4>拟写内容</h4>
          <pre>{planned?.change.content ?? '未保留拟稿'}</pre>
        </section>
        <section>
          <h4>当前磁盘</h4>
          <pre>{disk?.content ?? '未读取'}</pre>
        </section>
        {copy != null && (
          <section>
            <h4>竞争写入前的恢复副本</h4>
            <pre>{copy}</pre>
          </section>
        )}
      </div>
      {disk && <button onClick={() => openNote(disk.info)}>打开当前笔记</button>}
    </>
  );
}

function Review({
  api,
  batch,
  item,
  openNote,
  rename,
}: {
  api: DesktopApi;
  batch: string;
  rename: boolean;
  item: ItemResult;
  openNote: (note: NoteInfo) => void;
}) {
  const { value, reload, failed } = useResource(
    useCallback(() => inspectItem(api, batch, item, rename), [api, batch, item, rename]),
  );
  return (
    <div className={s.review}>
      {failed ? (
        <p role="alert">核对失败，请重新读取。</p>
      ) : value ? (
        <Comparison {...value} item={item} openNote={openNote} />
      ) : (
        <p>正在读取…</p>
      )}
      <button className={s.link} onClick={reload}>
        重新核对
      </button>
    </div>
  );
}

export function Recovery({
  api,
  vaults,
  openNote,
  batches,
  recoverRename,
}: {
  api: DesktopApi;
  vaults: VaultInfo[];
  batches: ReturnType<typeof usePendingBatches>;
  recoverRename?: (batchId: string) => void;
  openNote: (note: NoteInfo) => void;
}) {
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState('');
  async function backup() {
    if (pending) return;
    setPending(true);
    setNotice('');
    try {
      setNotice((await api.backupState()) ? '已备份本机状态。' : '已取消备份。');
    } catch (error) {
      setNotice(localError(error));
    } finally {
      setPending(false);
    }
  }
  const unresolved = batches.value;
  return (
    <>
      <section className={s.group}>
        <h3>备份本机状态</h3>
        <p>
          状态文件包含聊天、草稿、记忆、日程和恢复记录等本机私密内容，请选择安全的位置妥善保存。Markdown
          文件和附件需要另行备份，密钥保存在系统凭据库。
        </p>
        <button className={s.primary} disabled={pending} onClick={() => void backup()}>
          {pending ? '正在备份…' : '选择位置并备份'}
        </button>
        {notice && <p role="status">{notice}</p>}
      </section>
      <section className={s.group}>
        <div className={s.heading}>
          <h3>异常写入记录</h3>
          <button
            onClick={() => {
              setSelected('');
              batches.reload();
            }}
          >
            刷新记录
          </button>
        </div>
        <p>
          按笔记核对磁盘、拟稿和保留的副本。这里不会补写或回退文件。如需继续，请回到原操作重新预览并确认。
        </p>
        {batches.failed ? (
          <p role="alert">暂时无法读取批次，请重试。</p>
        ) : !unresolved ? (
          <p>读取中…</p>
        ) : !unresolved.length ? (
          <p>没有待核对的批次</p>
        ) : (
          unresolved.map(({ batch, rename, canResume, unreadable }) => (
            <section key={batch.id} className={s.batch}>
              <h3>
                {rename && '笔记改名 · '}
                {batchStatus[batch.status]} ·{' '}
                {batch.items.filter((i) => i.status === 'completed').length} / {batch.items.length}{' '}
                篇已完成
              </h3>
              <small>批次 {batch.id}</small>
              {rename &&
                (unreadable ? (
                  <p role="alert">无法核实改名记录，请刷新记录后再核对。</p>
                ) : canResume && recoverRename ? (
                  <div className={s.actions}>
                    <button onClick={() => recoverRename(batch.id)}>重新核对改名</button>
                    <p>只在原改名流程中重新预览并确认。</p>
                  </div>
                ) : (
                  <p>请核对保留的记录和副本。此批次无法继续改名。</p>
                ))}
              {batch.items.map((item) => {
                const id = JSON.stringify([batch.id, item.id]);
                return (
                  <div key={id}>
                    <div className={s.row}>
                      <div className={s.flex}>
                        <strong>
                          {vaults.find((v) => v.id === item.vaultId)?.name ?? item.vaultId} /{' '}
                          {item.path}
                        </strong>
                        {item.error && <small>{localError(item.error)}</small>}
                      </div>
                      <span>{itemStatus[item.status]}</span>
                      <button
                        aria-expanded={selected === id}
                        onClick={() => setSelected(selected === id ? '' : id)}
                      >
                        {selected === id ? '收起' : '核对'}
                      </button>
                    </div>
                    {selected === id && (
                      <Review
                        api={api}
                        item={item}
                        batch={batch.id}
                        openNote={openNote}
                        rename={rename}
                      />
                    )}
                  </div>
                );
              })}
            </section>
          ))
        )}
      </section>
    </>
  );
}

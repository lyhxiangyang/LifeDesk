import { useEffect, useState } from 'react';
import type { Conclusion, Memory, OrganizePanelProps } from './types';
import {
  book,
  clarifyTargets,
  forItem,
  inspectReference,
  isAccepted,
  isBook,
  pending,
  receipts,
  reference,
  sameRef,
  save,
  type Receipt,
} from './memory';
import { check, codeOf, explain, normalized } from './common';
import { Frame, Pair } from './Frame';
import searchIcon from './assets/search.svg';
import listIcon from './assets/list.svg';
import s from './panel.module.css';

export const kinds = {
  fact: '已核实原句',
  opinion: '个人观点',
  suggestion: '待采纳',
  adopted: '已采纳建议',
};
function firstSentence(text: string) {
  const first = text.trim().match(/^[^。！？!?\r\n]+[。！？!?]?/)?.[0] || text.trim();
  const characters = Array.from(first);
  return characters.length > 48 ? characters.slice(0, 48).join('') + '…' : first;
}

export function memoryLabel(memory: Memory, item: Conclusion) {
  if (memory.items.length < 2) return { title: memory.title, body: item.text };
  const first = firstSentence(item.text);
  const same = memory.items.filter((i) => firstSentence(i.text) === first);
  return {
    title: first + (same.length > 1 ? ' · ' + (same.findIndex((i) => i.id === item.id) + 1) : ''),
    body: item.text.trim().startsWith(first)
      ? item.text.trim().slice(first.length).trim()
      : item.text,
    source: memory.title,
  };
}

interface Entry {
  memory: Memory;
  rows: Receipt[];
  deleted: boolean;
}
type Props = Pick<
  OrganizePanelProps,
  'api' | 'assistant' | 'onReference' | 'onClose' | 'onNotice'
> & {
  onReview: (memory: Memory) => void;
  onGenerate: (memory: Memory, item: Conclusion) => void;
};
export function Library(props: Props) {
  const { api, assistant, onClose, onNotice, onReference, onReview, onGenerate } = props;
  const [entries, setEntries] = useState<Entry[]>();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  useEffect(() => {
    let live = true;
    const load = async () => {
      const list = (await api.list<Memory>('memories')).filter(
        ({ key, value }) => isBook(value, key) && value.docId === null,
      );
      const batches = list.some(({ value }) => value.attempts.length) ? await api.batches() : [];
      const result = await Promise.all(
        list.map(async ({ key, value }) => ({
          memory: clarifyTargets(value),
          rows: receipts(value, batches),
          deleted: (await api.get('conversations', key)) === null,
        })),
      );
      if (live) setEntries(result.sort((a, b) => b.memory.updatedAt - a.memory.updatedAt));
    };
    void load().catch((e) => {
      if (live) setError(codeOf(e));
    });
    return () => {
      live = false;
    };
  }, [api, revision]);

  async function act(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(codeOf(e));
    } finally {
      setBusy(false);
    }
  }
  async function change(memory: Memory, remove = false) {
    const conversationId = memory.conversationId;
    if (remove) {
      check((await book(api, conversationId))?.revision === memory.revision, 'memoryChanged');
      await api.remove('memories', conversationId);
    } else await save(api, memory, { ...memory, enabled: !memory.enabled });
    window.dispatchEvent(new Event('lifedesk:memory-change'));
    onNotice({
      conversationId,
      message: remove
        ? '已删除本机记忆。已写入的笔记保持原样。'
        : memory.enabled
          ? '已停用本机记忆。'
          : '已启用本机记忆。',
    });
    setConfirm(undefined);
    setRevision((x) => x + 1);
  }
  const shown = entries?.flatMap(({ memory, rows, deleted }) =>
    memory.items
      .filter(
        (item) =>
          (!filter || (memory.enabled && pending(item, rows) > 0)) &&
          normalized(memory.title + ' ' + item.text).includes(normalized(query)),
      )
      .map((item) => ({ memory, rows, deleted, item })),
  );

  return (
    <Frame
      title="本机记忆"
      library
      onClose={onClose}
      busy={busy}
      subtitle={
        <>
          <label className={s.search}>
            <img src={searchIcon} alt="" />
            <input
              type="search"
              placeholder="搜索本机记忆"
              aria-label="搜索本机记忆"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className={s.tabs}>
            {['全部', '未写入'].map((label, i) => (
              <button key={label} aria-pressed={filter === !!i} onClick={() => setFilter(!!i)}>
                {label}
              </button>
            ))}
          </div>
        </>
      }
      footer={
        <>
          <img src={listIcon} alt="" />
          记忆仅保存在这台设备。引用不会修改笔记。
        </>
      }
    >
      {error && (
        <p role="alert" className={s.banner}>
          {explain(error)}{' '}
          <button
            onClick={() => {
              setError('');
              setRevision((x) => x + 1);
            }}
          >
            重新检查
          </button>
        </p>
      )}
      {!entries && !error && <p className={s.empty}>正在读取本机记忆…</p>}
      {shown?.length === 0 && (
        <p className={s.empty}>
          {query || filter ? '没有符合条件的记忆。' : '整理对话或直接记录后，可在这里查看结论。'}
        </p>
      )}
      {shown?.map(({ memory, rows, deleted, item }) => {
        const id = memory.conversationId;
        const selected = reference(memory, item);
        const label = memoryLabel(memory, item);
        const written = forItem(rows, item).filter((r) => r.status === 'completed');
        const left = pending(item, rows);
        const status = !memory.enabled
          ? '已停用'
          : !isAccepted(item)
            ? '待采纳'
            : left
              ? written.length
                ? '部分写入'
                : '未写入'
              : '已写入';
        return (
          <article key={id + item.id} className={s.card}>
            <div className={s.row}>
              <h3 className={s.fill}>{label.title}</h3>
              <span className={left ? s.warnTag : s.tag}>{status}</span>
            </div>
            <p className={s.meta}>
              {label.source && !memory.direct && '来自「' + label.source + '」 · '}
              {memory.direct
                ? '直接记录'
                : deleted
                  ? '原对话已删除 · 已保留记忆'
                  : '本机记忆'} · {kinds[item.kind]} · 第 {item.version} 版
            </p>
            {label.body && <div className={s.copy}>{label.body}</div>}
            {written.map((r) => (
              <p key={r.entry.id} className={s.meta}>
                已写入 {r.entry.path}
              </p>
            ))}
            <div className={s.actions}>
              <details>
                <summary>管理</summary>
                {item.previous && <Pair label="上一版">{item.previous.text}</Pair>}
                {item.quote && <Pair label="核对原句">{item.quote}</Pair>}
                <div className={s.actions}>
                  {memory.enabled && isAccepted(item) && (
                    <button disabled={busy} onClick={() => onGenerate(memory, item)}>
                      只用此结论重新整理
                    </button>
                  )}
                  <button disabled={busy} onClick={() => void act(() => change(memory))}>
                    {memory.enabled ? '停用' : '启用'}整份记忆
                  </button>
                  <button disabled={busy} onClick={() => setConfirm(item.id)}>
                    删除整份记忆
                  </button>
                </div>
                {confirm === item.id && (
                  <div className={s.caution}>
                    将删除这个会话的 {memory.items.length} 条结论。已有笔记和聊天不变。
                    <div className={s.actions}>
                      <button onClick={() => setConfirm(undefined)}>取消</button>
                      <button disabled={busy} onClick={() => void act(() => change(memory, true))}>
                        确认删除
                      </button>
                    </div>
                  </div>
                )}
              </details>
              {memory.enabled && (
                <button disabled={busy} onClick={() => onReview(memory)}>
                  继续整理
                </button>
              )}
              {memory.enabled && isAccepted(item) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const live = await inspectReference(
                        api,
                        selected,
                        await assistant.settings(),
                      );
                      check(live && sameRef(live.current, selected), 'permissionDenied');
                      onReference(live.current);
                      onClose();
                    })
                  }
                >
                  引用到当前对话
                </button>
              )}
            </div>
          </article>
        );
      })}
    </Frame>
  );
}

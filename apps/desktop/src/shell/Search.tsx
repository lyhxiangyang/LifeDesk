import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DesktopApi, NoteInfo, SearchHit, VaultInfo } from '../bridge';
import { sameNote } from './library';
import { CloseButton, Icon, composing, codeOf } from './ui';
import s from '../App.module.css';

interface SearchProps {
  api: DesktopApi;
  vaults: VaultInfo[];
  recent: NoteInfo[];
  history: string[];
  remember: (query: string) => void;
  openNote: (note: NoteInfo) => void;
  openSettings: (section: string) => void;
  refresh: (id?: string) => Promise<void>;
  dismiss: () => void;
}

type Phase = 'idle' | 'loading' | 'ready' | 'failed' | 'stale' | 'stopped' | 'opening';

export function Search({
  api,
  vaults,
  recent,
  history,
  remember,
  openNote,
  openSettings,
  refresh,
  dismiss,
}: SearchProps) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [ime, setIme] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [index, setIndex] = useState(-1);
  const [attempt, setAttempt] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const focused = useRef(0);
  const term = query.trim();
  const names = vaults.map((v) => v.name);
  const allowed = scope ? vaults.filter((v) => v.id === scope) : vaults;
  // Refresh may publish a new list before the requested scans finish.
  // Restart a query for a scope change, not an allocation of the same list.
  const scopeKey = JSON.stringify(allowed.map((v) => v.id));

  function stop() {
    request.current?.abort();
    ++focused.current;
  }
  function reset() {
    stop();
    setHits([]);
    setIndex(-1);
    setPhase('idle');
  }
  function repeat() {
    reset();
    setAttempt((a) => a + 1);
    field.current?.focus();
  }
  useLayoutEffect(() => () => stop(), [scopeKey]);
  useEffect(() => {
    setHits([]);
    setIndex(-1);
    const ids: string[] = JSON.parse(scopeKey);
    if (!term || !ids.length || ime) {
      setPhase('idle');
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPhase('loading');
    const timer = setTimeout(async () => {
      if (signal.aborted) return;
      try {
        const data = await api.search(term, ids, {
          signal,
          limit: 24,
          perDocument: 1,
          charBudget: 8192,
        });
        if (!signal.aborted) {
          setHits(data.filter((hit) => ids.includes(hit.vaultId)));
          setPhase('ready');
        }
      } catch (error) {
        if (!signal.aborted)
          setPhase(
            codeOf(error) === 'staleNote'
              ? 'stale'
              : codeOf(error) === 'cancelled'
                ? 'stopped'
                : 'failed',
          );
      }
    }, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, term, scope, attempt, ime, scopeKey]);

  function viewHit(hit: SearchHit) {
    return view({ vaultId: hit.vaultId, id: hit.docId, path: hit.path, version: hit.revision });
  }
  async function view(selected: Pick<NoteInfo, 'vaultId' | 'id' | 'path' | 'version'>) {
    stop();
    const token = focused.current;
    setPhase('opening');
    try {
      const { info } = await api.readNote(selected.vaultId, selected.id);
      if (token !== focused.current) return;
      if (
        !sameNote(info, selected) ||
        info.version !== selected.version ||
        info.path !== selected.path
      ) {
        setPhase('stale');
        return;
      }
      if (term) remember(term);
      openNote(info);
    } catch {
      if (token === focused.current) setPhase('stale');
    }
  }

  async function rescan() {
    reset();
    const token = focused.current;
    setPhase('loading');
    try {
      await refresh(scope || undefined);
      if (token === focused.current) repeat();
    } catch {
      if (token === focused.current) setPhase('failed');
    }
  }

  const title = (id: string) => vaults.find((v) => v.id === id)?.name;
  return (
    <>
      <header className={s.heading}>
        <Icon name="searchTitle" size={17} />
        <h2>跨库搜索</h2>
        <select
          value={scope}
          aria-label="检索范围"
          disabled={!vaults.length}
          onChange={(event) => {
            reset();
            setScope(event.target.value);
            field.current?.focus();
          }}
        >
          <option value="">{vaults.length} 个知识库</option>
          {vaults.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
        <CloseButton onClick={dismiss} label="关闭搜索" />
      </header>
      <div className={s.find}>
        <Icon name="find" />
        <input
          ref={field}
          data-initial=""
          type="text"
          aria-label="全文搜索"
          autoComplete="off"
          spellCheck={false}
          placeholder={
            allowed.length && allowed.length <= 3
              ? '在' +
                (scope ? allowed[0].name : new Intl.ListFormat('zh-CN').format(names)) +
                '中查找…'
              : '查找标题、路径和正文…'
          }
          value={query}
          onChange={(event) => {
            if (event.target.value.trim() !== term) reset();
            setQuery(event.target.value);
          }}
          onCompositionStart={() => {
            reset();
            setIme(true);
          }}
          onCompositionEnd={() => setIme(false)}
          onKeyDown={(event) => {
            if (ime || composing(event.nativeEvent)) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              if (phase === 'ready' && hits.length) void viewHit(hits[Math.max(0, index)]);
              else if (phase !== 'opening' && phase !== 'loading') repeat();
            }
            if (
              phase === 'ready' &&
              hits.length &&
              (event.key === 'ArrowDown' || event.key === 'ArrowUp')
            ) {
              event.preventDefault();
              const next =
                event.key === 'ArrowDown'
                  ? (index + 1) % hits.length
                  : (index < 1 ? hits.length : index) - 1;
              setIndex(next);
              list.current?.querySelectorAll('button')[next]?.scrollIntoView({ block: 'nearest' });
            }
          }}
        />
        {phase === 'loading' || phase === 'opening' ? (
          <button
            className={s.link}
            onClick={() => {
              reset();
              setPhase('stopped');
            }}
          >
            停止
          </button>
        ) : (
          <button className={s.icon} disabled={!term || ime} aria-label="搜索" onClick={repeat}>
            <Icon name="submit" />
          </button>
        )}
      </div>
      <div className={s.results} ref={list}>
        {!vaults.length ? (
          <button className={s.link} onClick={() => openSettings('vaults')}>
            添加本地知识库后即可搜索
          </button>
        ) : phase === 'stale' ? (
          <p role="alert">
            原文已变化或无法核实，旧结果已失效。
            <button className={s.link} onClick={() => void rescan()}>
              刷新后重查
            </button>
          </p>
        ) : phase === 'failed' ? (
          <p role="alert">
            本地检索或目录刷新未完成。
            <button className={s.link} onClick={() => void rescan()}>
              重试
            </button>
            <button className={s.link} onClick={() => openSettings('usage')}>
              查看索引状态
            </button>
          </p>
        ) : !term && phase !== 'opening' && phase !== 'loading' ? (
          <>
            {history.length > 0 && (
              <>
                <h3>最近检索</h3>
                {history.map((q) => (
                  <button
                    key={q}
                    onClick={() => {
                      setQuery(q);
                      field.current?.focus();
                    }}
                  >
                    <Icon name="recent" />
                    <span>{q}</span>
                    <Icon name="next" size={14} />
                  </button>
                ))}
              </>
            )}
            <h3>最近打开</h3>
            {recent
              .filter((n) => !scope || scope === n.vaultId)
              .map((n) => (
                <button
                  key={JSON.stringify([n.vaultId, n.id])}
                  onClick={() => void view(n)}
                  title={n.path}
                >
                  <Icon name="note" />
                  <span>{n.path.split('/').pop()?.replace(/\.md$/i, '')}</span>
                  <small>{title(n.vaultId)}</small>
                  <Icon name="next" size={14} />
                </button>
              ))}
            {!recent.some((n) => !scope || scope === n.vaultId) && <p>暂无最近打开的笔记</p>}
          </>
        ) : !allowed.length ? (
          <p>请选择可用的知识库。</p>
        ) : phase === 'ready' ? (
          <>
            <h3 role="status">
              {hits.length
                ? '找到 ' + hits.length + ' 篇笔记'
                : '没有匹配的笔记，请更换关键词或调整范围。'}
            </h3>
            {hits.map((hit, i) => (
              <button key={i} data-current={i === index} onClick={() => void viewHit(hit)}>
                <Icon name="note" />
                <span>
                  <strong>{hit.title}</strong>
                  <small>
                    {title(hit.vaultId)} · {hit.path} {hit.section && ' / ' + hit.section}
                  </small>
                  {hit.snippet}
                </span>
                <Icon name="next" size={14} />
              </button>
            ))}
          </>
        ) : phase === 'stopped' ? (
          <p role="status">
            已停止。
            <button className={s.link} onClick={repeat}>
              重新搜索
            </button>
          </p>
        ) : (
          <p role="status">
            {phase === 'opening' ? '正在核对原文…' : phase === 'loading' ? '正在查找…' : ''}
          </p>
        )}
      </div>
      <footer>输入内容后先匹配本地索引，再读取相关片段。</footer>
    </>
  );
}

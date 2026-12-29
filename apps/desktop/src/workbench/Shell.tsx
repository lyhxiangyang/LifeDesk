import { useEffect, useState } from 'react';
import type { IndexStatus } from '../bridge';
import { Icon } from './controls';
import type { WorkbenchProps } from './types';

export function useNarrow(width: number) {
  const media = '(max-width: ' + width + 'px)';
  const [matches, setMatches] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.(media).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(media);
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [media]);
  return matches;
}

export function Header({
  newChat,
  globalSearch,
}: Pick<WorkbenchProps, 'globalSearch' | 'newChat'>) {
  const mac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
  const mod = mac ? '⌘' : 'Ctrl+';
  return (
    <header className="wb-header">
      <h1>笔记工作区</h1>
      <button
        className="wb-search"
        title="搜索所有知识库"
        aria-label="搜索所有知识库"
        onClick={globalSearch}
      >
        <Icon name="search" />
        <span>搜索所有知识库</span>
        <kbd>{mod}K</kbd>
      </button>
      <button
        className="wb-action wb-record"
        title="记下新知识"
        aria-label="记下新知识"
        onClick={newChat}
      >
        <Icon name="record" />
        <span>记下新知识</span>
        <kbd>{mod}N</kbd>
      </button>
    </header>
  );
}

export function StatusBar({
  api,
  vaults,
  catalogs,
  openSettings,
  active,
}: Pick<WorkbenchProps, 'api' | 'vaults' | 'catalogs' | 'active' | 'openSettings'>) {
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const count = vaults.reduce((sum, v) => sum + (catalogs[v.id]?.notes.length ?? 0), 0);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const next = await api.indexStatus();
        if (!alive) return;
        setStatus(next);
        if (next.pending) timer = setTimeout(check, 1500);
      } catch {
        if (alive) setStatus({ error: '无法读取索引状态', pending: false, count: 0 });
      }
    }
    void check();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [active, catalogs, api]);
  return (
    <footer className="wb-status">
      {status?.error ? (
        <button className="wb-text" onClick={() => openSettings('usage')}>
          检查本地索引
        </button>
      ) : status?.pending ? (
        '正在建立索引…'
      ) : status ? (
        <>
          <Icon name="status" size={6} />
          本地索引正常
        </>
      ) : null}
      <span>
        {vaults.length} 个知识库　·　{count} 篇
      </span>
      <span>仅本地</span>
      <span>UTF-8　·　Markdown</span>
    </footer>
  );
}

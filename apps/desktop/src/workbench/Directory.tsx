import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { NoteInfo } from '../bridge';
import { Icon, VaultMark } from './controls';
import { keyOf } from './document';
import { directoryTree, fileName, parentOf, titleOf, type Branch } from './paths';
import type { Location, WorkbenchProps } from './types';

interface DirectoryProps extends Pick<
  WorkbenchProps,
  'vaults' | 'catalogs' | 'openSettings' | 'goHome'
> {
  current?: NoteInfo;
  location: Location;
  reveal: Location | null;
  setLocation: (next: Location) => void;
  open: (note: NoteInfo) => void;
  add: () => void;
  openVault: (mode: 'new' | 'open') => void;
  refresh: () => void;
  refreshing: boolean;
}

function folderId(vault: string, path: string) {
  return JSON.stringify([vault, path]);
}

export const Directory = memo(function Directory({
  current,
  vaults,
  catalogs,
  location,
  reveal,
  setLocation,
  open,
  add,
  openVault,
  goHome,
  openSettings,
  refresh,
  refreshing,
}: DirectoryProps) {
  const [query, setQuery] = useState('');
  const filter = useDeferredValue(query.trim());
  const [expanded, setExpanded] = useState(new Map<string, boolean>());
  const [filtered, setFiltered] = useState(new Map<string, boolean>());
  const rows = useRef<HTMLDivElement>(null);
  const trees = useMemo(
    () =>
      vaults.map((vault) => ({
        vault,
        tree: directoryTree(catalogs[vault.id], vault.name.includes(filter) ? '' : filter),
      })),
    [vaults, catalogs, filter],
  );

  useEffect(() => {
    if (!reveal) return;
    setQuery('');
    setExpanded((old) => {
      const next = new Map(old);
      let path = reveal.path;
      while (path) {
        next.set(folderId(reveal.vaultId, path), true);
        path = parentOf(path);
      }
      next.set(folderId(reveal.vaultId, ''), true);
      return next;
    });
  }, [reveal]);

  useEffect(() => {
    if (!filter && reveal) {
      const frame = requestAnimationFrame(() =>
        rows.current
          ?.querySelector('[aria-current="page"],[data-target="true"]')
          ?.scrollIntoView({ block: 'nearest' }),
      );
      return () => cancelAnimationFrame(frame);
    }
  }, [filter, reveal]);

  function toggle(vaultId: string, path: string, wasOpen: boolean) {
    setLocation({ vaultId, path });
    const update = filter ? setFiltered : setExpanded;
    update((old) => new Map(old).set(folderId(vaultId, path), !wasOpen));
  }

  function list(node: Branch, vaultId: string, depth: number) {
    const indent = Math.min(depth * 13, 94);
    return (
      <>
        {Array.from(node.folders.values()).map((child) => {
          const id = folderId(vaultId, child.path);
          const shown = filter ? (filtered.get(id) ?? true) : (expanded.get(id) ?? false);
          return (
            <div key={id}>
              <button
                className="wb-entry"
                style={{ paddingInlineStart: 8 + indent }}
                title={child.path}
                data-target={location.vaultId === vaultId && location.path === child.path}
                aria-expanded={shown}
                onClick={() => toggle(vaultId, child.path, shown)}
              >
                <Icon name={shown ? 'fold' : 'expand'} size={11} />
                <Icon name="folder" size={13} />
                <span className="wb-truncate">{fileName(child.path)}</span>
                <span className="wb-count">{child.count}</span>
              </button>
              {shown && list(child, vaultId, depth + 1)}
            </div>
          );
        })}
        {node.notes.map((note) => {
          const selected = current && keyOf(note) === keyOf(current);
          return (
            <button
              key={keyOf(note)}
              className="wb-entry"
              title={note.path}
              aria-current={selected ? 'page' : undefined}
              style={{ paddingInlineStart: 26 + indent }}
              onClick={() => open(note)}
            >
              <Icon name={selected ? 'selected' : 'note'} size={13} />
              <span className="wb-truncate">{titleOf(note.path)}</span>
            </button>
          );
        })}
      </>
    );
  }

  const visible = trees.filter(
    ({ vault, tree }) => !filter || vault.name.includes(filter) || tree.count || tree.folders.size,
  );
  return (
    <nav className="wb-directory" aria-label="目录">
      <div className="wb-directory-head">
        <strong>知识库</strong>
        <span className="wb-count">
          {trees.reduce((sum, { vault }) => sum + (catalogs[vault.id]?.notes.length ?? 0), 0)} 篇
        </span>
        {vaults.length > 0 && (
          <>
            <button
              className="wb-icon wb-symbol"
              aria-label="刷新目录"
              title="刷新目录"
              disabled={refreshing}
              onClick={refresh}
            >
              ↻
            </button>
            <button
              className="wb-icon wb-symbol"
              aria-label="新建笔记或文件夹"
              title="新建笔记或文件夹"
              onClick={add}
            >
              ＋
            </button>
          </>
        )}
      </div>
      {vaults.length > 0 && (
        <label className="wb-filter">
          <Icon name="search" />
          <input
            data-initial-focus
            type="search"
            aria-label="筛选目录"
            placeholder="筛选目录"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setFiltered(new Map());
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                setQuery('');
              }
            }}
          />
        </label>
      )}
      <button className="wb-entry wb-home" onClick={() => goHome()}>
        <Icon name="home" size={15} />
        知识库首页
      </button>
      <div className="wb-tree" ref={rows}>
        {filter && !visible.length && <p className="wb-muted">没有匹配的笔记或目录</p>}
        {visible.map(({ vault, tree }) => {
          const shown = (filter ? filtered : expanded).get(folderId(vault.id, '')) ?? true;
          return (
            <section key={vault.id} className="wb-branch">
              <div className="wb-branch-head">
                <button
                  className="wb-entry"
                  title={vault.name}
                  aria-expanded={shown}
                  data-target={location.vaultId === vault.id && !location.path}
                  onClick={() => toggle(vault.id, '', shown)}
                >
                  <Icon name={shown ? 'fold' : 'expand'} size={12} />
                  <VaultMark vaults={vaults} id={vault.id} />
                  <strong className="wb-truncate">{vault.name}</strong>
                  <span className="wb-count">{catalogs[vault.id] ? tree.count : '—'}</span>
                </button>
                <button
                  className="wb-text wb-ask"
                  aria-label={'在' + vault.name + '提问'}
                  onClick={() => goHome(vault.id)}
                >
                  提问
                </button>
              </div>
              {shown && list(tree, vault.id, 1)}
              {shown && (catalogs[vault.id]?.skipped.length ?? 0) > 0 && (
                <details className="wb-skips">
                  <summary>已跳过 {catalogs[vault.id].skipped.length} 项</summary>
                  {catalogs[vault.id].skipped.map((item, i) => (
                    <p key={i}>{item}</p>
                  ))}
                </details>
              )}
            </section>
          );
        })}
      </div>
      {vaults.length > 0 && (
        <div className="wb-vault-actions">
          <button className="wb-text" onClick={() => openVault('open')}>
            打开知识库
          </button>
          <button className="wb-text" onClick={() => openVault('new')}>
            新建知识库
          </button>
        </div>
      )}
      <button className="wb-entry" onClick={() => openSettings()}>
        <Icon name="settings" size={16} />
        设置
      </button>
    </nav>
  );
});

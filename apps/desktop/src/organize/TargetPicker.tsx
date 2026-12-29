import { useState } from 'react';
import { fileName, normalized } from './common';
import { sameTarget } from './memory';
import type { Conclusion, OrganizePanelProps, Target } from './types';
import s from './panel.module.css';

export type Destinations = Pick<OrganizePanelProps, 'vaults' | 'catalogs' | 'openSettings'>;
export function validName(input: string) {
  const name = input.trim().replace(/\.md$/i, '');
  return (
    !!name &&
    name.length <= 120 &&
    !/[. ]$/.test(name) &&
    !/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  );
}
interface Props extends Destinations {
  item: Conclusion;
  index?: number;
  onChoose: (targets: Target[]) => void;
}
// The index identifies the existing destination being changed. It must
// never reach the additional destination picker, which only appends.
export function TargetAdjustments({ index, ...shared }: Props & { index: number }) {
  return (
    <>
      <TargetPicker {...shared} index={index} />
      <details>
        <summary>再写入一篇笔记</summary>
        <TargetPicker {...shared} />
      </details>
    </>
  );
}

export function TargetPicker({ item, index, vaults, catalogs, onChoose, openSettings }: Props) {
  const old = index === undefined ? undefined : item.targets[index];
  const [vaultId, setVault] = useState(old?.vaultId ?? vaults[0]?.id ?? '');
  const [id, setId] = useState(old?.noteId ?? '');
  const [directory, setDirectory] = useState(old?.path.split('/').slice(0, -1).join('/') ?? '');
  const [name, setName] = useState(old?.noteId === null ? fileName(old.path) : '');
  const catalog = catalogs[vaultId];
  const notes = catalog?.notes.filter((n) => n.vaultId === vaultId) ?? [];
  const note = notes.find((n) => n.id === id);
  const path =
    note?.path ?? [directory, name.trim().replace(/\.md$/i, '') + '.md'].filter(Boolean).join('/');
  const target = { vaultId, noteId: note?.id ?? null, path };
  const duplicate = item.targets.some((t, i) => i !== index && sameTarget(t, target));
  const exists = !id && notes.some((n) => normalized(n.path) === normalized(path));
  const valid =
    !!catalog &&
    vaults.some((v) => v.id === vaultId) &&
    (id ? !!note : validName(name) && (!directory || catalog.directories.includes(directory)));
  const others = item.targets.filter((_, i) => i !== index);
  if (!vaults.length)
    return <button onClick={() => openSettings('vaults')}>选择或新建知识库</button>;
  return (
    <div className={s.form}>
      <label>
        知识库
        <select
          aria-label="知识库"
          value={vaultId}
          onChange={(e) => {
            setVault(e.target.value);
            setId('');
            setDirectory('');
          }}
        >
          {vaults.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        写入目标
        <select aria-label="写入目标" value={id} onChange={(e) => setId(e.target.value)}>
          <option value="">新建笔记</option>
          {notes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.path}
            </option>
          ))}
        </select>
      </label>
      {!id && (
        <>
          <label>
            目录
            <select
              aria-label="目录"
              value={directory}
              onChange={(e) => setDirectory(e.target.value)}
            >
              <option value="">根目录</option>
              {catalog?.directories.map((dir) => (
                <option key={dir} value={dir}>
                  {dir}
                </option>
              ))}
            </select>
          </label>
          <label>
            新笔记名称
            <input
              aria-label="新笔记名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="输入名称，自动添加 .md"
            />
          </label>
        </>
      )}
      {exists && <p role="alert">已存在同名笔记，请改为更新或换一个名称。</p>}
      {duplicate && <p role="alert">这条结论已经关联该目标。</p>}
      {!catalog && <p role="alert">请先刷新知识库目录。</p>}
      <div className={s.actions}>
        {old && <button onClick={() => onChoose(others)}>移除目标</button>}
        <button
          disabled={!valid || duplicate || exists}
          onClick={() => onChoose([...others, target])}
        >
          {old ? '更换目标' : '添加目标'}
        </button>
      </div>
    </div>
  );
}

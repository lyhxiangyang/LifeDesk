import { useState } from 'react';
import { createPath } from '../workbench/paths';
import { selectedIds } from './context';
import { Button, Dialog, type View } from './ui';
import s from './chat.module.css';

function suggestedName(draft: string) {
  const first = draft
    .trim()
    .split(/\r?\n/, 1)[0]
    .replace(/^#+\s+/, '');
  const name = Array.from(first.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' '))
    .slice(0, 32)
    .join('')
    .trim();
  return createPath('', name, false) ? name : '';
}

export function LocalNote({ view }: { view: View }) {
  const {
    host,
    session,
    state: { current },
    show,
  } = view;
  const [draft] = useState(current.draft);
  const [name, setName] = useState(() => suggestedName(draft));
  const [vaultId, setVault] = useState(() => {
    const ids = selectedIds(current, host);
    return (
      current.scope.vaultId ??
      (ids.length === 1 ? ids[0] : host.vaults.length === 1 ? host.vaults[0].id : '')
    );
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = current.scope.conversationId;
  const path = createPath('', name, false);
  const available = host.vaults.some((v) => v.id === vaultId);
  const close = () => {
    if (!busy) show(null);
  };
  async function save() {
    if (busy) return;
    setBusy(true);
    const problem = await session.saveLocal(id, draft, vaultId, name);
    setBusy(false);
    if (problem) setError(problem);
    else if (session.id === id) show(null);
  }
  return (
    <Dialog
      active={host.active}
      label="存为本地笔记"
      outer={s.scrim}
      className={s.dialog}
      close={close}
    >
      <strong>存为本地笔记</strong>
      <label className={s.field}>
        知识库
        <select
          data-initial={!available ? '' : undefined}
          className={s.filter}
          disabled={busy}
          value={available ? vaultId : ''}
          onChange={(e) => {
            setVault(e.target.value);
            setError('');
          }}
        >
          <option value="" disabled>
            选择知识库
          </option>
          {host.vaults.map((v) => (
            <option value={v.id} key={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </label>
      <label className={s.field}>
        笔记名称
        <input
          data-initial={available ? '' : undefined}
          className={s.filter}
          disabled={busy}
          value={name}
          placeholder="输入笔记名称"
          onChange={(e) => {
            setName(e.target.value);
            setError('');
          }}
        />
      </label>
      <p className={s.description}>在所选库的根目录新建 .md 文件，只保存以下原文。</p>
      <div className={s.excerpt} tabIndex={0}>
        {draft}
      </div>
      {error || (name && !path) ? (
        <div className={s.alert} role="alert">
          {error || '请输入有效的笔记名称。'}
        </div>
      ) : null}
      <div className={s.actions}>
        <Button disabled={busy} onClick={close}>
          取消
        </Button>
        <Button
          className={s.confirm}
          disabled={busy || !available || !path}
          onClick={() => void save()}
        >
          {busy ? '正在保存…' : '确认新建'}
        </Button>
      </div>
    </Dialog>
  );
}

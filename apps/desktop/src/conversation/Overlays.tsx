import { useState } from 'react';
import { resolveService } from '../assistant';
import { serviceLabel } from '../assistant/labels';
import { deferred } from '../deferred';
import { chatModel, selectedIds } from './context';
import { history } from './presentation';
import { ThreadButton } from './Navigation';
import { LocalNote } from './LocalNote';
import { ModelMenu } from './ModelPicker';
import { running } from './session';
import { titleOf, type Thread } from './types';
import { Button, Dialog, Icon, type Overlay, type View } from './ui';
import s from './chat.module.css';

const OrganizePanel = deferred(
  '整理与记忆',
  async () => (await import('../organize/OrganizePanel')).OrganizePanel,
  (p) => p.onClose(),
);

function ScopePicker({ view }: { view: View }) {
  const {
    host,
    state: { current, settings },
    session,
  } = view;
  const [ids, setIds] = useState(() => selectedIds(current, host));
  const { active: service } = chatModel(settings, current, host);
  const services = settings?.services ?? [];
  return (
    <>
      <p className={s.description}>
        {service
          ? '首答服务为 ' + serviceLabel(service, services, true) + '。'
          : '尚未启用首答服务。'}
        本机先检索，只有获准的片段会随问题发送。调整范围不会切换服务。
      </p>
      <div className={s.actions}>
        <Button onClick={() => setIds(host.vaults.map((v) => v.id))}>全部知识库</Button>
        <Button onClick={() => setIds([])}>不检索笔记</Button>
      </div>
      <div className={s.list}>
        {host.vaults.map((v) => {
          const target = settings && resolveService(settings, v.id);
          return (
            <label key={v.id} className={s.option + ' ' + s.vaultOption}>
              <input
                type="checkbox"
                checked={ids.includes(v.id)}
                onChange={(e) =>
                  setIds(e.target.checked ? [...ids, v.id] : ids.filter((id) => id !== v.id))
                }
              />
              <span>{v.name}</span>
              <small>
                {!target
                  ? '仅本机'
                  : target.id === service?.id && target.recipientId === service.recipientId
                    ? serviceLabel(service, services, true)
                    : '仅本机 · 可向 ' + serviceLabel(target, services, true) + ' 追加'}
              </small>
            </label>
          );
        })}
        {!host.vaults.length && (
          <p className={s.description}>
            {service ? '尚未打开知识库，可以直接提问。' : '尚未打开知识库。'}
          </p>
        )}
      </div>
      <div className={s.actions}>
        <Button
          onClick={() => {
            view.show(null);
            host.openSettings('scope');
          }}
        >
          AI 读取范围
        </Button>
        <Button
          className={s.confirm}
          onClick={() => {
            session.changeScope(current.scope.conversationId, ids);
            view.show(null);
          }}
        >
          应用范围
        </Button>
      </div>
    </>
  );
}

function HistoryList({ view }: { view: View }) {
  const [query, setQuery] = useState('');
  const filter = query.trim().toLocaleLowerCase();
  const matches = history(view).filter(
    (t) =>
      !filter ||
      t.draft.toLocaleLowerCase().includes(filter) ||
      t.turns.some((turn) =>
        [turn.question.text, turn.answer.text].some((text) =>
          text.toLocaleLowerCase().includes(filter),
        ),
      ),
  );
  return (
    <>
      <input
        className={s.filter}
        type="search"
        aria-label="搜索聊天记录"
        value={query}
        placeholder="搜索聊天记录"
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className={s.list}>
        {!matches.length && (
          <p className={s.description}>{filter ? '没有匹配的聊天。' : '还没有聊天记录。'}</p>
        )}
        {matches.map((t) => (
          <div className={s.historyRow} key={t.scope.conversationId}>
            <div>
              <ThreadButton thread={t} view={view} />
              <small>
                {new Date(t.updatedAt).toLocaleString('zh-CN')}
                {'note' in view.host && t.noteVersion !== view.host.note.info.version
                  ? ' · 旧版本'
                  : ''}
              </small>
            </div>
            <Button
              disabled={running(view.state.current) || view.state.loading}
              onClick={() => view.show({ delete: t })}
            >
              删除
            </Button>
          </div>
        ))}
      </div>
    </>
  );
}

function DeletePrompt({ view, thread }: { view: View; thread: Thread }) {
  const [memory, setMemory] = useState(false);
  const { deleting, notice } = view.state;
  return (
    <>
      <p className={s.excerpt}>{titleOf(thread)}</p>
      <p className={s.description}>
        删除本机聊天及其草稿，默认保留本机记忆。已确认的笔记和其他会话中的文字不变。
      </p>
      <label className={s.option}>
        <input
          type="checkbox"
          checked={memory}
          disabled={deleting}
          onChange={(e) => setMemory(e.target.checked)}
        />
        同时删除本机记忆
      </label>
      {memory && <p className={s.description}>其他会话对这份记忆的引用将失效。</p>}
      {notice && <p role="status">{notice}</p>}
      <div className={s.actions}>
        <Button disabled={deleting} onClick={() => view.show('history')}>
          取消
        </Button>
        <Button
          className={s.danger}
          disabled={deleting}
          onClick={async () => {
            if (await view.session.remove(thread.scope.conversationId, memory)) view.show(null);
          }}
        >
          确认删除
        </Button>
      </div>
    </>
  );
}

export function Popover({ view, overlay }: { view: View; overlay: NonNullable<Overlay> }) {
  const {
    host,
    show,
    state: { deleting },
  } = view;
  const close = () => {
    if (!deleting) show(null);
  };
  if (overlay === 'local') return <LocalNote view={view} />;
  if (typeof overlay === 'object' && 'model' in overlay)
    return <ModelMenu view={view} anchor={overlay.model} />;
  if (typeof overlay === 'object' && 'effort' in overlay)
    return <ModelMenu view={view} anchor={overlay.effort} effort />;
  const label =
    overlay === 'scope'
      ? '检索范围'
      : overlay === 'history'
        ? 'note' in host
          ? '本篇聊天记录'
          : '聊天记录'
        : 'delete' in overlay
          ? '删除聊天？'
          : '追加回答';
  return (
    <Dialog
      key={label}
      active={host.active}
      label={label}
      outer={s.scrim}
      className={s.dialog}
      close={
        typeof overlay === 'object' && 'delete' in overlay
          ? () => {
              if (!deleting) show('history');
            }
          : close
      }
    >
      <div className={s.dialogHead}>
        <strong>{label}</strong>
        <Button aria-label="关闭" className={s.close} disabled={deleting} onClick={close}>
          ×
        </Button>
      </div>
      {overlay === 'history' ? (
        <HistoryList view={view} />
      ) : overlay === 'scope' ? (
        <ScopePicker view={view} />
      ) : 'delete' in overlay ? (
        <DeletePrompt view={view} thread={overlay.delete} />
      ) : (
        <>
          <p className={s.description}>
            仅向 {serviceLabel(overlay.append.service, view.state.settings?.services ?? [], true)}{' '}
            发送以下原问题及该服务获准的命中片段。本次不附带历史、草稿或记忆。
          </p>
          <p className={s.excerpt}>{overlay.append.turn.question.text}</p>
          <div className={s.actions}>
            <Button onClick={close}>取消</Button>
            <Button
              className={s.confirm}
              onClick={() => {
                close();
                void view.session.send(view.state.current.scope.conversationId, overlay.append);
              }}
            >
              <Icon name="arrow" />
              确认追加
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}

export function Panel({ view, docked }: { view: View; docked: boolean }) {
  const {
    host,
    session,
    state: { panel },
  } = view;
  if (!panel) return null;
  const id = panel.action.id;
  const library = panel.action.mode === 'library';
  return (
    <Dialog
      active={host.active}
      key={id}
      label={library ? '本机记忆' : '整理核对'}
      outer={docked ? s.dock : s.scrim}
      className={docked || view.compact ? s.fullPanel : s.library}
    >
      <OrganizePanel
        {...panel}
        api={host.api}
        assistant={host.assistant}
        vaults={host.vaults}
        catalogs={host.catalogs}
        openNote={host.openNote}
        openSettings={host.openSettings}
        refresh={host.refresh}
        updated={host.updated}
        onClose={() => session.closePanel(id)}
        onNotice={(notice) => session.onNotice(id, notice)}
        onReference={(memory) => session.reference(id, memory)}
      />
    </Dialog>
  );
}

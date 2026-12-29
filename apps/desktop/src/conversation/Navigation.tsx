import { useLayoutEffect, useRef } from 'react';
import type { Service } from '../assistant';
import { serviceLabel } from '../assistant/labels';
import { selectedIds, serviceFor } from './context';
import { running } from './session';
import { history } from './presentation';
import { fileName, titleOf, type ConversationProps, type Thread } from './types';
import { Button, Icon, type View } from './ui';
import s from './chat.module.css';

function VaultButtons({ view, host }: { view: View; host: ConversationProps }) {
  function open(mode: 'open' | 'new') {
    view.show(null);
    const id = view.session.id;
    void host
      .openVault(mode)
      .catch(() => view.session.notify(id, '未能打开知识库，请检查目录权限后重试。'));
  }
  return (
    <div className={s.vaultActions}>
      <Button onClick={() => open('open')}>
        <Icon name="folder" />
        打开知识库
      </Button>
      <Button onClick={() => open('new')}>
        <Icon name="add" />
        新建知识库
      </Button>
    </div>
  );
}

export function ThreadButton({ thread, view }: { thread: Thread; view: View }) {
  return (
    <Button
      className={s.thread}
      onClick={() => view.choose(thread)}
      aria-current={
        view.state.current.scope.conversationId === thread.scope.conversationId ? 'true' : undefined
      }
    >
      <Icon name="chat" />
      <span className={s.ellipsis}>{titleOf(thread)}</span>
      {thread.draft && <span className={s.count}>草稿</span>}
    </Button>
  );
}

export function Sidebar({ view }: { view: View }) {
  const { host, home, summary, show } = view;
  if ('note' in host) return null;
  function go(action: () => void) {
    show(null);
    action();
  }
  const chats = history(view);
  const vaults = (
    <section className={s.group}>
      <Button className={s.groupTitle} onClick={() => go(() => host.onBrowse())}>
        全部库
      </Button>
      {host.vaults.length ? (
        host.vaults.map((v) => (
          <Button key={v.id} className={s.thread} onClick={() => go(() => host.onBrowse(v.id))}>
            <Icon name="folder" />
            <span className={s.ellipsis}>{v.name}</span>
            {host.catalogs[v.id] && (
              <span className={s.count}>{host.catalogs[v.id].notes.length} 篇</span>
            )}
          </Button>
        ))
      ) : (
        <VaultButtons host={host} view={view} />
      )}
    </section>
  );
  const recent = (
    <section className={s.group}>
      <Button className={s.groupTitle} aria-label="聊天记录" onClick={() => show('history')}>
        最近对话 <span className={s.count}>全部记录</span>
      </Button>
      {chats.slice(0, 4).map((t) => (
        <ThreadButton key={t.scope.conversationId} thread={t} view={view} />
      ))}
      {!chats.length && (
        <div className={s.emptyList}>{view.state.loading ? '正在读取…' : '还没有对话'}</div>
      )}
      <Button
        className={s.memoryButton}
        disabled={running(view.state.current)}
        onClick={view.library}
      >
        <Icon name="memory" />
        本机记忆
        {!!summary?.pending && <span className={s.pending}>本次 {summary.pending} 条未写入</span>}
        <Icon name="right" />
      </Button>
    </section>
  );
  return (
    <nav className={s.nav} aria-label="知识库导航">
      <div className={s.brand}>
        <Button onClick={() => go(() => host.onBrowse())}>
          <Icon name="brand" />
          知行空间
        </Button>
        <Button aria-label="收起侧栏" onClick={view.toggleSidebar}>
          <Icon name="collapse" />
        </Button>
      </div>
      <Button className={s.navCurrent} title="回到工作区" onClick={() => go(() => host.onBrowse())}>
        <Icon name="vault" />
        知识库
      </Button>
      <Button className={s.navRoute} onClick={() => go(host.goSchedule)}>
        <Icon name="calendar" />
        日程
      </Button>
      {(!home || !view.sidebar) && (
        <Button className={s.newButton} onClick={view.start}>
          <Icon name="add" />
          新对话 · 记新知识
        </Button>
      )}
      <div className={s.rule} />
      <div className={s.navScroll}>
        {home ? vaults : recent}
        {home ? recent : vaults}
        {view.compact && host.recentNotes.length > 0 && (
          <div className={s.group}>
            <div className={s.emptyList}>最近笔记</div>
            {host.recentNotes.slice(0, 3).map((n) => (
              <Button
                className={s.thread}
                key={n.vaultId + '/' + n.id}
                onClick={() => go(() => host.openNote(n))}
              >
                <Icon name="file" />
                <span className={s.ellipsis}>{fileName(n.path)}</span>
              </Button>
            ))}
          </div>
        )}
        {view.compact && host.scheduleSummary}
      </div>
      <Button className={s.navRoute} onClick={() => go(host.globalSearch)}>
        <Icon name="search" />
        查找笔记
      </Button>
      <Button className={s.navRoute} onClick={() => go(() => host.openSettings())}>
        <Icon name="settings" />
        设置
      </Button>
    </nav>
  );
}

export function Header({
  view,
  onVisibleService,
}: {
  view: View;
  onVisibleService?: (service: Service | null) => void;
}) {
  const {
    host,
    state: { current, settings },
    compact,
    home,
  } = view;
  const service = serviceFor(settings, current, host);
  const services = settings?.services ?? [];
  const label = service && serviceLabel(service, services);
  const labelRef = useRef<HTMLSpanElement>(null);
  const single = 'note' in host;
  useLayoutEffect(() => {
    if (!onVisibleService) return;
    const el = labelRef.current;
    if (!el || !host.active || compact || single || !service || label === service.name) {
      onVisibleService(null);
      return;
    }
    // A wide window can still truncate the distinguishing part beside a docked panel.
    const measure = () => {
      const visible =
        el.clientWidth > 0 &&
        el.scrollWidth <= el.clientWidth &&
        getComputedStyle(el).visibility === 'visible';
      onVisibleService(visible ? service : null);
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [onVisibleService, host.active, compact, single, home, service, label]);
  const ids = selectedIds(current, host);
  const serviceEntry = service && (
    <Button
      className={s.service}
      title={serviceLabel(service, services, true)}
      onClick={() => host.openSettings('services')}
    >
      <span ref={labelRef} className={s.ellipsis}>
        {label}
      </span>
      <Icon name="down" />
    </Button>
  );
  const newButton = (
    <Button className={s.newTop} onClick={view.start}>
      <Icon name="plus" />
      新对话
    </Button>
  );
  if ('note' in host)
    return (
      <div className={s.noteHead}>
        <div className={s.row}>
          <strong>与本篇对话</strong>
          <Button onClick={() => view.show('history')}>历史</Button>
          <Button onClick={view.start}>新对话</Button>
          <Button aria-label="关闭本篇对话" className={s.close} onClick={host.close}>
            ×
          </Button>
        </div>
        <div className={s.row}>
          <Icon name="source" />
          <span className={s.ellipsis}>{host.note.info.path.split('/').at(-1)}</span>
          {serviceEntry}
        </div>
        只使用这篇笔记和本次对话，不检索其他笔记。
      </div>
    );

  if (compact)
    return (
      <header className={s.compactHead}>
        <Button onClick={view.toggleSidebar} aria-label="展开导航">
          <Icon name="collapse" />
          知行空间
        </Button>
        {!home && <Button onClick={view.start}>新对话</Button>}
        <Button disabled={running(current)} onClick={view.library}>
          本机记忆
        </Button>
      </header>
    );

  return (
    <header className={home ? s.top : s.tabs}>
      {!view.sidebar && (
        <Button aria-label="展开导航" onClick={view.toggleSidebar}>
          <Icon name="collapse" />
        </Button>
      )}
      {home ? (
        <Button onClick={() => host.onBrowse(current.scope.vaultId ?? undefined)}>
          <span className={s.ellipsis}>
            {host.vaults.find((v) => v.id === current.scope.vaultId)?.name ?? '知识库'}
          </span>
        </Button>
      ) : (
        <div className={s.tabScroll} role="group" aria-label="检索范围">
          <Button
            aria-pressed={ids.length === host.vaults.length}
            disabled={running(current)}
            onClick={() =>
              view.session.changeScope(
                current.scope.conversationId,
                host.vaults.map((v) => v.id),
              )
            }
          >
            全部库
          </Button>
          {host.vaults.map((v) => (
            <Button
              key={v.id}
              disabled={running(current)}
              aria-pressed={ids.length !== host.vaults.length && ids.includes(v.id)}
              onClick={() => view.session.changeScope(current.scope.conversationId, [v.id])}
            >
              <span className={s.ellipsis}>{v.name}</span>
              {host.catalogs[v.id] && <small>{host.catalogs[v.id].notes.length}</small>}
            </Button>
          ))}
        </div>
      )}
      {serviceEntry}
      {home && newButton}
    </header>
  );
}

export function Overview({ view }: { view: View }) {
  const { host, home } = view;
  if ('note' in host || view.compact || !host.vaults.length) return null;
  const notes = host.recentNotes.slice(0, 2);
  const showNotes =
    notes.length > 0 || (home && !!serviceFor(view.state.settings, view.state.current, host));
  if (!showNotes && (home || (!host.scheduleSummary && !host.compactScheduleSummary))) return null;
  return (
    <div className={home ? s.overview : s.strip}>
      {showNotes && (
        <div className={s.notes}>
          <Button className={s.heading} onClick={() => host.onBrowse()}>
            最近笔记
          </Button>
          {notes.map((n) => (
            <Button
              key={n.vaultId + '/' + n.id}
              className={s.recentNote}
              title={n.path}
              onClick={() => host.openNote(n)}
            >
              <Icon name="file" />
              <span className={s.ellipsis}>{fileName(n.path)}</span>
              <span className={s.count}>{host.vaults.find((v) => v.id === n.vaultId)?.name}</span>
            </Button>
          ))}
          {!notes.length && (
            <Button className={s.emptyAction} onClick={() => host.onBrowse()}>
              去工作区写笔记 <Icon name="right" />
            </Button>
          )}
        </div>
      )}
      <div className={s.schedule} data-chat-density={home ? 'home' : 'compact'}>
        {(!home ? host.compactScheduleSummary : undefined) ?? host.scheduleSummary ?? (
          <Button className={s.heading} onClick={host.goSchedule}>
            日程 <span className={s.emptyAction}>添加日程</span>
            <Icon name="add" />
          </Button>
        )}
      </div>
    </div>
  );
}

export function Continue({ view }: { view: View }) {
  const threads = view.state.others.filter((t) => t.turns.length > 0).slice(0, 2);
  return threads.length ? (
    <div className={s.resume}>
      {!view.compact && '继续上次对话'}
      {threads.map((t) => (
        <Button key={t.scope.conversationId} onClick={() => view.choose(t)}>
          <Icon name="recent" />
          <span className={s.ellipsis}>{titleOf(t)}</span>
          {view.compact && <Icon name="right" />}
        </Button>
      ))}
    </div>
  ) : null;
}

export function Welcome({ view }: { view: View }) {
  const {
    host,
    state: { current, settings },
  } = view;
  if ('note' in host)
    return (
      <div className={s.welcome}>
        <h2>想了解这篇笔记的哪一部分？</h2>
        <p>只检索本篇已保存的内容。</p>
      </div>
    );
  const empty = !host.vaults.length;
  const configured = serviceFor(settings, current, host);
  const hasHistory = view.state.others.some((t) => t.turns.length > 0);
  return (
    <div className={s.welcome}>
      <h2>{configured ? '想聊点什么？' : '今天想记录什么？'}</h2>
      <p>
        {empty
          ? '打开或新建知识库，开始在本机写作。'
          : configured
            ? hasHistory
              ? '提问、记录，或从上次的对话继续。'
              : '向知识库提问，或记一条新知识。'
            : '在下方输入内容，存为本地笔记。'}
      </p>
      {empty ? (
        <VaultButtons host={host} view={view} />
      ) : (
        !configured && (
          <Button className={s.emptyAction} onClick={host.globalSearch}>
            <Icon name="search" />
            查找笔记
          </Button>
        )
      )}
      <Continue view={view} />
    </div>
  );
}

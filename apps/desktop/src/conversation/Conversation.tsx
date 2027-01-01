import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { SidePane, useNavigationLock } from '../shell/Navigation';
import type { Service } from '../assistant';
import { conversationSummary } from './presentation';
import { ChatSession } from './session';
import { serviceFor } from './context';
import { Continue, Header, Overview, Sidebar } from './Navigation';
import { Composer } from './Composer';
import { Panel, Popover } from './Overlays';
import { Transcript } from './Transcript';
import { Button, Dialog, type Overlay, type View } from './ui';
import type { ConversationProps, Host, NoteConversationProps } from './types';
import s from './chat.module.css';

const pickerTrigger = '[data-model-trigger], [data-effort-trigger]';

export function Feedback({ view }: { view: View }) {
  const {
    state: { loadFailed, notice, invalid, current, panel, followUp },
    host,
    session,
  } = view;
  const note =
    followUp &&
    followUp !== 'memory' &&
    host.catalogs[followUp.vaultId]?.notes.find(
      (n) => n.id === followUp.id && n.vaultId === followUp.vaultId,
    );
  const failed = useSyncExternalStore(
    session.journal.subscribe,
    session.journal.hasErrors,
    () => false,
  );
  const [hidden, setHidden] = useState(false);
  return (
    <>
      {failed && (
        <div className={s.alert} role="alert">
          暂未保存到本机，请保留窗口并重试。
          <Button onClick={() => void session.journal.retry()}>重新保存</Button>
        </div>
      )}
      {loadFailed && (
        <div role="alert" className={s.alert}>
          无法读取聊天记录。
          <Button onClick={() => void session.load()}>重试</Button>
        </div>
      )}
      {invalid && !hidden && (
        <div role="status" className={s.info}>
          部分本机记录无法读取，已保留原数据。
          <Button onClick={() => setHidden(true)}>知道了</Button>
        </div>
      )}
      {notice && !panel && (
        <div className={s.info} role="status">
          <span>{notice}</span>
          {note ? (
            <Button onClick={() => host.openNote(note)}>打开笔记</Button>
          ) : (
            followUp === 'memory' &&
            !('note' in host) && <Button onClick={view.library}>查看记忆</Button>
          )}
          <Button
            aria-label="关闭提示"
            onClick={() => session.notify(current.scope.conversationId, '')}
          >
            ×
          </Button>
        </div>
      )}
    </>
  );
}

function Frame({ host }: { host: Host }) {
  const [session] = useState(() => new ChatSession(host));
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const { current, panel, memoryRevision } = state;
  const id = current.scope.conversationId;
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [memory, setMemory] = useState<{
    id: string;
    revision: number;
    summary: View['summary'];
  } | null>(null);
  const summary = memory?.id === id && memory.revision === memoryRevision ? memory.summary : null;
  const [visibleService, setVisibleService] = useState<Service | null>(null);
  const [width, setWidth] = useState(1200);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const single = 'note' in host;
  const compact = single || width < 840;
  const docked = !compact && !!panel && panel.action.mode !== 'library';
  const home = !single && !current.turns.length;
  const centered =
    home &&
    !compact &&
    !!host.vaults.length &&
    !state.settingsFailed &&
    (!state.settings || !!serviceFor(state.settings, current, host));
  const modal = !!overlay || !!panel || state.preparing;
  const pickerOpen =
    !!overlay && typeof overlay === 'object' && ('model' in overlay || 'effort' in overlay);
  const wasModal = useRef(false);
  useNavigationLock(host.active && (modal || state.deleting));

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth) setWidth(el.clientWidth);
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  useLayoutEffect(() => session.setHost(host), [session, host, state.deleting]);
  useLayoutEffect(() => {
    void session.load();
    void session.refreshSettings();
    return () => session.dispose();
  }, [session]);
  useEffect(() => {
    if (!host.active) return;
    const check = () => void session.refreshSettings();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [host.active, session]);
  useEffect(() => {
    let ignore = false;
    if (host.active)
      void conversationSummary(host.api, id)
        .then((next) => {
          if (!ignore) setMemory({ id, revision: memoryRevision, summary: next });
        })
        .catch(() => {
          if (!ignore) setMemory(null);
        });
    return () => {
      ignore = true;
    };
  }, [host.active, host.api, id, memoryRevision]);

  function focusInput() {
    root.current?.querySelector('textarea')?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (modal) {
      wasModal.current = true;
      return;
    }
    if (!host.active) return;
    const picker = trigger.current?.hasAttribute('data-model-trigger')
      ? '[data-model-trigger]'
      : trigger.current?.hasAttribute('data-effort-trigger')
        ? '[data-effort-trigger]'
        : null;
    const target = picker ? root.current?.querySelector<HTMLElement>(picker) : trigger.current;
    if (wasModal.current && target?.isConnected && !target.matches(':disabled')) {
      target.focus({ preventScroll: true });
    } else focusInput();
    wasModal.current = false;
  }, [id, host.active, modal, centered]);
  useLayoutEffect(() => {
    setOverlay(null);
  }, [id, host.active]);
  const view: View = {
    host,
    session,
    state,
    summary,
    compact,
    stacked: width < 560,
    modelOpen: !!overlay && typeof overlay === 'object' && 'model' in overlay,
    effortOpen: !!overlay && typeof overlay === 'object' && 'effort' in overlay,
    home,
    show: setOverlay,
    start: () => {
      setOverlay(null);
      session.start();
    },
    choose: (thread) => {
      setOverlay(null);
      session.select(thread.scope.conversationId);
    },
    library: () => {
      setOverlay(null);
      void session.openPanel(id, 'library');
    },
  };
  return (
    <div
      ref={root}
      className={s.root}
      data-compact={compact}
      data-tiny={width <= 460}
      data-single={single}
      data-middle={width < 1280}
      data-dock={docked}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && host.active && !modal && single) {
          e.preventDefault();
          e.stopPropagation();
          host.close();
        }
      }}
    >
      <div
        className={s.frame}
        data-picker-open={pickerOpen}
        inert={!host.active || (modal && !pickerOpen) || state.deleting}
        onFocusCapture={(e) => {
          if (!modal || (pickerOpen && e.target.matches(pickerTrigger))) trigger.current = e.target;
        }}
        onClickCapture={(e) => {
          // WebKit does not always focus buttons on pointer clicks.
          if ((!modal || pickerOpen) && e.target instanceof Element) {
            const button = e.target.closest('button');
            if (pickerOpen && !button?.matches(pickerTrigger)) {
              e.preventDefault();
              e.stopPropagation();
              return;
            }
            if (button) trigger.current = button;
          }
        }}
      >
        {!single && (
          <SidePane page="chat">
            <Sidebar view={view} />
          </SidePane>
        )}
        <section className={s.main} aria-label={single ? '与本篇对话' : '知识库对话'}>
          <Header view={view} onVisibleService={setVisibleService} />
          <div className={s.body} key={id}>
            {centered ? (
              <div className={s.home}>
                <div className={s.center}>
                  <h1>记一条新知识，或直接提问</h1>
                  <Feedback view={view} />
                  <Composer view={view} centered visibleService={visibleService} />
                  <div className={s.helper}>
                    发送仅进入对话历史，点「<strong>整理</strong>」确认后才修改笔记
                  </div>
                  <Continue view={view} />
                  <Overview view={view} />
                </div>
              </div>
            ) : (
              <div className={s.column} data-empty={home}>
                <Transcript view={view} />
                <div className={s.footer}>
                  <Feedback view={view} />
                  <Composer view={view} centered={false} visibleService={visibleService} />
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
      {overlay && <Popover view={view} overlay={overlay} />}
      {state.preparing && !panel && (
        <Dialog
          active={host.active}
          label="正在核对资料"
          outer={s.scrim}
          className={s.dialog}
          close={() => session.closePanel()}
        >
          正在核对资料…
          <Button onClick={() => session.closePanel()}>取消</Button>
        </Dialog>
      )}
      <Panel view={view} docked={docked} />
    </div>
  );
}

export function Conversation(props: ConversationProps) {
  return <Frame host={props} />;
}
export function NoteConversation(props: NoteConversationProps) {
  const { vaultId, id, version } = props.note.info;
  return <Frame key={JSON.stringify([vaultId, id, version])} host={props} />;
}

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../conversation/ui';
import { composing, shortcut } from './ui';
import s from '../App.module.css';

export type Route = 'chat' | 'notes' | 'schedule';

interface Frame {
  route: Route;
  visible: Route;
  busy: boolean;
  blocked: boolean;
  newChat(): void;
}

interface NavigationProps extends Frame {
  knowledge(): void;
  goSchedule(): void;
  globalSearch(): void;
  openSettings(): void;
  children: ReactNode;
}

interface Layout extends Frame {
  slots: Record<Route, HTMLDivElement | null>;
  compact: boolean;
  drawer: boolean;
  open(): void;
  close(): void;
  lock(value: boolean): void;
}

const LayoutContext = createContext<Layout | null>(null);
export function useNavigation() {
  return useContext(LayoutContext);
}

// Conversation panels have their own focus boundary, outside the shell's
// dialogs. The shared controls must respect it too.
export function useNavigationLock(locked: boolean) {
  const lock = useNavigation()?.lock;
  useLayoutEffect(() => {
    if (!lock || !locked) return;
    lock(true);
    return () => lock(false);
  }, [lock, locked]);
}

export function RoutePane({
  page,
  children,
  slot,
}: {
  page: Route;
  children?: ReactNode;
  slot?: Ref<HTMLDivElement>;
}) {
  const { visible, busy, blocked } = useNavigation()!;
  const shown = visible === page;
  return (
    <div
      ref={slot}
      className={slot ? s.sidePane : s.route}
      data-route={slot ? undefined : page}
      data-visible={shown}
      inert={!shown || busy || blocked}
    >
      {children}
    </div>
  );
}

// Keep each portal target through window resizes and drawer toggles.
// Directory filters and each route's scroll container stay mounted.
export function SidePane({
  page,
  children,
  add,
  disabled,
}: {
  page: Route;
  children: ReactNode;
  add?: () => void;
  disabled?: boolean;
}) {
  const frame = useNavigation();
  if (!frame) return children;
  const slot = frame.slots[page];
  if (!slot) return null;
  return createPortal(
    <>
      <button
        type="button"
        className={s.create}
        disabled={disabled}
        onClick={() => {
          frame.close();
          (add ?? frame.newChat)();
        }}
      >
        <Icon name="add" />
        {add ? '添加日程' : '新对话 · 记新知识'}
      </button>
      <div className={s.secondary}>{children}</div>
    </>,
    slot,
  );
}

const compactWidth = '(max-width: 1199px)';

export function Navigation({
  route,
  visible,
  busy,
  blocked,
  knowledge,
  goSchedule,
  newChat,
  globalSearch,
  openSettings,
  children,
}: NavigationProps) {
  const [chat, setChat] = useState<HTMLDivElement | null>(null);
  const [notes, setNotes] = useState<HTMLDivElement | null>(null);
  const [agenda, setAgenda] = useState<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(compactWidth).matches ?? false);
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [locked, lock] = useState(false);
  const compact = narrow || collapsed;
  const drawer = compact && expanded;
  const small = compact && !drawer;
  const toggle = useRef<HTMLButtonElement>(null);
  const primary = useRef<HTMLElement>(null);
  const schedule = route === 'schedule';

  const close = useCallback(() => setExpanded(false), []);
  const open = useCallback(() => {
    if (compact) setExpanded(true);
  }, [compact]);
  const dismiss = useCallback(() => {
    close();
    toggle.current?.focus({ preventScroll: true });
  }, [close]);

  useLayoutEffect(() => {
    const media = window.matchMedia(compactWidth);
    const update = () => {
      setNarrow(media.matches);
      close();
    };
    media.addEventListener('change', update);
    return () => media.removeEventListener?.('change', update);
  }, [close]);
  useLayoutEffect(() => {
    if (blocked || locked) close();
  }, [blocked, locked, close]);
  useLayoutEffect(close, [route, close]);
  useLayoutEffect(() => {
    // WebKit can retain focus on an inert textarea until the next frame.
    // Move it only if the incoming page has not already chosen a focus target.
    if (!blocked && !locked && !drawer && document.activeElement?.closest('[inert],[hidden]')) {
      primary.current
        ?.querySelector<HTMLButtonElement>('[aria-current="page"]')
        ?.focus({ preventScroll: true });
    }
  }, [route, visible, busy, blocked, locked, drawer, small]);
  useLayoutEffect(() => {
    if (!drawer) return;
    // WebKit does not focus a clicked button. When browsing from chat the
    // original trigger can also disappear before the directory is mounted.
    toggle.current?.focus({ preventScroll: true });
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || composing(event)) return;
      event.preventDefault();
      dismiss();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [drawer, dismiss]);

  function run(action: () => void) {
    close();
    action();
  }

  return (
    <LayoutContext.Provider
      value={{
        route,
        visible,
        blocked,
        busy,
        newChat,
        slots: { chat, notes, schedule: agenda },
        compact,
        drawer,
        open,
        close,
        lock,
      }}
    >
      <div className={s.frame} data-compact={compact}>
        {drawer && <div className={s.shade} onClick={dismiss} />}
        <aside
          className={s.rail}
          data-small={small}
          data-drawer={drawer}
          inert={locked}
          role={drawer ? 'dialog' : undefined}
          aria-label={drawer ? '导航' : undefined}
          aria-modal={drawer || undefined}
        >
          <div className={s.brandRow}>
            <button type="button" hidden={small} onClick={() => run(knowledge)}>
              <Icon name="brand" />
              知行空间
            </button>
            <button
              type="button"
              ref={toggle}
              aria-expanded={!small}
              aria-label={small ? '展开导航' : '收起侧栏'}
              title={small ? '展开导航' : '收起侧栏'}
              onClick={() => {
                if (small && !narrow) setCollapsed(false);
                else if (small) open();
                else if (drawer) dismiss();
                else setCollapsed(true);
              }}
            >
              <Icon name="collapse" />
            </button>
          </div>
          <nav
            ref={primary}
            className={s.primaryNav}
            aria-label="主导航"
            onKeyDown={(event) => {
              if (event.metaKey || event.ctrlKey || event.altKey || composing(event.nativeEvent))
                return;
              if (!['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(event.key)) return;
              event.preventDefault();
              const buttons = event.currentTarget.querySelectorAll('button');
              buttons[event.target === buttons[0] ? 1 : 0]?.focus();
            }}
          >
            <button
              type="button"
              aria-current={!schedule ? 'page' : undefined}
              title={
                schedule || busy ? '返回知识库' : route === 'chat' ? '回到工作区' : '知识库首页'
              }
              onClick={() => run(knowledge)}
            >
              <Icon name="vault" />
              知识库
            </button>
            <button
              type="button"
              aria-current={schedule ? 'page' : undefined}
              onClick={() => run(goSchedule)}
            >
              <Icon name="calendar" />
              日程
            </button>
          </nav>
          <div className={s.sideBody} hidden={small} inert={small}>
            <div className={s.slot}>
              <RoutePane page="chat" slot={setChat} />
              <RoutePane page="notes" slot={setNotes} />
              <RoutePane page="schedule" slot={setAgenda} />
            </div>
            <div className={s.separator} role="separator" />
            <div className={s.utilities}>
              <button
                type="button"
                title={'搜索所有知识库 ' + shortcut('K')}
                onClick={() => run(globalSearch)}
              >
                <Icon name="search" />
                查找笔记
              </button>
              <button
                type="button"
                title={'设置 ' + shortcut(',')}
                onClick={() => run(openSettings)}
              >
                <Icon name="settings" />
                设置
              </button>
            </div>
          </div>
        </aside>
        <div className={s.contentFrame} inert={drawer}>
          {children}
        </div>
      </div>
    </LayoutContext.Provider>
  );
}

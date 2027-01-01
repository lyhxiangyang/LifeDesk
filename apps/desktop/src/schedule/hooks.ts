import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from 'react';
import type { DesktopApi } from '../bridge';
import { localDay, upcoming } from './calendar';
import { indexSchedule, type Plan } from './model';
import { scheduleStore } from './store';

function clock() {
  const date = new Date();
  return {
    today: localDay(date),
    offset: date.getTimezoneOffset(),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function isPlainClick(event: MouseEvent) {
  // Keyboard and assistive activation can carry modifier keys too.
  return (
    event.button === 0 &&
    (event.detail === 0 || !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey))
  );
}

// Match this Mac's double-click interval. The second press cancels editing even
// if the user holds the button down across the deadline.
const editDelay = 500;

function useTitleClick(active: boolean) {
  const first = useRef<{ target: HTMLButtonElement; detail: number; timer?: number } | null>(null);
  const touch = useRef(false);
  function cancel() {
    window.clearTimeout(first.current?.timer);
    first.current = null;
  }
  useLayoutEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    function interrupt(event: Event) {
      if (event.type === 'pointerdown' || event.type === 'mousedown') {
        const press = event as PointerEvent;
        if (event.type === 'pointerdown') touch.current = press.pointerType === 'touch';
        if (press.button !== 0 || press.ctrlKey || press.metaKey || press.altKey || press.shiftKey)
          return cancel();
      }
      const pending = first.current;
      if (!pending) return;
      if (!(event.target instanceof Node) || !pending.target.contains(event.target)) cancel();
      else window.clearTimeout(pending.timer);
    }
    for (const name of ['pointerdown', 'mousedown', 'click', 'focusin']) {
      document.addEventListener(name, interrupt, options);
    }
    for (const name of [
      'keydown',
      'change',
      'pointercancel',
      'contextmenu',
      'visibilitychange',
      'scroll',
    ]) {
      document.addEventListener(name, cancel, options);
    }
    // WebKit blurs the focused button on the second press. Only a window
    // deactivation, not that element blur, should interrupt a pair.
    window.addEventListener('blur', cancel, { signal: controller.signal });
    return () => {
      controller.abort();
      cancel();
    };
  }, [active]);

  function titleClick(event: MouseEvent<HTMLButtonElement>, toggle: () => void, edit?: () => void) {
    const { currentTarget: target, detail } = event;
    const previous = first.current;
    cancel();
    const tapped = touch.current || (event.nativeEvent as PointerEvent).pointerType === 'touch';
    touch.current = false;
    if (!active || !isPlainClick(event) || target.closest('[hidden],[inert]')) return;
    if (!detail) return (edit ?? toggle)();
    if (tapped) return edit?.();
    target.focus({ preventScroll: true });
    // click is the sole source of truth. WebKit can continue counting 3, 4
    // without another dblclick. Never pair clicks across buttons.
    if (detail % 2 === 0) {
      if (previous?.target === target && previous.detail === detail - 1) toggle();
      return;
    }
    first.current = { target, detail };
    if (detail === 1 && edit) {
      first.current.timer = window.setTimeout(() => {
        first.current = null;
        if (target.isConnected && !document.hidden && !target.closest('[hidden],[inert]')) edit();
      }, editDelay);
    }
  }
  return { titleClick, cancelTitleClick: cancel };
}

export function useSchedule(api: DesktopApi, active: boolean) {
  const store = scheduleStore(api);
  const snapshot = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [time, setTime] = useState(clock);
  useEffect(() => {
    if (!active) return;
    const sync = () => {
      const now = clock();
      setTime((prev) =>
        now.today !== prev.today || now.offset !== prev.offset || now.zone !== prev.zone
          ? now
          : prev,
      );
    };
    function wake() {
      if (!document.hidden) {
        sync();
        void store.refresh();
      }
    }
    void store.refresh();
    let timer: number;
    function tick() {
      sync();
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(
        tick,
        Math.max(1, Math.min(30000, midnight.getTime() - Date.now())),
      );
    }
    tick();
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [store, active]);
  const index = useMemo(() => snapshot.data && indexSchedule(snapshot.data), [snapshot.data]);
  const clicks = useTitleClick(active);
  return { store, index, ...snapshot, today: time.today, active, ...clicks };
}

export type Agenda = ReturnType<typeof useSchedule>;

// Keep only the sorting key under the pointer. Always render live plans, even
// when completion would normally change the group or displace a preview item.
export function useRecent(agenda: Agenda, plans: Plan[]) {
  const [held, setHeld] = useState<Pick<Plan, 'id' | 'completedAt'> | null>(null);
  const action = agenda.undo?.action;
  const current = agenda.toggling ?? (action?.type === 'complete' ? action.id : null);
  const pinned = agenda.active && held?.id === current ? held : null;
  useLayoutEffect(() => {
    if (!pinned) setHeld(null);
  }, [pinned]);
  const sorted = upcoming(
    pinned
      ? plans.map((p) => (p.id === pinned.id ? { ...p, completedAt: pinned.completedAt } : p))
      : plans,
    agenda.today,
  );
  const live = (plan: Plan) => agenda.index!.plans.get(plan.id)!;
  function pin(plan: Plan | null) {
    setHeld((previous) =>
      !plan
        ? null
        : previous?.id === plan.id
          ? previous
          : { id: plan.id, completedAt: plan.completedAt },
    );
  }
  const groups = sorted.map((group) => ({ ...group, plans: group.plans.map(live) }));
  const ordered = sorted.flatMap((group) => group.plans);
  return {
    groups,
    pin,
    ordered: [
      ...ordered.filter((p) => !p.completedAt),
      ...ordered.filter((p) => p.completedAt),
    ].map(live),
  };
}

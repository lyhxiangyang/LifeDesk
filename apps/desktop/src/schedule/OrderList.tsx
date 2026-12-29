import { animate, useReducedMotion } from 'motion/react';
import { useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import {
  displacement,
  gripHint,
  locate,
  offsetForSibling,
  settle,
  sortKey,
  type Slot,
} from './movement';
import type { Plan } from './model';
import styles from './schedule.module.css';

interface Drag {
  rows: HTMLElement[];
  slots: Slot[];
  from: number;
  to: number;
  handle: HTMLButtonElement;
  scroll: HTMLElement;
  startScroll: number;
  startY: number;
  lastY: number;
  offset: number;
  pointer: number | null;
  dropping: boolean;
  frame: number;
  cleanup: () => void;
}

interface Props {
  items: Plan[];
  active: boolean;
  disabled: boolean;
  move: (id: string, to: number) => Promise<boolean>;
  children: (item: Plan, handle: ReactNode) => ReactNode;
}

function translate(row: HTMLElement, distance: number) {
  row.style.transform = distance ? 'translateY(' + distance + 'px)' : '';
}

function preview(drag: Drag, to: number, y: number) {
  const { rows, slots, from } = drag;
  drag.offset = y;
  translate(rows[from], y);
  if (to === drag.to) return;
  drag.to = to;
  rows.forEach((row, i) => {
    if (i !== from) translate(row, offsetForSibling(i, from, to, slots[from].height));
  });
}

export function OrderList({ items, active, disabled, move, children }: Props) {
  const reduced = !!useReducedMotion();
  const hintId = useId();
  const session = useRef<Drag | null>(null);
  const spring = useRef<ReturnType<typeof animate> | null>(null);
  const [live, setLive] = useState('');

  function announce(drag: Drag, prefix: string) {
    setLive(
      prefix +
        items[drag.from].title +
        '，第 ' +
        (drag.to + 1) +
        ' 项，共 ' +
        items.length +
        ' 项。',
    );
  }

  function reset(drag: Drag, saved: boolean) {
    if (session.current !== drag) return;
    session.current = null;
    drag.cleanup();
    const { rows, from, to, handle } = drag;
    const lifted = rows[from];
    const distance = drag.offset - (saved ? displacement(drag.slots, from, to) : 0);
    rows.forEach((row) => {
      delete row.dataset.slide;
      delete row.dataset.lift;
      translate(row, 0);
    });
    handle.setAttribute('aria-pressed', 'false');
    const transition = settle(
      reduced || window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );
    if (transition.duration !== 0 && distance && lifted.isConnected) {
      translate(lifted, distance);
      spring.current = animate(distance, 0, {
        ...transition,
        onUpdate: (value: number) => translate(lifted, value),
      });
    }
    if (handle.isConnected && !handle.closest('[inert],[hidden]')) {
      if (document.activeElement === document.body) handle.focus({ preventScroll: true });
      if (drag.pointer === null) handle.scrollIntoView({ block: 'nearest' });
    }
    setLive(saved ? '已调整顺序。' : '已取消排序。');
  }

  function cancel() {
    const drag = session.current;
    if (drag && !drag.dropping) reset(drag, false);
  }

  useLayoutEffect(() => {
    const drag = session.current;
    if (drag) reset(drag, drag.dropping && items[drag.to]?.id === drag.handle.dataset.plan);
  }, [items, active]);

  useLayoutEffect(
    () => () => {
      session.current?.cleanup();
      spring.current?.stop();
    },
    [],
  );

  function grab(handle: HTMLButtonElement, from: number, event?: PointerEvent<HTMLButtonElement>) {
    if (!active || disabled || session.current) return;
    const list = handle.closest('li')!.parentElement!;
    const scroll = list.closest<HTMLElement>('[data-schedule-scroll]')!;
    const rows = Array.from(list.children) as HTMLElement[];
    spring.current?.stop();
    rows.forEach((row) => translate(row, 0));
    const slots = rows.map((row) => row.getBoundingClientRect());
    const drag: Drag = {
      rows,
      slots,
      from,
      to: from,
      handle,
      scroll,
      startScroll: scroll.scrollTop,
      startY: event?.clientY ?? 0,
      lastY: event?.clientY ?? 0,
      offset: 0,
      pointer: event?.pointerId ?? null,
      dropping: false,
      frame: 0,
      cleanup() {
        cancelAnimationFrame(drag.frame);
        window.removeEventListener('keydown', escape, true);
        window.removeEventListener('blur', cancel);
        window.removeEventListener('resize', cancel);
        if (drag.pointer !== null && handle.hasPointerCapture(drag.pointer))
          handle.releasePointerCapture(drag.pointer);
      },
    };
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    }
    session.current = drag;
    handle.setAttribute('aria-pressed', 'true');
    rows.forEach((row, i) => {
      if (i === from) row.dataset.lift = '';
      else row.dataset.slide = '';
    });
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
    window.addEventListener('resize', cancel);
    if (event) handle.setPointerCapture(event.pointerId);
    announce(drag, '已拿起');
  }

  function updatePosition(drag: Drag) {
    const { slots, from, scroll } = drag;
    const result = locate(
      slots,
      from,
      drag.lastY - drag.startY + scroll.scrollTop - drag.startScroll,
    );
    preview(drag, result.to, result.y);
  }

  function track(drag: Drag) {
    drag.frame = 0;
    const rect = drag.scroll.getBoundingClientRect();
    const edge = 32;
    const dy = drag.lastY < rect.top + edge ? -10 : drag.lastY > rect.bottom - edge ? 10 : 0;
    const previous = drag.scroll.scrollTop;
    if (dy) drag.scroll.scrollTop += dy;
    updatePosition(drag);
    if (previous !== drag.scroll.scrollTop) drag.frame = requestAnimationFrame(() => track(drag));
  }

  function drop(drag: Drag) {
    if (drag.dropping) return;
    if (drag.to === drag.from) return cancel();
    drag.dropping = true;
    drag.cleanup();
    void move(items[drag.from].id, drag.to).then((saved) => {
      // A successful write normally updates the list in the layout effect first.
      if (!saved) reset(drag, false);
    });
  }

  return (
    <>
      {items.length > 1 && (
        <>
          <span className={styles.sr} id={hintId}>
            {gripHint}
          </span>
          <span className={styles.sr} role="status">
            {live}
          </span>
        </>
      )}
      <ul className={styles.list}>
        {items.map((plan, i) => (
          <li key={plan.id} className={styles.branch}>
            {children(
              plan,
              items.length > 1 && (
                <button
                  type="button"
                  className={styles.grip}
                  data-plan={plan.id}
                  aria-label={'移动「' + plan.title + '」'}
                  aria-describedby={hintId}
                  aria-pressed={false}
                  title={'拖动调整同级顺序。' + gripHint}
                  aria-disabled={disabled}
                  onPointerDown={(e) => {
                    if (e.button !== 0 || !e.isPrimary) return;
                    e.preventDefault();
                    e.currentTarget.focus({ preventScroll: true });
                    grab(e.currentTarget, i, e);
                  }}
                  onPointerMove={(e) => {
                    const drag = session.current;
                    if (!drag || drag.dropping || drag.pointer !== e.pointerId) return;
                    drag.lastY = e.clientY;
                    if (!drag.frame) drag.frame = requestAnimationFrame(() => track(drag));
                  }}
                  onPointerUp={(e) => {
                    const drag = session.current;
                    if (!drag || drag.pointer !== e.pointerId || drag.dropping) return;
                    drag.lastY = e.clientY;
                    updatePosition(drag);
                    drop(drag);
                  }}
                  onLostPointerCapture={cancel}
                  onPointerCancel={cancel}
                  onBlur={cancel}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || disabled) return;
                    const drag = session.current;
                    if (drag && (drag.pointer !== null || drag.dropping)) return;
                    const action = sortKey(e.key, drag?.to ?? null, items.length);
                    if (action === null) return;
                    if (e.key !== 'Tab') {
                      e.preventDefault();
                      e.stopPropagation();
                    }
                    if (action === 'cancel') return cancel();
                    if (action === 'grab') {
                      if (!e.repeat) grab(e.currentTarget, i);
                      return;
                    }
                    if (!drag) return;
                    if (action === 'drop') {
                      if (!e.repeat) drop(drag);
                      return;
                    }
                    preview(drag, action, displacement(drag.slots, i, action));
                    announce(drag, '移动');
                    e.currentTarget.scrollIntoView({ block: 'nearest' });
                  }}
                >
                  <span aria-hidden="true">⠿</span>
                </button>
              ),
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

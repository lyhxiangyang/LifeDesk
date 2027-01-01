import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { displayDay } from './calendar';
import type { Plan } from './model';
import type { Agenda } from './hooks';
import styles from './month.module.css';

export interface MenuTarget {
  trigger: HTMLButtonElement;
  date: string;
  plan?: Plan;
  keyboard: boolean;
  x: number;
  y: number;
}

interface MenuProps {
  target: MenuTarget;
  agenda: Agenda;
  close: () => void;
  add: () => void;
  show?: () => void;
  move: (plan: Plan, date: string) => void;
  edit: (plan: Plan, action?: 'delete') => void;
}

function place(point: number, size: number, limit: number) {
  return Math.max(6, point + size + 6 <= limit ? point : Math.min(point - size, limit - size - 6));
}

export function MonthMenu({ target, agenda, close, add, show, move, edit }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const { trigger, date, plan, x, y } = target;
  const { today, saving, error, index, store } = agenda;
  const locked = saving || error?.kind === 'read';
  const parent = plan && !!index!.under(plan.id).length;
  const label =
    displayDay(date, date.slice(0, 4) !== today.slice(0, 4)) +
    ' 周' +
    '日一二三四五六'[new Date(date + 'T00:00:00Z').getUTCDay()];

  useLayoutEffect(() => {
    const menu = ref.current!;
    menu.style.left = place(x, menu.offsetWidth, innerWidth) + 'px';
    menu.style.top = place(y, menu.offsetHeight, innerHeight) + 'px';
    (menu.querySelector<HTMLButtonElement>('button:enabled') ?? menu).focus({
      preventScroll: true,
    });
    function scroll(event: Event) {
      if (event.target !== menu) close();
    }
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    document.addEventListener('visibilitychange', close);
    return () => {
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      document.removeEventListener('visibilitychange', close);
      if (trigger.isConnected && !trigger.closest('[hidden],[inert]'))
        trigger.focus({ preventScroll: true });
    };
  }, [target]);

  function item(text: string, run: () => void, disabled = locked, hint?: string) {
    return (
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        disabled={disabled}
        title={hint}
        data-danger={text === '删除' || undefined}
        onClick={() => {
          close();
          run();
        }}
      >
        {text}
      </button>
    );
  }

  return createPortal(
    <div
      className={styles.scrim}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) close();
      }}
      onWheel={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <div
        ref={ref}
        role="menu"
        data-keyboard={target.keyboard || undefined}
        className={styles.menu}
        aria-label={label}
        tabIndex={-1}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape' || event.key === 'Tab') {
            event.preventDefault();
            close();
            return;
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          event.currentTarget.dataset.keyboard = '';
          const buttons = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'),
          );
          const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? buttons.length - 1
                : current + (event.key === 'ArrowDown' ? 1 : -1);
          buttons.at(next % buttons.length)?.focus();
        }}
      >
        <time dateTime={date}>{label}</time>
        {item('创建待办', add)}
        {plan ? (
          <>
            {item('设为今日', () => move(plan, today), locked || date === today)}
            {item(
              plan.completedAt ? '设为未完成' : '设为完成',
              () => store.toggle(plan.id, index!.data),
              locked || parent,
              parent ? '完成进度由子计划汇总' : undefined,
            )}
            <div role="separator" />
            {item('编辑', () => edit(plan))}
            {item('删除', () => edit(plan, 'delete'))}
          </>
        ) : (
          show && item('查看当日', show, false)
        )}
      </div>
    </div>,
    document.body,
  );
}

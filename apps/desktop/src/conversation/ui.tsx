import { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import type { ChatSession } from './session';
import type { Append } from './context';
import type { Host, Thread } from './types';
import s from './chat.module.css';
import file from './assets/file.svg';
import recent from './assets/recent.svg';
import send from './assets/send.svg';
import down from './assets/down.svg';
import search from './assets/search.svg';
import plus from './assets/plus.svg';
import right from './assets/right.svg';
import memory from './assets/memory.svg';
import chat from './assets/chat.svg';
import folder from './assets/folder.svg';
import calendar from './assets/calendar.svg';
import vault from './assets/vault.svg';
import collapse from './assets/collapse.svg';
import brand from './assets/brand.svg';
import arrow from './assets/arrow.svg';
import organize from './assets/organize.svg';
import copy from './assets/copy.svg';
import local from './assets/local.svg';
import source from './assets/source.svg';
import add from './assets/add.svg';
import warning from './assets/warning.svg';
import settings from './assets/settings.svg';

const icons = {
  file,
  recent,
  send,
  down,
  search,
  plus,
  right,
  memory,
  chat,
  folder,
  calendar,
  vault,
  collapse,
  brand,
  arrow,
  organize,
  copy,
  local,
  source,
  add,
  warning,
  settings,
};
export function Icon({ name }: { name: keyof typeof icons }) {
  return <img className={s.icon} src={icons[name]} alt="" draggable={false} />;
}
export function Button({ className = '', ...props }: ComponentProps<'button'>) {
  return <button type="button" className={s.button + ' ' + className} {...props} />;
}

export type Overlay =
  | 'history'
  | 'scope'
  | 'local'
  | { model: HTMLButtonElement }
  | { effort: HTMLButtonElement }
  | { delete: Thread }
  | { append: Append }
  | null;
export type View = {
  host: Host;
  session: ChatSession;
  state: ReturnType<ChatSession['snapshot']>;
  summary: { exists: boolean; pending: number; written: number } | null;
  compact: boolean;
  stacked?: boolean;
  modelOpen?: boolean;
  effortOpen?: boolean;
  home: boolean;
  show(overlay: Overlay): void;
  start(): void;
  choose(thread: Thread): void;
  library(): void;
};

export function Dialog({
  label,
  outer,
  className,
  close,
  children,
  active,
}: {
  label: string;
  outer: string;
  className: string;
  close?: () => void;
  children: ReactNode;
  active: boolean;
}) {
  const element = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  useLayoutEffect(() => {
    const node = element.current;
    if (!node || !active) return;
    if (!node.contains(document.activeElement)) {
      const first = close
        ? null
        : node.querySelector<HTMLElement>('button:enabled,input:enabled,[tabindex="0"]');
      const target = node.querySelector<HTMLElement>('[data-initial]') ?? first ?? node;
      target.focus({ preventScroll: true });
    }
  }, [active]);
  return (
    <div
      className={outer}
      onClick={(e) => {
        if (e.target === e.currentTarget) close?.();
      }}
    >
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        ref={element}
        tabIndex={-1}
        className={className}
        initial={reduce ? false : { opacity: 0, y: 5 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.13 }}
        onKeyDown={(e) => {
          if (e.defaultPrevented || e.nativeEvent.isComposing) return;
          if (e.key === 'Escape' && close) {
            e.stopPropagation();
            e.preventDefault();
            close();
          }
          if (e.key !== 'Tab') return;
          const nodes = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>(
              'button:enabled,input:enabled,a[href],select:enabled,textarea:enabled,summary,[tabindex="0"]',
            ),
          ).filter(
            (n) =>
              n.tabIndex >= 0 &&
              n.getClientRects().length &&
              !n.closest('[inert],details:not([open]) > :not(summary)'),
          );
          const first = nodes[0],
            last = nodes.at(-1);
          if (!first || !last) {
            e.preventDefault();
            return;
          }
          if (e.shiftKey && (e.target === first || e.target === element.current)) {
            e.preventDefault();
            last.focus();
          }
          if (!e.shiftKey && e.target === last) {
            e.preventDefault();
            first.focus();
          }
        }}
      >
        {children}
      </motion.div>
    </div>
  );
}

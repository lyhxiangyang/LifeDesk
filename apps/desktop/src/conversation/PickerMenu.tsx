import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import s from './chat.module.css';

const enabledItems = '[role^="menuitem"]:enabled';

function focusItem(item?: HTMLElement | null) {
  if (!item) return;
  item.focus({ preventScroll: true });
  item.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

export function PickerMenu({
  anchor,
  label,
  hint,
  checking,
  current,
  close,
  children,
}: {
  anchor: HTMLButtonElement;
  label: string;
  hint: string;
  checking: boolean;
  current: boolean;
  close(): void;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const selector = anchor.hasAttribute('data-effort-trigger')
    ? '[data-effort-trigger]'
    : '[data-model-trigger]';

  useLayoutEffect(() => {
    const node = menu.current;
    const parent = node?.parentElement;
    if (!node || !parent) return;
    function place() {
      // The composer can remount when crossing the centered/compact breakpoint.
      const trigger = parent?.parentElement?.querySelector(selector);
      if (!node || !parent || !trigger) return;
      const target = trigger.getBoundingClientRect();
      const box = parent.getBoundingClientRect();
      const above = target.top - box.top - 6;
      const below = box.bottom - target.bottom - 6;
      const up = above >= below;
      node.style.left =
        Math.max(8, Math.min(target.left - box.left, box.width - node.offsetWidth - 8)) + 'px';
      node.style.top = up ? 'auto' : target.bottom - box.top + 6 + 'px';
      node.style.bottom = up ? box.bottom - target.top + 6 + 'px' : 'auto';
      node.style.maxHeight = Math.max(0, Math.min(440, (up ? above : below) - 8)) + 'px';
    }
    place();
    const resize = new ResizeObserver(place);
    resize.observe(parent);
    resize.observe(node);
    resize.observe(anchor);
    return () => resize.disconnect();
  }, [anchor, selector, checking]);

  useLayoutEffect(() => {
    const node = menu.current;
    if (!node) return;
    const focused = document.activeElement;
    if (focused && focused !== node && node.contains(focused) && !focused.matches(':disabled')) {
      // Inserting the signed catalogue above an already focused API can
      // push it off screen. Do not undo keyboard navigation during discovery.
      focused.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      return;
    }
    const checked = node.querySelector<HTMLButtonElement>('[aria-checked="true"]:enabled');
    // Do not put keyboard focus on a different recipient while Codex is loading.
    const item = checked ?? (!checking && node.querySelector<HTMLButtonElement>(enabledItems));
    if (item) focusItem(item);
    else node.focus({ preventScroll: true });
  }, [checking, current]);

  return (
    <div
      className={s.menuBackdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={menu}
        tabIndex={-1}
        role="menu"
        aria-label={label}
        aria-describedby={hint}
        className={s.modelMenu}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === 'Tab') {
            // Restore the trigger before native Tab/Shift+Tab moves focus.
            event.stopPropagation();
            flushSync(close);
            return;
          }
          if (event.key === 'Escape') {
            event.stopPropagation();
            event.preventDefault();
            close();
            return;
          }
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(enabledItems),
          );
          const index = items.findIndex((item) => item === document.activeElement);
          const first = event.key === 'Home' || (index === -1 && event.key === 'ArrowDown');
          const last = event.key === 'End' || (index === -1 && event.key === 'ArrowUp');
          const step = event.key === 'ArrowUp' ? -1 : 1;
          const next = first
            ? 0
            : last
              ? items.length - 1
              : (index + step + items.length) % items.length;
          focusItem(items[next]);
        }}
      >
        {children}
      </div>
    </div>
  );
}

import { displayDay } from './calendar';
import type { Plan } from './model';
import styles from './month.module.css';

// Capture may retarget the browser's trailing click to the title, even after
// Escape. A fresh press or keyboard activation always belongs to the next action.
function discardRelease() {
  const guard = new AbortController();
  const options = { capture: true, signal: guard.signal };
  const clear = () => guard.abort();
  window.addEventListener('pointerdown', clear, options);
  window.addEventListener('mousedown', clear, options);
  window.addEventListener(
    'click',
    (event) => {
      clear();
      if (event.detail) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    options,
  );
  window.addEventListener(
    'contextmenu',
    (event) => {
      event.preventDefault();
      event.stopPropagation();
    },
    options,
  );
  window.addEventListener('pointerup', () => window.setTimeout(clear, 0), options);
  return clear;
}

function lift(source: HTMLElement, plan: Plan, press: PointerEvent) {
  const rect = source.getBoundingClientRect();
  const card = document.createElement('div');
  const title = document.createElement('span');
  const label = document.createElement('span');
  const width = Math.min(innerWidth - 16, Math.max(120, Math.min(200, rect.width)));
  const dx = ((press.clientX - rect.left) * width) / (rect.width || width);
  const dy = ((press.clientY - rect.top) * 24) / (rect.height || 24);
  card.className = styles.drag;
  card.dataset.dateDrag = '';
  card.setAttribute('aria-hidden', 'true');
  card.style.width = width + 'px';
  card.style.transformOrigin = dx + 'px ' + dy + 'px';
  card.hidden = true;
  title.textContent = plan.title;
  title.dataset.done = String(!!plan.completedAt);
  card.append(title, label);
  document.body.append(card);
  return {
    paint(x: number, y: number, date?: string) {
      // Leave room for the 2% lift at either end of the grab offset.
      // Hit testing always uses the pointer, never these visual bounds.
      const left = Math.max(8, Math.min(x - dx, innerWidth - width - 8));
      const top = Math.max(6, Math.min(y - dy, innerHeight - 30));
      card.hidden = false;
      card.style.transform = 'translate3d(' + left + 'px,' + top + 'px,0) scale(var(--lift, 1))';
      if (label.dataset.date !== (date ?? '')) {
        label.dataset.date = date ?? '';
        label.textContent = date
          ? '→ ' + displayDay(date, date.slice(0, 4) !== plan.date.slice(0, 4))
          : '';
      }
      label.style.top = top > innerHeight - 54 ? '-26px' : '26px';
      label.style.left = Math.min(0, innerWidth - 148 - left) + 'px';
    },
    settle(cell: HTMLElement | null, saved?: Promise<boolean>) {
      delete card.dataset.dateDrag;
      if (
        card.hidden ||
        !card.animate ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      ) {
        card.remove();
        return;
      }
      // Start fading immediately. Only travel to a nearby, visible row once
      // it really exists. A slow save or a folded preview never holds the card.
      label.remove();
      const timing = { duration: 140, easing: 'ease-out' };
      const fade = card.animate([{ opacity: 1 }, { opacity: 0 }], timing);
      fade.onfinish = fade.oncancel = () => card.remove();
      function land(button?: HTMLElement | null) {
        if (!button?.isConnected || !card.isConnected || Number(fade.currentTime) > 80) return;
        const from = card.getBoundingClientRect();
        const to = button.getBoundingClientRect();
        const y = to.top + (to.height - 24) / 2;
        if (
          Math.hypot(to.left - from.left, y - from.top) > 260 ||
          !button.contains(document.elementFromPoint(to.left + to.width / 2, y + 12))
        )
          return;
        card.animate({ transform: 'translate3d(' + to.left + 'px,' + y + 'px,0)' }, timing);
        button.parentElement!.animate([{ opacity: 0.28 }, { opacity: 1 }], timing);
      }
      if (!cell || !saved) return land(source);
      void saved.then((ok) => {
        if (!ok) return land(source);
        const row = Array.from(cell.querySelectorAll<HTMLElement>('[data-entry]')).find(
          (entry) => entry.dataset.entry === plan.id,
        );
        land(row?.querySelector('[data-gesture="title"]'));
      });
    },
  };
}

interface DragOptions {
  press: PointerEvent;
  source: HTMLButtonElement;
  plan: Plan;
  grid: HTMLElement;
  scroll: HTMLElement;
  onLift: () => void;
  onEnd: (cell: HTMLElement | null, lifted: boolean) => Promise<boolean> | undefined;
}

export function startDateDrag({ press, source, plan, grid, scroll, onLift, onEnd }: DragOptions) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const row = source.parentElement!;
  const { pointerId } = press;
  let card: ReturnType<typeof lift> | undefined;
  let target: HTMLElement | null = null;
  let frame = 0;
  let x = press.clientX;
  let y = press.clientY;

  function hit() {
    const cell = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-day]');
    return cell &&
      grid.contains(cell) &&
      !cell.closest('[hidden],[inert]') &&
      cell.dataset.day !== plan.date
      ? cell
      : null;
  }

  function schedule() {
    if (!frame && card) frame = requestAnimationFrame(paint);
  }

  function paint() {
    frame = 0;
    const bounds = scroll.getBoundingClientRect();
    const top = Math.max(bounds.top, grid.firstElementChild!.getBoundingClientRect().bottom);
    if (x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom) {
      const edge = 32;
      const delta = y < top + edge ? y - top - edge : Math.max(0, y - bounds.bottom + edge);
      const before = scroll.scrollTop;
      if (delta)
        scroll.scrollTop += Math.sign(delta) * Math.min(10, Math.ceil(Math.abs(delta) / 3));
      if (before !== scroll.scrollTop) schedule();
    }
    const next = hit();
    if (target !== next) {
      if (target) delete target.dataset.drop;
      if (next) next.dataset.drop = '';
      target = next;
    }
    card!.paint(x, y, target?.dataset.day);
  }

  function end(cell: HTMLElement | null = null, released = false) {
    if (controller.signal.aborted) return;
    controller.abort();
    if (frame) cancelAnimationFrame(frame);
    if (source.hasPointerCapture?.(pointerId)) source.releasePointerCapture(pointerId);
    if (card) {
      const clear = discardRelease();
      if (released) window.setTimeout(clear, 0);
      if (target) delete target.dataset.drop;
      if (released) card.paint(x, y, cell?.dataset.day);
      delete row.dataset.lift;
      delete grid.dataset.dragging;
    }
    const saved = onEnd(cell, !!card);
    card?.settle(cell, saved);
  }
  const cancel = () => end();
  function move(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    x = event.clientX;
    y = event.clientY;
    if (!card) {
      if (Math.hypot(x - press.clientX, y - press.clientY) <= 6) return;
      onLift();
      source.focus({ preventScroll: true });
      card = lift(source, plan, press);
      row.dataset.lift = grid.dataset.dragging = '';
      try {
        source.setPointerCapture?.(pointerId);
      } catch {
        return cancel();
      }
    }
    event.preventDefault();
    schedule();
  }
  window.addEventListener('pointermove', move, options);
  window.addEventListener(
    'pointerup',
    (event) => {
      if (event.pointerId !== pointerId) return;
      x = event.clientX;
      y = event.clientY;
      end(card && event.button === 0 ? hit() : null, true);
    },
    options,
  );
  window.addEventListener(
    'pointercancel',
    (event) => {
      if (event.pointerId === pointerId) cancel();
    },
    options,
  );
  source.addEventListener(
    'lostpointercapture',
    (event) => {
      if (event.pointerId === pointerId) cancel();
    },
    options,
  );
  window.addEventListener(
    'mousedown',
    (event) => {
      if (event.button !== 0) cancel();
    },
    options,
  );
  window.addEventListener(
    'contextmenu',
    (event) => {
      if (card) {
        event.preventDefault();
        event.stopPropagation();
      }
      cancel();
    },
    options,
  );
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    },
    options,
  );
  window.addEventListener('scroll', schedule, options);
  window.addEventListener('blur', cancel, { signal: controller.signal });
  window.addEventListener('resize', cancel, options);
  document.addEventListener('visibilitychange', cancel, options);
  return cancel;
}

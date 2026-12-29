export type Slot = { top: number; height: number };

export const gripHint =
  '按空格或回车拿起，方向键上下移动，Home 或 End 移到首尾，再按空格或回车放下。按 Esc 取消。';

export function sortKey(key: string, position: number | null, size: number) {
  if (key === ' ' || key === 'Enter') return position === null ? 'grab' : 'drop';
  if (position === null) return null;
  switch (key) {
    case 'ArrowUp':
      return Math.max(0, position - 1);
    case 'ArrowDown':
      return Math.min(size - 1, position + 1);
    case 'Home':
      return 0;
    case 'End':
      return size - 1;
    case 'Tab':
    case 'Escape':
      return 'cancel';
    default:
      return null;
  }
}

// Use the untransformed slots, including the height of each visible subtree.
export function displacement(slots: Slot[], from: number, to: number) {
  return slots[to].top - slots[from].top + (to > from ? slots[to].height - slots[from].height : 0);
}

export function locate(slots: Slot[], from: number, offset: number) {
  const y = Math.min(
    displacement(slots, from, slots.length - 1),
    Math.max(displacement(slots, from, 0), offset),
  );
  const top = slots[from].top + y;
  const bottom = top + slots[from].height;
  let to = from;
  for (let i = from + 1; i < slots.length && bottom > slots[i].top + slots[i].height / 2; i++)
    to = i;
  for (let i = from - 1; i >= 0 && top < slots[i].top + slots[i].height / 2; i--) to = i;
  return { y, to };
}

export function offsetForSibling(index: number, from: number, to: number, height: number) {
  if (from < index && index <= to) return -height;
  if (to <= index && index < from) return height;
  return 0;
}

export const settle = (reduced: boolean) =>
  reduced ? { duration: 0 } : { type: 'spring' as const, stiffness: 460, damping: 31, mass: 0.82 };

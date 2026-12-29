type Bounds = { top: number; bottom: number };

// Binary search avoids measuring every earlier message for each scroll event.
export function readingAnchor<T extends { getBoundingClientRect(): Bounds }>(
  turns: ArrayLike<T>,
  top: number,
) {
  let low = 0,
    high = turns.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (turns[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  const turn = turns[low];
  if (!turn) return null;
  const offset = turn.getBoundingClientRect().top - top;
  return offset <= 30 ? { turn, offset } : null;
}

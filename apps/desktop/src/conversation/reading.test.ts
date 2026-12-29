import { expect, it, vi } from 'vitest';
import { readingAnchor } from './reading';

it('retains the reader’s offset in a partially visible turn when earlier answers reflow', () => {
  const turns = Array.from({ length: 500 }, (_, i) => ({
    getBoundingClientRect: vi.fn(() => ({ top: 100 + i * 170, bottom: 240 + i * 170 })),
  }));
  expect(readingAnchor(turns, 10)).toBeNull();
  const top = 100 + 322 * 170;
  const mark = readingAnchor(turns, top + 95);
  expect(mark).toEqual({ turn: turns[322], offset: -95 });
  expect(readingAnchor(turns, top + 140)).toEqual({ turn: turns[323], offset: 30 });
  expect(readingAnchor(turns, 100000)).toBeNull();
  expect(turns.filter((t) => t.getBoundingClientRect.mock.calls.length).length).toBeLessThan(40);
});

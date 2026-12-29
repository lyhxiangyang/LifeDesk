import { expect, it } from 'vitest';
import { displacement, locate, offsetForSibling, settle, sortKey } from './movement';

const slots = [
  { top: 0, height: 39 },
  { top: 39, height: 123 },
  { top: 162, height: 39 },
  { top: 201, height: 39 },
];

it('drags whole subtrees across variable-height siblings with midpoint handoff', () => {
  expect(locate(slots, 0, 60)).toEqual({ y: 60, to: 0 });
  expect(locate(slots, 0, 62)).toEqual({ y: 62, to: 1 });
  expect(locate(slots, 1, 20)).toEqual({ y: 20, to: 2 });
  expect(displacement(slots, 1, 2)).toBe(39);
  expect(offsetForSibling(2, 1, 2, 123)).toBe(-123);
  expect(offsetForSibling(3, 1, 2, 123)).toBe(0);
});

it('clamps large pointer deltas and reverses without compounding translated offsets', () => {
  expect([900, 39, 0, -28, -900].map((y) => locate(slots, 2, y))).toEqual([
    { y: 39, to: 3 },
    { y: 39, to: 3 },
    { y: 0, to: 2 },
    { y: -28, to: 2 },
    { y: -162, to: 0 },
  ]);
  expect(slots.map((_, i) => offsetForSibling(i, 2, 0, 39))).toEqual([39, 39, 0, 0]);
  expect(slots.map((_, i) => offsetForSibling(i, 2, 2, 39))).toEqual([0, 0, 0, 0]);
});

it('uses explicit keyboard grab and drop, bounds navigation and cancels on Escape or Tab', () => {
  expect(sortKey('ArrowDown', null, 4)).toBeNull();
  expect(sortKey(' ', null, 4)).toBe('grab');
  expect(sortKey('Enter', null, 4)).toBe('grab');
  expect(sortKey('ArrowUp', 0, 4)).toBe(0);
  expect(sortKey('ArrowDown', 1, 4)).toBe(2);
  expect(sortKey('ArrowDown', 3, 4)).toBe(3);
  expect(sortKey('End', 2, 4)).toBe(3);
  expect(sortKey('Home', 2, 4)).toBe(0);
  expect(sortKey('Escape', 1, 4)).toBe('cancel');
  expect(sortKey('Tab', 1, 4)).toBe('cancel');
  expect(sortKey('Enter', 3, 4)).toBe('drop');
  expect(sortKey(' ', 1, 4)).toBe('drop');
});

it('keeps position feedback and disables settling motion when requested', () => {
  expect(settle(false)).toHaveProperty('type', 'spring');
  expect(settle(true)).toEqual({ duration: 0 });
  expect(displacement(slots, 2, 0)).toEqual(-162);
});

import { afterEach, expect, it, vi } from 'vitest';
import {
  localDay,
  shift,
  validDay,
  upcoming,
  completionDay,
  dateGroups,
  shortDay,
} from './calendar';
import type { Plan } from './model';

function entry(date: string, id = date, done = ''): Plan {
  return {
    title: '行程',
    id,
    parentId: null,
    projectId: null,
    date,
    time: '',
    description: '',
    completedAt: done ? new Date(done + 'T12:00:00').toISOString() : null,
  };
}
afterEach(() => vi.unstubAllEnvs());

it('uses calendar boundaries at midnight, year-end, leap days and month-end', () => {
  expect(shift('2026-12-31', 1)).toBe('2027-01-01');
  expect(shift('2024-03-01', -1)).toBe('2024-02-29');
  expect(shift('2026-03-01', -1)).toBe('2026-02-28');
  expect(shift('2026-04-30', 7)).toBe('2026-05-07');
  expect(shift('9999-12-31', 1)).toBe('9999-12-31');
  expect(shortDay('2027-01-01', '2026-12-31', true)).toBe('明天');
  expect(validDay('2026-02-29')).toBe(false);
  expect(validDay('2024-02-29')).toBe(true);
  expect(validDay('0000-01-01')).toBe(false);
});

it('uses the actual completion day in the current local time zone and keeps wall dates fixed', () => {
  const at = new Date('2026-12-31T20:10:00.000Z');
  const item = { ...entry('2026-12-25'), completedAt: at.toISOString() };
  vi.stubEnv('TZ', 'Asia/Shanghai');
  expect(localDay(at)).toEqual('2027-01-01');
  expect(completionDay(item)).toBe('2027-01-01');
  expect(upcoming([item], '2027-01-03')).toHaveLength(1);
  vi.stubEnv('TZ', 'America/Los_Angeles');
  expect(completionDay(item)).toBe('2026-12-31');
  expect(upcoming([item], '2027-01-03')).toHaveLength(0);
  expect(item.date).toBe('2026-12-25');
});

it('uses civil days across daylight-saving jumps and repeated hours', () => {
  vi.stubEnv('TZ', 'America/New_York');
  expect(localDay(new Date('2026-03-08T04:59:59Z'))).toBe('2026-03-07');
  expect(localDay(new Date('2026-03-08T05:00:00Z'))).toBe('2026-03-08');
  expect(shift('2026-03-08', 1)).toBe('2026-03-09');
  expect(shift('2026-11-01', 1)).toBe('2026-11-02');
  const repeated = ['05', '06'].map((hour) => localDay(new Date('2026-11-01T' + hour + ':30:00Z')));
  expect(repeated).toEqual(['2026-11-01', '2026-11-01']);
});

it('keeps overdue, today, next seven and three days of completions disjoint across midnight', () => {
  const today = '2026-12-30';
  const items = [
    entry('2026-12-01'),
    entry(today),
    entry('2026-12-31'),
    entry('2027-01-06'),
    entry('2027-01-07'),
    entry('', 'unscheduled'),
    entry('', 'unscheduled-done', today),
    entry('2026-12-01', 'today', today),
    entry(today, 'two', '2026-12-28'),
    entry(today, 'one', '2026-12-29'),
    entry(today, 'old', '2026-12-27'),
  ];
  expect(upcoming(items, today).map((group) => group.plans.map((p) => p.id))).toEqual([
    ['2026-12-01'],
    ['today', '2026-12-30'],
    ['2026-12-31', '2027-01-06'],
    ['one', 'two'],
  ]);
  expect(upcoming(items, shift(today, 1)).map((group) => group.plans.map((p) => p.id))).toEqual([
    ['2026-12-01', '2026-12-30'],
    ['2026-12-31'],
    ['2027-01-06', '2027-01-07'],
    ['today', 'one'],
  ]);
});

it('filters by scheduled date, retains undated plans and orders times within a day', () => {
  const day = '2027-04-30';
  const items = [
    entry('', 'later'),
    { ...entry(day, 'noon'), time: '12:00' },
    entry(day),
    { ...entry(day, 'early'), time: '08:15' },
  ];
  expect(dateGroups(items, 'day', day)[0].plans.map((p) => p.id)).toEqual([day, 'early', 'noon']);
  expect(dateGroups(items, 'undated', day)[0].plans.map((p) => p.id)).toEqual(['later']);
  expect(dateGroups(items, 'all', day).at(-1)?.title).toBe('未排期');
});

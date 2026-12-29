import { afterEach, expect, it, vi } from 'vitest';
import {
  localDay,
  shift,
  validDay,
  upcoming,
  completionDay,
  dateGroups,
  shortDay,
  monthWeeks,
  shiftMonth,
  lunarLabel,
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

it.each([
  ['2021-02-14', 4, '2021-02-01', '2021-02-28'],
  ['2024-02-29', 5, '2024-01-29', '2024-03-03'],
  ['2026-03-08', 6, '2026-02-23', '2026-04-05'],
  ['2026-12-31', 5, '2026-11-30', '2027-01-03'],
  ['2027-01-01', 5, '2026-12-28', '2027-01-31'],
] as const)('aligns complete Monday to Sunday weeks around %s', (day, rows, first, last) => {
  for (const zone of ['Asia/Shanghai', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
    vi.stubEnv('TZ', zone);
    const weeks = monthWeeks(day);
    expect(weeks).toHaveLength(rows);
    expect(weeks.every((week) => week.length === 7)).toBe(true);
    const days = weeks.flat();
    expect(days).toEqual(Array.from({ length: rows * 7 }, (_, i) => shift(first, i)));
    expect(days.at(-1)).toBe(last);
    expect(days).toContain(day);
  }
});

it('does not duplicate or expose out-of-range days at either end of the calendar', () => {
  expect(monthWeeks('0001-01-01')[0][0]).toBe('0001-01-01');
  expect(monthWeeks('9999-12-31').at(-1)?.slice(-3)).toEqual(['9999-12-31', null, null]);
  expect(shiftMonth('0001-01-15', -1)).toBe('0001-01-15');
  expect(shiftMonth('9999-12-01', 1)).toBe('9999-12-01');
});

it('turns pages without skipping shorter months, including leap and century years', () => {
  expect(shiftMonth('2024-01-31', 1)).toBe('2024-02-29');
  expect(shiftMonth('2026-03-31', -1)).toBe('2026-02-28');
  expect(shiftMonth('2026-12-31', 1)).toBe('2027-01-31');
  expect(shiftMonth('0100-01-01', -1)).toBe('0099-12-01');
  expect(shiftMonth('1900-01-29', 1)).toBe('1900-02-28');
  expect(shiftMonth('2000-03-31', -1)).toBe('2000-02-29');
});

it('uses Chinese calendar months at new moons and stable day labels across zones', () => {
  for (const zone of ['Pacific/Honolulu', 'Asia/Shanghai']) {
    vi.stubEnv('TZ', zone);
    expect(lunarLabel('2024-02-10')).toBe('正月');
    expect(lunarLabel('2024-02-11')).toBe('初二');
    expect(lunarLabel('2024-02-29')).toBe('二十');
    expect(lunarLabel('2023-03-22')).toBe('闰二月');
  }
});

it('omits lunar labels when the runtime falls back to a different calendar', () => {
  const gregorian = new Intl.DateTimeFormat('zh-CN-u-ca-gregory').resolvedOptions();
  const options = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
  try {
    options.mockReturnValueOnce(gregorian);
    expect(lunarLabel('2024-02-10')).toBe('');
  } finally {
    options.mockRestore();
  }
});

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

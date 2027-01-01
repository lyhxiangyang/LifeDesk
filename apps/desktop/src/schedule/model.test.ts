import { describe, expect, it } from 'vitest';
import {
  change,
  emptySchedule,
  indexSchedule,
  parentsFor,
  percentage,
  readSchedule,
  ScheduleError,
  type Project,
  type Plan,
  type ScheduleData,
} from './model';
import { makePlan, makeProject } from './Editor';

const project: Project = { ...makeProject(), id: 'p', title: '陈列设计' };
const second = { ...project, id: 'q', title: '展馆布置' };
const at = '2026-12-25T13:00:00.000Z';
function plan(id: string, parentId: string | null = null, done = false): Plan {
  return {
    ...makePlan(project.id, parentId, '2026-12-25'),
    id,
    title: '测试计划 ' + id,
    completedAt: done ? at : null,
  };
}
function fixture(...plans: Plan[]): ScheduleData {
  return { version: 2, projects: [project, second], plans };
}
const totals = (data: ScheduleData, id = 'p') => indexSchedule(data).progress.get(id);

describe('project and leaf progress', () => {
  it('starts empty and adds a project without any implicit plans', () => {
    const initial = emptySchedule();
    const created = change(initial, { type: 'project', value: project });
    expect(initial.projects).toEqual([]);
    expect(created.plans).toHaveLength(0);
    expect(totals(created)).toEqual({ done: 0, total: 0 });
  });

  it('counts each leaf once, including grandchildren, independently from events and other projects', () => {
    const data = fixture(
      plan('a'),
      plan('b', 'a'),
      plan('c', 'a'),
      plan('1', 'b', true),
      plan('2', 'b', true),
      plan('3', 'c', true),
      plan('4', 'c'),
      plan('5', 'c'),
      plan('d'),
      plan('6', 'd'),
      plan('7', 'd'),
      { ...plan('8', null, true), projectId: 'q' },
      { ...plan('9'), projectId: null },
    );
    const completed = change(data, { type: 'complete', id: '4', at });
    expect(totals(data)).toEqual({ done: 3, total: 7 });
    expect(percentage(totals(data)!)).toBe(43);
    expect(totals(completed)).toEqual({ done: 4, total: 7 });
    expect(totals(completed, 'a')).toEqual({ done: 4, total: 5 });
    expect(totals(completed, 'c')).toEqual({ done: 2, total: 3 });
    expect(totals(completed, 'q')).toEqual({ done: 1, total: 1 });
    expect(() => change(data, { type: 'complete', id: 'a', at })).toThrow(ScheduleError);
    expect(change(completed, { type: 'complete', id: '4', at: null })).toEqual(data);
  });

  it('requires reopening before splitting and restores an incomplete leaf on last-child deletion', () => {
    const data = fixture(plan('a', null, true), plan('b'));
    const first = { type: 'plan' as const, value: plan('c', 'a') };
    expect(() => change(data, first)).toThrow(/重开/);
    expect(() => change(data, { type: 'plan', value: plan('b', 'a') })).toThrow(/重开/);
    const reopened = change(data, { type: 'complete', id: 'a', at: null });
    const split = change(change(reopened, first), { type: 'plan', value: plan('d', 'a') });
    expect(totals(split)).toEqual({ done: 0, total: 3 });
    const done = change(split, { type: 'complete', id: 'd', at });
    const removed = change(change(done, { type: 'remove', id: 'c' }), { type: 'remove', id: 'd' });
    expect(totals(removed)).toEqual({ done: 0, total: 2 });
    expect(removed.plans[0].completedAt).toBeNull();
  });

  it('moves a subtree explicitly, filters its invalid parent choices and restores the source parent', () => {
    const data = fixture(plan('a'), plan('b', 'a'), plan('c', 'b'), plan('d'), plan('e', 'd'), {
      ...plan('z'),
      projectId: 'q',
    });
    const index = indexSchedule(data);
    expect(parentsFor(index, index.plans.get('b')!).map((p) => p.id)).toEqual(['a', 'd']);
    expect(() => change(data, { type: 'plan', value: plan('b', 'e') })).toThrow(/三级/);
    const moved = change(data, { type: 'plan', value: plan('b', 'd') });
    expect(
      indexSchedule(moved)
        .under('d')
        .map((p) => p.id),
    ).toEqual(['e', 'b']);
    expect(indexSchedule(moved).under('b')[0].id).toBe('c');
    expect(totals(moved, 'a')).toEqual({ done: 0, total: 1 });
    expect(change(moved, { type: 'remove', id: 'd' }).plans.map((p) => p.id)).toEqual(['a', 'z']);
    expect(change(moved, { type: 'remove', id: 'p' }).plans.map((p) => p.id)).toEqual(['z']);
  });

  it('reorders only siblings without losing dates, descendants or interleaved events', () => {
    const data = fixture(
      plan('a'),
      plan('a1', 'a'),
      { ...plan('event'), projectId: null },
      plan('b'),
      plan('b1', 'b'),
      plan('a2', 'a'),
    );
    const result = change(data, { type: 'move', id: 'a', to: 1 });
    expect(result.plans.map((p) => p.id)).toEqual(['b', 'a1', 'event', 'a', 'b1', 'a2']);
    expect(change(result, { type: 'move', id: 'a', to: 0 })).toEqual(data);
    for (const to of [-1, 1.5, 2, NaN])
      expect(() => change(data, { type: 'move', id: 'a', to })).toThrow(ScheduleError);
  });

  it('reschedules only the chosen entry, including a parent or an already completed child', () => {
    const data = fixture(
      plan('a'),
      { ...plan('child', 'a', true), time: '18:25' },
      { ...plan('event'), projectId: null },
      plan('sibling', 'a'),
    );
    for (const id of ['a', 'child', 'event']) {
      const date = '2028-02-29';
      const next = change(data, { type: 'reschedule', id, date });
      expect(next.plans).toEqual(data.plans.map((p) => (p.id === id ? { ...p, date } : p)));
      expect(next.projects).toEqual(data.projects);
      expect(totals(next)).toEqual(totals(data));
      expect(change(next, { type: 'reschedule', id, date })).toBe(next);
    }
    for (const date of ['', '2027-02-29', '0000-01-01', '2026-1-1']) {
      expect(() => change(data, { type: 'reschedule', id: 'a', date })).toThrow(ScheduleError);
    }
    expect(() => change(data, { type: 'reschedule', id: 'missing', date: '2026-12-25' })).toThrow(
      ScheduleError,
    );
  });

  it('treats optional project dates as hints only, without changing plan data', () => {
    const data = fixture(plan('a'));
    const dates = {
      ...project,
      start: '2027-03-01',
      end: '2027-03-01',
      startTime: '09:30',
      endTime: '11:30',
    };
    const updated = change(data, { type: 'project', value: dates });
    expect(updated.plans).toEqual(data.plans);
    expect(() => change(data, { type: 'project', value: { ...dates, endTime: '08:00' } })).toThrow(
      /结束/,
    );
    expect(() => change(data, { type: 'project', value: { ...dates, end: '2027-02-28' } })).toThrow(
      /结束/,
    );
  });
});

describe('stored invariants', () => {
  it.each([
    null,
    {},
    { ...fixture(), unknown: 42 },
    { version: 9, projects: [], plans: [] },
    { version: 2, plans: [] },
    fixture(plan('a', 'a')),
    fixture(plan('a', 'b'), plan('b', 'a')),
    fixture(plan('a', 'gone')),
    fixture(plan('a'), plan('a')),
    fixture(plan('p')),
    fixture({ ...plan('a'), projectId: 'gone' }),
    fixture(plan('a'), { ...plan('b', 'a'), projectId: 'q' }),
    fixture(plan('a'), { ...plan('b', 'a'), projectId: null }),
    fixture({ ...plan('a'), completedAt: '2026-02-29T00:00:00.000Z' }),
    fixture({ ...plan('a'), date: '2026-04-31' }),
    fixture({ ...plan('a'), date: '', time: '12:30' }),
    fixture({ ...plan('a'), time: '24:00' }),
    fixture({ ...plan('a'), title: '   ' }),
    { ...fixture(), plans: [{ ...plan('a'), description: undefined }] },
    fixture(plan('a', null, true), plan('b', 'a')),
    fixture(plan('a'), plan('b', 'a'), plan('c', 'b'), plan('d', 'c')),
  ])('rejects missing, malformed or inconsistent records %#', (value) => {
    expect(() => readSchedule(value)).toThrow(ScheduleError);
  });

  it('decodes v1 without writing, preserving identity, order and completion time', () => {
    const legacy = {
      version: 1,
      projects: [{ id: 'p', title: project.title, start: '', end: '' }],
      plans: [
        {
          id: 'x',
          title: '测试计划 x',
          projectId: 'p',
          parentId: null,
          date: '2026-12-25',
          completedAt: at,
        },
      ],
    };
    const loaded = readSchedule(legacy);
    expect(loaded).toEqual({ version: 2, projects: [project], plans: [plan('x', null, true)] });
    expect(legacy.version).toBe(1);
  });
});

import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scheduleStore } from './store';
import { emptySchedule, indexSchedule, type Plan, type ScheduleData } from './model';
import type { DesktopApi } from '../bridge';

const at = '2026-11-12T11:24:00.000Z';
const fixture: ScheduleData = {
  version: 2,
  projects: [
    {
      id: 'p',
      title: '测试项目',
      description: '说明',
      start: '',
      end: '',
      startTime: '',
      endTime: '',
    },
  ],
  plans: Array.from({ length: 7 }, (_, i): Plan => ({
    id: String(i),
    title: '子项 ' + i,
    projectId: 'p',
    parentId: null,
    description: '',
    date: '2026-11-12',
    time: '09:30',
    completedAt: i < 3 ? at : null,
  })),
};
const finish = { type: 'complete' as const, id: '3', at };
const move = { type: 'move' as const, id: '4', to: 1 };
const reschedule = { type: 'reschedule' as const, id: '1', date: '2027-01-03' };

function device() {
  const disk = {
    value: structuredClone(fixture) as unknown,
    writes: 0,
    writeError: false,
    readError: false,
    delay: Promise.resolve(),
  };
  const api: Pick<DesktopApi, 'get' | 'put'> = {
    async get<T>(area: string, key: string) {
      if (area !== 'schedule' || key !== 'agenda' || disk.readError) throw Error();
      return structuredClone(disk.value) as T | null;
    },
    async put(area, key, value) {
      if (area !== 'schedule' || key !== 'agenda' || disk.writeError) throw Error();
      await disk.delay;
      disk.writes++;
      disk.value = structuredClone(value);
    },
  };
  return { api, disk, store: scheduleStore(api) };
}

it('does not persist empty state or start work until an explicit change', async () => {
  const { disk, store } = device();
  disk.value = null;
  expect(await store.refresh()).toBe(true);
  expect(store.snapshot().data).toEqual(emptySchedule());
  expect(disk.writes).toBe(0);
  const release = store.guardDraft();
  expect(await store.flush()).toBe(false);
  release();
  expect(await store.flush()).toBe(true);
  expect(await store.commit({ type: 'project', value: fixture.projects[0] })).toBe(true);
  expect(disk.value).toEqual({ ...fixture, plans: [] });
});

it('shares a snapshot, waits for all in-flight writes and serializes refreshes behind saves', async () => {
  const { api, disk, store } = device();
  expect(scheduleStore(api)).toBe(store);
  await store.refresh();
  let release!: () => void;
  disk.delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  const changes = [store.commit(finish), store.refresh(), store.commit(move)];
  let settled = false;
  const closing = store.flush().then((ok) => {
    settled = true;
    return ok;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);
  expect(store.snapshot().data).toEqual(fixture);
  release();
  expect(await Promise.all(changes)).toEqual([true, true, true]);
  expect(await closing).toBe(true);
  expect(disk.writes).toBe(2);
  const result = store.snapshot().data!;
  expect(result.plans[1].id).toBe('4');
  expect(indexSchedule(result).progress.get('p')).toEqual({ done: 4, total: 7 });
  expect(disk.value).toEqual(result);
  expect(await store.undo()).toBe(false);
});

it('never projects an unconfirmed undo, keeps the last good progress and supports retry', async () => {
  const { disk, store } = device();
  await store.refresh();
  expect(indexSchedule(store.snapshot().data!).progress.get('p')).toEqual({ done: 3, total: 7 });
  await store.commit(finish);
  const completed = store.snapshot().data!;
  expect(indexSchedule(completed).progress.get('p')).toEqual({ done: 4, total: 7 });
  disk.writeError = true;
  expect(await store.undo()).toBe(false);
  expect(await store.flush()).toBe(false);
  expect(store.snapshot().data).toBe(completed);
  expect(disk.value).toEqual(completed);
  await store.refresh();
  expect(store.snapshot().error?.message).toContain('撤销失败');
  disk.writeError = false;
  expect(await store.undo()).toBe(true);
  expect(await store.flush()).toBe(true);
  expect(disk.value).toEqual(fixture);
  expect(await store.undo()).toBe(false);
});

it('waits for a single date write, ignores a same-day drop and can undo to the exact original date', async () => {
  const { disk, store } = device();
  await store.refresh();
  const before = store.snapshot().data!;
  let release!: () => void;
  disk.delay = new Promise<void>((resolve) => (release = resolve));
  const saving = store.commit(reschedule, before);
  const closing = store.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(store.snapshot().data).toBe(before);
  expect(store.snapshot().saving).toBe(true);
  expect(disk.writes).toBe(0);
  release();
  expect(await saving).toBe(true);
  expect(await closing).toBe(true);
  const moved = store.snapshot().data!;
  expect(moved.plans[1]).toEqual({ ...fixture.plans[1], date: reschedule.date });
  expect(store.snapshot().undo?.action).toEqual({ ...reschedule, date: fixture.plans[1].date });
  await store.commit(reschedule, moved);
  expect(disk.writes).toBe(1);
  expect(store.snapshot().data).toBe(moved);
  disk.writeError = true;
  expect(await store.undo()).toBe(false);
  expect(await store.flush()).toBe(false);
  expect(store.snapshot().data).toBe(moved);
  disk.writeError = false;
  expect(await store.undo()).toBe(true);
  expect(disk.value).toEqual(fixture);
  expect(disk.writes).toBe(2);
  expect(store.snapshot().undo).toBeNull();
});

it('checks the drag snapshot and the disk revision for both rescheduling and undo', async () => {
  const { disk, store } = device();
  await store.refresh();
  const before = store.snapshot().data!;
  disk.writeError = true;
  expect(await store.commit(reschedule, before)).toBe(false);
  expect(store.snapshot().data).toBe(before);
  expect(store.snapshot().undo).toBeNull();
  expect(await store.flush()).toBe(false);
  disk.writeError = false;
  const external = { ...fixture, plans: fixture.plans.slice(1) };
  disk.value = external;
  expect(await store.commit(reschedule, before)).toBe(false);
  expect(store.snapshot().error?.kind).toBe('read');
  expect(disk.writes).toBe(0);
  await store.refresh();
  expect(await store.commit(reschedule, before)).toBe(false);
  expect(disk.value).toEqual(external);
  expect(await store.commit(reschedule, store.snapshot().data!)).toBe(true);
  disk.value = fixture;
  expect(await store.undo()).toBe(false);
  expect(disk.writes).toBe(1);
  expect(disk.value).toEqual(fixture);
  expect(store.snapshot().error?.kind).toBe('read');
  expect(await store.flush()).toBe(false);
});

it.each([true, false])(
  'flush covers rapid toggles of one leaf and stops on failure (fail=%s)',
  async (fail) => {
    const { disk, store, api } = device();
    await store.refresh();
    const base = store.snapshot().data!;
    let release!: () => void;
    disk.delay = new Promise<void>((resolve) => (release = resolve));
    const put = api.put;
    let calls = 0;
    api.put = async (...args) => {
      calls++;
      await disk.delay;
      if (fail && calls === 1) throw Error();
      return put(...args);
    };
    store.toggle('3', base);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    const closing = store.flush();
    store.toggle('4', base);
    store.toggle('3', base);
    expect(store.snapshot().data).toBe(base);
    release();
    expect(await closing).toBe(!fail);
    expect(calls).toBe(fail ? 1 : 2);
    expect(disk.value).toEqual(fixture);
    expect(store.snapshot().data).toEqual(fixture);
    expect(store.snapshot().saving).toBe(false);
    if (fail) {
      expect(store.snapshot().error?.kind).toBe('save');
      store.dismiss();
      store.toggle('3', base);
      expect(await store.flush()).toBe(true);
      expect(calls).toBe(2);
      expect(store.snapshot().data?.plans[3].completedAt).toBeTruthy();
    } else {
      expect(store.snapshot().error).toBeNull();
      expect(await store.undo()).toBe(true);
      expect(store.snapshot().data?.plans[3].completedAt).toBeTruthy();
    }
  },
);

it('returns to original order on failure and permits a deliberate dismissal', async () => {
  const { disk, store } = device();
  await store.refresh();
  disk.writeError = true;
  expect(await store.commit(move)).toBe(false);
  expect(disk.value).toEqual(fixture);
  expect(store.snapshot().data).toEqual(fixture);
  expect(store.snapshot().error?.message).toContain('恢复原顺序');
  expect(await store.flush()).toBe(false);
  store.dismiss();
  expect(await store.flush()).toBe(true);
});

it('blocks closing if the write preflight fails, then unlocks without enabling unsafe writes', async () => {
  const { store, disk } = device();
  await store.refresh();
  disk.readError = true;
  expect(await store.commit(finish)).toBe(false);
  expect(await store.flush()).toBe(false);
  store.dismiss();
  expect(await store.flush()).toBe(true);
  expect(store.snapshot().error?.kind).toBe('read');
  expect(await store.commit(finish)).toBe(false);
  expect(disk.writes).toBe(0);
  disk.readError = false;
  expect(await store.refresh()).toBe(true);
  expect(await store.commit(finish)).toBe(true);
});

it('rejects stale edits and never overwrites another revision during undo', async () => {
  const { disk, store } = device();
  await store.refresh();
  const previous = store.snapshot().data!;
  await store.commit(finish);
  expect(await store.commit(move, previous)).toBe(false);
  const external = { ...fixture, plans: fixture.plans.slice(1) };
  disk.value = external;
  expect(await store.undo()).toBe(false);
  expect(disk.value).toEqual(external);
  expect(disk.writes).toBe(1);
  expect(await store.refresh()).toBe(true);
  expect(store.snapshot().data).toEqual(external);
  expect(await store.undo()).toBe(false);
});

it('keeps a good snapshot after unavailable, damaged, missing and unsupported records', async () => {
  const { store, disk } = device();
  disk.readError = true;
  expect(await store.refresh()).toBe(false);
  expect(await store.commit(finish)).toBe(false);
  disk.readError = false;
  await store.refresh();
  for (const bad of [
    null,
    { version: 2, plans: [] },
    { ...fixture, version: 99 },
    { ...fixture, projects: [] },
  ]) {
    disk.value = bad;
    expect(await store.refresh()).toBe(false);
    expect(store.snapshot().data).toEqual(fixture);
    expect(await store.commit(move)).toBe(false);
    expect(disk.value).toEqual(bad);
    disk.value = fixture;
    expect(await store.refresh()).toBe(true);
  }
  expect(disk.writes).toBe(0);
});

it('reads progress and sibling order after restarting against an isolated disk copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'schedule-'));
  try {
    const path = join(dir, 'record.json');
    await writeFile(path, JSON.stringify(fixture));
    function reopen() {
      return scheduleStore({
        async get<T>() {
          return JSON.parse(await readFile(path, 'utf8')) as T;
        },
        async put(_area, _key, value) {
          await writeFile(path, JSON.stringify(value));
        },
      });
    }
    const first = reopen();
    await first.refresh();
    await first.commit(move);
    await first.commit(finish);
    const second = reopen();
    expect(await second.refresh()).toBe(true);
    expect(second.snapshot().data).toEqual(first.snapshot().data);
    expect(indexSchedule(second.snapshot().data!).progress.get('p')).toEqual({ done: 4, total: 7 });
    expect(second.snapshot().data!.plans[1].id).toBe('4');
    await second.commit({ ...finish, at: null });
    const third = reopen();
    await third.refresh();
    expect(indexSchedule(third.snapshot().data!).progress.get('p')).toEqual({ done: 3, total: 7 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

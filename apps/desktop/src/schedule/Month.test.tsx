// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DesktopApi } from '../bridge';
import { emptySchedule, type ScheduleData } from './model';
import { Schedule } from './Schedule';
import { makePlan, makeProject } from './Editor';
import { HomeSchedule } from './HomeSchedule';
import { scheduleStore } from './store';

let root: Root;
let host: HTMLDivElement;
let disk: ScheduleData;
let api: Pick<DesktopApi, 'get' | 'put'>;
const write = vi.fn(async (_area: string, _key: string, data: unknown) => {
  disk = structuredClone(data) as ScheduleData;
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-03T12:00:00'));
  // jsdom has the dialog element, but no modal lifecycle.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  disk = emptySchedule();
  api = {
    get: async <T,>() => structuredClone(disk) as T,
    put: write,
  };
  write.mockClear();
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(active = true, summary = false) {
  await act(async () => {
    root.render(
      <>
        <Schedule api={api as DesktopApi} active={active} goHome={vi.fn()} newChat={vi.fn()} />
        {summary && <HomeSchedule api={api as DesktopApi} active={false} goSchedule={vi.fn()} />}
      </>,
    );
  });
}

function button(text: string, region: ParentNode = host) {
  const element = Array.from(region.querySelectorAll('button')).find(
    (el) => el.textContent === text || el.getAttribute('aria-label') === text,
  );
  if (!element) throw new Error('Missing button ' + text);
  return element;
}

async function click(text: string, region?: ParentNode) {
  await act(async () => button(text, region).click());
}

async function key(key: string) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

function get<T extends HTMLElement = HTMLElement>(selector: string) {
  const element = host.querySelector<T>(selector);
  if (!element) throw new Error('Missing ' + selector);
  return element;
}

async function fill(selector: string, value: string) {
  const input = get<HTMLInputElement>('dialog[open] ' + selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const cell = (date: string) => get('[data-day="' + date + '"]');
const details = () => get('[aria-label="当日日程"]');
const title = 'input[required]';
const date = 'input[type=date]';

it('opens the current month by date and keeps the original list filters available', async () => {
  await mount();
  await click('按日期');
  expect(host.querySelectorAll('[data-day]')).toHaveLength(35);
  expect(host.querySelector('[data-selected="true"]')?.getAttribute('data-day')).toBe('2026-12-03');
  await click('列表');
  for (const filter of ['近期', '单日', '全部', '未排期']) {
    await click(filter);
    expect(button(filter).getAttribute('aria-pressed')).toBe('true');
  }
  await click('月历');
  expect(host.querySelector('[aria-current="date"]')?.textContent).toContain('3');
  expect(document.activeElement).toBe(button('列表'));
  await click('列表');
  expect(button('未排期').getAttribute('aria-pressed')).toBe('true');
  expect(write).not.toHaveBeenCalled();
});

it('keeps keyboard focus through year and month boundaries and restores it on Escape', async () => {
  vi.setSystemTime(new Date('2026-12-31T12:00:00'));
  await mount();
  await click('按日期');
  button('查看 2026-12-31 的日程').focus();
  await key('ArrowRight');
  expect(document.activeElement).toBe(button('查看 2027-01-01 的日程'));
  expect(cell('2026-12-31').querySelector('[aria-current=date]')).toBeTruthy();
  await key('PageDown');
  await key('ArrowDown');
  const trigger = button('查看 2027-02-08 的日程');
  expect(document.activeElement).toBe(trigger);
  await act(async () => trigger.click());
  expect(document.activeElement).toBe(button('返回月历'));
  await key('Escape');
  expect(document.activeElement).toBe(trigger);
  await click('今天');
  expect(cell('2026-12-31').dataset.selected).toBe('true');
  expect(write).not.toHaveBeenCalled();
});

it('creates on a neighboring day, follows edits, and only deletes on confirmation', async () => {
  await mount();
  await click('按日期');
  expect(cell('2027-01-01').dataset.outside).toBe('true');
  await click('在 2027-01-01 添加日程');
  expect(get<HTMLInputElement>('dialog ' + date).value).toBe('2027-01-01');
  expect(document.activeElement).toBe(get('dialog ' + title));
  await fill(title, '取消这条');
  await click('取消');
  expect(write).not.toHaveBeenCalled();

  await click('在 2027-01-01 添加日程');
  await fill(title, '整理画册');
  await click('创建');
  expect(write).toHaveBeenCalledWith('schedule', 'agenda', disk);
  expect(disk.plans[0]).toMatchObject({ title: '整理画册', date: '2027-01-01', projectId: null });
  expect(cell('2027-01-01').dataset.selected).toBe('true');
  await click('编辑「整理画册」', cell('2027-01-01'));
  await fill(title, '装订画册');
  await fill(date, '2028-02-29');
  await click('保存');
  expect(cell('2028-02-29').dataset.selected).toBe('true');
  expect(document.activeElement).toBe(button('查看 2028-02-29 的日程'));
  await click('编辑「装订画册」', cell('2028-02-29'));
  await click('删除日程');
  await click('返回');
  expect(write).toHaveBeenCalledTimes(2);
  await click('删除日程');
  await click('确认删除');
  expect(write).toHaveBeenCalledTimes(3);
  expect(disk.plans).toEqual([]);
  await click('查看 2028-02-29 的日程');
  expect(details().textContent).toContain('当天暂无日程');
});

it('keeps project scope and all levels on a busy day, with completion only for leaves', async () => {
  const project = { ...makeProject(), title: '布置阳台' };
  const parent = { ...makePlan(project.id, null, '2026-12-03'), title: '准备花箱' };
  disk.projects.push(project);
  disk.plans.push(
    parent,
    ...Array.from({ length: 15 }, (_, i) => ({
      ...makePlan(project.id, parent.id, parent.date),
      title: '核对尺寸 ' + i,
    })),
    { ...makePlan(null, null, parent.date), title: '周末骑行' },
  );
  await mount(true, true);
  const summary = get('[aria-label="日程摘要"]');
  expect(summary.textContent).toContain('0/15');
  await click('按日期查看');
  const busy = cell(parent.date);
  expect(busy.textContent).toContain(parent.title);
  expect(busy.querySelectorAll('[role=checkbox]')).toHaveLength(14);
  await click('编辑「准备花箱」', busy);
  await click('删除计划');
  expect(get('dialog p').textContent).toContain('15 项计划');
  await click('返回');
  await click('取消');
  expect(write).not.toHaveBeenCalled();
  await click('还有 1 项', busy);
  expect(details().textContent).not.toContain('周末骑行');
  expect(details().textContent).toContain('核对尺寸 14');
  expect(details().querySelectorAll('[role=checkbox]')).toHaveLength(15);
  const leaf = details().querySelector<HTMLElement>('[role=checkbox]')!;
  await act(async () => leaf.click());
  expect(disk.plans[1].completedAt).toBeTruthy();
  expect(summary.textContent).toContain('1/15');
  expect(leaf.getAttribute('aria-checked')).toBe('true');
  await act(async () => leaf.click());
  expect(disk.plans[1].completedAt).toBeNull();
  expect(summary.textContent).toContain('0/15');

  await click('添加日程', details());
  expect(get<HTMLInputElement>('dialog ' + date).value).toBe(parent.date);
  expect(get('dialog select').textContent).toContain(project.title);
  await fill(title, '选择种子');
  await click('创建');
  expect(disk.plans.at(-1)).toMatchObject({ projectId: project.id, date: parent.date });
  expect(cell(parent.date).dataset.selected).toBe('true');
});

it('keeps the draft on a failed write and allows clearing its date without leaving the month', async () => {
  await mount();
  await click('按日期');
  await click('在 2026-12-09 添加日程');
  await fill(title, '修理风筝');
  write.mockRejectedValueOnce(new Error('unavailable'));
  await click('创建');
  expect(get('dialog [role=alert]').textContent).toContain('保存失败');
  expect(disk.plans).toHaveLength(0);
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe('修理风筝');
  await click('清除日期和时间');
  await click('创建');
  expect(host.querySelector('dialog[open]')).toBeNull();
  expect(get('[aria-label="月历"]').textContent).not.toContain('修理风筝');
  await click('查看未排期');
  expect(button('编辑「修理风筝」')).toBeDefined();
});

it.each(['filter', 'project link'])(
  'clears a stale undated notice on a scope change via %s',
  async (via) => {
    const project = { ...makeProject(), title: '阳台' };
    disk.projects.push(project);
    disk.plans.push({ ...makePlan(project.id, null, '2026-12-03'), title: '选花盆' });
    await mount();
    await click('按日期');
    await click('在 2026-12-03 添加日程');
    await fill(title, '散步');
    await click('清除日期和时间');
    await click('创建');
    expect(button('查看未排期')).toBeDefined();

    const scope = get<HTMLSelectElement>('[aria-label="选择项目或独立日程"]');
    if (via === 'filter') {
      await act(async () => {
        scope.value = 'id:' + project.id;
        scope.dispatchEvent(new Event('change', { bubbles: true }));
      });
    } else {
      await click('按项目');
      await click('按日期查看');
    }
    expect(scope.value).toBe('id:' + project.id);
    expect(cell('2026-12-03').textContent).toContain('选花盆');
    expect(host.textContent).not.toContain('查看未排期');
    expect(write).toHaveBeenCalledOnce();
  },
);

it('preserves an in-progress calendar draft when hidden and releases its guard on cancel', async () => {
  await mount();
  await click('按日期');
  await click('在 2026-12-09 添加日程');
  await fill(title, '草稿');
  await mount(false);
  expect(host.querySelector('dialog[open]')).toBeNull();
  expect(await scheduleStore(api).flush()).toBe(false);
  await mount();
  expect(get<HTMLInputElement>('dialog[open] ' + title).value).toBe('草稿');
  await click('取消');
  expect(await scheduleStore(api).flush()).toBe(true);
  expect(write).not.toHaveBeenCalled();
});

it('fits the preview to the month viewport without truncating the selected day list', async () => {
  const day = '2026-12-03';
  disk.plans.push(
    ...Array.from({ length: 12 }, (_, i) => ({
      ...makePlan(null, null, day),
      title: '画册第 ' + (i + 1) + ' 页',
    })),
  );
  const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1192);
  const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(844);
  let measure: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        measure = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const resize = async (w: number, h: number) => {
    width.mockReturnValue(w);
    height.mockReturnValue(h);
    await act(async () => measure());
  };
  await mount();
  await click('按日期');
  const busy = cell(day);
  const preview = () => busy.querySelectorAll('[role=checkbox]');
  expect(preview()).toHaveLength(12);
  button('编辑「画册第 9 页」', busy).focus();
  await resize(1192, 664);
  expect(preview()).toHaveLength(8);
  expect(document.activeElement).toBe(button('查看 2026-12-03 的日程'));
  await click('还有 4 项', busy);
  await resize(1024, 664);
  expect(get('[role=grid]').hidden).toBe(true);
  expect(details().querySelectorAll('[role=checkbox]')).toHaveLength(12);
  await click('编辑「画册第 12 页」', details());
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe('画册第 12 页');
  await click('取消');
  await resize(0, 0);
  expect(preview()).toHaveLength(8);
  await resize(1024, 844);
  await key('Escape');
  expect(get('[role=grid]').hidden).toBe(false);
  expect(preview()).toHaveLength(12);
  expect(document.activeElement).toBe(button('查看 2026-12-03 的日程'));
  expect(write).not.toHaveBeenCalled();
});

it('defaults to fifteen before measurement and excludes the weekday row at the height boundary', async () => {
  vi.stubGlobal('ResizeObserver', undefined);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1024);
  const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(0);
  const day = '2026-12-03';
  disk.plans.push(
    ...Array.from({ length: 19 }, (_, i) => ({
      ...makePlan(null, null, day),
      title: '归档照片 ' + i,
    })),
  );
  await mount();
  await click('按日期');
  expect(button('还有 4 项', cell(day))).toBeDefined();
  for (const [available, limit] of [
    [680, 8],
    [681, 15],
    [632, 8],
    [812, 15],
  ]) {
    height.mockReturnValue(available + 32);
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(cell(day).querySelectorAll('[role=checkbox]')).toHaveLength(limit);
    expect(button('还有 ' + (19 - limit) + ' 项', cell(day))).toBeDefined();
  }
});

it('uses the calendar container width and offers every action below a compact month', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  const day = '2026-12-04';
  disk.plans.push(
    ...Array.from({ length: 21 }, (_, i) => ({
      ...makePlan(null, null, day),
      title: '读书笔记 ' + i,
    })),
  );
  await mount();
  await click('按日期');
  expect(details().textContent).toContain('当天暂无日程');
  await click('查看 2026-12-04 的日程');
  expect(details().querySelectorAll('[role=checkbox]')).toHaveLength(21);
  await click('标记完成「读书笔记 20」', details());
  expect(disk.plans.at(-1)?.completedAt).toBeTruthy();
  await click('编辑「读书笔记 20」', details());
  await click('删除日程');
  await click('确认删除');
  expect(details().querySelectorAll('[role=checkbox]')).toHaveLength(20);
  await click('添加日程', details());
  expect(get<HTMLInputElement>('dialog ' + date).value).toBe(day);
});

it('shows a stale snapshot read-only until storage can be read again', async () => {
  disk.plans.push({ ...makePlan(null, null, '2026-12-03'), title: '整理花架' });
  await mount();
  await click('按日期');
  vi.spyOn(api, 'get').mockRejectedValueOnce(new Error('unavailable'));
  await act(async () => {
    await scheduleStore(api).refresh();
  });
  const today = cell('2026-12-03');
  await click('标记完成「整理花架」', today);
  await click('编辑「整理花架」', today);
  await click('在 2026-12-03 添加日程');
  expect(write).not.toHaveBeenCalled();
  expect(host.querySelector('dialog')).toBeNull();
  await click('重新读取');
  await click('标记完成「整理花架」', today);
  expect(write).toHaveBeenCalledOnce();
});

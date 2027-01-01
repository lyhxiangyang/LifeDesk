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
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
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
  Reflect.deleteProperty(document, 'elementFromPoint');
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

function planTitle(text: string, region: ParentNode) {
  const title = Array.from(region.querySelectorAll('span')).find((el) => el.textContent === text);
  if (!title) throw new Error('Missing title ' + text);
  return title;
}

// Let each click settle separately. A fast write can finish before the browser's dblclick.
async function pointerClicks(target: HTMLElement, ...counts: number[]) {
  for (const detail of counts) {
    await act(async () => {
      for (const type of ['mousedown', 'mouseup', 'click']) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, detail }));
      }
    });
    if (detail === 2) {
      await act(async () => {
        target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail }));
      });
    }
  }
}

async function advance(ms = 550) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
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

const original = '2026-12-03';
const neighbor = '2027-01-01';

function dragDriver(source: HTMLButtonElement) {
  const grid = get('[role=grid]');
  vi.spyOn(source, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 90, 140, 20));
  for (const element of [grid, grid.parentElement!])
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 500));
  const hit = vi.fn((): Element | null => cell(neighbor));
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
  const capture = vi.fn();
  source.setPointerCapture = capture;
  const frames = vi.fn((callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 16),
  );
  vi.stubGlobal('requestAnimationFrame', frames);
  vi.stubGlobal('cancelAnimationFrame', window.clearTimeout);
  async function pointer(type: string, x = 40, y = 100, init?: PointerEventInit) {
    await act(async () => {
      source.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          pointerId: 4,
          pointerType: 'mouse',
          isPrimary: true,
          ...init,
        }),
      );
    });
  }
  return { pointer, hit, frames, capture };
}

async function context(target: HTMLElement) {
  await act(async () => {
    target.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }),
    );
  });
}
function menu() {
  const element = document.querySelector<HTMLElement>('[role=menu]');
  if (!element) throw new Error('Missing month menu');
  return element;
}

it('keeps the six-pixel click window, coalesces moves and hits the final date again on release', async () => {
  const plan = { ...makePlan(null, null, original), title: '布置书架', time: '09:05' };
  disk.plans.push(plan);
  await mount();
  await click('按日期');
  const source = button('编辑「布置书架」', cell(original));
  const { pointer, hit, frames, capture } = dragDriver(source);
  await pointer('pointerdown');
  await pointer('pointermove', 46);
  await pointer('pointerup', 46);
  expect(capture).not.toHaveBeenCalled();
  await pointerClicks(source, 1);
  await pointer('pointerdown');
  await pointer('pointermove', 47);
  await pointer('pointermove', 120);
  await pointer('pointermove', 225);
  expect(capture).toHaveBeenCalledWith(4);
  expect(frames).toHaveBeenCalledOnce();
  hit.mockReturnValue(cell('2026-12-04'));
  await advance(16);
  expect(cell('2026-12-04').hasAttribute('data-drop')).toBe(true);
  expect(document.querySelector('[data-date-drag]')?.textContent).toContain('12 月 4 日');
  expect(cell(original).querySelector('[data-lift]')).toBe(source.parentElement);
  expect(write).not.toHaveBeenCalled();
  hit.mockReturnValue(button('在 ' + neighbor + ' 添加日程', cell(neighbor)));
  await pointer('pointerup', 380);
  await act(async () => {
    button('在 ' + neighbor + ' 添加日程', cell(neighbor)).dispatchEvent(
      new MouseEvent('click', { bubbles: true, detail: 1 }),
    );
  });
  await advance();
  expect(host.querySelector('dialog,[data-lift],[data-drop]')).toBeNull();
  expect(document.querySelector('[data-date-drag]')).toBeNull();
  expect(write).toHaveBeenCalledOnce();
  expect(disk.plans).toEqual([{ ...plan, date: neighbor }]);
  expect(cell(original).dataset.selected).toBe('true');
  expect(get('footer').textContent).toContain('已移至 2027 年 1 月 1 日');
  await click('撤销');
  expect(disk.plans).toEqual([plan]);
});

it('cancels without click-through, discards pending pairs and accepts the next new press', async () => {
  disk.plans.push({ ...makePlan(null, null, original), title: '看展' });
  await mount();
  await click('按日期');
  const source = button('编辑「看展」', cell(original));
  const { pointer, hit } = dragDriver(source);
  for (const interrupt of [
    () => hit.mockReturnValueOnce(cell(original)),
    () => hit.mockReturnValueOnce(get('[role=columnheader]')),
    () => hit.mockReturnValueOnce(null),
    () => key('Escape'),
    () => context(source),
    () => window.dispatchEvent(new Event('blur')),
    () => window.dispatchEvent(new Event('resize')),
    () => pointer('pointercancel'),
    () => pointer('lostpointercapture'),
  ]) {
    await pointer('pointerdown');
    await pointer('pointermove', 180);
    await interrupt();
    await pointer('pointerup', 180);
    await act(async () => {
      source.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));
    });
    await advance();
    expect(document.querySelector('dialog,[role=menu],[data-date-drag],[data-lift]')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  }
  await pointer('pointerdown');
  await pointer('pointerup');
  await pointerClicks(source, 1, 2, 3, 4);
  expect(write).toHaveBeenCalledTimes(2);
});

it('clamps only the card at compact edges, preserving the pointer hit and grab offset', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  vi.stubGlobal('innerWidth', 360);
  disk.plans.push({ ...makePlan(null, null, original), title: '画展' });
  await mount();
  await click('按日期');
  const { pointer, hit } = dragDriver(button('编辑「画展」', details()));
  await pointer('pointerdown');
  for (const [x, left] of [
    [358, 212],
    [3, 8],
    [160, 130],
  ]) {
    await pointer('pointermove', x);
    await advance(16);
    expect(hit).toHaveBeenLastCalledWith(x, 100);
    const card = document.querySelector<HTMLElement>('[data-date-drag]')!;
    expect(card.style.transform).toContain('translate3d(' + left + 'px,');
    expect(card.textContent).toContain('2027 年 1 月 1 日');
  }
  await pointer('pointercancel');
  expect(write).not.toHaveBeenCalled();
});

it.each([1200, 1024, 420])(
  'only starts a day-list drag when a grid is visible at %dpx',
  async (width) => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
    const plan = { ...makePlan(null, null, original), title: '查看书单' };
    disk.plans.push(plan);
    await mount();
    await click('按日期');
    await click('查看 ' + original + ' 的日程');
    const source = button('编辑「查看书单」', details());
    const { pointer, capture } = dragDriver(source);
    for (const init of [
      { pointerType: 'touch' },
      { ctrlKey: true },
      { button: 2 },
      { isPrimary: false },
    ]) {
      await pointer('pointerdown', 40, 100, init);
      await pointer('pointermove', 280);
      await pointer('pointerup', 280);
    }
    expect(capture).not.toHaveBeenCalled();
    await pointer('pointerdown');
    await pointer('pointermove', 280, 495);
    await advance(16);
    await pointer('pointerup', 280, 480);
    const visible = width !== 1024;
    expect(write).toHaveBeenCalledTimes(visible ? 1 : 0);
    const grid = get('[role=grid]');
    expect((width < 840 ? grid.parentElement! : grid).scrollTop > 0).toBe(visible);
    expect(details().textContent).toContain(visible ? '当天暂无日程' : plan.title);
  },
);

it('uses the actual menu day, restores focus and keeps outside clicks and Escape inside the overlay', async () => {
  disk.plans.push({ ...makePlan(null, null, original), title: '学习画画' });
  await mount();
  await click('按日期');
  await click('查看 ' + original + ' 的日程');
  const source = button('编辑「学习画画」', details());
  await pointerClicks(source, 1);
  await context(source);
  expect(menu().textContent).toContain('12 月 3 日 周四');
  expect(document.activeElement).toBe(button('创建待办', menu()));
  expect(button('设为今日', menu()).disabled).toBe(true);
  await key('ArrowDown');
  expect(document.activeElement).toBe(button('设为完成', menu()));
  await key('Escape');
  expect(document.activeElement).toBe(source);
  await pointerClicks(source, 2);
  await advance();
  expect(write).not.toHaveBeenCalled();
  await act(async () => {
    source.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }),
    );
  });
  expect(menu().hasAttribute('data-keyboard')).toBe(true);
  await key('End');
  expect(document.activeElement).toBe(button('删除', menu()));
  await key('ArrowDown');
  expect(document.activeElement).toBe(button('创建待办', menu()));
  await act(async () => menu().parentElement!.click());
  expect(document.activeElement).toBe(source);
  expect(host.querySelector('dialog')).toBeNull();
  await context(cell(neighbor));
  await click('创建待办', menu());
  expect(get<HTMLInputElement>('dialog ' + date).value).toBe(neighbor);
  await click('取消');
  expect(write).not.toHaveBeenCalled();
});

it('keeps the menu on the original day, toggles only leaves and routes delete to the existing confirmation', async () => {
  const project = { ...makeProject(), title: '新书展' };
  const parent = { ...makePlan(project.id, null, neighbor), title: '准备展位' };
  const child = { ...makePlan(project.id, parent.id, original), title: '预订展架' };
  disk.projects.push(project);
  disk.plans.push(parent, child);
  await mount();
  await click('按日期查看');
  const source = button('编辑「准备展位」', cell(neighbor));
  await context(source);
  expect(button('设为完成', menu()).disabled).toBe(true);
  await click('创建待办', menu());
  expect(get<HTMLInputElement>('dialog ' + date).value).toBe(neighbor);
  expect(get('dialog select').textContent).toContain(project.title);
  await click('取消');
  await context(source);
  await click('删除', menu());
  expect(get('dialog p').textContent).toContain('及其中的 1 项计划');
  expect(document.activeElement).toBe(button('取消'));
  await click('取消');
  expect(host.querySelector('dialog')).toBeNull();
  expect(write).not.toHaveBeenCalled();
  await context(source);
  await click('设为今日', menu());
  expect(disk.plans).toEqual([{ ...parent, date: original }, child]);
  await click('撤销');
  const leaf = button('编辑「预订展架」', cell(original));
  for (const text of ['设为完成', '设为未完成']) {
    await context(leaf);
    await click(text, menu());
  }
  expect(write).toHaveBeenCalledTimes(4);
  expect(disk.plans).toEqual([parent, child]);
  await context(button('编辑「准备展位」', cell(neighbor)));
  await click('删除', menu());
  await click('确认删除');
  expect(disk.plans).toEqual([]);
});

it('waits for a mouse single click, cancels on the second press and edits touch immediately', async () => {
  const plan = { ...makePlan(null, null, '2026-12-03'), title: '理书' };
  disk.plans.push(plan);
  await mount();
  await click('按日期');
  const text = planTitle(plan.title, cell(plan.date));
  await pointerClicks(text, 1);
  await advance(450);
  expect(host.querySelector('dialog')).toBeNull();
  text.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: 2 }));
  // WebKit removes the clicked button's focus before dispatching the next click.
  text.closest('button')!.blur();
  await advance();
  expect(host.querySelector('dialog')).toBeNull();
  await pointerClicks(text, 2, 3);
  await advance();
  expect(host.querySelector('dialog')).toBeNull();
  expect(write).toHaveBeenCalledOnce();
  await pointerClicks(text, 1);
  await advance();
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe(plan.title);
  await click('取消');
  text.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
  await pointerClicks(text, 1);
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe(plan.title);
  expect(write).toHaveBeenCalledOnce();
});

it('interrupts both pending edits and click pairs on an inner scroll, then accepts fresh clicks', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  const plan = { ...makePlan(null, null, '2026-12-03'), title: '浇花' };
  disk.plans.push(plan);
  await mount();
  await click('按日期');
  const text = planTitle(plan.title, details());
  const scroller = details().parentElement!;
  await pointerClicks(text, 1);
  await advance(40);
  scroller.dispatchEvent(new Event('scroll'));
  await advance();
  expect(host.querySelector('dialog')).toBeNull();
  expect(document.activeElement).toBe(text.closest('button'));
  await pointerClicks(text, 1);
  scroller.dispatchEvent(new Event('scroll'));
  await pointerClicks(text, 2);
  expect(write).not.toHaveBeenCalled();
  await pointerClicks(text, 1, 2);
  expect(write).toHaveBeenCalledOnce();
  await pointerClicks(text, 1);
  await advance();
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe(plan.title);
});

it('ignores modified mouse clicks on titles and checkboxes while preserving detail-zero activation', async () => {
  const plan = { ...makePlan(null, null, '2026-12-03'), title: '归还图书' };
  disk.plans.push(plan);
  await mount();
  await click('按日期');
  const text = planTitle(plan.title, cell(plan.date));
  const box = button('标记完成「归还图书」', cell(plan.date));
  async function modified(target: HTMLElement, key: string, detail: number) {
    await act(async () => {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, detail, [key]: true }));
    });
  }
  for (const key of ['metaKey', 'ctrlKey', 'altKey', 'shiftKey']) {
    await modified(text, key, 1);
    await advance();
    expect(host.querySelector('dialog')).toBeNull();
    await pointerClicks(text, 1);
    await modified(text, key, 2);
    await modified(box, key, 1);
    expect(write).not.toHaveBeenCalled();
  }
  await modified(box, 'ctrlKey', 0);
  expect(write).toHaveBeenCalledOnce();
  await modified(text, 'altKey', 0);
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe(plan.title);
});

it('cancels pending edits across targets, Escape, backgrounding, navigation and inactive routes', async () => {
  const day = '2026-12-03';
  disk.plans.push(...['甲', '乙'].map((title) => ({ ...makePlan(null, null, day), title })));
  await mount();
  await click('按日期');
  const first = planTitle('甲', cell(day));
  const second = planTitle('乙', cell(day));
  await pointerClicks(first, 1);
  await pointerClicks(second, 2);
  await advance();
  expect(write).not.toHaveBeenCalled();
  expect(host.querySelector('dialog')).toBeNull();
  await pointerClicks(first, 1);
  await pointerClicks(second, 1);
  await advance();
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe('乙');
  await click('取消');
  for (const interrupt of [
    () => key('Escape'),
    () => window.dispatchEvent(new Event('blur')),
    () => document.dispatchEvent(new Event('visibilitychange')),
    () => mount(false),
  ]) {
    await pointerClicks(first, 1);
    await act(async () => {
      await interrupt();
    });
    await advance();
    expect(host.querySelector('dialog')).toBeNull();
  }
  await mount();
  await pointerClicks(first, 1);
  await click('下个月');
  await advance();
  expect(host.querySelector('dialog')).toBeNull();
  const side = planTitle('甲', get('[aria-label="项目与独立日程"]'));
  await pointerClicks(side, 1);
  await click('按项目');
  await advance();
  expect(host.querySelector('dialog')).toBeNull();
  await pointerClicks(side, 1, 2);
  expect(write).toHaveBeenCalledOnce();
  await pointerClicks(side, 1);
  await advance();
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe('甲');
});

it('accepts only the same leaf reversal while saving, with no early checkmark', async () => {
  const day = '2026-12-03';
  disk.plans.push(...['甲', '乙'].map((title) => ({ ...makePlan(null, null, day), title })));
  await mount();
  await click('按日期');
  const first = planTitle('甲', cell(day));
  const second = planTitle('乙', cell(day));
  write.mockImplementationOnce(async (_area, _key, data) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    disk = structuredClone(data) as ScheduleData;
  });
  await pointerClicks(first, 1, 2);
  await advance(50);
  await pointerClicks(second, 1, 2);
  await pointerClicks(first, 3, 4, 5, 6, 7, 8);
  expect(write).toHaveBeenCalledOnce();
  expect(cell(day).querySelector('[aria-checked=true]')).toBeNull();
  await advance(150);
  expect(await scheduleStore(api).flush()).toBe(true);
  expect(write).toHaveBeenCalledTimes(4);
  expect(
    write.mock.calls.map(([, , data]) => !!(data as ScheduleData).plans[0].completedAt),
  ).toEqual([true, false, true, false]);
  expect(disk.plans.map((plan) => plan.completedAt)).toEqual([null, null]);
  expect(host.querySelector('dialog,[role=alert]')).toBeNull();
});

it.each(['recent', 'home'])(
  'holds the same overdue item under the pointer in %s until leaving',
  async (surface) => {
    disk.plans.push(
      ...['甲', '乙', '丙'].map((title) => ({ ...makePlan(null, null, '2026-12-01'), title })),
    );
    if (surface === 'home') {
      await act(async () =>
        root.render(<HomeSchedule api={api as DesktopApi} active goSchedule={vi.fn()} />),
      );
    } else {
      await mount();
      await click('按日期');
      await click('列表');
    }
    const region = get(surface === 'home' ? '[aria-label="日程摘要"]' : 'section');
    const first = planTitle('甲', region);
    await pointerClicks(first, 1, 2);
    expect(disk.plans[0].completedAt).toBeTruthy();
    expect(region.querySelector('[role=checkbox]')?.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(first.closest('button'));
    await pointerClicks(first, 3, 4);
    expect(write).toHaveBeenCalledTimes(2);
    expect(disk.plans.every((plan) => !plan.completedAt)).toBe(true);
    await pointerClicks(first, 1, 2);
    await act(async () => {
      first.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    });
    expect(region.querySelector('[role=checkbox]')?.getAttribute('aria-label')).toContain('乙');
    expect(disk.plans[1].completedAt).toBeNull();
  },
);

it('completes and reopens the same calendar title on clicks 1–4 without editing or adding', async () => {
  const plan = { ...makePlan(null, null, '2026-12-03'), title: '整理画册'.repeat(25) };
  disk.plans.push(plan);
  await mount();
  await click('按日期');
  const busy = cell(plan.date);
  const text = planTitle(plan.title, busy);
  vi.spyOn(text.closest('button')!, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 745, 100, 19),
  );
  vi.spyOn(get('[aria-label="月历"]').parentElement!, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 56, 840, 722),
  );
  const box = busy.querySelector('[role=checkbox]')!;
  await pointerClicks(text, 1);
  expect(write).not.toHaveBeenCalled();
  expect(host.querySelector('dialog')).toBeNull();
  await pointerClicks(text, 2);
  expect(write).toHaveBeenCalledOnce();
  expect(box.getAttribute('aria-checked')).toBe('true');
  expect(get('footer').dataset.above).toBe('true');
  expect(planTitle(plan.title, busy)).toBe(text);
  await pointerClicks(text, 3, 4);
  expect(write).toHaveBeenCalledTimes(2);
  expect(disk.plans).toEqual([plan]);
  expect(host.querySelector('dialog')).toBeNull();

  await click('查看 2026-12-03 的日程');
  await pointerClicks(planTitle(plan.title, details()), 1, 2);
  expect(get('footer').dataset.above).toBe('false');
  expect(write).toHaveBeenCalledTimes(3);
  expect(box.getAttribute('aria-checked')).toBe('true');
  await click('撤销');
  expect(disk.plans).toEqual([plan]);
  await click('编辑「' + plan.title + '」', details());
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe(plan.title);
});

it('keeps the project row stable and updates the recent group and summary only after success', async () => {
  const project = { ...makeProject(), title: '阳台' };
  const parent = { ...makePlan(project.id), title: '花箱' };
  const leaf = { ...makePlan(project.id, parent.id, '2026-12-03'), title: '铺土' };
  disk.projects.push(project);
  disk.plans.push(parent, leaf, { ...makePlan(project.id), title: '浇水' });
  await mount(true, true);
  const row = get('[data-row="' + leaf.id + '"]');
  const text = planTitle(leaf.title, row);
  const summary = get('[aria-label="日程摘要"]');
  const recent = get('aside');
  await pointerClicks(text, 1);
  expect(write).not.toHaveBeenCalled();
  await pointerClicks(text, 2);
  expect(write).toHaveBeenCalledOnce();
  expect(summary.textContent).toContain('1/2');
  expect(planTitle(leaf.title, row)).toBe(text);
  expect(recent.querySelector('[aria-checked=true]')).toBeTruthy();
  write.mockRejectedValueOnce(new Error('unavailable'));
  await pointerClicks(text, 3, 4);
  expect(write).toHaveBeenCalledTimes(2);
  expect(get('[role=alert]').textContent).toContain('保存失败');
  expect(row.querySelector('[aria-checked=true]')).toBeTruthy();
  expect(summary.textContent).toContain('1/2');
  await click('知道了');
  await pointerClicks(planTitle(leaf.title, recent), 1, 2);
  expect(write).toHaveBeenCalledTimes(3);
  expect(summary.textContent).toContain('0/2');
  expect(disk.plans[0]).toEqual(parent);
  expect(disk.plans[1]).toEqual(leaf);
});

it('counts a checkbox double click once and keeps keyboard or assistive activation immediate', async () => {
  const plan = { ...makePlan(null, null, '2026-12-03'), title: '整理照片' };
  disk.plans.push(plan);
  await mount();
  const row = get('[data-schedule-scroll] [data-row]');
  const box = row.querySelector<HTMLButtonElement>('[role=checkbox]')!;
  await pointerClicks(box, 1);
  expect(write).toHaveBeenCalledOnce();
  await pointerClicks(box, 2);
  expect(write).toHaveBeenCalledOnce();
  expect(box.getAttribute('aria-checked')).toBe('true');
  await act(async () => box.click());
  expect(disk.plans).toEqual([plan]);
  expect(write).toHaveBeenCalledTimes(2);
});

it('isolates parent and grip actions and shares the leaf gesture across list filters', async () => {
  const project = { ...makeProject(), title: '展览' };
  const parent = { ...makePlan(project.id, null, '2026-12-03'), title: '策展' };
  const child = { ...makePlan(project.id, parent.id, parent.date), title: '布展' };
  const later = { ...makePlan(project.id), title: '复盘' };
  disk.projects.push(project);
  disk.plans.push(parent, child, later);
  await mount();
  const tree = get('[data-schedule-scroll]');
  await pointerClicks(button('移动「策展」', tree), 1, 2);
  await pointerClicks(planTitle(parent.title, tree), 1, 2);
  expect(tree.querySelector('[aria-expanded=false]')).toBeTruthy();
  expect(write).not.toHaveBeenCalled();
  await click('按日期');
  await pointerClicks(planTitle(parent.title, cell(parent.date)), 1, 2);
  await click('取消');
  expect(write).not.toHaveBeenCalled();
  await click('列表');
  for (const [filter, plan] of [
    ['单日', child],
    ['全部', child],
    ['未排期', later],
  ] as const) {
    await click(filter);
    const text = planTitle(plan.title, get('section'));
    await pointerClicks(text, 1, 2);
    await pointerClicks(text, 1, 2);
    expect(disk.plans).toEqual([parent, child, later]);
  }
  expect(write).toHaveBeenCalledTimes(6);
  await click('编辑「复盘」');
  expect(get<HTMLInputElement>('dialog ' + title).value).toBe(later.title);
});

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

it('keeps the upper completion feedback separate from the unscheduled notice on compact days', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  disk.plans.push({ ...makePlan(null, null, '2026-12-03'), title: '散步' });
  await mount();
  await click('按日期');
  await click('添加日程', details());
  await fill(title, '理书');
  await click('清除日期和时间');
  await click('创建');
  await pointerClicks(planTitle('散步', details()), 1, 2);
  expect(get('footer[data-above=true]').dataset.unscheduled).toBe('true');
  await click('关闭未排期提示');
  expect(get('footer[data-above=true]').dataset.unscheduled).toBeUndefined();
  expect(button('撤销')).toBeDefined();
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
  await pointerClicks(planTitle('整理花架', today), 1, 2);
  await click('编辑「整理花架」', today);
  await click('在 2026-12-03 添加日程');
  expect(write).not.toHaveBeenCalled();
  expect(host.querySelector('dialog')).toBeNull();
  await click('重新读取');
  await click('标记完成「整理花架」', today);
  expect(write).toHaveBeenCalledOnce();
});

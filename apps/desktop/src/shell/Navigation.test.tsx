// @vitest-environment jsdom
import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AssistantApi } from '../assistant';
import type { DesktopApi } from '../bridge';
import { deferredRoute } from '../deferred';
import { Library } from './library';
import { Operations } from './operations';
import { Shell } from './Shell';

let root: Root;
let compact = false;
const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const nav = () => find('nav[aria-label="主导航"]');
const button = (label: string, parent: ParentNode = document) => {
  const target = Array.from(parent.querySelectorAll('button')).find(
    (el) =>
      (el.getAttribute('aria-label') || el.textContent?.trim()) === label &&
      !el.closest('[hidden],[inert]'),
  );
  if (!target) throw new Error('Missing button ' + label);
  return target;
};
async function click(label: string, parent?: ParentNode) {
  await act(async () => button(label, parent).click());
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}
async function key(target: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }),
    );
  });
}
async function input(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

beforeEach(() => {
  compact = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: compact && query.includes('1199px'),
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mount() {
  const vault = { id: 'v', name: '种植笔记', root: 'garden' };
  const note = { vaultId: 'v', id: 'n', path: '窗台.md', version: 'v1', readOnly: false };
  const api = {
    listVaults: async () => [vault],
    scan: async () => ({ notes: [note], directories: [], skipped: [] }),
    batches: async () => [],
    listDrafts: vi.fn().mockResolvedValue([]),
    readNote: async () => ({ info: note, content: '种下小葱' }),
    indexStatus: async () => ({ pending: false, error: null, count: 1 }),
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn(),
  };
  const assistant = {
    settings: vi
      .fn()
      .mockResolvedValue({ revision: '1', services: [], bindings: [], defaultServiceId: null }),
    send: vi.fn(),
  };
  const operations = new Operations(
    api as unknown as DesktopApi,
    assistant as unknown as AssistantApi,
  );
  const library = new Library(operations.api);
  await library.start();
  const destroy = vi.fn();
  const closing = { current: null as (() => void) | null };
  await render(<Shell {...{ library, operations, closing }} native={{ destroy }} tools={{}} />);
  return { api, assistant, closing, destroy };
}

test('keeps the same navigation, editor, directory, schedule view and conversation across routes', async () => {
  const { api, assistant } = await mount();
  const primary = nav();
  const draft = find<HTMLTextAreaElement>('[aria-label="对话输入"]');
  await input(draft, '下周换盆');
  expect(api.listDrafts).not.toHaveBeenCalled();
  await click('知识库', primary);
  expect(document.activeElement?.closest('[inert]')).toBeNull();
  await click('窗台', find('[aria-label="目录"]'));
  const tab = find('.wb-tabs [aria-selected="true"]');
  expect(tab.title).toContain('窗台.md');
  const pane = find('.wb-pane[data-focused="true"]');
  const query = find<HTMLInputElement>('[aria-label="筛选目录"]');
  await input(query, '窗');
  pane.scrollTop = 113;
  await click('日程', primary);
  const project = button('按项目');
  expect(document.activeElement?.closest('[inert]')).toBeNull();
  expect(project.getAttribute('aria-pressed')).toBe('true');
  expect(tab.closest('[inert]')).not.toBeNull();
  expect(draft.closest('[inert]')).not.toBeNull();
  expect(primary.querySelector('[aria-current="page"]')?.textContent).toBe('日程');
  await click('按日期');
  const dates = button('按日期');
  await act(async () => tab.click());
  await key(draft, 'n', { ctrlKey: true });
  expect(find('[data-route]:not([inert])').dataset.route).toBe('schedule');
  await click('知识库', primary);
  expect(find('.wb-tabs [aria-selected="true"]')).toBe(tab);
  expect(tab.closest('[inert]')).toBeNull();
  expect(query.value).toBe('窗');
  expect(pane.scrollTop).toBe(113);
  expect(dates.closest('[inert]')).not.toBeNull();
  await act(async () => project.click());
  await click('日程', primary);
  expect(button('按日期')).toBe(dates);
  expect(dates.getAttribute('aria-pressed')).toBe('true');
  await click('知识库', primary);
  await click('知识库', primary);
  expect(find('[aria-label="对话输入"]')).toBe(draft);
  expect(draft.value).toBe('下周换盆');
  await click('日程', primary);
  await click('记下新知识', find('[data-route="schedule"]'));
  expect(find<HTMLTextAreaElement>('[aria-label="对话输入"]').value).toBe('');
  expect(nav()).toBe(primary);
  expect(document.querySelectorAll('[data-route]:not([inert])')).toHaveLength(1);
  expect(api.listDrafts).toHaveBeenCalledOnce();
  expect(api.list).toHaveBeenCalledOnce();
  expect(assistant.send).not.toHaveBeenCalled();
});

test('the compact drawer owns focus even when pointer activation does not focus a button', async () => {
  compact = true;
  await mount();
  const toggle = button('展开导航');
  await click('知识库', nav());
  expect(document.activeElement).toBe(toggle);
  const query = find<HTMLInputElement>('[aria-label="筛选目录"]');
  await input(query, '窗');
  await key(query, 'Escape');
  expect(query.value).toBe('');
  expect(query.closest('[inert]')).toBeNull();
  await key(query, 'Escape');
  expect(query.closest('[inert]')).not.toBeNull();
  expect(document.activeElement).toBe(toggle);
  await click('日程', nav());
  await click('展开导航');
  expect(document.activeElement).toBe(toggle);
  for (const shortcut of ['k', 'n', ',']) {
    await key(toggle, shortcut, { ctrlKey: true });
    expect(toggle.closest('[aria-modal="true"]')).not.toBeNull();
    expect(nav().querySelector('[aria-current="page"]')?.textContent).toBe('日程');
  }
  await key(document.body, 'Escape');
  expect(button('展开导航')).toBe(toggle);
  expect(find('[data-route="schedule"]').closest('[inert]')).toBeNull();
  await key(toggle, 'n', { ctrlKey: true });
  expect(find('[data-route]:not([inert])').dataset.route).toBe('chat');
});

test('a dirty schedule dialog owns shortcuts and returns intact after an intercepted close', async () => {
  const { closing, destroy, api } = await mount();
  await click('日程', nav());
  await click('添加日程', nav().parentElement!);
  const field = find<HTMLInputElement>('dialog[open] input[placeholder="日程标题"]');
  await input(field, '修剪月季');
  await key(field, 'n', { metaKey: true });
  expect(nav().closest('[inert]')).not.toBeNull();
  await act(async () => closing.current!());
  expect(find('[aria-label="退出知行空间"]').textContent).toContain('日程未能保存');
  expect(destroy).not.toHaveBeenCalled();
  await click('继续使用');
  expect(find('dialog[open] input')).toBe(field);
  expect(field.value).toBe('修剪月季');
  expect(api.put).not.toHaveBeenCalled();
  await click('取消', find('dialog[open]'));
  expect(nav().closest('[inert]')).toBeNull();
});

test('a late local import cannot mount a cancelled route, and errors support retry and back', async () => {
  let resolve!: (view: ComponentType) => void;
  const cancelled = vi.fn(() => <div />);
  const load = vi
    .fn<() => Promise<ComponentType>>()
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce(() => <p>日程已就绪</p>);
  const useRoute = deferredRoute('日程', load);
  const back = vi.fn();
  function Screen({ requested }: { requested: boolean }) {
    const { View, feedback } = useRoute(requested);
    return View ? <View /> : requested ? feedback(back) : null;
  }
  await render(<Screen requested />);
  expect(find('[role=status]').textContent).toContain('正在加载日程');
  await render(<Screen requested={false} />);
  await act(async () => resolve(cancelled));
  expect(cancelled).not.toHaveBeenCalled();
  await render(<Screen requested />);
  expect(find('[role=alert]').textContent).not.toContain('private');
  await click('返回');
  expect(back).toHaveBeenCalledOnce();
  await click('重试');
  expect(document.body.textContent).toContain('日程已就绪');
});

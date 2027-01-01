// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AssistantApi, LocalAgent, Service, Settings } from '../assistant';
import type { DesktopApi } from '../bridge';
import { reply } from '../organize/testSupport';
import { Conversation, NoteConversation } from './Conversation';
import type { ConversationProps } from './types';

const a: Service = {
  id: 'a',
  recipientId: 'first-recipient',
  name: '样本 API',
  model: 'tea-model',
  account: '小组甲',
  endpoint: 'https://example.invalid/v1/chat/completions',
  price: null,
  stream: true,
};
const b: Service = {
  ...a,
  id: 'b',
  recipientId: 'other-recipient',
  name: 'Codex',
  model: 'default',
  account: '小组乙',
  endpoint: 'assistant://codex',
  stream: false,
};
const agent: LocalAgent = {
  id: 'codex',
  name: 'Codex',
  status: 'ready',
  account: b.account,
  models: [],
  defaultModel: '',
};
const catalog: LocalAgent = {
  ...agent,
  models: ['tea-large', 'tea-small', 'tea-text'],
  defaultModel: 'tea-large',
  reasoningEfforts: {
    'tea-large': ['low', 'high', 'ultra', 'unknown'],
    'tea-small': ['low', 'medium'],
  },
  defaultEfforts: { 'tea-large': 'high', 'tea-small': 'medium' },
};
const remote = {
  ...a,
  endpoint: 'https://api.openai.com/v1/chat/completions',
  model: 'gpt-5.4-mini',
  effort: 'high',
};
const note = { id: 'n', vaultId: 'v', path: '茶叶.md', readOnly: false, version: '1' };
let root: Root;
const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const picker = () => get('[data-model-trigger]');
const effort = () => get('[data-effort-trigger]');
const level = (value: string) => get('[data-effort="' + value + '"]');
const model = (value: string) => get('[data-model="' + value + '"]');
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((el) => el.textContent === text)!;
const input = () => get<HTMLTextAreaElement>('textarea');
const submit = () => get('[aria-label="发送"]');
const local = () => get('[role="menuitemradio"][aria-label^="Codex"]');
const api = () => get('[role="menuitemradio"][aria-label^="样本 API"]');
const click = (target: HTMLElement) => act(async () => target.click());
async function refocus() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input(),
      value,
    );
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function key(key: string) {
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, addEventListener() {} }));
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(defaultServiceId: string | null, origin?: 'vault' | 'note') {
  const settings: Settings = { revision: '1', services: [a, b], bindings: [], defaultServiceId };
  const send = vi.fn<AssistantApi['send']>(async (request) => reply(request, '模拟答复'));
  const discover = vi.fn(async () => [agent]);
  const cancel = vi.fn(async () => true);
  const setRouting = vi.fn();
  const openSettings = vi.fn();
  const host: ConversationProps = {
    active: true,
    assistant: {
      settings: async () => structuredClone(settings),
      send,
      discover,
      cancel,
      setRouting,
    } as unknown as AssistantApi,
    api: {
      list: async () => [],
      get: async () => null,
      put: vi.fn(),
      remove: vi.fn(),
      search: async () => [],
      readNote: async () => ({ info: note, content: '茶叶' }),
    } as unknown as DesktopApi,
    vaults: [{ id: 'v', name: '茶叶', root: 'sample' }],
    catalogs: { v: { notes: [note], directories: [], skipped: [] } },
    chatRequest: origin === 'vault' ? { nonce: 'v', vaultId: 'v' } : null,
    recentNotes: [],
    updated: vi.fn(),
    refresh: vi.fn(),
    openNote: vi.fn(),
    openSettings,
    onBrowse: vi.fn(),
    globalSearch: vi.fn(),
    openVault: vi.fn(),
    goSchedule: vi.fn(),
  };
  await act(async () =>
    root.render(
      origin === 'note' ? (
        <NoteConversation {...host} note={{ info: note, content: '茶叶' }} close={vi.fn()} />
      ) : (
        <Conversation {...host} />
      ),
    ),
  );
  return { settings, discover, send, cancel, setRouting, openSettings, host };
}

test('reuses a successful detection for less than 60s, without renewing it on menu hits', async () => {
  const f = await mount(a.id);
  const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  await click(picker());
  await key('Escape');
  now.mockReturnValue(159_999);
  await click(picker());
  expect(local()).not.toBeNull();
  expect(f.discover).toHaveBeenCalledOnce();
  await key('Escape');
  now.mockReturnValue(160_000);
  await click(picker());
  expect(f.discover).toHaveBeenCalledTimes(2);
  const recheck = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === '重新检测 Codex',
  )!;
  f.discover.mockResolvedValueOnce([{ ...agent, status: 'unsupported', account: '' }]);
  await click(recheck);
  expect(f.discover).toHaveBeenCalledTimes(3);
  expect(local()).toBeNull();
  expect(get('[role="menu"]').textContent).toContain('Codex CLI 0.179.0 的 ChatGPT 登录');
  await key('Escape');
  await click(picker());
  expect(local()).not.toBeNull();
  expect(f.discover).toHaveBeenCalledTimes(4);
  expect(f.send).not.toHaveBeenCalled();
});

test('does not reuse a mismatched account, missing account, unavailable result or failed check', async () => {
  const f = await mount(a.id);
  f.discover
    .mockResolvedValueOnce([{ ...agent, account: '另一个账号' }])
    .mockResolvedValueOnce([{ ...agent, account: '' }])
    .mockResolvedValueOnce([{ ...agent, status: 'unavailable' }])
    .mockRejectedValueOnce({ code: 'assistantUnsupported', message: 'private' });
  for (let i = 0; i < 4; i++) {
    await click(picker());
    expect(local()).toBeNull();
    expect(get('[role="menu"]').textContent).not.toContain('private');
    await key('Escape');
  }
  await click(picker());
  expect(f.discover).toHaveBeenCalledTimes(5);
  expect(local()).not.toBeNull();
});

test('never carries readiness over to a new recipient with the same display account', async () => {
  const f = await mount(a.id);
  await click(picker());
  await key('Escape');
  f.settings.services[1] = { ...b, recipientId: 'replacement' };
  await act(async () => root.render(<Conversation key="other" {...f.host} />));
  await click(picker());
  expect(f.discover).toHaveBeenCalledTimes(2);
  await key('Escape');
  f.settings.revision = 'disabled';
  f.settings.bindings = [{ vaultId: 'v', serviceId: null, mode: 'disabled' }];
  await act(async () => root.render(<Conversation key="disabled" {...f.host} />));
  await click(picker());
  expect(f.discover).toHaveBeenCalledTimes(3);
  expect(local().disabled).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
});

test('ignores late discovery after window focus, and does not issue discovery from focus', async () => {
  const f = await mount(a.id);
  let release!: (result: LocalAgent[]) => void;
  f.discover
    .mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    )
    .mockResolvedValueOnce([{ ...agent, status: 'signedOut', account: '' }]);
  await click(picker());
  await key('Escape');
  await refocus();
  expect(f.discover).toHaveBeenCalledOnce();
  await click(picker());
  expect(f.discover).toHaveBeenCalledTimes(2);
  await act(async () => release([agent]));
  expect(local()).toBeNull();
  expect(get('[role="menu"]').textContent).toContain('未登录');
});

test('drops a fresh menu result after a transient Codex error without retrying the message', async () => {
  const f = await mount(a.id);
  await click(picker());
  await click(local());
  await type('原输入');
  f.send.mockRejectedValueOnce({ code: 'timeout' });
  await click(submit());
  expect(f.discover).toHaveBeenCalledOnce();
  await click(picker());
  expect(f.discover).toHaveBeenCalledTimes(2);
  expect(input().value).toBe('原输入');
  expect(f.send).toHaveBeenCalledOnce();
});

test('shows saved effort in the picker and rejects only the stale service', async () => {
  const f = await mount(a.id);
  f.settings.services[0] = { ...a, effort: 'high' };
  f.settings.services[1] = { ...b, effort: 'ultra' };
  f.settings.revision = '2';
  f.discover.mockResolvedValue([
    {
      ...agent,
      defaultModel: 'desk',
      models: ['desk'],
      reasoningEfforts: { desk: ['high', 'ultra'] },
    },
  ]);
  await refocus();
  await type('保留输入');
  expect(submit().disabled).toBe(true);
  expect(document.body.textContent).toContain('模型或推理强度已不可用');
  expect(effort().textContent).toBe('强度失效');
  expect(document.body.textContent).not.toContain('重新检测');
  await click(picker());
  expect(api().disabled).toBe(true);
  expect(local().textContent).toContain('强度 超高（ultra）');
  expect(local().getAttribute('aria-label')).toContain('强度 超高（ultra）');
  expect(get('[name=effort]')).toBeNull();
  await click(local());
  expect(effort().textContent).toBe('超高');
  expect(picker().textContent).toBe('desk');
  expect(submit().disabled).toBe(false);
  expect(input().value).toBe('保留输入');
  expect(f.send).not.toHaveBeenCalled();
  expect(f.setRouting).not.toHaveBeenCalled();
});

test('opens on demand, returns focus, selects Codex with no default, then posts only on Send', async () => {
  const f = await mount(null);
  await type('周三喝茶');
  expect(f.discover).not.toHaveBeenCalled();
  expect(submit().disabled).toBe(true);
  expect(document.body.textContent).toContain('下方选择本次模型，输入已保留');
  expect(document.body.textContent).not.toContain('前往设置');
  await click(picker());
  expect(f.discover).toHaveBeenCalledOnce();
  expect(local().textContent).toContain('联网');
  expect(local().textContent).toContain('助手默认');
  await key('Escape');
  expect(document.activeElement).toBe(picker());
  await key('ArrowDown');
  await key('Home');
  expect(document.activeElement).toBe(local());
  await key('ArrowDown');
  expect(document.activeElement).toBe(api());
  await key('ArrowUp');
  await click(document.activeElement as HTMLElement);
  expect(document.activeElement).toBe(picker());
  expect(picker().textContent).toBe('助手默认');
  expect(picker().getAttribute('aria-label')).toContain('本机 Codex（联网）');
  expect(picker().title).toContain(b.account);
  expect(get('header').textContent).toContain('Codex · 联网');
  expect(input().value).toBe('周三喝茶');
  expect(f.send).not.toHaveBeenCalled();
  await click(submit());
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.send.mock.calls[0][0]).toMatchObject({
    serviceId: b.id,
    recipientId: b.recipientId,
    scope: { selectedServiceId: b.id, vaultIds: [] },
    input: '周三喝茶',
    history: [],
    notes: [],
    memories: [],
  });
  await type('另一个问题');
  await click(picker());
  await click(api());
  await click(submit());
  expect(f.send.mock.calls[1][0]).toMatchObject({
    serviceId: a.id,
    recipientId: a.recipientId,
    history: [],
  });
  expect(f.setRouting).not.toHaveBeenCalled();
});

test('retains the draft when login expires or the account changes and requires a fresh explicit selection', async () => {
  const f = await mount(a.id);
  await type('草稿');
  await click(picker());
  await click(local());
  f.discover.mockResolvedValueOnce([{ ...agent, status: 'signedOut', account: '' }]);
  await refocus();
  expect(f.discover).toHaveBeenCalledOnce();
  await click(picker());
  expect(local()).toBeNull();
  await key('Escape');
  expect(get('header').textContent).toContain('未登录');
  expect(submit().disabled).toBe(true);
  expect(input().value).toBe('草稿');
  f.discover.mockResolvedValueOnce([{ ...agent, account: '另一账号' }]);
  await click(picker());
  expect(local()).toBeNull();
  await key('Escape');
  expect(document.body.textContent).toContain('账号已变化');
  expect(submit().disabled).toBe(true);
  f.settings.services[1] = { ...b, recipientId: 'rotated' };
  f.settings.revision = '2';
  await refocus();
  expect(picker().textContent).toContain('选择模型');
  expect(input().value).toBe('草稿');
  expect(submit().disabled).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
  await click(picker());
  await click(local());
  await click(submit());
  expect(f.send.mock.calls[0][0].recipientId).toBe('rotated');
});

test('disables switching during generation and never retries the previous input through a new recipient', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  const f = await mount(a.id);
  await type('草稿');
  f.send.mockReturnValueOnce(new Promise(() => {}));
  await click(submit());
  expect(picker().disabled).toBe(true);
  expect(effort().disabled).toBe(true);
  await click(get('[aria-label="停止生成"]'));
  expect(f.cancel).toHaveBeenCalledOnce();
  expect(input().value).toBe('草稿');
  expect(document.body.textContent).toContain('重试');
  await click(picker());
  await click(local());
  expect(document.body.textContent).not.toContain('重试');
  expect(f.send).toHaveBeenCalledOnce();
});

test('shows the new recipient and model on a narrow settings return without showing hidden IDs', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  const f = await mount(null);
  await type('保留草稿');
  f.settings.defaultServiceId = b.id;
  f.settings.revision = '2';
  await refocus();
  const text = get('[role="status"]').textContent;
  expect(text).toContain('Codex（联网）');
  expect(text).toContain('模型 助手默认');
  expect(text).toContain(b.account);
  expect(text).not.toContain(b.recipientId);
  expect(input().value).toBe('保留草稿');
  expect(f.send).not.toHaveBeenCalled();
});

test.each(['vault', 'note'] as const)(
  'only offers the authorized recipient in a %s and links to scope settings',
  async (origin) => {
    const f = await mount(a.id, origin);
    await type('草稿');
    await click(picker());
    expect(api().disabled).toBe(false);
    expect(local().disabled).toBe(true);
    await click(local());
    expect(f.send).not.toHaveBeenCalled();
    const path = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('AI 读取范围'),
    )!;
    await click(path);
    expect(f.openSettings).toHaveBeenCalledWith('scope');
    expect(input().value).toBe('草稿');
    expect(f.setRouting).not.toHaveBeenCalled();
  },
);

test.each([
  ['assistantSignedOut', 'Codex 未登录'],
  ['assistantUnsupported', 'Codex 暂不支持'],
  ['recipientChanged', '服务设置已变化'],
])(
  'blocks a stale Codex login on %s, keeps input and waits for a manual recheck',
  async (code, message) => {
    const f = await mount(a.id);
    await click(picker());
    await click(local());
    await type('尚未发出');
    f.send.mockRejectedValueOnce({ code, message: 'not for display' });
    await click(submit());
    expect(document.body.textContent).toContain(message);
    expect(document.body.textContent).not.toContain('not for display');
    expect(input().value).toBe('尚未发出');
    expect(submit().disabled).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.discover).toHaveBeenCalledOnce();
    const recheck = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === '重新检测',
    )!;
    await click(recheck);
    expect(f.discover).toHaveBeenCalledTimes(2);
    expect(submit().disabled).toBe(false);
    expect(f.send).toHaveBeenCalledOnce();
    expect(input().value).toBe('尚未发出');
  },
);

test.each([undefined, 'vault', 'note'] as const)(
  'changes Codex models and levels in place without changing the route (%s)',
  async (origin) => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
    const f = await mount(b.id, origin);
    f.discover.mockResolvedValue([catalog]);
    await type('杯中红茶');
    expect(f.discover).not.toHaveBeenCalled();
    expect(get('[data-stacked="true"]')).not.toBeNull();
    await click(picker());
    expect(get('[role="menu"][aria-label="选择模型"]')).not.toBeNull();
    expect(model('default').getAttribute('aria-checked')).toBe('true');
    expect(model('default').textContent).toContain('助手默认 · tea-large');
    expect(api().disabled).toBe(!!origin);
    expect(model('tea-small').disabled).toBe(false);
    await click(model('tea-small'));
    expect(picker().textContent).toBe('tea-small');
    expect(picker().title).toContain(b.account);
    expect(submit().title).toContain('模型 tea-small');
    expect(effort().textContent).toBe('默认');
    await click(effort());
    expect(get('[role="menu"][aria-label="选择推理强度"]')).not.toBeNull();
    expect(document.activeElement).toBe(level('default'));
    expect(level('default').textContent).toContain('模型默认 · 中');
    expect(level('high')).toBeNull();
    await key('ArrowDown');
    expect(document.activeElement).toBe(level('low'));
    await key('End');
    expect(document.activeElement).toBe(level('medium'));
    await key('Escape');
    expect(document.activeElement).toBe(effort());
    await key('ArrowUp');
    await click(level('low'));
    expect(effort().textContent).toBe('低');
    expect(document.activeElement).toBe(effort());
    expect(input().value).toBe('杯中红茶');
    expect(f.send).not.toHaveBeenCalled();
    await click(submit());
    const q = f.send.mock.calls[0][0];
    expect(q.modelChoice).toStrictEqual({ model: 'tea-small', effort: 'low' });
    expect(q.scope).not.toHaveProperty('selectedServiceId');
    expect(q).toMatchObject({
      serviceId: b.id,
      recipientId: b.recipientId,
      purpose: 'answer',
      scope: {
        vaultId: origin ? 'v' : null,
        docId: origin === 'note' ? 'n' : null,
        vaultIds: ['v'],
      },
    });
    expect(q.notes).toHaveLength(origin === 'note' ? 1 : 0);
    await type('再来一杯');
    await click(picker());
    await click(model('tea-large'));
    expect(effort().textContent).toBe('低');
    await click(effort());
    expect(level('unknown')).toBeNull();
    await click(level('ultra'));
    await click(picker());
    await click(model('tea-text'));
    expect(effort().disabled).toBe(true);
    expect(effort().textContent).toBe('默认');
    expect(effort().title).toBe('当前模型使用服务默认强度');
    expect(document.body.textContent).toContain('原强度不可用，已改为模型默认');
    await click(submit());
    const next = f.send.mock.calls[1][0];
    expect(next.modelChoice).toStrictEqual({ model: 'tea-text', effort: null });
    expect(next.history.map((h) => h.text)).toEqual([q.input, '模拟答复']);
    expect(next.scope).toEqual(q.scope);
    expect(f.discover).toHaveBeenCalledOnce();
    expect(f.setRouting).not.toHaveBeenCalled();
    expect(f.settings.services).toEqual([a, b]);
  },
);

test('only resets a different model from the model menu, never from the effort menu', async () => {
  const f = await mount(b.id);
  f.settings.services[1] = { ...b, effort: 'high' };
  f.settings.revision = '2';
  f.discover.mockResolvedValue([catalog]);
  await refocus();
  await click(picker());
  await click(model('tea-small'));
  await click(effort());
  expect(get('[role="menu"]').textContent).not.toContain('跟随服务设置');
  expect(
    [...document.querySelectorAll('[data-effort]')].map((el) => el.getAttribute('data-effort')),
  ).toEqual(['default', 'low', 'medium']);
  await click(level('low'));
  await click(effort());
  expect(get('[role="menu"]').textContent).not.toContain('跟随服务设置');
  await click(level('default'));
  expect(picker().textContent).toBe('tea-small');
  await type('沿用当前模型');
  await click(submit());
  expect(f.send.mock.calls[0][0].modelChoice).toStrictEqual({ model: 'tea-small', effort: null });
  await click(picker());
  await click(button('恢复跟随服务设置'));
  expect(picker().textContent).toBe('tea-large');
  expect(effort().textContent).toBe('高');
  await type('使用服务设置');
  await click(submit());
  expect(f.send.mock.calls[1][0]).not.toHaveProperty('modelChoice');
});

test('separates service defaults, explicit model defaults and disabled reasoning on an exact API', async () => {
  const f = await mount(b.id);
  f.settings.services[0] = remote;
  f.settings.revision = '2';
  f.discover.mockResolvedValue([catalog]);
  await refocus();
  await type('第一问');
  await click(picker());
  await click(api());
  expect(picker().textContent).toBe(remote.model);
  expect(effort().textContent).toBe('高');
  await click(effort());
  expect(level('high').getAttribute('aria-checked')).toBe('true');
  await click(level('none'));
  expect(effort().textContent).toBe('关闭推理');
  expect(f.send).not.toHaveBeenCalled();
  await click(submit());
  expect(f.send.mock.calls[0][0].modelChoice).toStrictEqual({
    model: remote.model,
    effort: 'none',
  });
  await click(effort());
  await click(level('default'));
  await type('第二问');
  await click(submit());
  expect(f.send.mock.calls[1][0].modelChoice).toStrictEqual({ model: remote.model, effort: null });
  await click(effort());
  expect(get('[role="menuitem"]').textContent).toContain('跟随服务设置');
  await click(get('[role="menuitem"]'));
  expect(picker().textContent).toBe(remote.model);
  expect(effort().textContent).toBe('高');
  await type('第三问');
  await click(submit());
  expect(f.send.mock.calls[2][0]).not.toHaveProperty('modelChoice');
  expect(f.send.mock.calls[2][0].scope.selectedServiceId).toBe(a.id);
  await click(picker());
  await click(button('恢复跟随全局默认'));
  expect(picker().textContent).toBe('tea-large');
  expect(effort().textContent).toBe('默认');
  await type('最后一问');
  await click(submit());
  const end = f.send.mock.calls[3][0];
  expect(end).not.toHaveProperty('modelChoice');
  expect(end.scope).not.toHaveProperty('selectedServiceId');
  expect(end.history).toEqual([]);
  expect(f.discover).toHaveBeenCalledOnce();
  expect(f.setRouting).not.toHaveBeenCalled();
});

test('keeps the unconfigured and unsupported paths explicit without opening empty lists', async () => {
  const f = await mount(a.id);
  expect(effort().disabled).toBe(true);
  await click(effort());
  expect(get('[role=menu]')).toBeNull();
  expect(f.discover).not.toHaveBeenCalled();
  f.settings.services = [];
  f.settings.defaultServiceId = null;
  f.settings.revision = 'none';
  await refocus();
  await click(picker());
  expect(f.openSettings).toHaveBeenCalledWith('services');
  expect(effort().disabled).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
});

test('repairs a stale saved level explicitly without changing the service', async () => {
  const f = await mount(a.id);
  const stale = { ...a, effort: 'high' };
  f.settings.services = [stale];
  f.settings.revision = 'stale';
  await refocus();
  await type('保留草稿');
  expect(effort().textContent).toBe('强度失效');
  expect(submit().disabled).toBe(true);
  await click(effort());
  expect(get('[role="menu"] [role="alert"]').textContent).toContain('推理强度已不可用');
  expect(get('[role="menu"]').querySelectorAll('[role=menuitemradio]')).toHaveLength(1);
  await click(level('default'));
  expect(effort().disabled).toBe(true);
  expect(submit().disabled).toBe(false);
  await click(submit());
  expect(f.send.mock.calls[0][0].modelChoice).toStrictEqual({ model: a.model, effort: null });
  expect(f.settings.services).toEqual([stale]);
  await click(picker());
  await click(button('恢复跟随服务设置'));
  expect(effort().textContent).toBe('强度失效');
  expect(f.send).toHaveBeenCalledOnce();
});

test('blocks vanished models and levels, rejects an account mismatch and retains the draft', async () => {
  const f = await mount(b.id);
  f.discover.mockResolvedValueOnce([catalog]);
  await type('不要丢失草稿');
  await click(picker());
  await click(model('tea-small'));
  await click(effort());
  await click(level('medium'));
  f.discover.mockResolvedValueOnce([{ ...catalog, reasoningEfforts: { 'tea-small': ['low'] } }]);
  await refocus();
  await click(picker());
  await key('Escape');
  expect(effort().textContent).toBe('强度失效');
  expect(submit().disabled).toBe(true);
  await click(effort());
  await click(level('low'));
  expect(submit().disabled).toBe(false);
  f.discover.mockResolvedValueOnce([{ ...catalog, models: ['tea-large'] }]);
  await refocus();
  await click(picker());
  expect(model('tea-small')).toBeNull();
  await key('Escape');
  expect(submit().disabled).toBe(true);
  f.discover.mockResolvedValueOnce([{ ...catalog, account: '第三方' }]);
  await refocus();
  await click(picker());
  expect(model('tea-large')).toBeNull();
  expect(get('[role=menu]').textContent).toContain('账号已变化');
  await key('Escape');
  expect(input().value).toBe('不要丢失草稿');
  expect(submit().disabled).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
});

test('retries only with a corrected choice and never retries the rejected one automatically', async () => {
  const f = await mount(b.id);
  f.discover.mockResolvedValue([catalog]);
  await type('只重试这一条');
  await click(picker());
  await click(model('tea-small'));
  await click(effort());
  await click(level('medium'));
  f.send.mockRejectedValueOnce({ code: 'invalidModelSettings', message: 'private diagnostic' });
  await click(submit());
  expect(button('重试')).toBeUndefined();
  expect(submit().disabled).toBe(true);
  expect(input().value).toBe('只重试这一条');
  expect(document.body.textContent).not.toContain('private diagnostic');
  await click(effort());
  await click(level('low'));
  expect(button('重试')).toBeDefined();
  expect(f.send).toHaveBeenCalledOnce();
  await click(effort());
  await click(level('medium'));
  expect(button('重试')).toBeUndefined();
  await click(effort());
  await click(level('default'));
  f.send.mockRejectedValueOnce({ code: 'timeout' });
  await click(button('重试'));
  expect(f.send.mock.calls[1][0].modelChoice).toStrictEqual({ model: 'tea-small', effort: null });
  expect(f.send).toHaveBeenCalledTimes(2);
  await click(button('重试'));
  expect(f.send.mock.calls[2][0].modelChoice).toStrictEqual({ model: 'tea-small', effort: null });
  expect(f.send.mock.calls[2][0].input).toBe('只重试这一条');
});

test('checks Codex on first effort open only, handles IME, outside dismissal and locks both during send', async () => {
  const f = await mount(b.id);
  f.discover.mockResolvedValue([catalog]);
  await type('别误发');
  await click(effort());
  expect(f.discover).toHaveBeenCalledOnce();
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
    );
  });
  expect(get('[role=menu]')).not.toBeNull();
  await click(get('[role=menu]').parentElement!);
  expect(document.activeElement).toBe(effort());
  await click(effort());
  await key('Tab');
  expect(get('[role=menu]')).toBeNull();
  await click(effort());
  await click(level('high'));
  expect(f.discover).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
  f.send.mockReturnValueOnce(new Promise(() => {}));
  await click(submit());
  expect(picker().disabled).toBe(true);
  expect(effort().disabled).toBe(true);
  await click(get('[aria-label="停止生成"]'));
  expect(effort().disabled).toBe(false);
  expect(input().value).toBe('别误发');
  expect(f.send).toHaveBeenCalledOnce();
});

test('switches directly between the two menus and consumes outside clicks, including send', async () => {
  const f = await mount(b.id);
  f.discover.mockResolvedValue([catalog]);
  await type('相邻入口');
  await click(picker());
  await click(effort());
  expect(document.activeElement).toBe(level('default'));
  expect(picker().getAttribute('aria-expanded')).toBe('false');
  await click(picker());
  expect(document.activeElement).toBe(model('default'));
  expect(effort().getAttribute('aria-expanded')).toBe('false');
  await click(submit());
  await key('Escape');
  expect(document.activeElement).toBe(picker());
  expect(f.send).not.toHaveBeenCalled();
  expect(f.discover).toHaveBeenCalledOnce();
  expect(input().value).toBe('相邻入口');
});

test('keeps a saved manual Codex ID, checks the actual default and refuses to invent an unknown default', async () => {
  const f = await mount(b.id);
  f.settings.services[1] = { ...b, model: 'manual-legacy' };
  f.settings.revision = 'manual';
  await refocus();
  f.discover.mockResolvedValueOnce([{ ...catalog, defaultModel: 'default' }]);
  await click(picker());
  expect(model('manual-legacy').getAttribute('aria-checked')).toBe('true');
  expect(model('default')).toBeNull();
  expect(model('tea-small')).not.toBeNull();
  await click(model('manual-legacy'));
  expect(effort().disabled).toBe(true);
  await type('沿用手填模型');
  await click(submit());
  expect(f.send.mock.calls[0][0]).not.toHaveProperty('modelChoice');
  f.discover.mockResolvedValue([catalog]);
  await refocus();
  await click(picker());
  await click(model('default'));
  expect(picker().textContent).toBe('tea-large');
  await type('改为实际默认模型');
  await click(submit());
  expect(f.send.mock.calls[1][0].modelChoice).toStrictEqual({ model: 'default', effort: null });
  await click(picker());
  await click(button('恢复跟随服务设置'));
  expect(picker().textContent).toBe('manual-legacy');
  expect(f.settings.services[1].model).toBe('manual-legacy');
});

test('distinguishes identical catalog entries from namesake services without displaying recipient IDs', async () => {
  const f = await mount(b.id);
  f.settings.services = [
    b,
    { ...b, id: 'other', recipientId: 'never-show-this', model: 'tea-text' },
  ];
  f.settings.revision = 'duplicates';
  f.discover.mockResolvedValue([catalog]);
  await refocus();
  await click(picker());
  const rows = [...document.querySelectorAll<HTMLButtonElement>('[data-model="tea-small"]')];
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.getAttribute('aria-label'))).size).toBe(2);
  expect(new Set(rows.map((row) => row.textContent)).size).toBe(2);
  expect(get('[role=menu]').innerHTML).not.toContain('never-show-this');
  await click(rows[1]);
  await type('核对目标');
  await click(submit());
  expect(f.send.mock.calls[0][0]).toMatchObject({
    serviceId: 'other',
    recipientId: 'never-show-this',
    modelChoice: { model: 'tea-small', effort: null },
  });
});

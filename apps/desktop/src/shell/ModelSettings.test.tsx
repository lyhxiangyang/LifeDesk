// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AssistantApi, CodexLimits, LocalAgent, Service, Settings } from '../assistant';
import { codexEndpoint } from '../assistant/endpoints';
import { ModelSettings } from './ModelSettings';

const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const codex: LocalAgent = {
  id: 'codex',
  name: 'Codex',
  status: 'ready',
  account: 'ChatGPT · 000000000000000001abcdef',
  models: ['desk-1', 'desk-2', 'plain'],
  defaultModel: 'desk-1',
  reasoningEfforts: {
    'desk-1': [...levels, 'unknown', 'high'],
    'desk-2': ['none', 'minimal', 'high'],
  },
  defaultEfforts: { 'desk-1': 'medium' },
};
const local: Service = {
  id: 'local',
  name: 'Codex',
  account: codex.account,
  model: 'default',
  endpoint: codexEndpoint,
  recipientId: 'sample-recipient',
  stream: false,
  price: null,
};
const remote: Service = {
  ...local,
  id: 'api',
  recipientId: 'sample-api',
  name: '示例 API',
  account: '甲组',
  endpoint: 'https://api.openai.com/v1/chat/completions',
  model: 'gpt-5.4-mini',
  stream: true,
};

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mount(services: Service[] = [], agent: LocalAgent | null = codex) {
  const settings: Settings = {
    services,
    revision: '1',
    defaultServiceId: services[0]?.id ?? null,
    bindings: [],
  };
  const saveService = vi.fn<AssistantApi['saveService']>(async ({ apiKey, ...value }) => {
    const saved = { ...value, id: value.id ?? 'new', recipientId: value.recipientId ?? 'new-r' };
    settings.services = settings.services.filter((item) => item.id !== saved.id).concat(saved);
    settings.revision += 'x';
    return saved;
  });
  const api = {
    discover: vi.fn(async () => (agent ? [agent] : [])),
    codexLimits: vi.fn<NonNullable<AssistantApi['codexLimits']>>(),
    settings: async () => settings,
    saveService,
    removeService: vi.fn(),
    test: vi.fn(),
    send: vi.fn(),
    setRouting: vi.fn(),
    usage: vi.fn(),
    cancel: vi.fn(async () => true),
  } satisfies AssistantApi;
  const onBusyChange = vi.fn();
  function Host() {
    const [current, setCurrent] = useState(settings);
    return (
      <ModelSettings
        key={current.revision}
        assistant={api}
        settings={current}
        scope={false}
        vaults={[]}
        reload={() => setCurrent({ ...settings })}
        select={() => {}}
        onBusyChange={onBusyChange}
      />
    );
  }
  await act(async () => root.render(<Host />));
  return { api, onBusyChange };
}

const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const click = (selector: string) => act(async () => get(selector).click());
const press = (label: string) =>
  act(async () => {
    [...document.querySelectorAll('button')]
      .find((button) => button.textContent?.startsWith(label))!
      .click();
  });
const effort = () => get<HTMLSelectElement>('select[name=effort]');
const options = () => [...effort().options].map((item) => item.value);
const select = (name: string, value: string) =>
  act(async () => {
    const el = get<HTMLSelectElement>('select[name=' + name + ']');
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
const fill = (selector: string, value: string) =>
  act(async () => {
    const field = get<HTMLInputElement>(selector);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const escape = (isComposing = false) =>
  act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing }),
    );
  });
const save = 'form button[type=submit]';
const refresh = 'button[aria-label=刷新提供商状态]';
const search = 'input[aria-label=搜索所有提供商和账户]';
const headers = () => [...document.querySelectorAll<HTMLButtonElement>('button[data-provider]')];
const meters = () =>
  [...document.querySelectorAll('[role=meter]')].map((el) => el.getAttribute('aria-valuenow'));
const limits = {
  account: codex.account,
  windows: [
    { windowMinutes: 300, remainingPercent: 0 },
    { windowMinutes: 10080, remainingPercent: 78 },
  ],
};

test('keeps the complete directory even without a CLI and never offers unsupported login actions', async () => {
  const { api } = await mount([], null);
  expect(headers().map((row) => row.ariaLabel)).toEqual([
    'Codex',
    'Claude',
    'Antigravity',
    'Grok (xAI)',
    'OpenCode Go',
    'MiniMax',
    'Cursor',
    'GitHub Copilot',
    'GLM Coding Plan',
    'DeepSeek API',
    '更多提供商',
  ]);
  expect(
    headers()
      .slice(0, 10)
      .every((row) => row.textContent?.includes('未登录')),
  ).toBe(true);
  expect(headers()[10].textContent).not.toContain('未登录');
  expect(get('button[aria-label="启用 Codex"]').disabled).toBe(true);
  for (const row of headers().slice(1, 9)) {
    const body = document.getElementById(row.getAttribute('aria-controls')!)!;
    expect(body.hidden).toBe(true);
    expect(row.parentElement?.querySelectorAll('button')).toHaveLength(1);
    await act(async () => row.click());
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(body.textContent).toContain('暂未接入 ' + row.ariaLabel);
    expect(body.querySelector('form, [aria-label^=测试连接]')).toBeNull();
    await act(async () => row.click());
    expect(body.hidden).toBe(true);
  }
  expect(api.discover).toHaveBeenCalledOnce();
  await click(refresh);
  expect(api.discover).toHaveBeenCalledTimes(2);
  expect(meters()).toEqual([]);
  expect(api.codexLimits).not.toHaveBeenCalled();
  expect(api.test).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

test('only shows validated manual limits for this login, clearing them on focus and failure', async () => {
  const { api } = await mount([local]);
  expect(api.codexLimits).not.toHaveBeenCalled();
  api.codexLimits.mockResolvedValue(limits);
  await click(refresh);
  expect(api.codexLimits).toHaveBeenCalledExactlyOnceWith();
  expect(meters()).toEqual(['0', '78']);
  await click('[data-provider=codex]');
  expect(document.body.textContent).toContain('点刷新可更新额度');
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(meters()).toEqual([]);
  expect(api.discover).toHaveBeenCalledTimes(2);
  expect(api.codexLimits).toHaveBeenCalledOnce();
  for (const bad of [
    { ...limits, account: 'other' },
    { ...limits, windows: [] },
    { ...limits, windows: [limits.windows[0], limits.windows[0]] },
    { ...limits, windows: [{ windowMinutes: 0, remainingPercent: 77 }] },
    { ...limits, windows: [{ windowMinutes: 300, remainingPercent: 101 }] },
    { ...limits, windows: [{ windowMinutes: 300, remainingPercent: 0.5 }] },
  ]) {
    api.codexLimits.mockResolvedValueOnce(bad);
    await click(refresh);
    expect(meters()).toEqual([]);
    expect(get('[data-provider=codex]').textContent).toContain('已登录');
  }
  api.codexLimits.mockRejectedValueOnce({ message: 'private details' });
  await click(refresh);
  expect(meters()).toEqual([]);
  expect(document.body.textContent).not.toContain('private details');
  expect(get('[aria-label="测试连接 Codex"]').disabled).toBe(false);
  api.discover.mockResolvedValueOnce([{ ...codex, account: 'changed' }]);
  api.codexLimits.mockResolvedValueOnce({ ...limits, account: 'changed' });
  await click(refresh);
  expect(meters()).toEqual([]);
  expect(get('[data-provider=codex]').textContent).toContain('需核对');
  expect(get('[aria-label="测试连接 Codex"]').disabled).toBe(true);
  expect(api.test).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
  expect(api.setRouting).not.toHaveBeenCalled();
});

test('discards an in-flight manual limit read if the checked session expires', async () => {
  const { api } = await mount();
  let resolve!: (value: CodexLimits) => void;
  api.codexLimits.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await click(refresh);
  expect(get(refresh).disabled).toBe(true);
  await click(refresh);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  await act(async () => resolve(limits));
  expect(api.codexLimits).toHaveBeenCalledOnce();
  expect(meters()).toEqual([]);
  expect(get(refresh).disabled).toBe(false);
  expect(get('[data-provider=codex]').textContent).toContain('上次检测');
});

test('finds only display aliases, names and account summaries, keeping old APIs distinct from OpenCode Go', async () => {
  const original = {
    ...remote,
    name: '自有接口',
    account: '测试团队',
    endpoint: 'https://opencode.ai/inference/openai/v1/chat/completions',
  };
  const proxy = {
    ...remote,
    id: 'proxy',
    name: '转发服务',
    endpoint: 'https://api.deepseek.com.invalid/chat/completions',
  };
  const { api } = await mount([original, proxy, local]);
  expect(get('[data-provider=go]').textContent).toContain('未登录');
  expect(get('[data-provider=api]').textContent).toContain('2 个服务');
  expect(get('[data-provider=deepseek]').textContent).toContain('未登录');
  for (const term of ['0000000000000', proxy.endpoint, proxy.recipientId]) {
    await fill(search, term);
    expect(headers()).toHaveLength(0);
    expect(document.body.textContent).toContain('未找到匹配的提供商或账户');
  }
  await fill(search, 'ＡＢＣＤＥＦ');
  expect(headers().map((row) => row.dataset.provider)).toEqual(['codex']);
  await fill(search, '自有 团队');
  expect(headers().map((row) => row.dataset.provider)).toEqual(['api']);
  await click('[data-provider=api]');
  expect(get('[aria-label="编辑 自有接口"]')).not.toBeNull();
  expect(get('[aria-label="删除 转发服务"]')).not.toBeNull();
  await click('[aria-label="编辑 转发服务"]');
  expect(get<HTMLInputElement>('input[type=url]').value).toBe(proxy.endpoint);
  expect(get<HTMLInputElement>('input[type=password]').value).toBe('');
  await escape();
  await fill(search, 'OpenCode Go');
  expect(headers().map((row) => row.dataset.provider)).toEqual(['go']);
  await click('[data-provider=go]');
  await press('前往「更多提供商」');
  expect(document.activeElement).toBe(get('[data-provider=api]'));
  expect(get('[data-provider=api]').getAttribute('aria-expanded')).toBe('true');
  expect(api.discover).toHaveBeenCalledOnce();
  expect(api.send).not.toHaveBeenCalled();
});

test('lets users repair or delete a malformed legacy endpoint without reflecting the discarded secret', async () => {
  const legacy = { ...remote, endpoint: 'https://api.example.invalid/chat?token=private-legacy' };
  const { api } = await mount([legacy]);
  await click('[data-provider=api]');
  expect(get('[aria-label="测试连接 示例 API"]').disabled).toBe(true);
  await click('[aria-label="编辑 示例 API"]');
  expect(get<HTMLInputElement>('input[type=url]').value).toBe('');
  expect(get<HTMLInputElement>('input[type=password]').required).toBe(true);
  expect(document.body.innerHTML).not.toContain('private-legacy');
  await escape();
  await click('[aria-label="删除 示例 API"]');
  await click('[aria-label="确认删除 示例 API"]');
  expect(api.removeService).toHaveBeenCalledExactlyOnceWith(legacy.id, legacy.recipientId);
  expect(api.test).not.toHaveBeenCalled();
});

test('prefills DeepSeek and reopens the actual saved destination, with no secret in the directory', async () => {
  const { api } = await mount();
  await click('button[aria-label="添加 DeepSeek API"]');
  expect(get<HTMLSelectElement>('[name=preset]').value).toBe('DeepSeek');
  expect(get<HTMLInputElement>('input[type=url]').value).toBe('https://api.deepseek.com');
  expect(options()).toEqual(['', 'low', 'high', 'max']);
  await fill('input[name=account]', '测试组');
  await fill('input[type=password]', 'synthetic-key');
  await click(save);
  expect(api.saveService).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: 'https://api.deepseek.com/chat/completions',
      account: '测试组',
      model: 'deepseek-flash',
    }),
  );
  expect(get('[data-provider=deepseek]').getAttribute('aria-expanded')).toBe('true');
  expect(get('[data-provider=deepseek]').textContent).toContain('已配置');
  expect(document.activeElement).toBe(get('section[aria-label=DeepSeek]'));
  expect(document.body.innerHTML).not.toContain('synthetic-key');
  await click('button[aria-label="管理 DeepSeek API"]');
  await select('preset', 'OpenAI');
  expect(get<HTMLInputElement>('input[type=password]').required).toBe(true);
  await fill('input[type=password]', 'second-key');
  await click(save);
  expect(get('[data-provider=api]').getAttribute('aria-expanded')).toBe('true');
  expect(get('[data-provider=deepseek]').textContent).toContain('未登录');
  expect(api.test).not.toHaveBeenCalled();
});

test('enables Codex with a real default, reloads the chosen level and preserves routing on edits', async () => {
  const { api, onBusyChange } = await mount();
  expect(get('[data-provider=codex]').textContent).toContain('ChatGPT · …abcdef');
  await click('[aria-label="启用 Codex"]');
  expect(get('form').textContent).toContain(codex.account);
  expect(get<HTMLSelectElement>('[name=modelChoice]').value).toBe('default');
  expect(options()).toEqual(['', ...levels]);
  expect(effort().selectedOptions[0].textContent).toContain('中（medium）');
  await select('effort', 'persistent');
  await click(save);
  expect(api.saveService).toHaveBeenCalledWith(
    expect.objectContaining({ model: 'default', effort: 'persistent', apiKey: null }),
  );
  expect(document.activeElement).toBe(get('section[aria-label=Codex]'));
  expect(document.activeElement?.textContent).toContain('持续推理（persistent）');
  expect(document.activeElement?.textContent).toContain('desk-1');
  await click('[aria-label="编辑 Codex"]');
  expect(effort().value).toBe('persistent');
  await select('modelChoice', 'desk-2');
  expect(options()).toEqual(['', 'none', 'minimal', 'high']);
  expect(effort().value).toBe('');
  expect(get('form').textContent).toContain('原强度不可用，已改为模型默认');
  await select('effort', 'high');
  await select('modelChoice', 'desk-1');
  expect(effort().value).toBe('high');
  await select('effort', 'ultra');
  await click(save);
  expect(api.saveService.mock.lastCall![0]).toMatchObject({
    id: 'new',
    recipientId: 'new-r',
    model: 'desk-1',
    effort: 'ultra',
  });
  expect(onBusyChange.mock.calls).toEqual([[true], [false], [true], [false]]);
  expect(api.setRouting).not.toHaveBeenCalled();
  expect(api.test).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

test('keeps unsupported historical values visible until explicitly repaired, even without choices', async () => {
  const { api } = await mount([{ ...local, effort: 'gone' }]);
  expect(get('[data-provider=codex]').textContent).toContain('需核对');
  await click('[data-provider=codex]');
  expect(document.body.textContent).toContain('当前推理强度已不可用，请重新选择');
  expect(get('[aria-label="测试连接 Codex"]').disabled).toBe(true);
  await click('[aria-label="编辑 Codex"]');
  expect(effort().selectedOptions[0].disabled).toBe(true);
  expect(get(save).disabled).toBe(true);
  await act(async () => get<HTMLFormElement>('form').requestSubmit());
  expect(api.saveService).not.toHaveBeenCalled();
  await select('effort', '');
  await click(save);
  expect(api.saveService).toHaveBeenCalledExactlyOnceWith({ ...local, apiKey: null });
  expect(get('[aria-label="测试连接 Codex"]').disabled).toBe(false);
  await click('[aria-label="编辑 Codex"]');
  await select('modelChoice', 'plain');
  expect(effort()).toBeNull();
  expect(get('form').textContent).toContain('当前模型使用服务默认强度');
  await escape(true);
  expect(get('form')).not.toBeNull();
  await escape();
  expect(document.activeElement).toBe(get('[aria-label="编辑 Codex"]'));
  expect(api.saveService).toHaveBeenCalledOnce();
});

test('offers no Codex override for an unresolved default or a custom ID outside the catalog', async () => {
  const { api } = await mount([], { ...codex, defaultModel: 'default' });
  await click('[aria-label="启用 Codex"]');
  expect(effort()).toBeNull();
  await select('modelChoice', 'desk-1');
  await select('effort', 'max');
  await select('modelChoice', '');
  await fill('input[name=model]', 'other');
  expect(effort()).toBeNull();
  await click(save);
  expect(api.saveService.mock.lastCall![0]).not.toHaveProperty('effort');
});

test('matches API capabilities by exact destination and model, and distinguishes none from default', async () => {
  const { api } = await mount([remote]);
  await click('[data-provider=api]');
  await click('[aria-label="编辑 示例 API"]');
  expect(options()).toEqual(['', 'none', 'low', 'medium', 'high', 'xhigh']);
  await select('effort', 'none');
  await click(save);
  expect(api.saveService).toHaveBeenCalledWith({ ...remote, effort: 'none', apiKey: null });
  await click('[aria-label="编辑 示例 API"]');
  expect(effort().selectedOptions[0].textContent).toContain('关闭推理');
  await select('effort', '');
  await click(save);
  expect(api.saveService.mock.lastCall![0]).toEqual({ ...remote, apiKey: null });
  await click('button[aria-label="添加自定义 API"]');
  await select('preset', 'OpenAI');
  await select('effort', 'high');
  await select('preset', 'DeepSeek');
  expect(options()).toEqual(['', 'low', 'high', 'max']);
  expect(effort().value).toBe('high');
  await select('effort', 'max');
  await select('preset', 'OpenAI');
  expect(effort().value).toBe('');
  expect(get('form').textContent).toContain('原强度不可用');
  await select('effort', 'low');
  await fill('input[name=model]', 'gpt-5.4-mini-alt');
  expect(effort()).toBeNull();
  await fill('input[name=model]', remote.model);
  await select('effort', 'high');
  await fill('input[type=url]', 'https://api.openai.com.example.invalid/v1');
  expect(effort()).toBeNull();
  await press('核对接收方');
  expect(document.activeElement).toBe(get('input[type=url]'));
  await fill('input[type=url]', 'https://api.openai.com/v1?private=hidden');
  expect(get('form').textContent).not.toContain('核对接收方');
  expect(get('form').textContent).not.toContain('hidden');
  expect(api.test).not.toHaveBeenCalled();
  expect(api.setRouting).not.toHaveBeenCalled();
});

test('allows explicit default repair and removal of an obsolete API, with local Escape and pending guards', async () => {
  const obsolete = { ...remote, model: 'unknown-model' };
  const { api, onBusyChange } = await mount([{ ...obsolete, effort: 'high' }]);
  await click('[data-provider=api]');
  const remove = '[aria-label="删除 示例 API"]';
  await click(remove);
  expect(get('[role=group]').textContent).toContain(remote.endpoint);
  await escape();
  expect(document.activeElement).toBe(get(remove));
  expect(api.removeService).not.toHaveBeenCalled();
  await click('[aria-label="编辑 示例 API"]');
  expect(effort()).toBeNull();
  expect(get(save).disabled).toBe(true);
  await press('改用模型默认');
  expect(get('form').hasAttribute('data-settings-draft')).toBe(true);
  let fail!: (error: unknown) => void;
  api.saveService.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  await click(save);
  expect(api.saveService).toHaveBeenCalledWith({ ...obsolete, apiKey: null });
  expect(onBusyChange.mock.calls).toEqual([[true]]);
  expect(get(save).disabled).toBe(true);
  await act(async () => fail({ code: 'invalidModelSettings', message: 'private-response' }));
  expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  expect(document.body.textContent).toContain('模型或推理强度已不可用，请重新选择');
  expect(document.body.textContent).not.toContain('private-response');
  await press('取消');
  await click(remove);
  await click('[aria-label="确认删除 示例 API"]');
  expect(api.removeService).toHaveBeenCalledExactlyOnceWith(remote.id, remote.recipientId);
  expect(onBusyChange.mock.calls).toEqual([[true], [false], [true], [false]]);
});

test('releases the lock and cancels just the outstanding probe on unmount', async () => {
  const { api, onBusyChange } = await mount([remote]);
  await click('[data-provider=api]');
  api.test.mockReturnValue(new Promise(() => {}));
  await click('[aria-label="测试连接 示例 API"]');
  expect(onBusyChange.mock.calls).toEqual([[true]]);
  expect(get('[aria-label="取消测试 示例 API"]').disabled).toBe(false);
  await act(async () => root.render(null));
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith(api.test.mock.calls[0][0]);
  expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
});

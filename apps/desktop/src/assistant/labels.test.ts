// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { AssistantApi, Service } from './index';
import { appendServiceLabel, serviceDetails, serviceLabel } from './labels';
import { ModelSettings } from '../shell/ModelSettings';

function service(id: string, fields: Partial<Service> = {}): Service {
  return {
    id,
    name: '笔记助手',
    account: '小组甲',
    model: '文本模型',
    endpoint: 'https://example.invalid/v1/chat/completions',
    stream: true,
    price: null,
    recipientId: 'private-recipient-' + id,
    ...fields,
  };
}

const first = service('config-01');
test('names only the reserved assistant and presents its default without exposing the URI', () => {
  const local = service('second', { endpoint: 'assistant://codex', model: 'default' });
  const invalid = { ...local, endpoint: 'assistant://codex/other' };
  expect(serviceLabel(local, [first, local], true)).toBe(
    '笔记助手 · 账户 小组甲 · 模型 助手默认 · 本机 Codex（联网）',
  );
  expect(serviceLabel(invalid, [], true)).toContain('地址不可用');
  expect(serviceLabel(first, [first, { ...local, model: first.model }])).toContain(
    'example.invalid',
  );
});

test('keeps a unique short name but shows the complete destination for confirmation', () => {
  const all = Object.freeze([first, service('other', { name: '会议记录' })]);
  expect(serviceLabel(first, all)).toBe(first.name);
  expect(serviceLabel(first, all, true)).toBe(
    '笔记助手 · 账户 小组甲 · 模型 文本模型 · https://example.invalid/v1/chat/completions',
  );
  expect(serviceLabel(first, [])).toBe(first.name);
});

test('adds only the account or model needed to distinguish namesakes', () => {
  const account = service('config-02', { account: '小组乙' });
  const model = service('config-03', { model: '基础模型' });
  expect(serviceLabel(first, [account, first])).toBe('笔记助手 · 小组甲');
  expect(serviceLabel(first, [first, model])).toBe('笔记助手 · 文本模型');
  const all = [first, model, account];
  expect(serviceLabel(model, all)).toBe('笔记助手 · 小组甲 · 基础模型');
  expect(serviceLabel(account, all)).toBe('笔记助手 · 小组乙');
});

test('shows the host and port, adding the actual path when origins coincide', () => {
  const second = service('config-02', {
    endpoint: 'https://example.invalid:4431/v1/chat/completions',
  });
  const third = service('config-03', { endpoint: 'https://example.invalid/v2/chat/completions' });
  expect(serviceLabel(first, [first, second])).toBe('笔记助手 · example.invalid');
  const all = [first, second, third];
  expect(serviceLabel(second, all)).toBe('笔记助手 · example.invalid:4431');
  expect(serviceLabel(first, all)).toBe('笔记助手 · example.invalid/v1/chat/completions');
  expect(serviceLabel(third, all)).toBe('笔记助手 · example.invalid/v2/chat/completions');
  expect(serviceLabel(second, all, true)).toContain(second.endpoint);
});

test('only abbreviates shared path segments on the way to the append confirmation', () => {
  const alpha = service('config-01', {
    endpoint: 'https://example.invalid:6443/tenant/alpha/v1/chat/completions',
  });
  const beta = service('config-02', {
    endpoint: 'https://example.invalid:6443/tenant/beta/v1/chat/completions',
  });
  const pair = [alpha, beta];
  expect(appendServiceLabel(alpha, pair)).toBe('笔记助手 · …/alpha/…');
  expect(appendServiceLabel(beta, pair)).toBe('笔记助手 · …/beta/…');
  expect(serviceLabel(beta, pair)).toContain(
    'example.invalid:6443/tenant/beta/v1/chat/completions',
  );
  expect(serviceLabel(beta, pair, true)).toContain(beta.endpoint);
  const duplicate = service('config-11', { endpoint: alpha.endpoint });
  expect(appendServiceLabel(alpha, [...pair, duplicate])).toBe('笔记助手 · …/alpha/… · 编号 01');
  const otherPort = service('config-03', { endpoint: beta.endpoint.replace('6443', '6444') });
  expect(appendServiceLabel(beta, [...pair, otherPort])).toContain(
    'example.invalid:6443/tenant/beta',
  );
  expect(appendServiceLabel(otherPort, [...pair, otherPort])).toContain('example.invalid:6444');
});

test('identical destinations use the shortest distinguishing configuration suffix in either order', () => {
  const second = service('config-11', { stream: false });
  const third = service('config-33');
  const all = [first, second, third];
  for (const full of [false, true]) {
    for (const list of [all, [...all].reverse()]) {
      expect(serviceLabel(first, list, full)).toMatch(/编号 01$/);
      expect(serviceLabel(second, list, full)).toMatch(/编号 11$/);
      expect(serviceLabel(third, list, full)).toMatch(/编号 3$/);
      expect(serviceLabel(first, list, full)).not.toContain('config-');
    }
  }
});

test('disambiguates user names containing the separator and collapsed spaces', () => {
  const all = [
    first,
    service('config-21', { account: '小组乙' }),
    service('config-31', { name: '笔记助手  ·  小组甲' }),
  ];
  expect(new Set(all.map((item) => serviceLabel(item, all))).size).toBe(3);
});

test('never reflects credentials, recipient IDs, queries, fragments or invalid addresses', () => {
  const unsafe = service('config-11', {
    endpoint:
      'https://user:private-pass@example.invalid/v1/chat/completions?key=private-query#private-fragment',
  });
  const invalid = service('config-21', { endpoint: 'private-input' });
  const all = [first, unsafe, invalid];
  for (const item of all) {
    expect(appendServiceLabel(item, all)).not.toMatch(/private-|user:|[?#]/);
    for (const full of [false, true]) {
      expect(serviceLabel(item, all, full)).not.toMatch(/private-|user:|[?#]/);
    }
  }
  expect(serviceLabel(unsafe, all, true)).toContain(first.endpoint);
  expect(serviceLabel(invalid, all, true)).toContain('地址不可用');
});

test('splits the complete destination without parsing user labels or exposing private fields', () => {
  const choice = service('config-01', {
    name: '收集 · 整理',
    endpoint: 'https://user:private-pass@example.invalid:6443/tenant/alpha/v1?key=private-key#part',
  });
  const other = service('config-11', {
    name: choice.name,
    endpoint: 'https://example.invalid:6443/tenant/beta/v1',
  });
  const all = [choice, other];
  expect(serviceDetails(choice, all)).toEqual({
    label:
      '收集 · 整理 · 账户 小组甲 · 模型 文本模型 · https://example.invalid:6443/tenant/alpha/v1',
    name: choice.name,
    account: choice.account,
    model: choice.model,
    endpoint: 'https://example.invalid:6443/tenant/alpha/v1',
    suffix: '',
  });
  const invalid = all.map((item) => ({ ...item, endpoint: 'private-invalid-' + item.id }));
  for (const item of invalid) {
    const parts = serviceDetails(item, invalid);
    expect(parts.endpoint).toBe('地址不可用');
    expect(parts.suffix).toBe(' · 编号 ' + item.id.slice(-2));
    expect(parts.label).toBe(serviceLabel(item, invalid, true));
    expect(JSON.stringify(parts)).not.toMatch(/private-|config-/);
  }
});

test('global and vault selectors use the same labels as settings cards and accessible actions', async () => {
  const services = [
    first,
    service('config-11'),
    service('config-22', { endpoint: 'https://example.invalid/v2' }),
  ];
  const render = (scope: boolean) =>
    createElement(ModelSettings, {
      assistant: { discover: async () => [] } as unknown as AssistantApi,
      settings: { revision: 'one', services, defaultServiceId: first.id, bindings: [] },
      vaults: [{ id: 'v', name: '样本', root: '' }],
      scope,
      select() {},
      reload() {},
    });
  const vaults = renderToStaticMarkup(render(true));
  const container = document.createElement('div');
  const root = createRoot(container);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let page: string;
  try {
    await act(async () => root.render(render(false)));
    const toggle = container.querySelector<HTMLButtonElement>('[data-provider="api"]')!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    page = container.innerHTML;
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
  for (const item of services) {
    const label = serviceLabel(item, services);
    const full = serviceLabel(item, services, true);
    expect(page).toContain('<h3>' + label + '</h3>');
    expect(page).toContain('aria-label="测试连接 ' + label + '"');
    for (const html of [page, vaults]) {
      expect(html).toContain('>' + label + '</option>');
      expect(html).toContain('title="' + full + '"');
      expect(html).toContain('aria-describedby=');
      expect(html).not.toContain(item.recipientId);
    }
  }
});

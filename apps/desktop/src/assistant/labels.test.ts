import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import type { AssistantApi, Service } from './index';
import { serviceLabel } from './labels';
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
    for (const full of [false, true]) {
      expect(serviceLabel(item, all, full)).not.toMatch(/private-|user:|[?#]/);
    }
  }
  expect(serviceLabel(unsafe, all, true)).toContain(first.endpoint);
  expect(serviceLabel(invalid, all, true)).toContain('地址不可用');
});

test('global and vault selectors use the same labels as settings cards and accessible actions', () => {
  const services = [
    first,
    service('config-11'),
    service('config-22', { endpoint: 'https://example.invalid/v2' }),
  ];
  const render = (scope: boolean) =>
    renderToStaticMarkup(
      createElement(ModelSettings, {
        assistant: {} as AssistantApi,
        settings: { revision: 'one', services, defaultServiceId: first.id, bindings: [] },
        vaults: [{ id: 'v', name: '样本', root: '' }],
        scope,
        select() {},
        reload() {},
      }),
    );
  const page = render(false);
  const vaults = render(true);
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

import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import type { AssistantApi, Service, Settings, Usage } from '../assistant';
import { cost, routingFor, totals, validEndpoint } from './model';
import { ModelSettings, serviceMessage } from './ModelSettings';
import { sectionFor } from './sections';

const service: Service = {
  id: 'first',
  recipientId: 'r1',
  name: '测试服务',
  model: '试验模型',
  account: '团队甲',
  endpoint: 'https://example.invalid/v1/chat/completions',
  stream: true,
  price: null,
};
const settings: Settings = {
  services: [service],
  defaultServiceId: service.id,
  revision: 'one',
  bindings: [
    { vaultId: 'a', mode: 'service', serviceId: service.id },
    { vaultId: 'b', mode: 'disabled', serviceId: null },
  ],
};

test('keeps independent and disabled bindings when changing the global selection', () => {
  expect(routingFor(settings, null, '')).toEqual({
    defaultServiceId: null,
    bindings: settings.bindings,
  });
  const local = routingFor(settings, 'b', 'second');
  expect(local.defaultServiceId).toBe('first');
  expect(local.bindings).toEqual([
    settings.bindings[0],
    { vaultId: 'b', mode: 'service', serviceId: 'second' },
  ]);
  expect(routingFor(settings, 'a', 'disabled').bindings.at(-1)?.serviceId).toBeNull();
  expect(routingFor(settings, 'a', 'default').bindings.at(-1)?.mode).toBe('default');
});

test('validates a complete HTTPS destination and does not reflect arbitrary error text', () => {
  expect(validEndpoint(service.endpoint)).toBe(true);
  for (const text of [
    'http://example.invalid/x',
    'https://example.invalid',
    'https://user@example.invalid/v1',
    'https://example.invalid/v1?q=value',
    'https://example.invalid/v1#fragment',
    'relative',
  ]) {
    expect(validEndpoint(text)).toBe(false);
  }
  expect(serviceMessage('sensitive failure')).not.toContain('sensitive');
});

test('keeps unknown costs out of currency totals, including timeouts and incomplete reports', () => {
  const base: Usage = {
    requestId: 'q',
    startedAt: 0,
    durationMs: 1,
    status: 'ok',
    model: 'test',
    purpose: 'test',
    serviceId: 'first',
    recipientId: 'r1',
    inputTokens: 4,
    outputTokens: 6,
    estimatedCost: 1.2,
    price: { currency: 'USD', version: '1', inputPerMillion: 1, outputPerMillion: 2 },
  };
  const { currencies, unknown } = totals([
    base,
    { ...base, price: { ...base.price!, currency: 'CNY' } },
    { ...base, status: 'timeout' },
    { ...base, price: null },
    { ...base, inputTokens: null },
    { ...base, estimatedCost: null },
  ]);
  expect([...currencies]).toEqual([
    ['USD', 1.2],
    ['CNY', 1.2],
  ]);
  expect(unknown).toBe(4);
  expect(cost({ ...base, estimatedCost: 0 })?.amount).toBe(0);
});

test('renders the exact configured recipient and omits unmounted maintenance entry points', () => {
  const render = (scope: boolean) =>
    renderToStaticMarkup(
      <ModelSettings
        assistant={{} as AssistantApi}
        settings={settings}
        vaults={[{ id: 'b', name: '文档', root: 'notes' }]}
        scope={scope}
        select={() => {}}
        reload={() => {}}
      />,
    );
  const html = render(false);
  expect(html).toContain(service.endpoint);
  expect(html).toContain(service.account);
  expect(html).toContain('测试连接');
  expect(html).not.toContain('type="password"');
  expect(render(true)).toContain('停用 AI');
  expect(sectionFor('import', {})).toBe('general');
  expect(sectionFor('attachments', {})).toBe('general');
  expect(sectionFor('import', { import: () => null })).toBe('import');
});

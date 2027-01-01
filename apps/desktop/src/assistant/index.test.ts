import { describe, expect, it, vi } from 'vitest';
import {
  assistant,
  resolveService,
  summarizeUsage,
  type AssistantRequest,
  type Delta,
  type Service,
  type Settings,
  type Usage,
} from './index';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    onmessage?: (event: Delta) => void;
  },
}));

const service: Service = {
  id: 's1',
  recipientId: 'r1',
  name: '模拟服务',
  endpoint: 'https://example.invalid/v1/chat/completions',
  account: 'demo',
  model: 'text',
  stream: true,
  price: null,
};
const settings: Settings = {
  services: [service, { ...service, id: 's2', recipientId: 'r2' }],
  revision: 'v1',
  defaultServiceId: service.id,
  bindings: [
    { vaultId: 'local', mode: 'disabled', serviceId: null },
    { vaultId: 'other', mode: 'service', serviceId: 's2' },
  ],
};
const request: AssistantRequest = {
  requestId: 'q1',
  serviceId: 's1',
  recipientId: 'r1',
  purpose: 'answer',
  scope: { conversationId: 'c1', vaultId: null, docId: null, vaultIds: ['v1'] },
  input: '本周安排',
  history: [],
  memories: [],
  notes: [{ vaultId: 'v1', docId: 'd1', revision: 'v2', start: 0, end: 6 }],
};
const usage: Usage = {
  requestId: 'q1',
  serviceId: 's1',
  recipientId: 'r1',
  model: 'text',
  purpose: 'answer',
  startedAt: 300,
  durationMs: 55,
  status: 'ok',
  inputTokens: 100,
  outputTokens: 10,
  price: null,
  estimatedCost: null,
};

describe('assistant commands', () => {
  it('uses the current explicit binding, disabled state or default', () => {
    expect(resolveService(settings, null)).toBe(service);
    expect(resolveService(settings, 'unbound')).toBe(service);
    expect(resolveService(settings, 'local')).toBeNull();
    expect(resolveService(settings, 'other')?.recipientId).toBe('r2');
    expect(resolveService({ ...settings, services: [service] }, 'other')).toBeNull();
    expect(resolveService({ ...settings, defaultServiceId: null }, 'unbound')).toBeNull();
  });

  it('maps editing, authorization, test and cancellation to distinct commands', async () => {
    invoke.mockClear();
    const edit = { ...service, apiKey: null };
    const routing = { defaultServiceId: null, bindings: settings.bindings };
    await assistant.discover!();
    await assistant.codexLimits!();
    await assistant.settings();
    await assistant.saveService(edit);
    await assistant.setRouting(routing, settings.revision);
    await assistant.test('check', 's1', 'r1');
    await assistant.cancel('check');
    await assistant.usage();
    await assistant.removeService('s1', 'r1');
    expect(invoke.mock.calls).toEqual([
      ['assistant_discover', undefined],
      ['assistant_codex_limits', undefined],
      ['assistant_settings', undefined],
      ['assistant_save_service', { service: edit }],
      ['assistant_set_routing', { routing, revision: 'v1' }],
      ['assistant_test', { requestId: 'check', serviceId: 's1', recipientId: 'r1' }],
      ['assistant_cancel', { requestId: 'check' }],
      ['assistant_usage', undefined],
      ['assistant_remove_service', { serviceId: 's1', recipientId: 'r1' }],
    ]);
  });

  it('keeps the model preference separate from scope and an explicit null distinct from omission', async () => {
    invoke.mockClear();
    await assistant.send(request);
    const modelChoice = { model: 'text', effort: null };
    await assistant.send({ ...request, modelChoice });
    expect(invoke.mock.calls[0][1].request).not.toHaveProperty('modelChoice');
    expect(invoke.mock.calls[1][1].request).toStrictEqual({ ...request, modelChoice });
    expect(invoke.mock.calls[1][1].request.scope).not.toHaveProperty('modelChoice');
  });

  it('delivers only current deltas and resolves with the final usable sources', async () => {
    const shown: string[] = [];
    const reply = {
      requestId: 'q1',
      text: '周五',
      omitted: 0,
      partialNote: false,
      notes: request.notes,
      memories: [],
      history: [],
      usage,
    };
    let late: () => void = () => {};
    invoke.mockImplementationOnce(
      (
        cmd: string,
        args: { request: AssistantRequest; channel: { onmessage: (d: Delta) => void } },
      ) => {
        expect(cmd).toBe('assistant_send');
        expect(args.request).toBe(request);
        args.channel.onmessage({ requestId: 'q2', text: '其他' });
        args.channel.onmessage({ requestId: 'q1', text: '周' });
        args.channel.onmessage({ requestId: 'q1', text: '五' });
        late = () => args.channel.onmessage({ requestId: 'q1', text: '过期' });
        return reply;
      },
    );
    expect(await assistant.send(request, ({ text }) => shown.push(text))).toEqual(reply);
    late();
    expect(shown).toEqual(['周', '五']);
  });

  it('never retries or surfaces a transport payload', async () => {
    invoke.mockClear();
    const error = { code: 'cancelled', message: '操作已取消。' };
    invoke.mockRejectedValueOnce({ ...error, message: '不显示', payload: '不显示' });
    await expect(assistant.send(request)).rejects.toEqual(error);
    invoke.mockRejectedValueOnce('unexpected provider reply');
    await expect(assistant.usage()).rejects.toMatchObject({ code: 'internal' });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['assistantSignedOut', '未登录'],
    ['assistantUnsupported', '暂不支持'],
    ['invalidModelSettings', '模型或推理强度已不可用，请重新选择'],
  ])('reports %s without reflecting native diagnostics', async (code, text) => {
    invoke.mockRejectedValueOnce({ code, message: 'not for display' });
    await expect(assistant.send(request)).rejects.toEqual({
      code,
      message: expect.stringContaining(text),
    });
  });

  it('keeps unpriced, failed and incomplete costs separate from currency subtotals', () => {
    const priced = (currency: string, estimatedCost: number | null): Usage => ({
      ...usage,
      price: { currency, version: 'jan', inputPerMillion: 1, outputPerMillion: 2 },
      estimatedCost,
    });
    const { byCurrency, unknown } = summarizeUsage([
      usage,
      priced('CNY', 1),
      priced('USD', 2),
      priced('CNY', 3),
      priced('USD', null),
      { ...priced('USD', 0), status: 'timeout' },
    ]);
    expect([...byCurrency]).toEqual([
      ['CNY', 4],
      ['USD', 2],
    ]);
    expect(unknown).toBe(3);
  });
});

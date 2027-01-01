import { expect, test, vi } from 'vitest';
import type { AssistantRequest, AssistantResult } from '../assistant';
import { overrideFor } from '../assistant/choice';
import { serviceLabel } from '../assistant/labels';
import { generate, type Context, type Intent } from './generate';
import { inspectReference, reference, save } from './memory';
import { conclusions, mergeItems, parseProposals } from './protocol';
import { hit, item, json, memory, refund, reply, setup, stock } from './testSupport';

const propose = (ctx: Context, intent: Intent = { mode: 'initial' }) =>
  generate(ctx, intent, new AbortController().signal);
function facts(text: string, quote: string, user = [quote]) {
  return conclusions(JSON.stringify({ items: [{ text, kind: 'fact', quote }] }), {
    user,
    accepted: [],
    requestId: 'ok',
    recipientId: 'first',
    sourceVaults: [],
  })[0];
}
test.each([
  'not JSON',
  '{"items":[]}',
  '[]',
  '{"items":[],"items":[{"kind":"fact","text":"ok","quote":"ok"}]}',
  '{"items":[{"text":"ok","kind":"fact","quote":"ok","path":"new.md"}]}',
  '{"items":[{"text":"ok","kind":"delete","quote":"ok"}]}',
  '{"items":[{"text":"ok","kind":"suggestion"}]}',
  '{"items":[{"text":"ok","kind":"fact","quote":"ok"}],"confirm":true}',
  '{"items":[null]}',
  json(''),
  json('  '),
  json('bad\u0000'),
  json('same', 'same'),
  json('x'.repeat(4097)),
])('rejects a malformed or actionable model response %#', (raw) => {
  expect(() => parseProposals(raw)).toThrow('invalidResponse');
});
test('requires an actual user statement and separates opinions, questions and suggestions', () => {
  expect(facts('有人说“准许”。', '有人说“准许”。').kind).toBe('fact');
  expect(facts('我觉得应该延后签收', '我觉得应该延后签收').kind).toBe('opinion');
  expect(facts('退款', '退款', ['可以退款吗？']).enabled).toBe(false);
  expect(facts('免核销', '核销', ['核销']).kind).toBe('suggestion');
  expect(facts('退款', '退款', ['不得退款']).kind).toBe('suggestion');
  expect(facts('退款', '退款', []).quote).toBe('');
  expect(facts('免验', '更正，不得免验').kind).toBe('suggestion');
  const suggestion = facts('退款', '退款', []);
  expect(mergeItems(memory([suggestion]), [facts('退款', '退款')], [])).toEqual([suggestion]);
});
test('an explicit correction advances only that conclusion and retains a comparison', () => {
  const change = '更正，退款时限改为三天。';
  const old = item('退款时限为七天。');
  old.targets = [{ vaultId: 'shop', noteId: 'alpha', path: '单据/退款须知.md' }];
  const unchanged = item(stock, 'other');
  const result = mergeItems(memory([old, unchanged]), [facts(change, change)], []);
  expect(result).toHaveLength(2);
  expect(result[0]).toMatchObject({
    id: old.id,
    version: '2',
    requestId: 'ok',
    targets: old.targets,
    previous: { text: old.text },
  });
  expect(result[1]).toBe(unchanged);
  expect(mergeItems(memory(result), [old], [])).toEqual(result);
});
test('ambiguous direct recording waits for one explicit recipient, without forwarding matches', async () => {
  const { ctx, send, settings, search } = setup();
  ctx.action = { id: 'new', mode: 'record', input: '白桦退款和云杉库存分开复查。' };
  ctx.references = [{ memoryId: 'private', itemId: 'selected', version: '1', text: '旧问题' }];
  expect(await propose(ctx)).toEqual({ services: settings.services });
  expect(search).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  const choice = settings.services[1];
  ctx.action.modelOverride = overrideFor(choice, 'not-a-record-model', 'low');
  await propose(ctx, { mode: 'record', choice });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).not.toHaveProperty('modelChoice');
  expect(send.mock.calls[0][0]).toMatchObject({
    serviceId: 'second',
    recipientId: 'second',
    purpose: 'record',
    scope: { vaultId: null, vaultIds: [] },
    history: [],
    memories: [],
    notes: [],
    input: ctx.action.input,
  });
});
test('identifiable recording destinations remain display-only after choosing a namesake', async () => {
  const { ctx, settings, send, store } = setup();
  ctx.action = { id: 'new', mode: 'record', input: '退款与库存' };
  settings.services = settings.services.map((service, i) => ({
    ...service,
    name: '本地样本',
    endpoint: 'https://example.invalid/deployment-' + i + '/chat/completions',
  }));
  const result = await propose(ctx);
  if (!('services' in result)) throw Error('expected a choice before sending');
  const labels = result.services.map((s) => serviceLabel(s, result.services, true));
  expect(new Set(labels).size).toBe(2);
  expect(labels[1]).toContain(settings.services[1].endpoint);
  expect(send).not.toHaveBeenCalled();
  const choice = result.services[1];
  await propose(ctx, { mode: 'record', choice });
  expect(send).toHaveBeenCalledOnce();
  const request = send.mock.calls[0][0];
  expect(request).toMatchObject({
    serviceId: choice.id,
    recipientId: choice.recipientId,
    input: ctx.action.input,
    history: [],
    notes: [],
    memories: [],
    scope: { vaultIds: [], vaultId: null },
  });
  expect(JSON.stringify([request, ...store.values()])).not.toContain('example.invalid');
});
test('a second local lookup detects other vaults hidden by a truncated result list', async () => {
  const { ctx, send, search, a } = setup();
  ctx.action = { id: 'new', mode: 'record', input: '白桦退款和云杉库存。' };
  search.mockResolvedValueOnce([hit(a, '退款条件')]);
  expect(await propose(ctx)).toHaveProperty('services');
  expect(search.mock.calls[1][1]).toEqual(['warehouse']);
  expect(send).not.toHaveBeenCalled();
});
test.each(['unmatched', 'disabled', 'stale', 'unavailable'])(
  'requires service selection for %s pre-match',
  async (why) => {
    const { ctx, send, settings, a, search } = setup();
    ctx.action = { id: 'record', mode: 'record', input: why === 'unmatched' ? '交班清单' : refund };
    if (why === 'disabled') settings.bindings[0].mode = 'disabled';
    if (why === 'stale')
      search.mockResolvedValueOnce([{ ...hit(a, '退款条件'), revision: 'outdated' }]);
    if (why === 'unavailable') search.mockRejectedValueOnce(new Error('unavailable'));
    expect(await propose(ctx)).toHaveProperty('services');
    expect(send).not.toHaveBeenCalled();
  },
);
test('unique match uses its vault service and retains the exact direct-record input', async () => {
  const { ctx, send, store, put } = setup();
  ctx.action = { id: 'record', mode: 'record', input: '  ' + refund + '\n' };
  send.mockImplementation((req) => Promise.resolve(reply(req, json(refund))));
  expect(await propose(ctx)).toMatchObject({ recordedInput: ctx.action.input });
  expect(send.mock.calls[0][0]).toMatchObject({
    recipientId: 'second',
    history: [],
    notes: [],
    scope: { vaultId: 'shop', vaultIds: ['shop'] },
  });
  expect(put).toHaveBeenCalledOnce();
  expect(store.get('thread')?.items[0]).toMatchObject({
    kind: 'fact',
    requestId: send.mock.calls[0][0].requestId,
  });
});
test('empty input or a rotated recipient cannot overwrite existing memory', async () => {
  const { ctx, send, store, settings } = setup();
  store.set('thread', memory());
  ctx.action = { id: 'blank', mode: 'record', input: ' \n ' };
  await expect(propose(ctx)).rejects.toThrow();
  ctx.action.input = '输入';
  await expect(
    propose(ctx, { mode: 'record', choice: { ...settings.services[0], recipientId: 'rotated' } }),
  ).rejects.toThrow('recipientChanged');
  expect(send).not.toHaveBeenCalled();
  expect(store.get('thread')?.revision).toBe('start');
});
test('only actually delivered user history is evidence; omitted lines and assistant claims stay pending', async () => {
  const { ctx, send, store } = setup();
  ctx.action.input = '不应发送的草稿';
  ctx.history.push({ requestId: 'q1', role: 'assistant', text: '只需扫码' });
  send.mockImplementation(async (req) => ({
    ...reply(req, json(refund, stock, '只需扫码')),
    omitted: 1,
    history: [req.history[0], req.history[2]],
  }));
  expect(await propose(ctx)).toMatchObject({ warning: expect.stringContaining('跳过') });
  expect(send.mock.calls[0][0]).toMatchObject({ input: '', notes: [], history: ctx.history });
  expect(store.get('thread')?.items.map((i) => i.kind)).toEqual([
    'fact',
    'suggestion',
    'suggestion',
  ]);
});
test.each(['badJSON', 'invented', 'empty', 'requestMismatch', 'timeout'])(
  'preserves memory on %s, never auto-retries',
  async (why) => {
    const { ctx, store, send } = setup();
    const old = memory();
    store.set('thread', old);
    send.mockImplementation(async (req) => {
      if (why === 'timeout') throw { code: 'timeout' };
      const result = reply(req, json(stock));
      if (why === 'badJSON') result.text = '{}';
      if (why === 'invented') result.history = [{ requestId: 'fake', role: 'user', text: refund }];
      if (why === 'empty') result.history = [];
      if (why === 'requestMismatch') result.requestId = 'different';
      return result;
    });
    await expect(propose(ctx)).rejects.toThrow();
    expect(store.get('thread')).toBe(old);
    expect(send).toHaveBeenCalledOnce();
  },
);
test('stop cancels the active request and ignores even a successful late answer', async () => {
  const { ctx, cancel, send, store } = setup();
  let finish!: (result: AssistantResult) => void;
  const wait = new Promise<AssistantResult>((resolve) => {
    finish = resolve;
  });
  send.mockImplementation(() => wait);
  const controller = new AbortController();
  const task = generate(ctx, { mode: 'initial' }, controller.signal);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const req = send.mock.calls[0][0];
  controller.abort();
  finish(reply(req, json(stock)));
  await expect(task).rejects.toThrow('cancelled');
  expect(cancel).toHaveBeenCalledWith(req.requestId);
  expect(store.size).toBe(0);
});
test('a retained conclusion is reprocessed alone, and live disablement wins over the cache', async () => {
  const { api, ctx, send, store, settings } = setup();
  const old = memory([item(stock), item(refund, 'two')]);
  old.items[0].sourceVaults = ['warehouse'];
  store.set('thread', old);
  const selected = reference(old, old.items[0]);
  ctx.action.modelOverride = overrideFor(settings.services[0], 'not-a-retained-model', 'high');
  await propose(ctx, { mode: 'retained', memory: old, item: old.items[0] });
  expect(send.mock.calls[0][0]).not.toHaveProperty('modelChoice');
  expect(send.mock.calls[0][0]).toMatchObject({
    input: '',
    history: [],
    notes: [],
    memories: [{ itemId: 'one', memoryId: 'thread', version: '1' }],
  });
  expect(send.mock.calls[0][0].memories[0]).not.toHaveProperty('text');
  settings.bindings.push({ vaultId: 'warehouse', mode: 'disabled', serviceId: null });
  expect(await inspectReference(api, selected, settings)).toBeNull();
  settings.bindings.pop();
  store.set('thread', { ...old, enabled: false });
  expect(await inspectReference(api, selected, settings)).toBeNull();
  store.delete('thread');
  expect(await inspectReference(api, selected, settings)).toBeNull();
  await expect(save(api, old, old)).rejects.toThrow('memoryChanged');
});
test('a source disabled while the request was pending cannot seed a new memory', async () => {
  const { ctx, send, store } = setup();
  const source = memory();
  store.set('thread', source);
  ctx.scope.conversationId = 'another';
  ctx.references = [reference(source, source.items[0])];
  send.mockImplementation(async (req) => {
    store.set('thread', { ...source, enabled: false });
    return reply(req, json(refund));
  });
  await expect(propose(ctx)).rejects.toThrow('permissionDenied');
  expect(store.has('another')).toBe(false);
});
test('an old selection never silently upgrades or expands into a chat or summary', async () => {
  const { api, ctx, send, store, settings } = setup();
  const old = memory();
  const selected = reference(old, old.items[0]);
  const revised = { ...old.items[0], version: '2', text: '新版内容' };
  store.set('thread', { ...old, items: [revised] });
  expect((await inspectReference(api, selected, settings))?.current.version).toBe('2');
  ctx.scope.conversationId = 'new-thread';
  ctx.references = [selected];
  await propose(ctx);
  expect(send.mock.calls[0][0].memories).toEqual([]);
  expect(JSON.stringify(send.mock.calls[0][0])).not.toContain(revised.text);
});
test('single-note organization locks the saved UTF-8 range, never searches, and checks full delivery', async () => {
  const { ctx, a, search, send, store, readNote } = setup();
  ctx.note = a;
  ctx.scope = {
    ...ctx.scope,
    vaultId: 'shop',
    docId: 'alpha',
    vaultIds: ['shop'],
    fullDocument: true,
  };
  ctx.references = [{ memoryId: 'x', itemId: 'y', version: '1', text: 'outside' }];
  const partial = async (req: AssistantRequest) => ({
    ...reply(req, json(refund)),
    partialNote: true,
  });
  send.mockImplementation(partial);
  expect(await propose(ctx)).toMatchObject({ warning: expect.stringContaining('部分内容') });
  expect(send.mock.calls[0][0]).toMatchObject({
    memories: [],
    scope: { fullDocument: false },
    notes: [
      { docId: 'alpha', revision: 'v1', start: 0, end: new TextEncoder().encode(a.content).length },
    ],
  });
  const saved = store.get('thread');
  await expect(propose(ctx, { mode: 'full' })).rejects.toThrow('contextTooLarge');
  expect(store.get('thread')).toBe(saved);
  a.content = '字'.repeat(16385);
  await expect(propose(ctx, { mode: 'full' })).rejects.toThrow('contextTooLarge');
  expect(send).toHaveBeenCalledTimes(2);
  expect(search).not.toHaveBeenCalled();
  expect(readNote.mock.calls.every(([vault, id]) => vault === 'shop' && id === 'alpha')).toBe(true);
});
test('rejects stale, wrong and unsaved single-note contexts before calling services', async () => {
  const { ctx, a, send, drafts } = setup();
  ctx.note = structuredClone(a);
  await expect(propose(ctx)).rejects.toThrow();
  ctx.scope = { ...ctx.scope, vaultId: 'shop', docId: 'alpha', vaultIds: ['shop'] };
  a.info.version = 'v2';
  await expect(propose(ctx)).rejects.toThrow('staleNote');
  a.info.version = 'v1';
  drafts.push({
    vaultId: 'shop',
    noteId: 'alpha',
    tabId: 'tab',
    baseVersion: 'v1',
    content: 'editing',
    paused: false,
  });
  await expect(propose(ctx)).rejects.toThrow('draftConflict');
  expect(send).not.toHaveBeenCalled();
});

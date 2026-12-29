import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { submits } from './presentation';
import { Transcript } from './Transcript';
import type { View } from './ui';
import type {
  AssistantApi,
  AssistantRequest,
  AssistantResult,
  Service,
  Settings,
} from '../assistant';
import type { DesktopApi, NoteInfo, SearchHit } from '../bridge';
import { appendOptions, historyFor, outdated } from './context';
import { flushConversations } from './persistence';
import { ChatSession } from './session';
import {
  cursorAt,
  type ConversationProps,
  type Host,
  type NoteConversationProps,
  type Thread,
} from './types';

const service = (id: string): Service => ({
  id,
  recipientId: 'receiver-' + id,
  name: '测试' + id,
  account: 'sample',
  model: 'text',
  stream: true,
  price: null,
  endpoint: 'https://example.invalid/' + id,
});
const a = service('a'),
  b = service('b');
const first: NoteInfo = {
  id: 'same',
  vaultId: 'one',
  version: 's1',
  path: '绿茶.md',
  readOnly: false,
};
const second: NoteInfo = { ...first, vaultId: 'two', path: '红茶.md' };
function hit(note: NoteInfo): SearchHit {
  const range = { start: 0, end: 6, startUtf16: 0, endUtf16: 2 };
  return {
    vaultId: note.vaultId,
    docId: note.id,
    path: note.path,
    title: note.path,
    snippet: '茶叶',
    section: '冲泡',
    blockId: null,
    field: 'body',
    range,
    snippetRange: range,
    revision: note.version,
  };
}
function result(r: AssistantRequest, text = '建议先温杯。'): AssistantResult {
  const { requestId, serviceId, recipientId, purpose } = r;
  return {
    requestId,
    text,
    notes: r.notes,
    history: r.history,
    memories: r.memories,
    omitted: 0,
    usage: {
      requestId,
      serviceId,
      recipientId,
      purpose,
      model: 'text',
      startedAt: 0,
      durationMs: 1,
      status: 'ok',
      inputTokens: null,
      outputTokens: null,
      price: null,
      estimatedCost: null,
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture() {
  const settings: Settings = {
    revision: 'rev',
    services: [a, b],
    defaultServiceId: a.id,
    bindings: [{ vaultId: 'two', mode: 'service', serviceId: b.id }],
  };
  const entries = new Map<string, Thread>();
  const search = vi.fn<DesktopApi['search']>(async () => [hit(first), hit(second)]);
  const readNote = vi.fn<DesktopApi['readNote']>(async () => ({ info: first, content: '茶叶' }));
  const put = vi.fn(async (_area: string, key: string, t: Thread) => {
    entries.set(key, structuredClone(t));
  });
  const remove = vi.fn<DesktopApi['remove']>(async (area, key) => {
    if (area === 'conversations') entries.delete(key);
  });
  const list = vi.fn(async () =>
    [...entries].map(([key, value]) => ({ key, value: structuredClone(value) })),
  );
  const saveNote = vi.fn(),
    preview = vi.fn(),
    confirm = vi.fn();
  const api = {
    search,
    readNote,
    put,
    remove,
    list,
    saveNote,
    preview,
    confirm,
  } as unknown as DesktopApi;
  const send = vi.fn<AssistantApi['send']>(async (request) => result(request));
  const cancel = vi.fn<AssistantApi['cancel']>(async () => true);
  const getSettings = vi.fn<AssistantApi['settings']>(async () => structuredClone(settings));
  const assistant = { send, cancel, settings: getSettings } as unknown as AssistantApi;
  const host: ConversationProps = {
    api,
    assistant,
    active: true,
    vaults: [first, second].map((n) => ({ id: n.vaultId, name: n.vaultId, root: 'sample' })),
    catalogs: Object.fromEntries(
      [first, second].map((n) => [n.vaultId, { directories: [], notes: [n], skipped: [] }]),
    ),
    recentNotes: [],
    chatRequest: null,
    onBrowse: vi.fn(),
    globalSearch: vi.fn(),
    openVault: async () => {},
    goSchedule: vi.fn(),
    refresh: async () => {},
    updated: vi.fn(),
    openNote: vi.fn(),
    openSettings: vi.fn(),
  };
  const single: NoteConversationProps = {
    ...host,
    note: { info: first, content: '茶叶' },
    close: vi.fn(),
  };
  async function boot(props: Host = host) {
    const c = new ChatSession(props);
    await Promise.all([c.refreshSettings(), c.load()]);
    return c;
  }
  return {
    api,
    settings,
    host,
    single,
    entries,
    send,
    cancel,
    search,
    readNote,
    put,
    remove,
    list,
    boot,
    saveNote,
    preview,
    confirm,
    getSettings,
  };
}
function edit(c: ChatSession, input: string) {
  c.edit(c.id, input, cursorAt(input.length));
}
function ask(c: ChatSession, input = '怎么泡茶？') {
  edit(c, input);
  return c.send(c.id);
}
const current = (c: ChatSession) => c.snapshot().current;
const last = (c: ChatSession) => current(c).turns.at(-1)!;

describe('routing and trusted provenance', () => {
  it('queries locally, sends ranges only and explicitly appends only the other service’s own results', async () => {
    const f = fixture(),
      c = await f.boot();
    await ask(c);
    expect(f.search).toHaveBeenCalledWith(
      '怎么泡茶？',
      ['one', 'two'],
      expect.objectContaining({ limit: 6, perDocument: 2, charBudget: 4096 }),
    );
    expect(f.send).toHaveBeenCalledTimes(1);
    const firstCall = f.send.mock.calls[0][0];
    expect(firstCall).toMatchObject({
      purpose: 'answer',
      serviceId: a.id,
      recipientId: a.recipientId,
      notes: [{ vaultId: 'one', docId: first.id, revision: 's1', start: 0, end: 6 }],
      history: [],
      memories: [],
    });
    expect(JSON.stringify(firstCall)).not.toMatch(/红茶|绿茶|茶叶|冲泡|two/);
    const turn = last(c);
    expect(turn.used[0].path).toBe(first.path);
    expect(turn.local[0].path).toBe(second.path);
    expect(appendOptions(current(c), f.host, f.settings, turn)).toEqual([b]);
    edit(c, '保留我的草稿');
    await c.send(c.id, { turn, service: b });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[1][0]).toMatchObject({
      purpose: 'append',
      input: '怎么泡茶？',
      notes: [{ vaultId: 'two' }],
      scope: { vaultIds: ['two'] },
      serviceId: b.id,
      memories: [],
      history: [],
    });
    expect(current(c).draft).toBe('保留我的草稿');
    expect(appendOptions(current(c), f.host, f.settings, turn)).toEqual([]);
    expect(f.saveNote).not.toHaveBeenCalled();
    expect(f.preview).not.toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
  });
  it('keeps the initiating vault’s route when widening search and rejects an unrelated hit', async () => {
    const f = fixture(),
      c = await f.boot();
    c.setHost({ ...f.host, chatRequest: { nonce: 'new', vaultId: 'two' } });
    const id = c.id;
    await ask(c);
    expect(f.search).toHaveBeenCalledWith(
      expect.any(String),
      ['two'],
      expect.objectContaining({ preferredVaultId: 'two' }),
    );
    expect(last(c).used.map((n) => n.vaultId)).toEqual(['two']);
    expect(last(c).local).toEqual([]);
    c.changeScope(c.id, ['one', 'two', 'stray']);
    f.search.mockResolvedValueOnce([hit(first)]);
    await ask(c);
    expect(f.send.mock.calls[1][0]).toMatchObject({
      serviceId: 'b',
      notes: [],
      scope: { vaultId: 'two' },
    });
    expect(last(c).local).toHaveLength(1);
    c.setHost({ ...f.host, chatRequest: { nonce: 'new', vaultId: 'one' } });
    expect(c.id).toBe(id);
    c.changeScope(id, []);
    await ask(c);
    expect(f.search).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[2][0].history).toEqual([]);
    expect(last(c).omitted).toBe(true);
  });
  it('blocks stale versions and never silently retries failed search', async () => {
    const f = fixture(),
      c = await f.boot();
    f.search.mockResolvedValueOnce([hit({ ...first, version: 'other' })]);
    await ask(c);
    expect(last(c).error).toBe('staleNote');
    f.search.mockRejectedValueOnce(new Error('test'));
    await c.send(c.id);
    expect(last(c).error).toBe('index');
    expect(f.send).not.toHaveBeenCalled();
    expect(current(c).draft).toBe('怎么泡茶？');
  });
  it('checks settings again between lookup and dispatch and discards dependent answers after revocation', async () => {
    const f = fixture(),
      c = await f.boot();
    await ask(c);
    f.search.mockResolvedValueOnce([]);
    await ask(c, '接着说');
    expect(last(c).parents).toHaveLength(1);
    f.search.mockImplementationOnce(async () => {
      f.settings.bindings.push({ vaultId: 'one', mode: 'disabled', serviceId: null });
      f.settings.revision = 'different';
      return [hit(first), hit(second)];
    });
    await ask(c, '待确认的问题');
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(last(c).error).toBe('recipientChanged');
    expect(current(c).draft).toBe('待确认的问题');
    await c.send(c.id);
    expect(f.send.mock.calls[2][0]).toMatchObject({ history: [], notes: [] });
    expect(last(c).omitted).toBe(true);
    expect(last(c).local).toHaveLength(2);
    expect(appendOptions(current(c), f.host, f.settings, last(c))).toEqual([b]);
  });
  it('retains the same recipient’s pairs after only a model change, isolates other accounts', async () => {
    const f = fixture(),
      c = await f.boot();
    await ask(c);
    const firstTurn = last(c);
    f.settings.services[0] = { ...a, model: 'new-model' };
    f.settings.revision = 'model';
    await c.refreshSettings();
    await ask(c, '下一题');
    expect(f.send.mock.calls[1][0].history).toEqual([firstTurn.question, firstTurn.answer]);
    f.settings.services[0] = { ...a, recipientId: 'unknown' };
    f.settings.revision = 'new-account';
    await c.refreshSettings();
    await ask(c, '给新服务');
    expect(f.send.mock.calls[2][0].history).toEqual([]);
  });
  it('does not send a draft with no service, and recovers after explicit setup', async () => {
    const f = fixture();
    f.settings.defaultServiceId = null;
    const c = await f.boot();
    await ask(c);
    expect(f.send).not.toHaveBeenCalled();
    expect(current(c).draft).toBe('怎么泡茶？');
    f.settings.defaultServiceId = 'a';
    f.settings.revision = 'new';
    c.setHost({ ...f.host, active: false });
    c.setHost(f.host);
    await c.refreshSettings();
    expect(f.send).not.toHaveBeenCalled();
    await c.send(c.id);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it('does not turn unused or invented citations into sources', async () => {
    const f = fixture(),
      c = await f.boot();
    f.send.mockImplementationOnce(async (r) => ({
      ...result(r, '伪造[9]'),
      notes: [],
      omitted: 1,
    }));
    await ask(c);
    expect(last(c).used).toEqual([]);
    expect(last(c).omitted).toBe(true);
    f.send.mockImplementationOnce(async (r) => ({
      ...result(r),
      notes: [{ ...r.notes[0], vaultId: 'two' }],
    }));
    await ask(c);
    expect(last(c).error).toBe('invalidResponse');
    expect(last(c).used).toEqual([]);
  });
});

describe('interruption and recovery', () => {
  it.each([
    'offline',
    'cancelled',
    'timeout',
    'incomplete',
    'rateLimited',
    'permissionDenied',
    'unauthorized',
  ])('restores input after %s without resending a fragment', async (code) => {
    const f = fixture(),
      c = await f.boot();
    f.send.mockImplementationOnce(async (r, delta) => {
      delta?.({ requestId: r.requestId, text: '半句' });
      throw { code };
    });
    await ask(c);
    const broken = last(c);
    expect(broken.state).toBe('interrupted');
    expect(broken.answer.text).toBe('半句');
    expect(historyFor(current(c), f.host, f.settings)).toEqual([]);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(current(c).draft).toBe('怎么泡茶？');
    await c.send(c.id);
    expect(last(c).state).toBe('complete');
    expect(last(c).question.requestId).not.toBe(broken.question.requestId);
    expect(f.send.mock.calls[1][0].history).toEqual([]);
  });
  it('cancels a running search before it can post and ignores the wrong conversation', async () => {
    const f = fixture(),
      c = await f.boot();
    const started = deferred<AbortSignal>(),
      lookup = deferred<SearchHit[]>();
    f.search.mockImplementationOnce((_q, _ids, options) => {
      started.resolve(options!.signal!);
      return lookup.promise;
    });
    const id = c.id;
    const posting = ask(c);
    const signal = await started.promise;
    c.start();
    c.edit(id, '旧编辑', cursorAt(3));
    await c.send(id);
    lookup.resolve([hit(first)]);
    await posting;
    expect(signal.aborted).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
    expect(current(c).draft).toBe('');
    c.select(id);
    expect(current(c).draft).toBe('怎么泡茶？');
  });
  it('keeps only the captured delta when switching, ignores late stream and preserves newer typing', async () => {
    const f = fixture(),
      c = await f.boot();
    const started = deferred<(text: string) => void>(),
      later = deferred<AssistantResult>();
    f.send.mockImplementationOnce((r, delta) => {
      const sendDelta = (text: string) => delta?.({ requestId: r.requestId, text });
      delta?.({ requestId: 'wrong', text: '错位' });
      sendDelta('初稿');
      started.resolve(sendDelta);
      return later.promise;
    });
    const id = c.id;
    const promise = ask(c);
    const write = await started.promise;
    edit(c, '新输入');
    await c.send(id);
    expect(f.send).toHaveBeenCalledTimes(1);
    c.start();
    const nextId = c.id;
    await ask(c, '下一次');
    write('迟到');
    later.resolve(result(f.send.mock.calls[0][0], '迟到'));
    await promise;
    expect(c.id).toBe(nextId);
    expect(last(c).answer.text).not.toContain('迟到');
    c.select(id);
    expect(f.cancel).toHaveBeenCalledExactlyOnceWith(last(c).answer.requestId);
    expect(current(c).draft).toBe('新输入');
    expect(last(c).answer.text).toBe('初稿');
    expect(last(c).state).toBe('interrupted');
  });
  it('requires matching operation and recipient IDs in a completed response', async () => {
    const f = fixture(),
      c = await f.boot();
    f.send.mockImplementationOnce(async (r) => ({ ...result(r), requestId: 'wrong' }));
    await ask(c);
    expect(last(c).error).toBe('invalidResponse');
    f.send.mockImplementationOnce(async (r) => ({
      ...result(r),
      usage: { ...result(r).usage, recipientId: b.recipientId },
    }));
    await ask(c);
    expect(last(c).error).toBe('invalidResponse');
  });
});
describe('local persistence', () => {
  it('starts empty on launch and restores independent drafts, selection, scroll and scope through history', async () => {
    const f = fixture(),
      c = await f.boot();
    const id = c.id;
    await ask(c);
    c.changeScope(id, ['one']);
    edit(c, '第一次的草稿');
    const cursor = { start: 1, end: 3, direction: 'backward' as const };
    c.selection(id, cursor);
    c.read(id, 167);
    c.start();
    const next = c.id;
    edit(c, '另一份草稿');
    const count = f.send.mock.calls.length;
    c.dispose();
    expect(await flushConversations(f.api)).toBe(true);
    const again = await f.boot();
    expect(current(again)).toMatchObject({ draft: '', turns: [], references: [] });
    expect(again.id).not.toBe(next);
    again.select(id);
    expect(current(again)).toMatchObject({
      cursor,
      scope: { vaultIds: ['one'] },
      scroll: 167,
      draft: '第一次的草稿',
    });
    expect(last(again).state).toBe('complete');
    again.select(next);
    expect(current(again).draft).toBe('另一份草稿');
    expect(f.send).toHaveBeenCalledTimes(count);
  });
  it('recovers persisted in-flight messages as interrupted without replaying them', async () => {
    const f = fixture(),
      c = await f.boot();
    await ask(c);
    await flushConversations(f.api);
    const old = f.entries.get(c.id)!;
    old.turns[0].state = 'running';
    const fresh = await f.boot();
    fresh.select(c.id);
    expect(last(fresh).state).toBe('interrupted');
    expect(current(fresh).draft).toBe('怎么泡茶？');
    expect(historyFor(current(fresh), f.host, f.settings)).toEqual([]);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it('merges delayed initial history without replacing newly edited threads', async () => {
    const f = fixture();
    const original = await f.boot();
    edit(original, '旧稿');
    await flushConversations(f.api);
    const gate = deferred<void>();
    f.list.mockImplementationOnce(async () => {
      const values = [...f.entries].map(([key, value]) => ({ key, value }));
      await gate.promise;
      return values;
    });
    const c = new ChatSession(f.host);
    const load = c.load();
    await vi.waitFor(() => expect(f.list).toHaveBeenCalledTimes(2));
    edit(c, '新稿');
    gate.resolve();
    await load;
    expect(current(c).draft).toBe('新稿');
    expect(c.snapshot().others[0].draft).toBe('旧稿');
    expect(f.send).not.toHaveBeenCalled();
  });
  it('serializes late writes and deletes, keeping memory unless explicitly requested', async () => {
    const f = fixture(),
      c = await f.boot();
    const id = c.id;
    const gate = deferred<void>();
    f.put.mockImplementationOnce(async (_area, key, t) => {
      await gate.promise;
      f.entries.set(key, t);
    });
    edit(c, '初稿');
    const flush = flushConversations(f.api);
    edit(c, '修改');
    const removed = c.remove(id, false);
    gate.resolve();
    await flush;
    expect(await removed).toBe(true);
    expect(f.entries.has(id)).toBe(false);
    expect(f.remove.mock.calls).toEqual([['conversations', id]]);
    edit(c, '另一个');
    const next = c.id;
    expect(await c.remove(next, true)).toBe(true);
    expect(f.remove.mock.calls.slice(1)).toEqual([
      ['memories', next],
      ['conversations', next],
    ]);
    expect(await c.remove(next, true)).toBe(false);
  });
  it('shows partial deletion failure and never discards the conversation on failed memory deletion', async () => {
    const f = fixture(),
      c = await f.boot();
    edit(c, '暂时保留');
    await flushConversations(f.api);
    f.remove.mockRejectedValueOnce(new Error());
    expect(await c.remove(c.id, true)).toBe(false);
    expect(f.entries.has(c.id)).toBe(true);
    expect(f.remove).toHaveBeenCalledTimes(1);
    f.remove.mockResolvedValueOnce().mockRejectedValueOnce(new Error());
    expect(await c.remove(c.id, true)).toBe(false);
    expect(c.snapshot().notice).toContain('已删除本机记忆');
    expect(current(c).draft).toBe('暂时保留');
  });
  it('surfaces unreadable history, retries a failed save and does not lose edits', async () => {
    const f = fixture();
    f.list.mockRejectedValueOnce(new Error());
    const c = await f.boot();
    expect(c.snapshot().loadFailed).toBe(true);
    await c.load();
    expect(c.snapshot().loadFailed).toBe(false);
    f.put.mockRejectedValueOnce(new Error());
    edit(c, '待保存');
    expect(await flushConversations(f.api)).toBe(false);
    expect(current(c).draft).toBe('待保存');
    expect(await c.journal.retry()).toBe(true);
    expect(f.entries.get(c.id)?.draft).toBe('待保存');
  });
});
describe('single-note boundaries', () => {
  it('limits search and context to the saved version and isolates same IDs in other vaults', async () => {
    const f = fixture(),
      ordinary = await f.boot();
    await ask(ordinary, '普通历史');
    await flushConversations(f.api);
    const c = await f.boot(f.single);
    expect(c.snapshot().others).toEqual([]);
    c.changeScope(c.id, ['two']);
    c.references(c.id, [{ memoryId: 'm', itemId: 'i', version: '1', text: '禁止引用' }]);
    await c.openPanel(c.id, 'library');
    expect(c.snapshot().panel).toBeNull();
    await ask(c);
    expect(f.search).toHaveBeenLastCalledWith(
      '怎么泡茶？',
      ['one'],
      expect.objectContaining({ docId: first.id, limit: 2 }),
    );
    const request = f.send.mock.calls[1][0];
    expect(request).toMatchObject({
      scope: { vaultId: 'one', docId: first.id, vaultIds: ['one'] },
      history: [],
      memories: [],
    });
    expect(request.notes).toEqual([
      { vaultId: 'one', docId: first.id, revision: 's1', start: 0, end: 6 },
    ]);
    expect(last(c).local).toEqual([]);
    expect(appendOptions(current(c), f.single, f.settings, last(c))).toEqual([]);
    await c.openPanel(c.id, 'organize');
    expect(c.snapshot().panel?.note).toEqual(f.single.note);
    expect(c.snapshot().panel?.history).toHaveLength(2);
    expect(c.snapshot().panel?.references).toEqual([]);
    await flushConversations(f.api);
    const fresh = await f.boot();
    expect(fresh.snapshot().others.map((t) => t.scope.conversationId)).toEqual([ordinary.id]);
    const noteAgain = await f.boot(f.single);
    expect(noteAgain.id).toBe(c.id);
  });
  it('prevents use of an unrelated draft or a newer disk version and keeps old history read-only', async () => {
    const f = fixture(),
      c = await f.boot(f.single);
    f.readNote.mockResolvedValueOnce({ info: first, content: '盘上版本不同' });
    await ask(c);
    expect(last(c).error).toBe('staleNote');
    f.readNote.mockResolvedValue({ info: { ...first, version: 'new' }, content: '茶叶' });
    await c.send(c.id);
    expect(f.send).not.toHaveBeenCalled();
    await flushConversations(f.api);
    const changed = { ...f.single, note: { info: { ...first, version: 'new' }, content: '茶叶' } };
    const next = await f.boot(changed);
    expect(next.id).not.toBe(c.id);
    next.select(c.id);
    expect(outdated(current(next), changed)).toBe(true);
    await next.send(next.id);
    expect(f.send).not.toHaveBeenCalled();
  });
  it('uses valid UTF-8 offsets on a local miss, marks partial answers and never asks for a full rewrite', async () => {
    const f = fixture();
    f.single.note.content = '茶'.repeat(4095) + '🍵'.repeat(100);
    f.readNote.mockResolvedValue(f.single.note);
    f.search.mockResolvedValue([]);
    const c = await f.boot(f.single);
    await ask(c);
    const r = f.send.mock.calls[0][0];
    expect(r.notes[0].end).toBe(4095 * 3);
    expect(r.scope.fullDocument).not.toBe(true);
    expect(last(c).partial).toBe(true);
  });
});
describe('organize handoff', () => {
  const memory = { memoryId: 'memory', itemId: 'item', version: 'one', text: '私有摘录' };
  it('exposes only explicit reference IDs, never the staged draft or the memory text', async () => {
    const f = fixture(),
      c = await f.boot();
    await c.openPanel(c.id, 'library');
    const action = c.snapshot().panel!.action.id;
    c.reference(action, memory);
    c.closePanel(action);
    c.reference(action, { ...memory, version: 'newer' });
    await ask(c);
    const r = f.send.mock.calls[0][0];
    expect(r.memories).toEqual([{ memoryId: 'memory', itemId: 'item', version: 'one' }]);
    expect(JSON.stringify(r)).not.toContain(memory.text);
    edit(c, '未发送的草稿');
    await c.openPanel(c.id, 'organize');
    const panel = c.snapshot().panel!;
    expect(panel.action.mode).toBe('organize');
    expect(panel.action.input).toBeUndefined();
    expect(JSON.stringify(panel.history)).not.toContain('草稿');
    expect(panel.references).toEqual([memory]);
    c.onNotice(panel.action.id, {
      conversationId: c.id,
      message: '完成',
      recordedInput: '未发送的草稿',
    });
    expect(current(c).draft).toBe('未发送的草稿');
  });
  it('clears direct input only for a matching success and keeps its conversation identity', async () => {
    const f = fixture(),
      c = await f.boot();
    const id = c.id;
    edit(c, '  只记录这条  ');
    await c.openPanel(id, 'record');
    const action = c.snapshot().panel!.action;
    expect(action.input).toBe('  只记录这条  ');
    const notice = { conversationId: id, message: '已记录', recordedInput: action.input };
    c.onNotice(action.id, { ...notice, conversationId: 'other' });
    c.onNotice(action.id, { ...notice, recordedInput: '其他输入' });
    expect(current(c).draft).toBe(action.input);
    c.onNotice(action.id, notice);
    expect(c.id).toBe(id);
    expect(current(c).draft).toBe('');
    expect(current(c).turns).toEqual([]);
    c.closePanel(action.id);
    c.start();
    edit(c, action.input!);
    c.onNotice(action.id, notice);
    expect(current(c).draft).toBe(action.input);
    expect(f.send).not.toHaveBeenCalled();
  });
});
describe('composer and transcript', () => {
  it('ignores the composition Enter including legacy WebView key code 229 and Shift+Enter', () => {
    const enter = {
      key: 'Enter',
      keyCode: 13,
      isComposing: false,
      shiftKey: false,
      repeat: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
    };
    expect(submits(enter, false)).toBe(true);
    expect(submits(enter, true)).toBe(false);
    for (const partial of [
      { isComposing: true },
      { keyCode: 229 },
      { repeat: true },
      { shiftKey: true },
      { key: 'a' },
    ])
      expect(submits({ ...enter, ...partial }, false)).toBe(false);
  });
  it('does not use the retry button to post a newly typed draft', async () => {
    const f = fixture(),
      c = await f.boot();
    f.send.mockRejectedValueOnce({ code: 'offline' });
    await ask(c, '旧问题');
    edit(c, '新输入');
    await c.send(c.id, undefined, '旧问题');
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(current(c).draft).toBe('新输入');
  });
  it('renders untrusted model text inertly, with a distinct no-evidence warning and no fake citation', async () => {
    const f = fixture(),
      c = await f.boot();
    f.search.mockResolvedValue([]);
    f.send.mockImplementation(async (r) =>
      result(r, '<img src="https://example.invalid/x"> [12] [link](https://example.invalid)'),
    );
    await ask(c, '有什么建议？');
    const view: View = {
      host: f.host,
      session: c,
      state: c.snapshot(),
      summary: null,
      compact: true,
      home: false,
      sidebar: false,
      toggleSidebar: vi.fn(),
      show: vi.fn(),
      start: vi.fn(),
      choose: vi.fn(),
      library: vi.fn(),
    };
    const html = renderToStaticMarkup(createElement(Transcript, { view }));
    expect(html).toContain('&lt;img');
    expect(html).toContain('未查到获准的笔记依据');
    expect(html).toContain('AI 建议');
    expect(html).not.toMatch(/<img[^>]*src="https:|<a\s|\[12\]|已提供的笔记/);
    expect(last(c).answer.text).toContain('[12]');
  });
});
describe('guarding pending operations', () => {
  it('leaves oversized UTF-8 input editable before searching or allocating a request', async () => {
    const f = fixture(),
      c = await f.boot();
    const large = '中文'.repeat(12000);
    await ask(c, large);
    expect(f.search).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(current(c).draft).toBe(large);
    expect(c.snapshot().notice).toContain('过长');
    expect(current(c).turns).toHaveLength(0);
  });
  it('omits prior and derived turns when the user removes a selected memory', async () => {
    const f = fixture(),
      c = await f.boot();
    c.references(c.id, [{ memoryId: 'm', itemId: 'i', version: 'v', text: '旧结论' }]);
    await ask(c);
    await ask(c, '继续说明');
    c.references(c.id, []);
    await ask(c, '移除了来源');
    expect(f.send.mock.calls[2][0].history).toEqual([]);
    expect(f.send.mock.calls[2][0].memories).toEqual([]);
    expect(last(c).omitted).toBe(true);
  });
  it('cancels a pending panel before a delayed settings response can launch a record action', async () => {
    const f = fixture(),
      c = await f.boot();
    edit(c, '确认前不会发送');
    const gate = deferred<Settings>();
    f.getSettings.mockImplementationOnce(() => gate.promise);
    const pending = c.openPanel(c.id, 'record');
    c.closePanel();
    gate.resolve(f.settings);
    await pending;
    expect(c.snapshot().panel).toBeNull();
    expect(c.snapshot().preparing).toBe(false);
    expect(current(c).draft).toBe('确认前不会发送');
    expect(f.send).not.toHaveBeenCalled();
  });
  it('rejects a note changed by a catalog update during search', async () => {
    const f = fixture(),
      c = await f.boot();
    f.search.mockImplementationOnce(async () => {
      c.setHost({
        ...f.host,
        catalogs: {
          ...f.host.catalogs,
          one: { notes: [{ ...first, version: 'new' }], directories: [], skipped: [] },
        },
      });
      return [hit(first)];
    });
    await ask(c);
    expect(f.send).not.toHaveBeenCalled();
    expect(last(c).error).toBe('staleNote');
  });
  it('blocks an additional service when its grant changes before confirmation', async () => {
    const f = fixture(),
      c = await f.boot();
    await ask(c);
    const turn = last(c);
    edit(c, '留下这条草稿');
    f.settings.bindings = [{ vaultId: 'two', mode: 'disabled', serviceId: null }];
    f.settings.revision = 'disabled';
    await c.send(c.id, { turn, service: b });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(current(c).draft).toBe('留下这条草稿');
    expect(last(c).error).toBe('recipientChanged');
  });
});
describe('lifecycle boundaries', () => {
  it('keeps an edit newer than a queued retry and surfaces invalid records without overwriting them', async () => {
    const f = fixture(),
      c = await f.boot();
    f.put.mockRejectedValueOnce(new Error('storage'));
    edit(c, '较早');
    expect(await flushConversations(f.api)).toBe(false);
    const retry = c.journal.retry();
    edit(c, '刚输入的内容');
    expect(await retry).toBe(true);
    expect(f.entries.get(c.id)?.draft).toBe('刚输入的内容');
    f.entries.set('mismatched-key', current(c));
    const fresh = await f.boot();
    expect(fresh.snapshot().invalid).toBe(true);
    expect(fresh.snapshot().others).toHaveLength(1);
    expect(f.entries.has('mismatched-key')).toBe(true);
  });
  it('cancels on route change and ignores data received after leaving', async () => {
    const f = fixture(),
      c = await f.boot();
    const posted = deferred<AssistantRequest>(),
      response = deferred<AssistantResult>();
    f.send.mockImplementationOnce((r) => {
      posted.resolve(r);
      return response.promise;
    });
    const sending = ask(c);
    const r = await posted.promise;
    c.setHost({ ...f.host, active: false });
    await ask(c, '隐藏的输入');
    response.resolve(result(r));
    await sending;
    expect(f.cancel).toHaveBeenCalledExactlyOnceWith(r.requestId);
    expect(last(c).state).toBe('interrupted');
    expect(last(c).answer.text).toBe('');
    expect(current(c).draft).toBe(r.input);
    c.setHost(f.host);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it('does not expand a saved scope when more vaults appear later', async () => {
    const f = fixture();
    const one = { ...f.host, vaults: [f.host.vaults[0]] };
    const c = await f.boot(one);
    edit(c, '已有内容');
    c.setHost(f.host);
    await c.send(c.id);
    expect(f.search.mock.calls[0][1]).toEqual(['one']);
    c.start();
    expect(current(c).scope.vaultIds).toEqual(['one', 'two']);
    c.changeScope(c.id, []);
    c.setHost({ ...f.host });
    expect(current(c).scope.vaultIds).toEqual([]);
  });
});

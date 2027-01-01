import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { conversationSummary, submits } from './presentation';
import { Composer } from './Composer';
import { Feedback } from './Conversation';
import { Header, Overview, Sidebar, Welcome } from './Navigation';
import { LocalNote } from './LocalNote';
import { Popover } from './Overlays';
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
import { overrideFor } from '../assistant/choice';
import { generate } from '../organize/generate';
import { item, json, memory as memoryBook } from '../organize/testSupport';
import type { SelectedMemory } from '../organize';
import { appendOptions, chatModel, historyFor, outdated, serviceFor } from './context';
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

function mockReference(api: DesktopApi, ref: SelectedMemory, recipientId = a.recipientId) {
  const book = memoryBook([{ ...item(ref.text, ref.itemId), version: ref.version, recipientId }]);
  book.conversationId = ref.memoryId;
  api.get = vi.fn().mockImplementation(async (_area, key) => (key === ref.memoryId ? book : null));
}

function screen(host: Host, session: ChatSession, compact = false): View {
  const state = session.snapshot();
  return {
    host,
    session,
    state,
    compact,
    summary: { exists: false, pending: 0, written: 0 },
    home: !('note' in host) && !state.current.turns.length,
    show: vi.fn(),
    start: vi.fn(),
    choose: vi.fn(),
    library: vi.fn(),
  };
}

describe('conversation model selection', () => {
  it.each([a.id, null])(
    'sends and organizes only B turns with global default %s',
    async (defaultId) => {
      const f = fixture();
      f.settings.defaultServiceId = defaultId;
      const local = { ...b, endpoint: 'assistant://codex', stream: false, model: 'default' };
      f.settings.services[1] = local;
      const ref = { memoryId: 'private', itemId: 'tea', version: '1', text: '只供甲参考' };
      mockReference(f.api, ref);
      const c = await f.boot();
      c.references(c.id, [ref]);
      if (defaultId) {
        await ask(c, '甲的问题');
        expect(f.send.mock.calls[0][0].scope).not.toHaveProperty('selectedServiceId');
        expect(f.send.mock.calls[0][0].memories).toHaveLength(1);
      }
      edit(c, '乙的问题');
      const before = f.send.mock.calls.length;
      c.selectService(c.id, local);
      expect(f.send).toHaveBeenCalledTimes(before);
      expect(current(c).draft).toBe('乙的问题');
      expect(c.snapshot().notice).toContain('此前其他服务的回答不会带入');
      expect(c.snapshot().settings).toEqual(f.settings);
      await c.send(c.id);
      const answer = f.send.mock.calls[before][0];
      expect(answer).toMatchObject({
        serviceId: b.id,
        recipientId: b.recipientId,
        purpose: 'answer',
        scope: { selectedServiceId: b.id, vaultId: null, docId: null, vaultIds: ['two'] },
        history: [],
        memories: [],
        notes: [{ vaultId: 'two' }],
      });
      expect(JSON.stringify(answer)).not.toMatch(/甲的问题|只供甲参考|private|one/);
      const turn = last(c);
      edit(c, '不要整理的草稿');
      await c.openPanel(c.id, 'organize');
      const panel = c.snapshot().panel!;
      expect(panel.history).toEqual([turn.question, turn.answer]);
      expect(panel.references).toEqual([]);
      f.send.mockImplementationOnce(async (request) => result(request, json('乙的问题')));
      await generate(
        { ...panel, api: f.api, assistant: f.host.assistant },
        { mode: 'initial' },
        new AbortController().signal,
      );
      const summary = f.send.mock.calls[before + 1][0];
      expect(summary).toMatchObject({
        serviceId: b.id,
        recipientId: b.recipientId,
        purpose: 'organize',
        history: panel.history,
        scope: { selectedServiceId: b.id, vaultIds: ['two'] },
        memories: [],
        notes: [],
      });
      expect(JSON.stringify(summary)).not.toMatch(/甲的问题|草稿|只供甲参考|private|one/);
      expect(f.confirm).not.toHaveBeenCalled();
      c.closePanel();
      c.selectService(c.id, a);
      await c.send(c.id);
      expect(JSON.stringify(f.send.mock.calls.at(-1)![0])).not.toContain('乙的问题');
    },
  );
  it('persists only the selected identity with the draft and stops on replacement or deletion', async () => {
    const f = fixture(),
      c = await f.boot();
    c.selectService(c.id, b);
    edit(c, '保留我的草稿');
    await flushConversations(f.api);
    const restored = await f.boot();
    expect(current(restored).selection).toBeUndefined();
    restored.select(c.id);
    expect(current(restored).selection).toEqual({ id: b.id, recipientId: b.recipientId });
    expect(JSON.stringify(f.entries.get(c.id))).not.toContain('example.invalid');
    f.settings.services[1] = { ...b, recipientId: 'another' };
    f.settings.revision = 'rotated';
    await restored.send(c.id);
    expect(last(restored).error).toBe('recipientChanged');
    expect(current(restored).draft).toBe('保留我的草稿');
    expect(serviceFor(f.settings, current(restored), f.host)).toBeNull();
    restored.selectService(c.id, b);
    await restored.send(c.id);
    f.settings.services.pop();
    f.settings.revision = 'removed';
    await restored.refreshSettings();
    await restored.send(c.id);
    await restored.openPanel(c.id, 'organize');
    expect(restored.snapshot().panel).toBeNull();
    expect(f.send).not.toHaveBeenCalled();
    expect(current(restored).draft).toBe('保留我的草稿');
    restored.selectService(c.id, a);
    await restored.send(c.id);
    expect(f.send.mock.calls[0][0].serviceId).toBe(a.id);
  });
  it('stops before organize when the account changes between opening the panel and generation', async () => {
    const f = fixture(),
      c = await f.boot();
    f.api.get = vi.fn().mockResolvedValue(null);
    c.selectService(c.id, b);
    await ask(c);
    await c.openPanel(c.id, 'organize');
    f.settings.services[1] = { ...b, recipientId: 'replaced' };
    await expect(
      generate(
        { ...c.snapshot().panel!, api: f.api, assistant: f.host.assistant },
        { mode: 'initial' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('recipientChanged');
    expect(f.send).toHaveBeenCalledOnce();
  });
  it('locks the origin and single note, and never overrides disabled AI even when widening the scope', async () => {
    const f = fixture();
    const vault = { ...f.host, chatRequest: { nonce: '1', vaultId: 'one' } };
    for (const host of [f.single, vault]) {
      const c = await f.boot(host);
      c.selectService(c.id, b);
      expect(current(c).selection).toBeUndefined();
      await ask(c);
      expect(f.send.mock.calls.at(-1)![0].serviceId).toBe(a.id);
      expect(f.send.mock.calls.at(-1)![0].scope).not.toHaveProperty('selectedServiceId');
    }
    f.settings.bindings.push({ vaultId: 'one', mode: 'disabled', serviceId: null });
    f.send.mockClear();
    for (const host of [f.single, vault, f.host]) {
      const c = await f.boot(host);
      c.changeScope(c.id, host === f.host ? ['one'] : ['one', 'two']);
      c.selectService(c.id, b);
      await ask(c);
      await c.openPanel(c.id, 'record');
      expect(c.snapshot().panel).toBeNull();
      expect(current(c).selection).toBeUndefined();
      expect(current(c).draft).toBe('怎么泡茶？');
    }
    expect(f.send).not.toHaveBeenCalled();
  });
  it('keeps direct records and confirmed appends separate from the chat selection', async () => {
    const f = fixture(),
      c = await f.boot();
    f.api.get = vi.fn().mockResolvedValue(null);
    c.selectService(c.id, b);
    edit(c, '只记录这条');
    await c.openPanel(c.id, 'record');
    const panel = c.snapshot().panel!;
    expect(panel.scope).not.toHaveProperty('selectedServiceId');
    await expect(
      generate(
        { ...panel, api: f.api, assistant: f.host.assistant },
        { mode: 'initial' },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ services: f.settings.services });
    expect(f.send).not.toHaveBeenCalled();
    c.closePanel();
    await c.send(c.id);
    await c.send(c.id, { turn: last(c), service: a });
    expect(f.send.mock.calls[1][0]).toMatchObject({
      purpose: 'append',
      serviceId: a.id,
      history: [],
    });
    expect(f.send.mock.calls[1][0].scope).not.toHaveProperty('selectedServiceId');
    expect(current(c).selection?.id).toBe(b.id);
  });
});

describe('service destinations', () => {
  it('omits a repeated destination only for the same fully visible service in a wide chat', async () => {
    const f = fixture();
    f.settings.services = [a, b].map((item) => ({ ...item, name: '样本', endpoint: 'invalid' }));
    const c = await f.boot();
    const view = screen(f.host, c);
    const [first, second] = view.state.settings!.services;
    const render = (view: View, visibleService?: Service) =>
      renderToStaticMarkup(createElement(Composer, { view, visibleService, centered: view.home }));
    const destination = '对话服务 · 样本 · 编号 a';
    expect(render(view)).toContain(destination);
    expect(render(view, second)).toContain(destination);
    expect(render(view, first)).not.toContain(destination);
    expect(render(screen(f.host, c, true), first)).toContain(destination);
    const single = screen(f.single, await f.boot(f.single));
    expect(render(single, single.state.settings!.services[0])).toContain(destination);
    await ask(c);
    const reply = screen(f.host, c);
    const transcript = renderToStaticMarkup(createElement(Transcript, { view: reply }));
    expect(transcript).toContain('请 样本 · 编号 b 追加回答');
    expect(transcript).toContain('title="样本 · 账户 sample · 模型 text · 地址不可用 · 编号 b"');
    expect(transcript).not.toContain('invalid');
  });

  it('distinguishes namesakes before sending, in citations and at append confirmation without storing labels', async () => {
    const f = fixture();
    const first = { ...a, name: '样本' };
    const second = { ...b, name: '样本' };
    f.settings.services = [first, second];
    const c = await f.boot();
    edit(c, '怎么泡茶？');
    const view = screen(f.host, c);
    const header = renderToStaticMarkup(createElement(Header, { view }));
    const input = renderToStaticMarkup(
      createElement(Composer, { view: screen(f.host, c, true), centered: false }),
    );
    expect(header).toContain('样本 · example.invalid/a');
    expect(input).toContain('对话服务 · 样本 · example.invalid/a');
    const scope = renderToStaticMarkup(createElement(Popover, { view, overlay: 'scope' }));
    expect(scope).toContain(first.endpoint);
    expect(scope).toContain(second.endpoint);
    expect(f.send).not.toHaveBeenCalled();
    await c.send(c.id);
    const reply = screen(f.host, c, true);
    const transcript = renderToStaticMarkup(createElement(Transcript, { view: reply }));
    expect(transcript).toContain('已提供给 样本 · example.invalid/a');
    expect(transcript).toContain('请 样本 · example.invalid/b 追加回答');
    const full = '样本 · 账户 sample · 模型 text · ' + second.endpoint;
    expect(transcript).toContain('title="' + full + '"');
    const append = { turn: last(c), service: second };
    const confirmation = renderToStaticMarkup(
      createElement(Popover, { view: reply, overlay: { append } }),
    );
    expect(confirmation).toContain(full);
    expect(confirmation).not.toContain(first.endpoint);
    expect(f.send).toHaveBeenCalledOnce();
    await c.send(c.id, append);
    await flushConversations(f.api);
    expect(f.send.mock.calls.map(([req]) => req.serviceId)).toEqual(['a', 'b']);
    expect(last(c).serviceName).toBe('样本');
    expect(JSON.stringify([f.send.mock.calls, ...f.entries.values()])).not.toContain(
      'example.invalid',
    );
  });

  it('does not attach a replacement service to an older answer', async () => {
    const f = fixture();
    const c = await f.boot();
    await ask(c);
    f.settings.services = [
      { ...a, name: '新服务', recipientId: 'new', endpoint: 'https://other.invalid/x' },
    ];
    f.settings.revision = 'next';
    await c.refreshSettings();
    const html = renderToStaticMarkup(createElement(Transcript, { view: screen(f.host, c) }));
    expect(html).toContain('已提供给 ' + a.name);
    expect(html).not.toMatch(/已提供给 新服务|other\.invalid/);
  });
});

describe('home and local notes', () => {
  it('shows one central vault action pair, one sidebar pair and one nearby service action', async () => {
    const f = fixture();
    f.settings.services = [];
    const host = { ...f.host, vaults: [], catalogs: {} };
    const c = await f.boot(host);
    edit(c, '新草稿');
    const view = screen(host, c);
    const home =
      [Sidebar, Header, Overview, Welcome]
        .map((component) => renderToStaticMarkup(createElement(component, { view })))
        .join('') + renderToStaticMarkup(createElement(Composer, { view, centered: false }));
    expect(home.match(/新建知识库<\/button>/g)).toHaveLength(2);
    expect(home.match(/打开知识库<\/button>/g)).toHaveLength(2);
    expect(home.match(/前往设置/g)).toHaveLength(1);
    expect(home).not.toMatch(/设置模型|最近笔记|存为笔记/);
    expect(home).toContain('暂不能发送或整理');
    expect(home).toContain('本机草稿');
    expect(home).toMatch(/aria-label="发送"[^>]+aria-describedby="[^"]+"[^>]+disabled/);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('prompts to resume only after a prior conversation, excluding unsent drafts', async () => {
    const f = fixture();
    const c = await f.boot();
    const welcome = () =>
      renderToStaticMarkup(createElement(Welcome, { view: screen(f.host, c, true) }));
    expect(welcome()).not.toContain('上次');
    edit(c, '盆栽');
    c.start();
    expect(welcome()).not.toContain('上次');
    await ask(c);
    c.start();
    expect(welcome()).toContain('上次');
    expect(welcome()).toContain('怎么泡茶');
  });

  it('keeps explicit direct organization available without a default service', async () => {
    const f = fixture();
    f.settings.defaultServiceId = null;
    const c = await f.boot();
    edit(c, '记在本机');
    const view = screen(f.host, c, true);
    const html = renderToStaticMarkup(createElement(Composer, { view, centered: false }));
    expect(html).toContain('存为笔记');
    expect(html).toContain('暂不能发送。整理时可选择服务');
    expect(html).toMatch(/<button [^>]*title="直接整理这条输入"[^>]*>整理/);
    expect(html).not.toMatch(/<button [^>]*disabled[^>]*title="直接整理这条输入"/);
    expect(html).toMatch(/aria-label="发送"[^>]*disabled/);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('previews only the typed text, keeps references separate and saves with no AI or search call', async () => {
    const f = fixture();
    f.settings.services = [];
    const c = await f.boot();
    const draft = '# 花期\n\n  从周一开始。  ';
    const ref = { memoryId: 'm', itemId: 'flower', version: '1', text: '未选原文' };
    c.references(c.id, [ref]);
    edit(c, draft);
    const view = screen(f.host, c, true);
    const create = vi.fn(async (vaultId: string, path: string, content: string) => ({
      info: { ...first, vaultId, path, id: 'bloom' },
      content,
    }));
    f.api.createNote = create;
    expect(renderToStaticMarkup(createElement(Composer, { view, centered: false }))).toContain(
      '存为笔记',
    );
    const preview = renderToStaticMarkup(createElement(LocalNote, { view }));
    expect(preview).toContain('value="花期"');
    expect(preview).toContain(draft);
    expect(preview).not.toContain(ref.text);
    expect(create).not.toHaveBeenCalled();
    expect(current(c).draft).toBe(draft);
    expect(await c.saveLocal(c.id, draft, 'two', '花期')).toBe('');
    expect(create).toHaveBeenCalledExactlyOnceWith('two', '花期.md', draft);
    expect(f.host.updated).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ vaultId: 'two', id: 'bloom' }),
    );
    expect(current(c)).toMatchObject({ draft: '', references: [ref], turns: [] });
    expect(f.search).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.saveNote).not.toHaveBeenCalled();
  });

  it('keeps the draft on a rejected destination, collision or failed creation and permits an explicit retry', async () => {
    const f = fixture();
    f.settings.services = [];
    const c = await f.boot();
    const draft = '春季茶园';
    edit(c, draft);
    const create = vi
      .fn<DesktopApi['createNote']>()
      .mockRejectedValueOnce({ code: 'readOnly', message: 'private' })
      .mockRejectedValueOnce({ code: 'alreadyExists' })
      .mockResolvedValueOnce({ info: { ...first, path: '春日.md' }, content: draft });
    f.api.createNote = create;
    expect(await c.saveLocal(c.id, '旧稿', 'one', '春日')).toContain('输入已变化');
    expect(await c.saveLocal(c.id, draft, 'closed', '春日')).toContain('知识库');
    expect(await c.saveLocal(c.id, draft, 'one', '../春日')).toContain('名称');
    expect(await c.saveLocal(c.id, draft, 'one', '绿茶')).toContain('同名');
    const single = await f.boot(f.single);
    edit(single, draft);
    expect(await single.saveLocal(single.id, draft, 'two', '春日')).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    const problem = await c.saveLocal(c.id, draft, 'one', '春日');
    expect(problem).toContain('草稿已保留');
    expect(problem).not.toContain('private');
    expect(await c.saveLocal(c.id, draft, 'one', '春日')).toContain('同名');
    expect(current(c).draft).toBe(draft);
    expect(await c.saveLocal(c.id, draft, 'one', '春日')).toBe('');
    expect(current(c).draft).toBe('');
  });

  it('prevents duplicate creation and never clears a different draft after a delayed save', async () => {
    const f = fixture();
    f.settings.services = [];
    const c = await f.boot();
    edit(c, '甲');
    const gate = deferred<void>();
    f.api.createNote = vi.fn(async () => {
      await gate.promise;
      return { info: { ...first, path: '甲.md' }, content: '甲' };
    });
    const firstSave = c.saveLocal(c.id, '甲', 'one', '甲');
    expect(await c.saveLocal(c.id, '甲', 'one', '甲')).toBeTruthy();
    c.start();
    edit(c, '乙');
    gate.resolve();
    await firstSave;
    expect(f.api.createNote).toHaveBeenCalledTimes(1);
    expect(current(c).draft).toBe('乙');
    expect(c.snapshot().notice).toBe('');
  });
});

describe('routing and trusted provenance', () => {
  it('maps overlapping hits to the exact receipt, never numbering a withheld or omitted excerpt', async () => {
    const f = fixture();
    const c = await f.boot();
    const other = { ...first, id: 'other', path: '草木.md' };
    const third = { ...first, id: 'third', path: '山野.md' };
    f.host.catalogs.one.notes.push(other, third);
    const wide = { ...hit(first), section: '绿茶' };
    wide.snippetRange.end = 42;
    const inner = { ...hit(first), section: '收获' };
    inner.snippetRange.start = 12;
    inner.snippetRange.end = 30;
    f.search.mockResolvedValueOnce([wide, hit(second), hit(other), inner, hit(third)]);
    f.send.mockImplementationOnce(async (r) => ({
      ...result(r, '答案[2]、[3][99]。'),
      notes: [r.notes[0], { ...r.notes[2], end: 21 }, r.notes[3]],
    }));
    await ask(c);
    expect(last(c).used.map((n) => [n.path, n.section, n.end])).toEqual([
      ['绿茶.md', '绿茶', 42],
      ['绿茶.md', '收获', 21],
      ['山野.md', '冲泡', 6],
    ]);
    expect(last(c).local.map((n) => n.path)).toEqual(['红茶.md', '草木.md']);
    const html = renderToStaticMarkup(createElement(Transcript, { view: screen(f.host, c) }));
    expect(html.match(/《绿茶》/g)).toHaveLength(1);
    expect(html).not.toMatch(/《绿茶》 · 绿茶|\[99\]|《红茶》|《草木》/);
    expect(html).toContain('查看引用 [2] one / 绿茶.md / 收获');
    expect(html).toContain('查看引用 [3] one / 山野.md / 冲泡');
    expect(html).toContain('另 2 篇');
    expect(html).toContain('aria-expanded="false"');
    expect(f.readNote).not.toHaveBeenCalled();
    expect(last(c).answer.text).toContain('[99]');
  });
  it('rejects repeated or out-of-contract native ranges', async () => {
    const f = fixture();
    const c = await f.boot();
    f.send.mockImplementationOnce(async (r) => ({ ...result(r), notes: [r.notes[0], r.notes[0]] }));
    await ask(c);
    expect(last(c).error).toBe('invalidResponse');
    f.send.mockImplementationOnce(async (r) => ({
      ...result(r),
      notes: [{ ...r.notes[0], end: 5.1 }],
    }));
    await ask(c);
    expect(last(c).error).toBe('invalidResponse');
  });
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
  it('keeps the review quiet and offers the relevant next action once it closes', async () => {
    const f = fixture();
    const c = await f.boot();
    await ask(c);
    const render = () => {
      const view = screen(f.host, c);
      return (
        renderToStaticMarkup(createElement(Transcript, { view })) +
        renderToStaticMarkup(createElement(Feedback, { view }))
      );
    };
    expect(render()).toContain('仅保存在对话历史');
    await c.openPanel(c.id, 'organize');
    const panel = c.snapshot().panel!.action.id;
    c.onNotice(panel, { conversationId: c.id, message: '已存入本机记忆，笔记尚未改动。' });
    expect(render()).not.toMatch(/笔记尚未改动|仅保存在对话历史/);
    c.closePanel(panel);
    expect(render().match(/已存入本机记忆/g)).toHaveLength(1);
    expect(render()).toContain('查看记忆');
    await c.openPanel(c.id, 'organize');
    const next = c.snapshot().panel!.action.id;
    c.onNotice(next, { conversationId: c.id, message: '已写入绿茶。', updated: [first] });
    c.closePanel(next);
    expect(render()).toContain('已写入绿茶。');
    expect(render()).toContain('打开笔记');
    expect(render()).not.toMatch(/查看记忆|仅保存在对话历史/);
    c.notify(c.id, '');
    expect(render()).not.toContain('打开笔记');
  });

  it('counts pending conclusions once even when they span notes, and counts only verified writes', async () => {
    const f = fixture();
    const entry = {
      id: 'a',
      vaultId: 'one',
      noteId: 'same',
      baseVersion: 's1',
      path: '绿茶.md',
      sourceVersion: 'origin',
      owners: [{ itemId: 'one', version: '1' }],
    };
    const other = { vaultId: 'two', noteId: 'same', path: '红茶.md' };
    const attempt = { operationId: 'op', previewId: 'pre', version: '1', entries: [entry] };
    const memory = {
      schema: 1,
      revision: 'r',
      conversationId: 'tea',
      enabled: true,
      items: [
        { id: 'one', version: '1', kind: 'fact', enabled: true, targets: [entry, other] },
        { id: 'two', version: '1', kind: 'suggestion', enabled: true, targets: [other] },
      ],
      attempts: [attempt],
    };
    f.api.get = vi.fn().mockResolvedValue(memory);
    f.api.batches = vi.fn().mockResolvedValue([]);
    expect(await conversationSummary(f.api, 'tea')).toEqual({
      exists: true,
      pending: 1,
      written: 0,
    });
    f.api.batches = vi.fn().mockResolvedValue([
      {
        ...attempt,
        items: [{ ...entry, status: 'completed', beforeVersion: 's1', targetVersion: 's2' }],
      },
    ]);
    expect(await conversationSummary(f.api, 'tea')).toEqual({
      exists: true,
      pending: 1,
      written: 1,
    });
    memory.items[0].targets.pop();
    expect(await conversationSummary(f.api, 'tea')).toEqual({
      exists: true,
      pending: 0,
      written: 1,
    });
  });
  const memory = { memoryId: 'memory', itemId: 'item', version: 'one', text: '私有摘录' };
  it('exposes only explicit reference IDs, never the staged draft or the memory text', async () => {
    const f = fixture(),
      c = await f.boot();
    mockReference(f.api, memory);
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
    const view = screen(f.host, c, true);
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
    const ref = { memoryId: 'm', itemId: 'i', version: 'v', text: '旧结论' };
    mockReference(f.api, ref);
    c.references(c.id, [ref]);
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

describe('per-conversation model and effort preferences', () => {
  const apiModel = {
    ...a,
    model: 'gpt-5.4-mini',
    effort: 'high',
    endpoint: 'https://api.openai.com/v1/chat/completions',
  };
  function configured() {
    const f = fixture();
    f.settings.services[0] = apiModel;
    return f;
  }
  const choice = overrideFor(apiModel, apiModel.model, 'low');

  it.each(['home', 'vault', 'note'])(
    'restores the draft, cursor and override independently of routing in %s',
    async (origin) => {
      const f = configured();
      const host =
        origin === 'note'
          ? f.single
          : origin === 'vault'
            ? { ...f.host, chatRequest: { nonce: '1', vaultId: 'one' } }
            : f.host;
      const c = await f.boot(host);
      const id = c.id;
      c.selectEffort(id, apiModel, apiModel.model, 'low');
      await flushConversations(f.api);
      expect(f.entries.size).toBe(0);
      edit(c, '笔记草稿');
      c.selection(id, cursorAt(2));
      await flushConversations(f.api);
      const stored = f.entries.get(id)!;
      expect(stored.modelOverride).toStrictEqual(choice);
      expect(stored.selection).toBeUndefined();
      expect(JSON.stringify(stored)).not.toMatch(/https:|sample/);
      c.start();
      expect(current(c).modelOverride).toBeUndefined();
      c.select(id);
      expect(current(c).modelOverride).toStrictEqual(choice);
      const reopened = await f.boot(host);
      if (origin !== 'note') {
        expect(current(reopened).modelOverride).toBeUndefined();
        reopened.select(id);
      }
      expect(reopened.snapshot().invalid).toBe(false);
      expect(current(reopened)).toMatchObject({
        draft: '笔记草稿',
        cursor: cursorAt(2),
        modelOverride: choice,
      });
      await reopened.send(id);
      const request = f.send.mock.calls[0][0];
      expect(request.modelChoice).toStrictEqual({ model: apiModel.model, effort: 'low' });
      expect(request.scope).not.toHaveProperty('selectedServiceId');
      expect(request.scope.vaultIds).toEqual(['one']);
      expect(request.serviceId).toBe(a.id);
      expect(request.recipientId).toBe(a.recipientId);
      expect(request.notes).toHaveLength(1);
      expect(request.notes[0].vaultId).toBe('one');
      reopened.resetModel(id);
      await ask(reopened, '沿用原设置');
      expect(f.send.mock.calls[1][0]).not.toHaveProperty('modelChoice');
      expect(f.send.mock.calls[1][0].history.map((h) => h.text)).toEqual([
        '笔记草稿',
        '建议先温杯。',
      ]);
      expect(f.settings.services[0]).toEqual(apiModel);
    },
  );

  it('accepts legacy records and isolates malformed preferences without overwriting them', async () => {
    const f = configured();
    const c = await f.boot();
    edit(c, '旧对话草稿');
    await flushConversations(f.api);
    const record = f.entries.get(c.id)!;
    expect(record).not.toHaveProperty('modelOverride');
    for (const field of Object.keys(choice)) {
      const bad = structuredClone(record);
      bad.scope.conversationId = field;
      bad.modelOverride = { ...choice, [field]: 90 };
      f.entries.set(field, bad);
    }
    const restored = await f.boot();
    expect(restored.snapshot().invalid).toBe(true);
    expect(restored.snapshot().others).toEqual([record]);
    expect(f.entries.size).toBe(7);
    restored.select(c.id);
    await restored.send(c.id);
    expect(f.send.mock.calls[0][0]).not.toHaveProperty('modelChoice');
    expect(f.send.mock.calls[0][0].input).toBe('旧对话草稿');
  });

  it.each(['effort', 'model', 'recipient', 'route'])(
    'blocks outdated %s before search, send and organize until reconfirmed',
    async (change) => {
      const f = configured();
      const c = await f.boot();
      c.selectEffort(c.id, apiModel, apiModel.model, 'low');
      await ask(c);
      const replacement =
        change === 'effort'
          ? { ...apiModel, effort: 'medium' }
          : change === 'model'
            ? { ...apiModel, model: 'new', effort: null }
            : change === 'recipient'
              ? { ...apiModel, recipientId: 'another' }
              : apiModel;
      f.settings.services[0] = replacement;
      if (change === 'route') f.settings.defaultServiceId = b.id;
      f.settings.revision = '2';
      await c.refreshSettings();
      expect(chatModel(f.settings, current(c), f.host).stale).toBe(true);
      await ask(c, '核对接收方');
      await c.openPanel(c.id, 'organize');
      expect(c.snapshot().panel).toBeNull();
      expect(f.search).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledOnce();
      expect(current(c).draft).toBe('核对接收方');
      expect(c.snapshot().notice).toContain('重新选择模型');
      c.resetModel(c.id);
      await c.send(c.id);
      expect(f.send.mock.calls[1][0]).not.toHaveProperty('modelChoice');
      if (change === 'recipient' || change === 'route')
        expect(f.send.mock.calls[1][0].history).toEqual([]);
    },
  );

  it('rejects unlisted API model substitutions, unknown effort and attempts to switch a bound service', async () => {
    const f = configured();
    const c = await f.boot(f.single);
    c.selectService(c.id, b, b.model);
    c.selectService(c.id, apiModel, 'made-up-model');
    c.selectEffort(c.id, b, b.model, 'low');
    c.selectEffort(c.id, apiModel, apiModel.model, 'max');
    expect(current(c).selection).toBeUndefined();
    expect(current(c).modelOverride).toBeUndefined();
    c.selectEffort(c.id, apiModel, apiModel.model, 'low');
    f.settings.bindings.push({ vaultId: 'one', mode: 'disabled', serviceId: null });
    f.settings.revision = 'disabled';
    await c.refreshSettings();
    c.selectService(c.id, b, b.model);
    c.selectEffort(c.id, apiModel, apiModel.model, 'medium');
    await ask(c);
    expect(current(c).modelOverride).toEqual(choice);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.search).not.toHaveBeenCalled();
  });

  it('locks during checks, never carries preferences into appends, and clears on a service change', async () => {
    const f = configured();
    const c = await f.boot();
    c.selectEffort(c.id, apiModel, apiModel.model, 'low');
    const pending = deferred<Settings>();
    f.getSettings.mockReturnValueOnce(pending.promise);
    const answer = ask(c);
    c.selectService(c.id, b, b.model);
    c.selectEffort(c.id, apiModel, apiModel.model, 'high');
    c.resetModel(c.id);
    expect(current(c).modelOverride).toStrictEqual(choice);
    pending.resolve(f.settings);
    await answer;
    await c.send(c.id, { turn: last(c), service: b });
    const append = f.send.mock.calls[1][0];
    expect(append.purpose).toBe('append');
    expect(append).not.toHaveProperty('modelChoice');
    expect(append.scope.vaultIds).toEqual(['two']);
    expect(append.history).toEqual([]);
    expect(current(c).modelOverride).toStrictEqual(choice);
    c.selectService(c.id, b, b.model);
    expect(current(c).modelOverride).toBeUndefined();
    expect(current(c).selection).toEqual({ id: b.id, recipientId: b.recipientId });
    await ask(c, '接收方乙');
    expect(f.send.mock.calls[2][0]).not.toHaveProperty('modelChoice');
    expect(f.send.mock.calls[2][0].history.map((h) => h.requestId)).toEqual([
      append.requestId,
      append.requestId,
    ]);
  });

  it('rejects a delayed retry handler after the selected service or draft changes', async () => {
    const f = configured();
    const c = await f.boot();
    c.selectEffort(c.id, apiModel, apiModel.model, 'low');
    f.send.mockRejectedValueOnce({ code: 'timeout' });
    await ask(c);
    const interrupted = last(c);
    c.selectService(c.id, b);
    await c.retry(c.id, interrupted);
    c.selectService(c.id, apiModel);
    edit(c, '新输入');
    await c.retry(c.id, interrupted);
    expect(f.send).toHaveBeenCalledOnce();
    expect(current(c).draft).toBe('新输入');
  });

  it('pins the same choice for organize but not direct recording, and rechecks the saved base before generating', async () => {
    const f = configured();
    f.api.get = vi.fn().mockResolvedValue(null);
    const c = await f.boot();
    c.selectEffort(c.id, apiModel, apiModel.model, 'low');
    edit(c, '原问题');
    await c.openPanel(c.id, 'record');
    expect(c.snapshot().panel!.action).not.toHaveProperty('modelOverride');
    c.closePanel();
    await c.send(c.id);
    c.selectEffort(c.id, apiModel, apiModel.model, null);
    edit(c, '整理时别带上我');
    const opening = c.openPanel(c.id, 'organize');
    c.selectEffort(c.id, apiModel, apiModel.model, 'high');
    await opening;
    const panel = c.snapshot().panel!;
    expect(panel.action.modelOverride).toStrictEqual({ ...choice, effort: null });
    const ctx = { ...panel, api: f.api, assistant: f.host.assistant };
    const propose = () => generate(ctx, { mode: 'initial' }, new AbortController().signal);
    f.settings.services[0] = { ...apiModel, effort: 'medium' };
    await expect(propose()).rejects.toThrow('invalidModelSettings');
    expect(f.send).toHaveBeenCalledOnce();
    f.settings.services[0] = apiModel;
    f.getSettings.mockResolvedValueOnce(structuredClone(f.settings)).mockResolvedValueOnce({
      ...f.settings,
      services: [{ ...apiModel, effort: 'medium' }, b],
    });
    await expect(propose()).rejects.toThrow('invalidModelSettings');
    expect(f.send).toHaveBeenCalledOnce();
    f.send.mockImplementationOnce(async (r) => result(r, json('原问题')));
    await propose();
    const request = f.send.mock.calls[1][0];
    expect(request.modelChoice).toStrictEqual({ model: apiModel.model, effort: null });
    expect(request.scope).not.toHaveProperty('selectedServiceId');
    expect(request.scope.vaultIds).toEqual(['one']);
    expect(request.history.map((h) => h.text)).toEqual(['原问题', '建议先温杯。']);
    expect(JSON.stringify(request)).not.toContain('整理时别带上我');
    expect(current(c).draft).toBe('整理时别带上我');
    expect(f.confirm).not.toHaveBeenCalled();
  });
});

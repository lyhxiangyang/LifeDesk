import { vi } from 'vitest';
import type {
  AssistantApi,
  AssistantRequest,
  AssistantResult,
  Service,
  Settings,
} from '../assistant';
import type {
  BatchResult,
  Change,
  ConfirmRequest,
  DesktopApi,
  Draft,
  NoteSnapshot,
  Preview,
  SearchHit,
} from '../bridge';
import type { Context } from './generate';
import type { Conclusion, Memory } from './types';

export const refund = '包裹被拒收后，仓库签收退件再办理退款。';
export const stock = '库存通过质检并重新入库后恢复可售数量。';
export const source =
  '\ufeff# 退款说明\r\n\r\n## 退款条件\r\n\r\n| 阶段 | 操作 |\r\n| --- | --- |\r\n| 待付款 | 关闭 |\r\n\r\n## 附注\r\n\r\n保留  \r\n尾行';
export function note(vaultId: string, id: string, path: string, content: string): NoteSnapshot {
  return { info: { id, vaultId, path, readOnly: false, version: 'v1' }, content };
}
export function hit(doc: NoteSnapshot, section: string): SearchHit {
  const { info } = doc;
  const range = { start: 0, end: 1, startUtf16: 0, endUtf16: 1 };
  return {
    vaultId: info.vaultId,
    docId: info.id,
    revision: info.version,
    path: info.path,
    title: info.path.split('/').at(-1)!.replace(/\.md$/, ''),
    section,
    field: 'body',
    snippet: doc.content,
    blockId: null,
    range,
    snippetRange: range,
  };
}
export function item(text = refund, id = 'one'): Conclusion {
  return {
    text,
    id,
    version: '1',
    kind: 'fact',
    quote: text,
    enabled: true,
    requestId: 'origin',
    recipientId: 'first',
    sourceVaults: [],
    targets: [],
  };
}
export function memory(items: Conclusion[] = [item()]): Memory {
  return {
    schema: 1,
    conversationId: 'thread',
    title: '核对订单',
    enabled: true,
    items,
    attempts: [],
    revision: 'start',
    updatedAt: 1,
    vaultId: null,
    vaultIds: ['shop', 'warehouse'],
    docId: null,
  };
}
export function json(...texts: string[]) {
  return JSON.stringify({ items: texts.map((text) => ({ text, quote: text, kind: 'fact' })) });
}
function service(id: string, name: string): Service {
  return {
    id,
    name,
    recipientId: id,
    model: 'demo',
    endpoint: 'https://example.invalid',
    price: null,
    account: '模拟账户',
    stream: false,
  };
}
export function reply(req: AssistantRequest, text: string): AssistantResult {
  const { requestId, serviceId, recipientId, purpose, history, notes, memories } = req;
  return {
    requestId,
    text,
    history,
    notes,
    memories,
    omitted: 0,
    usage: {
      requestId,
      serviceId,
      recipientId,
      purpose,
      model: 'demo',
      startedAt: 10,
      durationMs: 1,
      status: 'ok',
      inputTokens: null,
      outputTokens: null,
      price: null,
      estimatedCost: null,
    },
  };
}
export function setup() {
  const a = note('shop', 'alpha', '单据/退款须知.md', source);
  const b = note(
    'warehouse',
    'beta',
    '库存流水.md',
    '# 库存流水\n\n## 回补校验\n\n保留原始记录。\n',
  );
  const docs = [a, b];
  const settings: Settings = {
    services: [service('first', '甲'), service('second', '乙')],
    revision: '1',
    defaultServiceId: 'first',
    bindings: [{ vaultId: 'shop', serviceId: 'second', mode: 'service' }],
  };
  const store = new Map<string, Memory>();
  const batches: BatchResult[] = [];
  const previews: Preview[] = [];
  const drafts: Draft[] = [];
  const failures = new Map<string, { status: 'pending' | 'review'; code: string }>();
  const send = vi.fn(async (req: AssistantRequest) => reply(req, json(refund, stock)));
  const cancel = vi.fn(async (_id: string) => true);
  const assistant = { settings: async () => settings, send, cancel } as unknown as AssistantApi;
  const readNote = vi.fn(async (vault: string, id: string) => {
    const found = docs.find((n) => n.info.vaultId === vault && n.info.id === id);
    if (!found) throw { code: 'notFound' };
    return structuredClone(found);
  });
  const search = vi.fn(async (text: string, ids: string[]) =>
    [hit(a, '退款条件'), hit(b, '回补校验')].filter(
      (h, i) => ids.includes(h.vaultId) && text.includes(i === 0 ? '退款' : '库存'),
    ),
  );
  const preview = vi.fn(async (changes: Change[]) => {
    const id = 'preview-' + previews.length;
    const p = {
      id,
      version: 'digest-' + id,
      items: changes.map((change) => ({
        change,
        before: docs.find((n) => n.info.id === change.noteId)?.content ?? null,
      })),
    };
    previews.push(p);
    return structuredClone(p);
  });
  const confirm = vi.fn(async (req: ConfirmRequest) => {
    const p = previews.find((v) => v.id === req.previewId)!;
    const result: BatchResult = {
      id: 'batch-' + batches.length,
      previewId: p.id,
      operationId: req.operationId,
      version: p.version,
      status: failures.size ? 'partial' : 'completed',
      items: p.items
        .filter((i) => req.selected.includes(i.change.id))
        .map(({ change: c }) => {
          const failure = failures.get(c.path);
          const noteId = c.noteId ?? 'created-' + docs.length;
          const targetVersion = 'written-' + batches.length;
          if (!failure) {
            const disk =
              docs.find((d) => d.info.id === noteId) ?? note(c.vaultId, noteId, c.path, '');
            if (!c.noteId) docs.push(disk);
            disk.content = c.content;
            disk.info.version = targetVersion;
          }
          return {
            id: c.id,
            path: c.path,
            vaultId: c.vaultId,
            noteId,
            beforeVersion: c.baseVersion,
            targetVersion,
            sourceVersion: c.sourceVersion,
            status: failure?.status ?? 'completed',
            error: failure ? { code: failure.code, message: '写入暂缓' } : null,
          };
        }),
    };
    batches.unshift(result);
    return structuredClone(result);
  });
  const discard = vi.fn(async (_id: string) => {});
  const recovery = vi.fn(async (id: string) => {
    const batch = batches.find((r) => r.id === id)!;
    return previews
      .find((p) => p.id === batch.previewId)!
      .items.filter((i) =>
        batch.items.some((r) => r.id === i.change.id && r.status !== 'completed'),
      );
  });
  const put = vi.fn(async (area: string, id: string, value: Memory) => {
    if (area !== 'memories') throw new Error('unexpected area');
    store.set(id, structuredClone(value));
  });
  const api = {
    readNote,
    search,
    listDrafts: async () => drafts,
    preview,
    confirm,
    discardPreview: discard,
    recoveryItems: recovery,
    recoveryCopy: async () => null,
    batches: async () => structuredClone(batches),
    put,
    get: async (area: string, id: string) =>
      area === 'memories' ? structuredClone(store.get(id) ?? null) : null,
    list: async () => Array.from(store, ([key, value]) => ({ key, value: structuredClone(value) })),
    remove: async (_area: string, id: string) => {
      store.delete(id);
    },
  } as unknown as DesktopApi;
  const ctx: Context = {
    api,
    assistant,
    action: { id: 'action', mode: 'organize' },
    title: '退货核对',
    references: [],
    history: [
      { requestId: 'q1', role: 'user', text: refund },
      { requestId: 'q2', role: 'user', text: stock },
    ],
    scope: {
      conversationId: 'thread',
      vaultId: null,
      docId: null,
      vaultIds: ['shop', 'warehouse'],
    },
  };
  return {
    ctx,
    settings,
    api,
    assistant,
    a,
    b,
    docs,
    store,
    send,
    cancel,
    readNote,
    search,
    put,
    preview,
    previews,
    confirm,
    batches,
    recovery,
    drafts,
    discard,
    failures,
  };
}

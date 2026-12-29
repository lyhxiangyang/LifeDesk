import type { BatchResult, DesktopApi, ItemResult, NoteInfo } from '../bridge';
import type { MemoryRef, Settings } from '../assistant';
import { resolveService } from '../assistant';
import { check, normalized, uid } from './common';
import type { Attempt, Conclusion, Memory, SelectedMemory, Target } from './types';

export function sameTarget(a: Target, b: Target) {
  return (
    a.vaultId === b.vaultId &&
    (a.noteId !== null && b.noteId !== null
      ? a.noteId === b.noteId
      : normalized(a.path) === normalized(b.path))
  );
}
export function isAccepted(item: Conclusion) {
  return item.enabled && item.kind !== 'suggestion';
}
export function isBook(value: Memory | null, key: string): value is Memory {
  return (
    value?.schema === 1 &&
    value.conversationId === key &&
    typeof value.revision === 'string' &&
    Array.isArray(value.items) &&
    Array.isArray(value.attempts)
  );
}
// Older books used search snippets as destinations, sometimes in pairs.
// Unconfirmed guesses can be offered as choices but not silently resumed.
export function clarifyTargets(memory: Memory): Memory {
  if (memory.docId !== null) return memory;
  const items = memory.items.map((item) => {
    if (item.manualTargets || !item.targets.some((t) => t.revision && t.anchor === undefined))
      return item;
    const legacy = item.targets.map((t) =>
      t.revision && t.anchor === undefined ? { ...t, anchor: null } : t,
    );
    const attempted = memory.attempts.some((a) =>
      a.entries.some((e) =>
        e.owners.some((o) => o.itemId === item.id && o.version === item.version),
      ),
    );
    return attempted || legacy.some((t) => !t.revision)
      ? { ...item, targets: legacy }
      : { ...item, targets: [], candidates: legacy };
  });
  return { ...memory, items };
}
export async function book(api: DesktopApi, key: string) {
  const value = await api.get<Memory>('memories', key);
  check(value === null || isBook(value, key), 'state');
  return value && clarifyTargets(value);
}

// Serialize edits from different mounted panels. A deleted or newer book must
// never be recreated from an asynchronous generation or a cached reference.
const queues = new WeakMap<DesktopApi, Promise<void>>();
export function save(api: DesktopApi, original: Memory | null, next: Memory, signal?: AbortSignal) {
  const work = (queues.get(api) ?? Promise.resolve()).then(async () => {
    const current = await book(api, next.conversationId);
    check(
      original?.revision === current?.revision &&
        original?.enabled === current?.enabled &&
        original?.conversationId === current?.conversationId,
      'memoryChanged',
    );
    check(!signal?.aborted, 'cancelled');
    const stored = { ...next, revision: uid(), updatedAt: Date.now() };
    await api.put('memories', stored.conversationId, stored);
    return stored;
  });
  queues.set(
    api,
    work.then(
      () => undefined,
      () => undefined,
    ),
  );
  return work;
}

export function reference(memory: Memory, item: Conclusion): SelectedMemory {
  return {
    memoryId: memory.conversationId,
    itemId: item.id,
    version: item.version,
    text: item.text,
  };
}
export function refOnly({ memoryId, itemId, version }: MemoryRef): MemoryRef {
  return { memoryId, itemId, version };
}
export function sameRef(a: MemoryRef, b: MemoryRef) {
  return a.memoryId === b.memoryId && a.itemId === b.itemId && a.version === b.version;
}

export async function inspectReference(api: DesktopApi, ref: SelectedMemory, settings: Settings) {
  const source = await book(api, ref.memoryId);
  const item = source?.items.find((i) => i.id === ref.itemId);
  if (!source?.enabled || source.docId !== null || !item || !isAccepted(item)) return null;
  if (
    !settings.services.some((s) => s.recipientId === item.recipientId) ||
    item.sourceVaults.some((id) => resolveService(settings, id)?.recipientId !== item.recipientId)
  )
    return null;
  if (item.version === ref.version && item.text !== ref.text) return null;
  return { source, item, current: reference(source, item) };
}

type Entry = Attempt['entries'][number];
export function matchBatch(attempt: Attempt, batches: BatchResult[]) {
  return batches.find(
    (b) =>
      b.operationId === attempt.operationId &&
      b.previewId === attempt.previewId &&
      b.version === attempt.version,
  );
}

function matchesEntry(row: ItemResult, entry: Entry) {
  return (
    row.id === entry.id &&
    row.vaultId === entry.vaultId &&
    row.path === entry.path &&
    row.beforeVersion === entry.baseVersion &&
    (entry.noteId === null || row.noteId === entry.noteId) &&
    row.sourceVersion === entry.sourceVersion &&
    !!row.noteId &&
    !!row.targetVersion
  );
}

export interface Receipt {
  entry: Entry;
  batchId?: string;
  result?: ItemResult;
  status: 'completed' | 'pending' | 'review';
}
export function receipts(memory: Memory, batches: BatchResult[]): Receipt[] {
  return memory.attempts.flatMap((attempt) => {
    const batch = matchBatch(attempt, batches);
    return attempt.entries.map((entry) => {
      const result = batch?.items.find((r) => matchesEntry(r, entry));
      return { entry, batchId: batch?.id, result, status: result?.status ?? 'review' };
    });
  });
}
export function receiptNote(row: Receipt): NoteInfo | undefined {
  const result = row.result;
  if (row.status !== 'completed' || !result) return;
  return {
    vaultId: result.vaultId,
    id: result.noteId,
    path: result.path,
    version: result.targetVersion,
    readOnly: false,
  };
}
export async function ledger(api: DesktopApi, memory: Memory) {
  return memory.attempts.length ? receipts(memory, await api.batches()) : [];
}
export function forItem(rows: Receipt[], item: Conclusion) {
  return rows.filter((row) =>
    row.entry.owners.some((o) => o.itemId === item.id && o.version === item.version),
  );
}
export function outcome(rows: Receipt[], item: Conclusion, target: Target) {
  const relevant = forItem(rows, item).filter((r) =>
    r.status === 'completed' && r.result && target.noteId !== null
      ? target.vaultId === r.result.vaultId && target.noteId === r.result.noteId
      : sameTarget(r.entry, target),
  );
  return relevant.find((r) => r.status === 'completed') ?? relevant[relevant.length - 1];
}
export function pending(item: Conclusion, rows: Receipt[]) {
  if (!isAccepted(item)) return 0;
  return item.targets.length === 0
    ? 1
    : item.targets.filter((t) => outcome(rows, item, t)?.status !== 'completed').length;
}
export async function memorySummary(api: DesktopApi, conversationId: string) {
  const memory = await book(api, conversationId);
  if (!memory) return { exists: false, pending: 0 };
  const rows = await ledger(api, memory);
  return {
    exists: memory.items.length > 0,
    pending: memory.enabled ? memory.items.filter((item) => pending(item, rows) > 0).length : 0,
  };
}

export function changeItem(memory: Memory, item: Conclusion) {
  check(
    memory.items.some((i) => i.id === item.id && i.version === item.version),
    'memoryChanged',
  );
  return { ...memory, items: memory.items.map((i) => (i.id === item.id ? item : i)) };
}
export function replaceConclusion(
  old: Conclusion,
  replacement: Conclusion,
  rows: Receipt[],
): Conclusion {
  check(isAccepted(old) && isAccepted(replacement), 'invalidInput');
  return {
    ...replacement,
    id: old.id,
    version: String(Number(old.version) + 1),
    previous: { version: old.version, text: old.text },
    candidates: undefined,
    manualTargets: old.manualTargets,
    targets: old.targets.map((target) => {
      const row = outcome(rows, old, target);
      const updated = row && receiptNote(row);
      return updated
        ? { vaultId: updated.vaultId, noteId: updated.id, path: updated.path }
        : target;
    }),
  };
}

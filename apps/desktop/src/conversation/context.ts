import {
  matchingService,
  resolveService,
  type AssistantRequest,
  type AssistantResult,
  type HistoryMessage,
  type NoteRef,
  type Service,
  type Settings,
} from '../assistant';
import { choiceFields, modelState } from '../assistant/choice';
import { assistantErrors } from '../assistant/errors';
import type { SearchHit } from '../bridge';
import { inspectReference, refOnly, sameRef } from '../organize/memory';
import type { Host, Thread, Turn, Source } from './types';
import { inScope } from './types';

export function selectedIds(thread: Thread, host: Host) {
  return thread.scope.vaultIds.filter((id) => host.vaults.some((v) => v.id === id));
}
export function outdated(thread: Thread, host: Host) {
  if (!inScope(thread, host)) return true;
  if (!('note' in host)) return false;
  const { id, vaultId, version } = host.note.info;
  const catalog = host.catalogs[vaultId];
  return (
    version !== thread.noteVersion ||
    !host.vaults.some((v) => v.id === vaultId) ||
    !!(catalog && catalog.notes.find((n) => n.id === id)?.version !== version)
  );
}
export function currentNote(host: Host, source: Source) {
  if (
    'note' in host &&
    (host.note.info.vaultId !== source.vaultId || host.note.info.id !== source.docId)
  )
    return;
  const catalog = host.catalogs[source.vaultId];
  if (
    !catalog &&
    'note' in host &&
    host.note.info.vaultId === source.vaultId &&
    host.note.info.id === source.docId
  )
    return host.note.info;
  return catalog?.notes.find((n) => n.vaultId === source.vaultId && n.id === source.docId);
}
export function disabledScope(settings: Settings | null, thread: Thread, host: Host) {
  const ids = thread.scope.vaultId ? [thread.scope.vaultId] : selectedIds(thread, host);
  return (
    ids.length > 0 &&
    ids.every((id) => settings?.bindings.some((b) => b.vaultId === id && b.mode === 'disabled'))
  );
}

export function serviceFor(settings: Settings | null, thread: Thread, host: Host) {
  if (
    !settings ||
    disabledScope(settings, thread, host) ||
    (thread.scope.vaultId && !host.vaults.some((v) => v.id === thread.scope.vaultId))
  )
    return null;
  if (thread.selection) {
    if (thread.scope.vaultId !== null || thread.scope.docId !== null || 'note' in host) return null;
    return matchingService(settings, thread.selection);
  }
  return resolveService(settings, thread.scope.vaultId);
}

export function chatModel(settings: Settings | null, thread: Thread, host: Host) {
  const service = serviceFor(settings, thread, host);
  const state = modelState(host.assistant, settings, service, thread.modelOverride);
  const last = thread.turns.at(-1);
  const rejected = last?.rejectedModel;
  const unchanged =
    last &&
    rejected &&
    state.active &&
    service &&
    last.serviceId === service?.id &&
    last.recipientId === service.recipientId &&
    rejected.model === state.active.model &&
    rejected.effort === (state.active.effort ?? null);
  return {
    ...state,
    service,
    issue: state.issue || (unchanged ? assistantErrors.invalidModelSettings : ''),
  };
}

export function mayUse(settings: Settings, service: Service, id: string) {
  const target = resolveService(settings, id);
  return target?.id === service.id && target.recipientId === service.recipientId;
}

// Keep the original references on the draft. Filter both the outbound IDs and
// any answers derived from them against the actual recipient at send time.
export async function authorizedContext(thread: Thread, host: Host, settings: Settings) {
  if (!thread.references.length) return thread;
  const service = serviceFor(settings, thread, host);
  if (!service || 'note' in host) return { ...thread, references: [] };
  const ids = selectedIds(thread, host).filter((id) => mayUse(settings, service, id));
  const references = [];
  for (const ref of thread.references) {
    const live = await inspectReference(host.api, ref, settings).catch(() => null);
    if (
      live &&
      sameRef(live.current, ref) &&
      live.item.recipientId === service.recipientId &&
      live.item.sourceVaults.every((id) => ids.includes(id))
    )
      references.push(ref);
  }
  return { ...thread, references };
}

// Reconstruct only original, successful pairs. A dependent answer must also
// disappear when a source of one of its parents is no longer in scope.
export function historyFor(
  thread: Thread,
  host: Host,
  settings: Settings | null,
): HistoryMessage[] {
  const service = serviceFor(settings, thread, host);
  if (!service || !settings || outdated(thread, host)) return [];
  const ids = selectedIds(thread, host);
  const allowed = new Set<string>();
  const messages: HistoryMessage[] = [];
  for (const t of thread.turns) {
    if (
      t.state !== 'complete' ||
      t.recipientId !== service.recipientId ||
      t.serviceId !== service.id ||
      t.parents.some((id) => !allowed.has(id)) ||
      t.memories.some(
        (m) =>
          !thread.references.some(
            (r) => r.memoryId === m.memoryId && r.itemId === m.itemId && r.version === m.version,
          ),
      ) ||
      t.used.some(
        (n) =>
          !ids.includes(n.vaultId) ||
          !mayUse(settings, service, n.vaultId) ||
          (thread.scope.docId !== null && n.docId !== thread.scope.docId) ||
          currentNote(host, n)?.version !== n.revision,
      )
    )
      continue;
    allowed.add(t.question.requestId);
    messages.push(
      { requestId: t.question.requestId, role: 'user', text: t.question.text },
      { requestId: t.answer.requestId, role: 'assistant', text: t.answer.text },
    );
  }
  return messages;
}

export function appendOptions(thread: Thread, host: Host, settings: Settings | null, turn: Turn) {
  if (!settings || 'note' in host || turn.appendTo || turn.state !== 'complete') return [];
  if (
    disabledScope(settings, thread, host) ||
    ((thread.scope.vaultId || thread.selection) && !serviceFor(settings, thread, host))
  )
    return [];
  const ids = selectedIds(thread, host);
  const choices = new Map<string, Service>();
  for (const n of turn.local) {
    if (!ids.includes(n.vaultId) || currentNote(host, n)?.version !== n.revision) continue;
    const service = resolveService(settings, n.vaultId);
    if (
      service &&
      service.recipientId !== turn.recipientId &&
      !thread.turns.some(
        (t) =>
          t.appendTo === turn.question.requestId &&
          t.state === 'complete' &&
          t.recipientId === service.recipientId,
      )
    )
      choices.set(service.id, service);
  }
  return [...choices.values()];
}

function ref({ vaultId, docId, revision, start, end }: NoteRef): NoteRef {
  return { vaultId, docId, revision, start, end };
}
function source(hit: SearchHit): Source {
  const {
    vaultId,
    docId,
    path,
    section,
    revision,
    snippetRange: { start, end },
  } = hit;
  return { vaultId, docId, path, section, revision, start, end };
}
function sameDoc(a: NoteRef, b: NoteRef) {
  return a.vaultId === b.vaultId && a.docId === b.docId && a.revision === b.revision;
}

async function lookup(host: Host, thread: Thread, input: string, signal: AbortSignal) {
  const { scope } = thread;
  const ids = selectedIds(thread, host);
  if (!ids.length) return [];
  if ('note' in host) {
    const { info } = host.note;
    const saved = await host.api.readNote(info.vaultId, info.id);
    if (
      saved.info.version !== info.version ||
      saved.info.id !== info.id ||
      saved.info.vaultId !== info.vaultId ||
      saved.info.path !== info.path ||
      saved.content !== host.note.content
    )
      throw { code: 'staleNote' };
    if (!saved.content.trim()) throw { code: 'noContext' };
  }
  if (signal.aborted) throw { code: 'cancelled' };
  const hits = await host.api
    .search(input, ids, {
      preferredVaultId: scope.vaultId ?? undefined,
      docId: scope.docId ?? undefined,
      limit: scope.docId ? 2 : 6,
      perDocument: 2,
      charBudget: 4096,
      signal,
    })
    .catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error) {
        if (error.code === 'staleNote' || error.code === 'cancelled') throw error;
        if (error.code === 'invalidScope' || error.code === 'invalidInput')
          throw { code: 'invalidScope' };
      }
      throw { code: 'index' };
    });
  if (signal.aborted) throw { code: 'cancelled' };
  const sources: Source[] = [];
  for (const hit of hits) {
    if (!ids.includes(hit.vaultId) || (scope.docId !== null && hit.docId !== scope.docId)) continue;
    const n = source(hit);
    const info = currentNote(host, n);
    if (
      !info ||
      info.version !== n.revision ||
      info.path !== n.path ||
      (scope.docId !== null && thread.noteVersion !== n.revision)
    )
      throw { code: 'staleNote' };
    if (
      !Number.isSafeInteger(n.start) ||
      !Number.isSafeInteger(n.end) ||
      n.start < 0 ||
      n.end <= n.start
    )
      continue;
    const same = sources.filter((other) => sameDoc(other, n));
    if (same.length < 2 && !same.some((other) => other.start === n.start && other.end === n.end))
      sources.push(n);
    if (sources.length === 6) break;
  }
  if ('note' in host && !sources.length) {
    // Without a keyword hit, provide the beginning of the pinned note only.
    // Whole-document reorganization has its own consent flow.
    const { content, info } = host.note;
    let excerpt = content.slice(0, 4096);
    if (/[\uD800-\uDBFF]$/.test(excerpt)) excerpt = excerpt.slice(0, -1);
    sources.push({
      vaultId: info.vaultId,
      docId: info.id,
      revision: info.version,
      path: info.path,
      start: 0,
      end: new TextEncoder().encode(excerpt).length,
      section: null,
    });
  }
  return sources;
}

export type Plan = {
  request: AssistantRequest;
  candidates: Source[];
  local: Source[];
  excluded: boolean;
};
export type Append = { turn: Turn; service: Service };

export async function prepare(
  host: Host,
  thread: Thread,
  settings: Settings,
  turn: Turn,
  signal: AbortSignal,
  append?: Append,
): Promise<Plan> {
  if (outdated(thread, host)) throw { code: 'staleNote' };
  const service = append?.service ?? serviceFor(settings, thread, host);
  if (!service || service.id !== turn.serviceId || service.recipientId !== turn.recipientId)
    throw { code: 'unconfigured' };
  if (!append && chatModel(settings, thread, host).issue) throw { code: 'invalidModelSettings' };
  if (
    append &&
    (!thread.turns.includes(append.turn) ||
      !appendOptions(thread, host, settings, append.turn).some(
        (s) => s.id === service.id && s.recipientId === service.recipientId,
      ))
  )
    throw { code: 'permissionDenied' };

  const all = await lookup(host, thread, turn.question.text, signal);
  const ids = selectedIds(thread, host).filter(
    (id) =>
      mayUse(settings, service, id) && (!append || append.turn.local.some((n) => n.vaultId === id)),
  );
  const candidates = all.filter(
    (n) =>
      ids.includes(n.vaultId) &&
      (!append ||
        append.turn.local.some(
          (original) =>
            sameDoc(original, n) && original.start === n.start && original.end === n.end,
        )),
  );
  if (('note' in host || append) && !candidates.length) throw { code: 'permissionDenied' };
  const authorized = append ? null : await authorizedContext(thread, host, settings);
  const history = authorized ? boundedHistory(historyFor(authorized, host, settings)) : [];
  const memories = authorized?.references.map(refOnly) ?? [];
  const { conversationId, vaultId, docId } = thread.scope;
  return {
    request: {
      requestId: turn.question.requestId,
      serviceId: service.id,
      recipientId: service.recipientId,
      purpose: append ? 'append' : 'answer',
      ...(!append && choiceFields(thread.modelOverride)),
      scope: {
        conversationId,
        vaultId,
        docId,
        vaultIds: ids,
        ...(!append && thread.selection && { selectedServiceId: service.id }),
      },
      input: turn.question.text,
      notes: candidates.map(ref),
      history,
      memories,
    },
    local: append ? [] : all.filter((n) => !candidates.includes(n)),
    candidates,
    excluded:
      !append &&
      (thread.turns.filter((t) => t.state === 'complete').length * 2 > history.length ||
        thread.references.length > memories.length),
  };
}

// Leave space in the native context for source snippets and the new question.
// Keep whole pairs so that an answer never arrives without its question.
function boundedHistory(messages: HistoryMessage[]) {
  let start = messages.length;
  let remaining = 48 * 1024;
  const encoder = new TextEncoder();
  while (start >= 2 && messages.length - start < 256) {
    remaining -= encoder.encode(JSON.stringify(messages.slice(start - 2, start))).byteLength;
    if (remaining < 0) break;
    start -= 2;
  }
  return messages.slice(start);
}

// A source chip is derived from the native receipt, never from model text.
export function complete(turn: Turn, plan: Plan, result: AssistantResult, host: Host): Turn {
  const { request, candidates } = plan;
  if (
    result.requestId !== request.requestId ||
    result.usage.requestId !== request.requestId ||
    result.usage.serviceId !== request.serviceId ||
    result.usage.recipientId !== request.recipientId ||
    result.usage.status !== 'ok' ||
    result.usage.purpose !== request.purpose ||
    !result.text.trim()
  )
    throw { code: 'invalidResponse' };
  // The native layer can skip a snippet or shorten its end. Claim each
  // matched candidate once, in receipt order, even when two snippets overlap.
  const unused = new Set(candidates);
  const used = result.notes.map((n) => {
    if (!Number.isSafeInteger(n.start) || !Number.isSafeInteger(n.end) || n.start >= n.end)
      throw { code: 'invalidResponse' };
    const matches = candidates.filter(
      (c) => unused.has(c) && sameDoc(c, n) && c.start === n.start && n.end <= c.end,
    );
    const candidate = matches.find((c) => c.end === n.end) ?? matches[0];
    if (!candidate) throw { code: 'invalidResponse' };
    unused.delete(candidate);
    return { ...candidate, ...ref(n) };
  });
  if ('note' in host && !used.length) throw { code: 'staleNote' };
  const partial =
    result.partialNote ??
    ('note' in host &&
      !used.some(
        (n) => n.start === 0 && n.end === new TextEncoder().encode(host.note.content).length,
      ));
  return {
    ...turn,
    state: 'complete',
    answer: { ...turn.answer, text: result.text },
    local: [...plan.local, ...unused],
    used,
    partial,
    memories: result.memories,
    parents: [...new Set(result.history.map((m) => m.requestId))],
    omitted:
      plan.excluded ||
      result.omitted > 0 ||
      request.memories.length > result.memories.length ||
      request.history.length > result.history.length ||
      unused.size > 0,
  };
}

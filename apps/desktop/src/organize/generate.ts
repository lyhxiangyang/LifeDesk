import type {
  AssistantRequest,
  AssistantResult,
  HistoryMessage,
  Scope,
  Service,
  Settings,
} from '../assistant';
import { resolveService } from '../assistant';
import type { DesktopApi, NoteSnapshot, SearchHit } from '../bridge';
import { check, shared, terms, uid } from './common';
import {
  book,
  inspectReference,
  isAccepted,
  ledger,
  reference,
  refOnly,
  sameRef,
  save,
} from './memory';
import { conclusions, mergeItems } from './protocol';
import type { Conclusion, Memory, OrganizePanelProps, Target } from './types';

export type Context = Pick<
  OrganizePanelProps,
  'api' | 'assistant' | 'scope' | 'action' | 'history' | 'references' | 'note' | 'title'
>;
export type Intent =
  | { mode: 'initial' }
  | { mode: 'record'; choice: Service }
  | { mode: 'full' }
  | { mode: 'retained'; memory: Memory; item: Conclusion };
export type Generated = { memory: Memory; warning: string; full: boolean; recordedInput?: string };
export type Choice = { services: Service[] };

export function locked(scope: Scope, note?: NoteSnapshot) {
  if (!note) return scope.docId === null;
  return (
    scope.vaultId === note.info.vaultId &&
    scope.docId === note.info.id &&
    scope.vaultIds.length === 1 &&
    scope.vaultIds[0] === scope.vaultId
  );
}

async function matches(api: DesktopApi, text: string, vaultIds: string[], signal: AbortSignal) {
  if (!vaultIds.length) return [];
  const hits = await api.search(text, vaultIds, { signal, limit: 12, perDocument: 2 });
  return hits.filter((h) => vaultIds.includes(h.vaultId));
}

// No model is asked which service it is allowed to talk to.
async function matchRecord(
  api: DesktopApi,
  input: string,
  scope: Scope,
  settings: Settings,
  signal: AbortSignal,
) {
  try {
    const hits = await matches(api, input, scope.vaultIds, signal);
    const vaults = new Set(hits.map((h) => h.vaultId));
    if (vaults.size !== 1 || hits.length >= 12) return null;
    const vaultId = hits[0].vaultId;
    if (!resolveService(settings, vaultId)) return null;
    // One vault may have exhausted the global snippet budget. Rule out
    // matches elsewhere separately before routing the user's raw text.
    const other = scope.vaultIds.filter((id) => id !== vaultId);
    if (other.length && (await matches(api, input, other, signal)).length) return null;
    for (const hit of hits) {
      check(!signal.aborted, 'cancelled');
      const { info } = await api.readNote(vaultId, hit.docId);
      if (
        info.version !== hit.revision ||
        info.path !== hit.path ||
        info.id !== hit.docId ||
        info.vaultId !== vaultId
      )
        return null;
    }
    return vaultId;
  } catch {
    return null;
  }
}

export function rankTargets(text: string, hits: SearchHit[]): Target[] {
  const words = terms(text);
  const candidates = new Map<string, { hit: SearchHit; score: number; subject: number }>();
  for (const hit of hits) {
    const subject = shared(words, terms(hit.title));
    const score =
      subject * 6 +
      shared(words, terms(hit.section ?? '')) * 3 +
      Math.min(4, shared(words, terms(hit.snippet)));
    const key = JSON.stringify([hit.vaultId, hit.docId]);
    if ((candidates.get(key)?.score ?? -1) < score) candidates.set(key, { hit, score, subject });
  }
  const ranked = [...candidates.values()].sort((a, b) => b.score - a.score);
  return ranked
    .filter(
      (r, index) =>
        index === 0 ||
        (index === 1 &&
          r.subject > 0 &&
          ranked[0].subject > 0 &&
          r.score >= ranked[0].score * 0.45),
    )
    .map(({ hit }) => ({
      vaultId: hit.vaultId,
      noteId: hit.docId,
      path: hit.path,
      section: hit.section ?? undefined,
      revision: hit.revision,
    }));
}

function sameMessage(a: HistoryMessage, b: HistoryMessage) {
  return a.requestId === b.requestId && a.role === b.role && a.text === b.text;
}

function verifyResult(request: AssistantRequest, result: AssistantResult) {
  check(
    result.requestId === request.requestId &&
      result.usage.status === 'ok' &&
      result.usage.recipientId === request.recipientId &&
      result.usage.serviceId === request.serviceId &&
      result.usage.requestId === request.requestId &&
      result.usage.purpose === request.purpose,
    'invalidResponse',
  );
  check(
    result.history.every((h) => request.history.some((r) => sameMessage(h, r))) &&
      result.memories.every((m) => request.memories.some((ref) => sameRef(m, ref))),
    'invalidResponse',
  );
  if (request.purpose === 'organize')
    check(result.history.length + result.memories.length > 0, 'noContext');
  const source = request.notes[0];
  if (source) {
    check(
      result.notes.length > 0 &&
        result.notes.every(
          (n) =>
            n.vaultId === source.vaultId &&
            n.docId === source.docId &&
            n.revision === source.revision &&
            n.start >= 0 &&
            n.end > n.start &&
            n.end <= source.end,
        ),
      'staleNote',
    );
    if (request.scope.fullDocument)
      check(
        !result.partialNote && result.notes.some((n) => n.start === 0 && n.end === source.end),
        'contextTooLarge',
      );
  } else check(result.notes.length === 0, 'invalidResponse');
}

async function checkSingle(api: DesktopApi, note: NoteSnapshot, full: boolean) {
  const { info, content } = note;
  check(content.trim(), 'invalidInput');
  if (full) check(content.length <= 32768 && [...content].length <= 16384, 'contextTooLarge');
  const live = await api.readNote(info.vaultId, info.id);
  check(
    live.info.version === info.version && live.info.path === info.path && live.content === content,
    'staleNote',
  );
  check(!(await api.listDrafts(info.vaultId)).some((d) => d.noteId === info.id), 'draftConflict');
  return {
    vaultId: info.vaultId,
    docId: info.id,
    revision: info.version,
    start: 0,
    end: new TextEncoder().encode(content).length,
  };
}

export async function generate(
  ctx: Context,
  intent: Intent,
  signal: AbortSignal,
): Promise<Generated | Choice> {
  const { api, assistant, note } = ctx;
  const retained = intent.mode === 'retained' ? intent : null;
  const record = !retained && ctx.action.mode === 'record';
  const full = intent.mode === 'full';
  check(locked(ctx.scope, note) && (!full || note) && (!note || (!record && !retained)));
  const scope: Scope = retained
    ? {
        conversationId: retained.memory.conversationId,
        vaultId: retained.memory.vaultId,
        docId: null,
        vaultIds: retained.memory.vaultIds,
      }
    : { ...ctx.scope, fullDocument: full };
  const input = record ? (ctx.action.input ?? '') : '';
  check(record ? input.trim() : retained || ctx.history.length, 'noContext');
  const old = await book(api, scope.conversationId);
  if (retained) check(old?.revision === retained.memory.revision, 'memoryChanged');
  if (old)
    check(
      old.enabled && old.docId === scope.docId && (!note || old.vaultId === scope.vaultId),
      'permissionDenied',
    );
  const settings = await assistant.settings();
  let service = resolveService(settings, scope.vaultId);
  if (record) {
    if (intent.mode === 'record') {
      const { choice } = intent;
      service =
        settings.services.find((s) => s.id === choice.id && s.recipientId === choice.recipientId) ??
        null;
      check(service, 'recipientChanged');
      scope.vaultId = null;
      scope.vaultIds = [];
    } else {
      scope.vaultId = await matchRecord(api, input, scope, settings, signal);
      check(!signal.aborted, 'cancelled');
      if (!scope.vaultId) {
        check(settings.services.length, 'unconfigured');
        return { services: settings.services };
      }
      service = resolveService(settings, scope.vaultId);
      scope.vaultIds = [scope.vaultId];
    }
  }
  if (retained && !scope.vaultId)
    service = settings.services.find((s) => s.recipientId === retained.item.recipientId) ?? null;
  check(service, 'unconfigured');
  const selections = retained
    ? [reference(retained.memory, retained.item)]
    : note || record
      ? []
      : ctx.references;
  const sources: { ref: (typeof selections)[number]; item: Conclusion }[] = [];
  for (const ref of selections) {
    const live = await inspectReference(api, ref, settings);
    if (
      live &&
      sameRef(live.current, ref) &&
      live.item.recipientId === service.recipientId &&
      live.item.sourceVaults.every((v) => scope.vaultIds.includes(v))
    )
      sources.push({ ref, item: live.item });
  }
  if (retained) check(sources.length, 'permissionDenied');
  const request: AssistantRequest = {
    requestId: uid(),
    purpose: record ? 'record' : 'organize',
    scope,
    input,
    serviceId: service.id,
    recipientId: service.recipientId,
    history:
      record || retained
        ? []
        : ctx.history.map(({ requestId, role, text }) => ({ requestId, role, text })),
    notes: note ? [await checkSingle(api, note, full)] : [],
    memories: sources.map((s) => refOnly(s.ref)),
  };
  check(!signal.aborted, 'cancelled');
  const cancel = () => {
    void assistant.cancel(request.requestId).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const result = await assistant
    .send(request)
    .finally(() => signal.removeEventListener('abort', cancel));
  check(!signal.aborted, 'cancelled');
  verifyResult(request, result);
  const accepted: Conclusion[] = [];
  if (result.memories.length) {
    const current = await assistant.settings();
    for (const source of sources) {
      if (!result.memories.some((m) => sameRef(source.ref, m))) continue;
      const verified = await inspectReference(api, source.ref, current);
      check(
        verified &&
          sameRef(verified.current, source.ref) &&
          verified.item.requestId === source.item.requestId &&
          verified.item.recipientId === service.recipientId,
        'permissionDenied',
      );
      accepted.push(verified.item);
    }
  }
  const proposed = conclusions(result.text, {
    requestId: request.requestId,
    recipientId: service.recipientId,
    user: record ? [input] : result.history.filter((h) => h.role === 'user').map((h) => h.text),
    accepted,
    sourceVaults: [
      ...new Set([
        ...(scope.vaultId ? [scope.vaultId] : []),
        ...accepted.flatMap((i) => i.sourceVaults),
      ]),
    ],
  });
  const vaultIds = retained ? scope.vaultIds : ctx.scope.vaultIds;
  const memory: Memory = old ?? {
    direct: record,
    schema: 1,
    revision: uid(),
    conversationId: scope.conversationId,
    vaultId: scope.vaultId,
    docId: scope.docId,
    vaultIds,
    title: (record ? proposed[0].text : ctx.title.trim() || '本机记忆').slice(0, 80),
    enabled: true,
    updatedAt: Date.now(),
    items: [],
    attempts: [],
  };
  const items = mergeItems(memory, proposed, await ledger(api, memory));
  const warnings: string[] = [];
  if (
    result.omitted ||
    selections.length > result.memories.length ||
    request.history.length > result.history.length
  )
    warnings.push('部分历史或引用未获准使用，已跳过。');
  if (result.partialNote) warnings.push('服务仅使用了本篇的部分内容。');
  for (const item of items) {
    if (
      !isAccepted(item) ||
      item.targets.length ||
      !proposed.some((p) => p.requestId === item.requestId)
    )
      continue;
    check(!signal.aborted, 'cancelled');
    if (note)
      item.targets = [{ vaultId: note.info.vaultId, noteId: note.info.id, path: note.info.path }];
    else
      try {
        item.targets = rankTargets(item.text, await matches(api, item.text, vaultIds, signal));
      } catch {
        if (!signal.aborted) warnings.push('本机检索暂不可用，请手动选择目标。');
      }
  }
  if (note) await checkSingle(api, note, full);
  const stored = await save(api, old, { ...memory, items, vaultIds }, signal);
  return {
    memory: stored,
    full,
    warning: [...new Set(warnings)].join(''),
    recordedInput: record ? input : undefined,
  };
}

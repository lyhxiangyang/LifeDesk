import type {
  AssistantRequest,
  AssistantResult,
  HistoryMessage,
  Scope,
  Service,
  Settings,
} from '../assistant';
import { matchingService, resolveService } from '../assistant';
import { choiceFields, modelState } from '../assistant/choice';
import { assistantIssue, invalidateAssistant } from '../assistant/discovery';
import { codexEndpoint } from '../assistant/endpoints';
import type { DesktopApi, NoteSnapshot } from '../bridge';
import { check, codeOf, normalized, uid } from './common';
import {
  book,
  forItem,
  inspectReference,
  isAccepted,
  ledger,
  reference,
  refOnly,
  sameRef,
  save,
} from './memory';
import { conclusions, mergeItems } from './protocol';
import { localRecommendations } from './recommend';
import type { Conclusion, Memory, OrganizePanelProps } from './types';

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
  if (scope.selectedServiceId !== undefined) {
    const receiver = ctx.action.receiver;
    check(
      ctx.action.mode === 'organize' &&
        !retained &&
        !note &&
        scope.vaultId === null &&
        scope.docId === null &&
        !full &&
        receiver?.id === scope.selectedServiceId,
      'permissionDenied',
    );
    service = matchingService(settings, receiver);
  }
  if (!record && !retained && ctx.action.receiver) {
    check(
      service &&
        service.id === ctx.action.receiver.id &&
        service.recipientId === ctx.action.receiver.recipientId,
      'recipientChanged',
    );
  }
  if (record) {
    if (intent.mode === 'record') {
      const { choice } = intent;
      service = matchingService(settings, choice);
      check(service, 'recipientChanged');
      scope.vaultId = null;
      scope.vaultIds = [];
    } else {
      if (ctx.action.confirmService) return { services: settings.services };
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
  const override =
    !retained && ctx.action.mode === 'organize' ? ctx.action.modelOverride : undefined;
  if (override) {
    check(
      ctx.action.receiver && !modelState(assistant, settings, service, override).issue,
      'invalidModelSettings',
    );
  } else check(!assistantIssue(assistant, service), 'recipientChanged');
  const recipient = service;
  const authorizedIds = scope.vaultIds.filter((id) => {
    const route = resolveService(settings, id);
    return route?.id === recipient.id && route.recipientId === recipient.recipientId;
  });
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
      live.item.sourceVaults.every((v) => authorizedIds.includes(v))
    )
      sources.push({ ref, item: live.item });
  }
  if (retained) check(sources.length, 'permissionDenied');
  const request: AssistantRequest = {
    requestId: uid(),
    purpose: record ? 'record' : 'organize',
    ...choiceFields(override),
    scope: { ...scope, vaultIds: authorizedIds },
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
  if (override) {
    // A note or memory read may have outlived a change to the saved model,
    // even when the receiver itself was not rotated.
    const latest = await assistant.settings();
    check(!signal.aborted, 'cancelled');
    const current = matchingService(latest, service);
    check(latest.revision === settings.revision && current, 'recipientChanged');
    check(!modelState(assistant, latest, current, override).issue, 'invalidModelSettings');
  }
  const cancel = () => {
    void assistant.cancel(request.requestId).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const result = await assistant
    .send(request)
    .catch((error: unknown) => {
      if (recipient.endpoint === codexEndpoint && !signal.aborted) {
        const code = codeOf(error);
        invalidateAssistant(assistant, code === 'invalidModelSettings' ? undefined : code);
      }
      throw error;
    })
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
  const rows = await ledger(api, memory);
  const items = mergeItems(memory, proposed, rows);
  const recommend = localRecommendations(api, signal);
  const warnings: string[] = [];
  if (
    result.omitted ||
    selections.length > result.memories.length ||
    request.history.length > result.history.length
  )
    warnings.push('部分历史或引用未获准使用，已跳过。');
  if (result.partialNote) warnings.push('服务仅使用了本篇的部分内容。');
  for (const [index, item] of items.entries()) {
    // A repeated proposal replaces its guesses. Explicit destinations and
    // entries with receipts (including interrupted writes) are never rerouted.
    if (
      !isAccepted(item) ||
      item.manualTargets ||
      item.targets.some((t) => !t.revision) ||
      forItem(rows, item).length ||
      !proposed.some((p) => isAccepted(p) && normalized(p.text) === normalized(item.text))
    )
      continue;
    check(!signal.aborted, 'cancelled');
    const next: Conclusion = { ...item, targets: [], candidates: undefined };
    items[index] = next;
    if (note)
      next.targets = [{ vaultId: note.info.vaultId, noteId: note.info.id, path: note.info.path }];
    else
      try {
        Object.assign(
          next,
          await recommend(item.text, await matches(api, item.text, vaultIds, signal)),
        );
      } catch {
        check(!signal.aborted, 'cancelled');
        warnings.push('本机检索暂不可用，请手动选择目标。');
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

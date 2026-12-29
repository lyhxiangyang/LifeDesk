import type { BatchResult, Change, DesktopApi, NoteSnapshot, Preview } from '../bridge';
import { check, codeOf, fileName, normalized, Problem, uid } from './common';
import { ledger, matchBatch, outcome, receipts, save } from './memory';
import { authorizeTarget, preflight, type Plan } from './review';
import type { Attempt, Memory } from './types';

function resolveLocal(path: string, href: string) {
  const parts = path.split('/').slice(0, -1);
  for (const part of href.split('/')) {
    if (part === '..') check(parts.pop() !== undefined, 'dependency');
    else if (part !== '.') parts.push(part);
  }
  return parts.join('/');
}

// Only consider links introduced by this edit. References already present
// in a large original document are unrelated to this write.
function dependencies(file: Plan, files: Plan[]) {
  const ids = new Set<string>();
  for (const edit of file.edits) {
    if (edit.decision.mode === 'keep') continue;
    const inserted = [edit.decision.condition, edit.decision.supplement].filter(Boolean).join('\n');
    for (const match of inserted.matchAll(
      /\[\[([^\]\n]+)\]\]|\[[^\]\n]*\]\((?:<([^>\n]+)>|([^\)\n]+))\)/g,
    )) {
      const link = (match[1] ?? match[2] ?? match[3]).split(/[|#?]/)[0].trim();
      if (!link || /^[a-z]+:|^\//i.test(link)) continue;
      let name: string;
      try {
        name = normalized(decodeURIComponent(link));
      } catch {
        throw new Problem('dependency');
      }
      const wiki = !!match[1];
      if (!name.endsWith('.md')) name += '.md';
      const path = resolveLocal(file.target.path, name);
      const possible = files.filter(
        (f) =>
          f.target.vaultId === file.target.vaultId &&
          f.target.noteId === null &&
          (normalized(f.target.path) === normalized(path) ||
            (wiki &&
              (normalized(f.target.path) === name ||
                normalized(fileName(f.target.path)) === name))),
      );
      check(possible.length <= 1, 'dependency');
      if (possible.length && possible[0].id !== file.id) ids.add(possible[0].id);
    }
  }
  return [...ids];
}

function owners(file: Plan) {
  return file.edits
    .filter((e) => e.decision.mode !== 'keep')
    .map(({ item }) => ({ itemId: item.id, version: item.version }));
}

// The native ledger deduplicates by (note id, source version). A stable
// digest identifies a set of conclusions even when display order changes.
async function versionOf(memory: Memory, file: Plan) {
  const keys = owners(file)
    .map((o) => o.itemId + ':' + o.version)
    .sort();
  // Some desktop webviews do not expose SubtleCrypto on a custom scheme.
  // Reuse the persisted id of this exact owner set there, even after a crash.
  if (!crypto.subtle) {
    const existing = memory.attempts
      .flatMap((a) => a.entries)
      .find(
        (entry) =>
          entry.owners.length === keys.length &&
          entry.owners.every((o) => keys.includes(o.itemId + ':' + o.version)),
      );
    return existing?.sourceVersion ?? 'memory.' + uid();
  }
  const encoded = new TextEncoder().encode(JSON.stringify([memory.conversationId, keys]));
  const hash = await crypto.subtle.digest('SHA-256', encoded);
  return (
    'memory.' + Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('')
  );
}

export async function changes(
  memory: Memory,
  all: Plan[],
  selected: string[],
  note?: NoteSnapshot,
) {
  const files = all.filter((f) => selected.includes(f.id));
  check(files.length && files.length === selected.length);
  if (note || memory.docId !== null) check(files.length === 1 && note, 'permissionDenied');
  const visiting = new Set<string>(),
    done = new Set<string>();
  const graph = new Map(files.map((f) => [f.id, dependencies(f, all)]));
  function visit(id: string) {
    if (done.has(id)) return;
    const links = graph.get(id);
    check(links && !visiting.has(id), 'dependency');
    visiting.add(id);
    links.forEach(visit);
    done.add(id);
  }
  selected.forEach(visit);
  return Promise.all(
    files.map(async (file): Promise<Change> => {
      const { id, target, content } = file;
      authorizeTarget(memory, target, note);
      check(
        !file.issue &&
          content &&
          content.trim() &&
          content !== file.note?.content &&
          owners(file).length,
      );
      if (note)
        check(
          file.note?.info.version === note.info.version && note.content === file.note.content,
          'staleNote',
        );
      return {
        id,
        vaultId: target.vaultId,
        noteId: target.noteId,
        path: target.path,
        content,
        baseVersion: file.note?.info.version ?? null,
        dependsOn: graph.get(id)!,
        sourceVersion: await versionOf(memory, file),
      };
    }),
  );
}

function verifyPreview(preview: Preview, requests: Change[], plans: Plan[]) {
  check(preview.id && preview.version && preview.items.length === requests.length, 'conflict');
  for (const req of requests) {
    const item = preview.items.find((p) => p.change.id === req.id);
    const file = plans.find((f) => f.id === req.id);
    const change = item?.change;
    check(
      item &&
        file &&
        change &&
        item.before === (file.note?.content ?? null) &&
        change.vaultId === req.vaultId &&
        change.noteId === req.noteId &&
        change.path === req.path &&
        change.baseVersion === req.baseVersion &&
        change.content === file.content &&
        change.sourceVersion === req.sourceVersion &&
        change.dependsOn.length === req.dependsOn.length &&
        req.dependsOn.every((id) => change.dependsOn.includes(id)),
      'conflict',
    );
  }
}

export interface Written {
  memory: Memory;
  rows: ReturnType<typeof receipts>;
  error?: string;
}

export async function writeSelected(
  api: DesktopApi,
  memory: Memory,
  all: Plan[],
  selected: string[],
  note?: NoteSnapshot,
): Promise<Written> {
  const requests = await changes(memory, all, selected, note);
  const rows = await ledger(api, memory);
  for (const file of all.filter((f) => selected.includes(f.id))) {
    for (const { item } of file.members)
      check(outcome(rows, item, file.target)?.status !== 'completed', 'alreadyApplied');
    await preflight(api, file);
  }
  const preview = await api.preview(requests);
  try {
    verifyPreview(preview, requests, all);
    const attempt: Attempt = {
      operationId: uid(),
      previewId: preview.id,
      version: preview.version,
      entries: requests.map((c) => ({
        id: c.id,
        vaultId: c.vaultId,
        noteId: c.noteId,
        path: c.path,
        baseVersion: c.baseVersion,
        sourceVersion: c.sourceVersion!,
        owners: owners(all.find((f) => f.id === c.id)!),
      })),
    };
    // Journal the mapping before confirm. No plaintext or proposed body is
    // copied into the journal. A lost reply is reconciled by exact receipt.
    const stored = await save(api, memory, { ...memory, attempts: [...memory.attempts, attempt] });
    let batch: BatchResult | undefined, error: string | undefined;
    try {
      const result = await api.confirm({
        previewId: attempt.previewId,
        version: attempt.version,
        operationId: attempt.operationId,
        selected: requests.map((r) => r.id),
      });
      batch = matchBatch(attempt, [result]);
    } catch (e) {
      error = codeOf(e);
      batch = matchBatch(attempt, await api.batches().catch(() => []));
    }
    const fresh = receipts({ ...stored, attempts: [attempt] }, batch ? [batch] : []);
    return { memory: stored, rows: fresh, error: batch ? undefined : (error ?? 'review') };
  } finally {
    await api.discardPreview(preview.id).catch(() => undefined);
  }
}

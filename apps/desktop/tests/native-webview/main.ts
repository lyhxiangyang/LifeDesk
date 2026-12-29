import { invoke } from '@tauri-apps/api/core';
import { assistant, type AssistantRequest } from '../../src/assistant';
import { desktop, type Change, type NoteInfo, type Preview } from '../../src/bridge';
import sample from './fixture.json';

const phase = new URLSearchParams(location.search).get('phase');
const passed: string[] = [];
const path = sample.directory + '/' + sample.file;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function rejects(pending: Promise<unknown>, code: string) {
  try {
    await pending;
  } catch (error) {
    const issue = error as { code?: string; message?: string };
    check(issue.code === code && issue.message, 'Expected ' + code + ', got ' + issue.code);
    return;
  }
  throw new Error('Expected rejection: ' + code);
}

// A real ACL round trip while both settings and listVaults are pending.
// Rust releases Host.ready only after this signal, without a test command.
async function releaseStartup() {
  try {
    await invoke('plugin:window|is_visible');
  } catch (error) {
    check(typeof error === 'string' && error.includes('not allowed'), 'Expected ACL rejection');
    document.title = 'native:pending';
    return;
  }
  throw new Error('Unexpected window permission');
}

async function noteIn(vaultId: string) {
  const catalog = await desktop.scan(vaultId);
  const [note] = catalog.notes;
  check(catalog.notes.length === 1 && note.path === path, 'Chinese note path');
  const snapshot = await desktop.readNote(vaultId, note.id);
  check(snapshot.info.version === note.version && note.vaultId === vaultId, 'Note version');
  return snapshot;
}

async function search(note: NoteInfo, query: string, text: string) {
  const start = performance.now();
  let status = await desktop.indexStatus();
  while (status.pending && performance.now() - start < 15000) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    status = await desktop.indexStatus();
  }
  check(!status.pending && !status.error && status.count === 2, 'Search index unavailable');
  const hits = await desktop.search(query, [note.vaultId]);
  const [hit] = hits;
  check(
    hits.length === 1 && hit.docId === note.id && hit.revision === note.version,
    'Scoped search',
  );
  const { startUtf16, endUtf16 } = hit.range;
  check(text.slice(startUtf16, endUtf16) === query && hit.snippet.includes(query), 'UTF-16 range');
}

async function checkAssistant() {
  const request: AssistantRequest = {
    requestId: 'turn',
    serviceId: 'absent',
    recipientId: 'none',
    purpose: 'answer',
    scope: { conversationId: 'plants', vaultId: null, docId: null, vaultIds: [] },
    input: '何时换盆？',
    history: [],
    notes: [],
    memories: [],
  };
  check((await assistant.cancel(request.requestId)) === false, 'Unexpected active assistant');
  await rejects(assistant.send(request), 'cancelled');
  // Empty service registry. Preparation stops before credentials or transport.
  await rejects(assistant.send(request), 'unconfigured');
  check((await assistant.usage()).length === 0, 'Unexpected assistant usage');
}

async function image(note: NoteInfo, relativePath: string) {
  const blob = await desktop.resolveImage(note.vaultId, note.id, relativePath);
  check(blob?.type === 'image/gif' && blob.size === sample.bytes.length, 'GIF response');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  check(
    bytes.every((value, i) => value === sample.bytes[i]),
    'Binary response changed',
  );
}

function draft(note: NoteInfo, content: string) {
  return {
    vaultId: note.vaultId,
    noteId: note.id,
    tabId: 'tab',
    baseVersion: note.version,
    content,
    paused: false,
  };
}

function change(note: NoteInfo, id: string, content: string): Change {
  return {
    id,
    vaultId: note.vaultId,
    noteId: note.id,
    baseVersion: note.version,
    path,
    content,
    dependsOn: [],
    sourceVersion: 'leaf-1',
  };
}

function confirm(preview: Preview, operationId: string, selected: string[]) {
  return desktop.confirm({
    previewId: preview.id,
    version: preview.version,
    operationId,
    selected,
  });
}

function markdown(attachment: string) {
  return sample.before + sample.edit + '\n![叶片](' + attachment + ')\n';
}

async function write(first: NoteInfo, second: NoteInfo) {
  const { vaultId, id } = first;
  const gif = (bytes: number[]) =>
    new File([Uint8Array.from(bytes)], sample.image, { type: 'image/gif' });
  await rejects(desktop.pasteImage(vaultId, id, gif([0, 255])), 'invalidInput');
  const attachment = await desktop.pasteImage(vaultId, id, gif(sample.bytes));
  check(/^\.\.\/attachments\/[0-9a-f]{32}\.gif$/.test(attachment), 'Pasted path');
  await image(first, attachment);
  passed.push('binary');

  const edit = draft(first, markdown(attachment));
  await desktop.putDraft(edit);
  const [stored] = await desktop.listDrafts(vaultId);
  check(stored?.content === edit.content && !stored.paused, 'Draft missing');
  const { paused: _, ...fields } = edit;
  const saved = await desktop.saveNote({ ...fields, operationId: 'edit' });
  check(saved.content === edit.content && saved.info.version !== first.version, 'Save failed');
  check((await desktop.listDrafts(vaultId)).length === 0, 'Saved draft remains');
  passed.push('save');

  // A stale tab must pause and require the current version even to resume editing.
  await rejects(
    desktop.saveNote({ ...fields, content: sample.draft, operationId: 'stale' }),
    'conflict',
  );
  const [paused] = await desktop.listDrafts(vaultId);
  check(paused?.paused && paused.content === sample.draft, 'Missing paused draft');
  await rejects(desktop.resumeDraft(vaultId, id, edit.tabId, first.version), 'conflict');
  await desktop.resumeDraft(vaultId, id, edit.tabId, saved.info.version);
  const [resumed] = await desktop.listDrafts(vaultId);
  check(!resumed.paused && resumed.baseVersion === saved.info.version, 'Draft recovery failed');
  await desktop.discardDraft(vaultId, id, edit.tabId);
  passed.push('recovery');

  const changes = [
    change(saved.info, 'a', saved.content + sample.addition),
    change(second, 'b', sample.other + sample.addition),
  ];
  const cancelled = await desktop.preview(changes);
  await desktop.discardPreview(cancelled.id);
  await rejects(confirm(cancelled, 'discarded', ['a']), 'notFound');
  const both = await desktop.preview(changes);
  await desktop.putDraft(draft(second, sample.draft));
  const blocked = await confirm(both, 'both', ['a', 'b']);
  check(
    blocked.status === 'blocked' &&
      blocked.items.some((item) => item.id === 'b' && item.error?.code === 'draftConflict'),
    'Draft did not block batch',
  );
  check(
    (await desktop.readNote(vaultId, id)).content === saved.content &&
      (await desktop.readNote(second.vaultId, second.id)).content === sample.other,
    'Preflight wrote files',
  );
  passed.push('preflight');

  const preview = await desktop.preview(changes);
  const result = await confirm(preview, 'one', ['a']);
  check(
    result.status === 'completed' && result.items.length === 1 && result.items[0].id === 'a',
    'Wrong selection',
  );
  check((await confirm(preview, 'one', ['a'])).id === result.id, 'Replay changed receipt');
  passed.push('selection');

  await desktop.put('conversations', 'plants', { question: '何时换盆？', vaultId });
  await desktop.put('memories', 'plants', { text: '移到窗边。', noteId: id });
}

async function run() {
  check(phase === 'write' || phase === 'restart', 'Unknown phase');
  check(
    (location.protocol === 'tauri:' && location.host === 'localhost') ||
      (location.protocol === 'http:' && location.host === 'tauri.localhost'),
    'Unexpected app origin',
  );
  const [settings, vaults] = await Promise.all([
    assistant.settings(),
    desktop.listVaults(),
    releaseStartup(),
  ]);
  check(
    settings.services.length === 0 &&
      settings.defaultServiceId === null &&
      settings.bindings.length === 0 &&
      settings.revision === 'initial',
    'Unexpected settings',
  );
  const a = vaults.find((v) => v.name === sample.first);
  const b = vaults.find((v) => v.name === sample.second);
  check(vaults.length === 2 && a && b && a.id !== b.id, 'Unexpected vaults');
  passed.push('startup');
  await checkAssistant();
  passed.push('assistant');

  const [first, second] = await Promise.all([noteIn(a.id), noteIn(b.id)]);
  check(second.content === sample.other, 'Other vault changed');
  await rejects(desktop.readNote(b.id, first.info.id), 'notFound');
  const stop = new AbortController();
  const request = desktop.search('薄荷', [a.id], { signal: stop.signal });
  stop.abort();
  await rejects(request, 'cancelled');
  await search(first.info, '薄荷', first.content);
  await image(first.info, sample.image);
  passed.push('read');

  if (phase === 'write') {
    check(first.content === sample.before, 'Unexpected original');
    await write(first.info, second.info);
  }

  const final = await desktop.readNote(a.id, first.info.id);
  const attachment = final.content.match(/!\[叶片\]\(([^)]+)\)/)?.[1];
  check(
    attachment && final.content === markdown(attachment) + sample.addition,
    'Published Markdown',
  );
  await image(final.info, attachment);
  await search(final.info, '香蜂草', final.content);
  const drafts = await desktop.listDrafts(b.id);
  check(
    (await desktop.listDrafts(a.id)).length === 0 &&
      drafts.length === 1 &&
      drafts[0].content === sample.draft &&
      drafts[0].noteId === second.info.id &&
      (await desktop.readNote(b.id, second.info.id)).content === sample.other,
    'Unselected draft or file changed',
  );

  const batches = await desktop.batches();
  const blocked = batches.find((batch) => batch.operationId === 'both');
  const completed = batches.find((batch) => batch.operationId === 'one');
  check(
    blocked?.status === 'blocked' && (await desktop.recoveryItems(blocked.id)).length === 2,
    'Missing recovery items',
  );
  check(
    completed?.status === 'completed' &&
      completed.items.length === 1 &&
      completed.items[0].targetVersion === final.info.version,
    'Missing completion receipt',
  );
  const chat = await desktop.get<{ question: string; vaultId: string }>('conversations', 'plants');
  const memory = await desktop.get<{ text: string; noteId: string }>('memories', 'plants');
  check(
    chat?.question === '何时换盆？' &&
      chat.vaultId === a.id &&
      memory?.text === '移到窗边。' &&
      memory.noteId === final.info.id,
    'Conversation or memory mismatch',
  );
  passed.push('persistence');
  return {
    first: a.id,
    second: b.id,
    note: final.info.id,
    other: second.info.id,
    version: final.info.version,
    blocked: blocked.id,
    completed: completed.id,
    attachment,
  };
}

function finish(state: unknown, error?: unknown) {
  if (document.title === 'native:complete') return;
  const issue = error instanceof Error ? error.message : error;
  document.querySelector('output')!.textContent = JSON.stringify({
    phase,
    passed,
    state,
    error: issue ?? null,
  });
  document.title = 'native:complete';
}

window.addEventListener('error', (event) => finish(null, event.message));
window.addEventListener('unhandledrejection', (event) => finish(null, event.reason));
run().then(
  (state) => finish(state),
  (error) => finish(null, error),
);

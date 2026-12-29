import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { NoteSnapshot } from '../../bridge';
import { NoteSession } from '../document';
import { deferred, draft, setup, snapshot } from './fixtures';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test('debounces disk writes for 1.5 s, journals earlier, and never writes a clean tab', async () => {
  const { api, doc, updated } = setup();
  doc.edit('输入');
  await vi.advanceTimersByTimeAsync(1200);
  expect(api.putDraft).toHaveBeenCalledWith(
    expect.objectContaining({ content: '输入', paused: false }),
  );
  doc.edit('输入完成');
  await vi.advanceTimersByTimeAsync(1499);
  expect(api.saveNote).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(api.saveNote).toHaveBeenCalledWith(
    expect.objectContaining({ content: '输入完成', baseVersion: 'v1' }),
  );
  expect(updated).toHaveBeenCalledWith(expect.objectContaining({ version: 'v1+' }));
  expect(doc.unsaved).toBe(false);
  await doc.save();
  expect(api.saveNote).toHaveBeenCalledTimes(1);
});

test('serializes writes and samples the newest input and base at execution time', async () => {
  const { api, doc } = setup();
  const first = deferred<NoteSnapshot>();
  api.saveNote.mockReturnValueOnce(first.promise);
  doc.edit('初');
  const saving = doc.save();
  await vi.advanceTimersByTimeAsync(0);
  doc.edit('中');
  const queued = doc.save();
  doc.edit('末');
  expect(doc.writing).toBe(true);
  expect(api.saveNote).toHaveBeenCalledTimes(1);
  first.resolve(snapshot('初', 'v2'));
  expect(await saving).toBe(false);
  await queued;
  await vi.advanceTimersByTimeAsync(3000);
  expect(api.saveNote.mock.calls.map(([r]) => [r.content, r.baseVersion])).toEqual([
    ['初', 'v1'],
    ['末', 'v2'],
  ]);
  expect(new Set(api.saveNote.mock.calls.map(([r]) => r.operationId)).size).toBe(2);
  expect(doc.value).toBe('末');
  expect(doc.unsaved).toBe(false);
});

test('undo to the old base during a write still saves that undo against the new version', async () => {
  const { api, doc } = setup();
  const first = deferred<NoteSnapshot>();
  api.saveNote.mockReturnValueOnce(first.promise);
  doc.edit('初');
  const saving = doc.save();
  await vi.advanceTimersByTimeAsync(0);
  doc.edit('原文');
  first.resolve(snapshot('初', 'v2'));
  await saving;
  expect(api.putDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ content: '原文', baseVersion: 'v2' }),
  );
  await vi.advanceTimersByTimeAsync(1500);
  expect(api.saveNote).toHaveBeenLastCalledWith(
    expect.objectContaining({ content: '原文', baseVersion: 'v2' }),
  );
});

test.each(['conflict', 'draftConflict', 'noSpace', 'busy', 'readOnly', 'io'])(
  '%s pauses queued and automatic saves without losing later edits',
  async (code) => {
    const { api, doc, updated } = setup();
    const first = deferred<NoteSnapshot>();
    api.saveNote.mockReturnValueOnce(first.promise);
    doc.edit('初');
    const saving = doc.save();
    await vi.advanceTimersByTimeAsync(0);
    doc.edit('中');
    const queued = doc.save();
    first.reject({ code });
    expect(await saving).toBe(false);
    expect(await queued).toBe(false);
    doc.edit('末');
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.putDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: '末', baseVersion: 'v1', paused: true }),
    );
    expect(api.saveNote).toHaveBeenCalledTimes(1);
    expect(updated).not.toHaveBeenCalled();
    expect(doc.unsaved).toBe(true);
    expect(doc.problem).toBeTruthy();
    expect(await doc.verified()).toBeNull();
    expect(api.resumeDraft).not.toHaveBeenCalled();
  },
);

test('only an explicit, still current comparison can resume the paused draft', async () => {
  const { api, doc } = setup();
  doc.edit('手写');
  const disk = snapshot('外改', 'v2');
  api.readNote.mockResolvedValue(disk);
  expect(await doc.recheck()).toEqual(disk);
  await vi.advanceTimersByTimeAsync(3000);
  expect(api.saveNote).not.toHaveBeenCalled();
  api.readNote.mockResolvedValueOnce(snapshot('又改', 'v3'));
  expect(await doc.resolve(disk, doc.revision, 'draft')).toBe(false);
  expect(api.resumeDraft).not.toHaveBeenCalled();
  expect(await doc.resolve(disk, doc.revision, 'draft')).toBe(true);
  expect(api.resumeDraft).toHaveBeenCalledWith('a', 'note', doc.tabId, 'v2');
  expect(api.saveNote).not.toHaveBeenCalled();
  await doc.save();
  expect(api.saveNote).toHaveBeenCalledWith(
    expect.objectContaining({ baseVersion: 'v2', content: '手写' }),
  );
});

test('a cancelled comparison and a stale discard never replace the current buffer', async () => {
  const { api, doc } = setup();
  doc.edit('本地');
  const disk = snapshot('外改', 'v2');
  api.readNote.mockResolvedValue(disk);
  await doc.recheck();
  const revision = doc.revision;
  doc.edit('继续输入');
  expect(await doc.resolve(disk, revision, 'disk')).toBe(false);
  expect(doc.value).toBe('继续输入');
  expect(api.discardDraft).not.toHaveBeenCalled();
  expect(await doc.resolve(disk, doc.revision, 'disk')).toBe(true);
  expect(doc.value).toBe('外改');
  expect(doc.unsaved).toBe(false);
  expect(api.saveNote).not.toHaveBeenCalled();
});

test('keeps restored text and the original base even if the file is gone', async () => {
  const { api } = setup();
  const doc = new NoteSession(api, snapshot().info, null, draft, vi.fn(), vi.fn());
  api.readNote.mockRejectedValue({ code: 'notFound' });
  expect(await doc.recheck()).toBeNull();
  expect(doc.value).toBe('草稿');
  expect(doc.tabId).toBe('previous');
  expect(await doc.save()).toBe(false);
  expect(api.saveNote).not.toHaveBeenCalled();
  expect(await doc.flushDraft()).toBe(true);
  expect(doc.draft).toEqual({ ...draft, paused: true });
});

test('IME delays a requested save until the final committed text', async () => {
  const { api, doc } = setup();
  doc.composition(true);
  doc.edit('p');
  expect(await doc.save()).toBe(false);
  await vi.advanceTimersByTimeAsync(1600);
  expect(api.putDraft).not.toHaveBeenCalled();
  expect(api.saveNote).not.toHaveBeenCalled();
  doc.composition(false);
  doc.edit('拼音');
  await vi.advanceTimersByTimeAsync(1800);
  expect(api.saveNote).toHaveBeenCalledTimes(1);
  expect(api.saveNote).toHaveBeenCalledWith(expect.objectContaining({ content: '拼音' }));
});

test('verified snapshot refuses an edit made during a check and an unrelated result', async () => {
  const { api, doc } = setup();
  const pending = deferred<NoteSnapshot>();
  api.readNote.mockReturnValueOnce(pending.promise);
  const verified = doc.verified();
  doc.edit('本地');
  pending.resolve(snapshot());
  expect(await verified).toBeNull();
  doc.edit('原文');
  api.readNote.mockResolvedValueOnce(snapshot('原文', 'v1', 'b'));
  expect(await doc.verified()).toBeNull();
  expect(doc.problem).toBeTruthy();
});

test('a journal error blocks exit, then a retry persists the newest draft', async () => {
  const { api, doc } = setup();
  api.putDraft.mockRejectedValue({ code: 'noSpace' });
  doc.edit('初');
  expect(await doc.flushDraft()).toBe(false);
  expect(doc.draftError).toBeTruthy();
  api.putDraft.mockResolvedValue(undefined);
  doc.edit('末');
  expect(await doc.flushDraft()).toBe(true);
  expect(api.putDraft).toHaveBeenLastCalledWith(expect.objectContaining({ content: '末' }));
  expect(doc.draftError).toBe('');
});

test('an older automatic save cannot send the pre-edit text after a slow journal write', async () => {
  const { api, doc } = setup();
  const journal = deferred<void>();
  api.putDraft.mockReturnValueOnce(journal.promise);
  doc.edit('停顿');
  await vi.advanceTimersByTimeAsync(1600);
  doc.edit('停顿后继续输入');
  journal.resolve();
  await vi.advanceTimersByTimeAsync(1499);
  expect(api.saveNote).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(api.saveNote).toHaveBeenCalledTimes(1);
  expect(api.saveNote).toHaveBeenCalledWith(expect.objectContaining({ content: '停顿后继续输入' }));
});

test('a recovered draft uses its old base until native resume actually succeeds', async () => {
  const { api } = setup();
  const disk = snapshot('磁盘新版', 'v3');
  const doc = new NoteSession(api, disk.info, disk, draft, vi.fn(), vi.fn());
  api.readNote.mockResolvedValue(disk);
  api.resumeDraft.mockRejectedValueOnce({ code: 'conflict' });
  doc.edit('继续写');
  expect(await doc.resolve(disk, doc.revision, 'draft')).toBe(false);
  expect(doc.draft).toEqual({ ...draft, content: '继续写', paused: true });
  await vi.advanceTimersByTimeAsync(2000);
  expect(api.saveNote).not.toHaveBeenCalled();
  expect(await doc.resolve(disk, doc.revision, 'draft')).toBe(true);
  expect(doc.draft?.baseVersion).toBe('v3');
  expect(await doc.save()).toBe(true);
});

test('if disk already contains the recovered text, accepting it clears only that journal', async () => {
  const { api } = setup();
  const disk = snapshot(draft.content, 'v2');
  api.readNote.mockResolvedValue(disk);
  const doc = new NoteSession(api, disk.info, disk, draft, vi.fn(), vi.fn());
  expect(await doc.resolve(disk, 0, 'disk')).toBe(true);
  expect(api.discardDraft).toHaveBeenCalledWith('a', 'note', 'previous');
  expect(doc.unsaved).toBe(false);
  expect(api.saveNote).not.toHaveBeenCalled();
});

test('a failed discard leaves the document and recoverable draft unchanged', async () => {
  const { api, doc } = setup();
  doc.edit('我的内容');
  const disk = snapshot('其他内容', 'v3');
  api.readNote.mockResolvedValue(disk);
  await doc.recheck();
  api.discardDraft.mockRejectedValueOnce({ code: 'state' });
  expect(await doc.resolve(disk, doc.revision, 'disk')).toBe(false);
  expect(doc.value).toBe('我的内容');
  expect(doc.draft?.content).toBe(doc.value);
  expect(doc.problem).toBeTruthy();
});

test('permission changes wait for committed IME text and keep a read-only draft', async () => {
  const { api, doc } = setup();
  doc.composition(true);
  const disk = snapshot();
  disk.info.readOnly = true;
  api.readNote.mockResolvedValue(disk);
  const read = doc.recheck();
  await vi.advanceTimersByTimeAsync(100);
  expect(doc.info.readOnly).toBe(false);
  doc.edit('上屏');
  doc.composition(false);
  await vi.advanceTimersByTimeAsync(2000);
  await read;
  expect(doc.info.readOnly).toBe(true);
  expect(api.putDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ content: '上屏', paused: true }),
  );
  expect(api.saveNote).not.toHaveBeenCalled();
});

test('a foreign response cannot advance the version or clear the original draft', async () => {
  const { api, doc, updated } = setup();
  doc.edit('我的内容');
  api.saveNote.mockResolvedValueOnce(snapshot('我的内容', 'v3', 'other'));
  expect(await doc.save()).toBe(false);
  expect(doc.info.vaultId).toBe('a');
  expect(doc.info.version).toBe('v1');
  expect(doc.draft?.paused).toBe(true);
  expect(updated).not.toHaveBeenCalled();
});

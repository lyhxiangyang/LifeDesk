import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { NoteSnapshot } from '../../bridge';
import { Notebook } from '../notebook';
import { deferred, draft, setup, snapshot } from './fixtures';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test('same IDs and filenames in two vaults save independently even in reversed completion order', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  const a = await book.open(snapshot().info);
  const b = await book.open(snapshot('原文', 'v1', 'b').info);
  const first = deferred<NoteSnapshot>();
  api.saveNote.mockReturnValueOnce(first.promise);
  a!.edit('甲');
  b!.edit('乙');
  await vi.advanceTimersByTimeAsync(1500);
  expect(book.tabs.size).toBe(2);
  expect(book.current).toBe(b);
  expect(book.hasUnsaved('a', 'note')).toBe(true);
  expect(book.hasUnsaved('b', 'note')).toBe(false);
  first.resolve(snapshot('甲', 'v2'));
  await a!.settle();
  expect(api.saveNote.mock.calls.map(([r]) => [r.vaultId, r.content])).toEqual([
    ['a', '甲'],
    ['b', '乙'],
  ]);
  expect(updated.mock.calls.map(([info]) => info.vaultId)).toEqual(['b', 'a']);
  expect(book.hasUnsaved()).toBe(false);
});

test('out-of-order opens keep the newest selection and collapse duplicate reads', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  const late = deferred<NoteSnapshot>();
  api.readNote.mockReturnValueOnce(late.promise);
  const open = book.open(snapshot().info);
  const duplicate = book.open(snapshot().info);
  await vi.advanceTimersByTimeAsync(0);
  const latest = await book.open(snapshot('原文', 'v1', 'b').info);
  late.resolve(snapshot());
  await Promise.all([open, duplicate]);
  expect(api.readNote).toHaveBeenCalledTimes(2);
  expect(book.current).toBe(latest);
  expect(book.tabs.size).toBe(2);
});

test('reopening a tab reads disk without replacing a dirty buffer', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  const tab = await book.open(snapshot().info);
  tab!.edit('未存');
  api.readNote.mockResolvedValue(snapshot('外改', 'v2'));
  expect(await book.open(snapshot().info)).toBe(tab);
  await vi.advanceTimersByTimeAsync(2000);
  expect(tab!.value).toBe('未存');
  expect(tab!.problem).toBeTruthy();
  expect(api.saveNote).not.toHaveBeenCalled();
});

test('closing can be cancelled, or park the draft and recover it with its original identity', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  const tab = (await book.open(snapshot().info))!;
  tab.edit('未存');
  expect(await book.close(tab, 'clean')).toBe(false);
  expect(book.current).toBe(tab);
  expect(await book.close(tab, 'keep')).toBe(true);
  expect(book.hasUnsaved()).toBe(false);
  expect(book.hasUnsaved('a', 'note')).toBe(true);
  expect(book.pending).toHaveLength(1);
  const recovered = await book.open(tab.info);
  expect(recovered?.value).toBe('未存');
  expect(recovered?.tabId).toBe(tab.tabId);
  expect(book.pending).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(2000);
  expect(api.saveNote).not.toHaveBeenCalled();
  expect(api.discardDraft).not.toHaveBeenCalled();
});

test('a failed save keeps the tab open and a failed journal blocks native close', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  const tab = (await book.open(snapshot().info))!;
  tab.edit('未存');
  api.saveNote.mockRejectedValue({ code: 'noSpace' });
  api.putDraft.mockRejectedValue({ code: 'noSpace' });
  expect(await book.close(tab, 'save')).toBe(false);
  expect(book.current).toBe(tab);
  expect(await book.prepareToClose()).toBe(false);
  expect(book.locked).toBe(false);
  expect(await book.close(tab, 'keep')).toBe(false);
  expect(book.current).toBe(tab);
});

test('native close waits for IME, then freezes the latest draft until cancelled', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  const tab = (await book.open(snapshot().info))!;
  tab.composition(true);
  const closing = book.prepareToClose();
  await vi.advanceTimersByTimeAsync(80);
  expect(book.locked).toBe(false);
  tab.edit('最终');
  tab.composition(false);
  await vi.advanceTimersByTimeAsync(30);
  expect(await closing).toBe(true);
  expect(book.locked).toBe(true);
  expect(api.putDraft).toHaveBeenCalledWith(expect.objectContaining({ content: '最终' }));
  await vi.advanceTimersByTimeAsync(1600);
  expect(api.saveNote).not.toHaveBeenCalled();
  book.cancelClose();
  await vi.advanceTimersByTimeAsync(1500);
  expect(api.saveNote).toHaveBeenCalledTimes(1);
});

test('a missing source can be recovered without consuming another tab’s journal', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  const another = { ...draft, tabId: 'other', content: '不同草稿' };
  api.listDrafts.mockResolvedValue([draft, another]);
  api.readNote.mockRejectedValue({ code: 'notFound' });
  await book.loadDrafts('a');
  const tab = await book.open(snapshot().info, another);
  expect(tab?.value).toBe(another.content);
  expect(tab?.missing).toBe(true);
  expect(book.pending).toEqual([draft]);
  expect(await book.discard(another)).toBe(false);
  expect(api.discardDraft).not.toHaveBeenCalled();
});

test('failed draft discovery cannot silently open an unrelated fresh session', async () => {
  const { api, updated } = setup();
  const book = new Notebook(api, updated);
  api.listDrafts.mockRejectedValueOnce({ code: 'io' }).mockResolvedValue([draft]);
  await expect(book.open(snapshot().info)).rejects.toMatchObject({ code: 'io' });
  expect(book.tabs.size).toBe(0);
  expect((await book.open(snapshot().info))?.value).toBe(draft.content);
  expect(book.unavailable.size).toBe(0);
});

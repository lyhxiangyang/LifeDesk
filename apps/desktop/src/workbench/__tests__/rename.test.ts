import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { BatchResult, ItemResult, NoteSnapshot } from '../../bridge';
import { Notebook } from '../notebook';
import { deferred, setup, snapshot } from './fixtures';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const target = snapshot('原文');
const source = snapshot('[别名](记录.md)', 's1', 'a', 'links');
source.info.path = '想法/目录.md';
const renamed = { ...target, info: { ...target.info, path: '想法/新记录.md' } };
const revised = { info: { ...source.info, version: 's2' }, content: '[别名](新记录.md)' };
function completed(before: NoteSnapshot, after: NoteSnapshot): ItemResult {
  return {
    id: after.info.id,
    vaultId: after.info.vaultId,
    noteId: after.info.id,
    path: after.info.path,
    beforeVersion: before.info.version,
    targetVersion: after.info.version,
    status: 'completed',
    error: null,
    sourceVersion: null,
  };
}
const receipt: BatchResult = {
  id: 'batch',
  previewId: 'rename-new',
  operationId: 'op',
  version: 'checked',
  status: 'completed',
  items: [completed(target, renamed), completed(source, revised)],
};
async function openTabs() {
  const { api, updated } = setup();
  api.readNote.mockImplementation(async (v, id) =>
    id === 'links' ? source : snapshot('原文', 'v1', v, id),
  );
  const book = new Notebook(api, updated);
  const links = (await book.open(source.info))!;
  const other = (await book.open(snapshot('原文', 'v1', 'b').info))!;
  const current = (await book.open(target.info))!;
  book.compare();
  await links.settle();
  api.readNote
    .mockClear()
    .mockImplementation(async (_v, id) => (id === 'links' ? revised : renamed));
  return { api, updated, book, links, current, other };
}

test('a reviewed move updates the title, both panes and subsequent edit bases without touching the other vault', async () => {
  const { api, updated, book, links, current, other } = await openTabs();
  expect(book.left).toBe(current.key);
  expect(book.right).toBe(links.key);
  await book.syncRename(receipt);
  expect(book.current).toBe(current);
  expect(current.info).toEqual(renamed.info);
  expect(links.value).toBe(revised.content);
  expect(links.problem).toBe('');
  expect(other.info.path).toBe(target.info.path);
  expect(api.readNote.mock.calls).toEqual([
    ['a', 'note'],
    ['a', 'links'],
  ]);
  expect(updated.mock.calls.map(([info]) => info)).toEqual([renamed.info, revised.info]);
  expect(book.hasUnsaved()).toBe(false);
  expect(api.putDraft).not.toHaveBeenCalled();
  expect(api.saveNote).not.toHaveBeenCalled();
  api.saveNote.mockImplementation(async ({ noteId, content }) => {
    const disk = noteId === 'links' ? revised : renamed;
    return { content, info: { ...disk.info, version: disk.info.version + '+' } };
  });
  current.edit('继续写作');
  links.edit(links.value + '索引');
  await vi.advanceTimersByTimeAsync(1500);
  expect(api.saveNote.mock.calls.map(([r]) => [r.noteId, r.baseVersion, r.content])).toEqual([
    ['note', 'v1', '继续写作'],
    ['links', 's2', '[别名](新记录.md)索引'],
  ]);
  expect(book.hasUnsaved()).toBe(false);
});

test('a partial receipt adopts only completed items, then recovery updates the hidden tab', async () => {
  const { book, links, current, api } = await openTabs();
  book.compare();
  await book.syncRename({
    ...receipt,
    status: 'partial',
    items: [receipt.items[0], { ...receipt.items[1], status: 'pending' }],
  });
  expect(current.info.path).toBe(renamed.info.path);
  expect(links.value).toBe(source.content);
  expect(api.readNote).toHaveBeenCalledExactlyOnceWith('a', 'note');
  await book.syncRename(receipt);
  expect(links.value).toBe(revised.content);
  expect(book.split).toBe(false);
  await expect(book.syncRename({ ...receipt, previewId: 'ordinary' })).rejects.toThrow('改名');
});

test('typing while a completed link is being verified keeps a paused local draft', async () => {
  const { book, links, api } = await openTabs();
  const late = deferred<NoteSnapshot>();
  api.readNote.mockImplementation(async (_v, id) => (id === 'links' ? late.promise : renamed));
  const reading = book.syncRename(receipt);
  await vi.advanceTimersByTimeAsync(0);
  links.edit('晚到的编辑');
  late.resolve(revised);
  await expect(reading).rejects.toThrow('核对');
  await vi.advanceTimersByTimeAsync(3000);
  expect(links.value).toBe('晚到的编辑');
  expect(links.problem).toContain('核对');
  expect(api.putDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ baseVersion: 's1', content: '晚到的编辑', paused: true }),
  );
  expect(api.saveNote).not.toHaveBeenCalled();
});

test.each(['version', 'path', 'identity', 'read'])(
  'a competing %s change cannot be silently accepted as the confirmed rename',
  async (reason) => {
    const { book, current, api } = await openTabs();
    const info = { ...renamed.info };
    if (reason === 'version') info.version = 'unexpected';
    if (reason === 'path') info.path = '想法/其他.md';
    if (reason === 'identity') info.id = 'other';
    if (reason === 'read') api.readNote.mockRejectedValueOnce({ code: 'notFound' });
    else api.readNote.mockResolvedValueOnce({ info, content: '来自其他版本' });
    await expect(book.syncRename(receipt)).rejects.toThrow('核对');
    expect(current.problem).toBeTruthy();
    expect(current.value).toBe(target.content);
    expect(current.info).toEqual(target.info);
    await book.syncRename(receipt);
    expect(current.info).toEqual(renamed.info);
    expect(current.problem).toBe('');
    expect(api.saveNote).not.toHaveBeenCalled();
  },
);

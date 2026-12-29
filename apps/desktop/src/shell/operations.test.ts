import { afterEach, expect, test, vi } from 'vitest';
import type { AssistantApi, AssistantRequest } from '../assistant';
import type { DesktopApi, ItemResult } from '../bridge';
import { Notebook } from '../workbench/notebook';
import { deferred, setup, snapshot } from '../workbench/__tests__/fixtures';
import { inspectItem } from './Recovery';
import { Operations, closeSafely } from './operations';

afterEach(() => vi.useRealTimers());
const ready = async () => true;
function fixture() {
  return {
    editor: { hasUnsaved: () => true, prepareToClose: vi.fn(ready), cancelClose: vi.fn() },
    destroy: vi.fn(async () => {}),
    idle: () => false,
  };
}

test('waits for both application stores and freezes notes before destroying the window', async () => {
  const { editor, destroy, idle } = fixture();
  let release!: (ok: boolean) => void;
  const slow = new Promise<boolean>((done) => {
    release = done;
  });
  const schedule = vi.fn(ready);
  const checking = closeSafely(editor, [() => slow, schedule], idle, destroy);
  await Promise.resolve();
  expect(editor.prepareToClose).toHaveBeenCalledOnce();
  expect(schedule).toHaveBeenCalledOnce();
  expect(destroy).not.toHaveBeenCalled();
  release(true);
  expect(await checking).toBeNull();
  expect(destroy).toHaveBeenCalledOnce();
  expect(editor.cancelClose).not.toHaveBeenCalled();
});

test('keeps editing possible after a draft, conversation, schedule or native close failure', async () => {
  const { editor, destroy, idle } = fixture();
  editor.prepareToClose.mockResolvedValueOnce(false);
  expect(await closeSafely(editor, [ready], idle, destroy)).toBe('notes');
  expect(await closeSafely(editor, [async () => false, ready], idle, destroy)).toBe('state');
  expect(
    await closeSafely(
      editor,
      [
        ready,
        async () => {
          throw Error();
        },
      ],
      idle,
      destroy,
    ),
  ).toBe('state');
  expect(destroy).not.toHaveBeenCalled();
  destroy.mockRejectedValueOnce(new Error());
  expect(await closeSafely(editor, [ready], idle, destroy)).toBe('window');
  expect(editor.cancelClose).toHaveBeenCalledTimes(4);
});

test('does not wait forever or exit after a timed out check settles', async () => {
  vi.useFakeTimers();
  const { editor, destroy, idle } = fixture();
  let release!: (ok: boolean) => void;
  const slow = new Promise<boolean>((done) => {
    release = done;
  });
  editor.prepareToClose.mockReturnValueOnce(slow);
  const result = closeSafely(editor, [ready], idle, destroy);
  await vi.advanceTimersByTimeAsync(10001);
  expect(await result).toBe('timeout');
  release(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(editor.cancelClose).toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});

test('a native organizer write blocks close, even if no editor was mounted', async () => {
  const { destroy } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const ops = new Operations(
    {
      confirm: async () => {
        await gate;
        throw new Error();
      },
    } as unknown as DesktopApi,
    {} as AssistantApi,
  );
  const writing = ops.api
    .confirm({ operationId: '1', previewId: '2', version: '3', selected: ['4'] })
    .catch(() => {});
  expect(await closeSafely(null, [ready], ops.busy, destroy)).toBe('pending');
  expect(destroy).not.toHaveBeenCalled();
  release();
  await writing;
  expect(ops.busy()).toBe(false);
});

test('synchronizes hidden tabs before native batch confirmation and releases them on failure', async () => {
  const { api, updated } = setup();
  const stalled = deferred<void>();
  const confirm = vi.fn(async () => {
    await stalled.promise;
    throw { code: 'draftConflict' };
  });
  const ops = new Operations({ ...api, confirm } as unknown as DesktopApi, {} as AssistantApi);
  const book = new Notebook(ops.api, updated);
  ops.workbench.current = book;
  const a = (await book.open(snapshot().info))!;
  const b = (await book.open(snapshot('原文', 'v1', 'b').info))!;
  const request = { operationId: 'write', previewId: 'p', version: 'v1', selected: ['a', 'b'] };
  api.putDraft.mockRejectedValue({ code: 'noSpace' });
  a.edit('左栏');
  b.edit('右栏');
  await expect(ops.api.confirm(request)).rejects.toMatchObject({ code: 'draftConflict' });
  expect(confirm).not.toHaveBeenCalled();
  expect(book.locked).toBe(false);
  api.putDraft.mockResolvedValue(undefined);
  const writing = ops.api.confirm(request);
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(book.locked).toBe(true);
  expect(api.putDraft).toHaveBeenCalledWith(expect.objectContaining({ content: '左栏' }));
  expect(api.putDraft).toHaveBeenCalledWith(expect.objectContaining({ content: '右栏' }));
  await expect(ops.api.confirm(request)).rejects.toMatchObject({ code: 'busy' });
  expect(confirm).toHaveBeenCalledOnce();
  stalled.resolve();
  await expect(writing).rejects.toMatchObject({ code: 'draftConflict' });
  expect(book.locked).toBe(false);
  expect(ops.busy()).toBe(false);
  expect(book.hasUnsaved('a', 'note')).toBe(true);
  expect(book.hasUnsaved('b', 'note')).toBe(true);
  a.retire();
  b.retire();
});

test('checks the precise notebook identity again when sending from an already open note panel', async () => {
  const { api, updated } = setup();
  const send = vi.fn().mockResolvedValue({});
  const ops = new Operations(api as unknown as DesktopApi, { send } as unknown as AssistantApi);
  const book = new Notebook(ops.api, updated);
  ops.workbench.current = book;
  const a = (await book.open(snapshot().info))!;
  const b = (await book.open(snapshot('原文', 'v1', 'b').info))!;
  const request = { scope: { vaultId: 'a', docId: 'note' }, purpose: 'answer' } as AssistantRequest;
  b.edit('其他库');
  await ops.assistant.send(request);
  a.composition(true);
  await expect(ops.assistant.send(request)).rejects.toMatchObject({ code: 'draftConflict' });
  a.composition(false);
  a.edit('未保存');
  await expect(ops.assistant.send({ ...request, purpose: 'organize' })).rejects.toMatchObject({
    code: 'draftConflict',
  });
  await book.close(a, 'keep');
  await expect(ops.assistant.send(request)).rejects.toMatchObject({ code: 'draftConflict' });
  expect(send).toHaveBeenCalledOnce();
  b.retire();
});

test('reopening a conversation during service deletion waits for the new revision even on credential cleanup failure', async () => {
  const removed = deferred<void>();
  const send = vi.fn();
  const settings = vi.fn(async () => ({
    revision: 'after',
    services: [],
    bindings: [],
    defaultServiceId: null,
  }));
  const ops = new Operations(
    {} as DesktopApi,
    {
      settings,
      send,
      removeService: () => removed.promise,
    } as unknown as AssistantApi,
  );
  const deleting = ops.assistant.removeService('service', 'recipient');
  const reading = ops.assistant.settings();
  await expect(ops.assistant.send({ scope: {} } as AssistantRequest)).rejects.toMatchObject({
    code: 'recipientChanged',
  });
  await expect(ops.assistant.removeService('service', 'recipient')).rejects.toMatchObject({
    code: 'recipientChanged',
  });
  expect(settings).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  removed.reject({ code: 'credentialStore' });
  await expect(deleting).rejects.toMatchObject({ code: 'credentialStore' });
  expect(await reading).toMatchObject({ services: [], revision: 'after' });
  expect(ops.hasBackground()).toBe(false);
});

test('reads only the selected recovery target and keeps the copy when the live file is gone', async () => {
  const item: ItemResult = {
    id: 'item',
    noteId: 'one',
    vaultId: 'a',
    path: '归档.md',
    beforeVersion: 'old',
    targetVersion: 'new',
    sourceVersion: null,
    status: 'review',
    error: null,
  };
  const recoveryCopy = vi.fn().mockResolvedValue('保留的内容');
  const confirm = vi.fn();
  const planned = { change: { ...item, content: '拟稿' }, before: '写入前' };
  const api = {
    readNote: vi.fn().mockRejectedValue({ code: 'notFound' }),
    recoveryCopy,
    confirm,
    recoveryItems: vi.fn().mockResolvedValue([{ change: { id: 'other' } }, planned]),
  } as unknown as DesktopApi;
  const result = await inspectItem(api, 'batch', item);
  expect(result).toEqual({ disk: null, planned, copy: '保留的内容', missing: false });
  expect(recoveryCopy).toHaveBeenCalledWith('batch', 'item');
  expect(confirm).not.toHaveBeenCalled();
});

test('maintenance covers the gap between confirmation and refresh without nesting the editor lock', async () => {
  const { editor, destroy } = fixture();
  const operations = new Operations({} as DesktopApi, {} as AssistantApi);
  operations.workbench.current = editor;
  const scan = deferred<void>();
  const task = operations.runTool(async () => {
    await operations.withSavedDrafts(async () => {});
    await scan.promise;
  });
  await vi.waitFor(() => expect(editor.cancelClose).toHaveBeenCalledOnce());
  expect(operations.hasBackground()).toBe(true);
  expect(operations.maintaining()).toBe(true);
  expect(await closeSafely(null, [], operations.busy, destroy)).toBe('pending');
  expect(destroy).not.toHaveBeenCalled();
  scan.reject(new Error('refresh'));
  await expect(task).rejects.toThrow('refresh');
  expect(operations.hasBackground()).toBe(false);
  expect(operations.busy()).toBe(false);
});

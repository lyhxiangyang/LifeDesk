import { afterEach, expect, test, vi } from 'vitest';
import type { AssistantApi } from '../assistant';
import type { DesktopApi, ItemResult } from '../bridge';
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

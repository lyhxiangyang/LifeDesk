import { beforeEach, expect, test, vi } from 'vitest';
import type { BatchResult, NoteInfo } from '../bridge';
import { operations, type RenamePreview } from '../operations';
import { checkRename, applyRename, renameBatch } from './rename';
import { renameFile } from './common';

vi.mock('../operations', () => ({
  operations: { previewRename: vi.fn(), previewRenameRecovery: vi.fn(), confirmRename: vi.fn() },
}));

const note: NoteInfo = {
  id: 'entry',
  vaultId: 'library',
  path: '日记/Seed.md',
  version: 'note-v1',
  readOnly: false,
};
const preview: RenamePreview = {
  id: 'rename-abc',
  version: 'plan-v1',
  vaultId: note.vaultId,
  noteId: note.id,
  oldPath: note.path,
  newPath: '日记/seed.md',
  blockers: [],
  items: [note.id, 'spring', 'summer', 'autumn', 'winter'].map((noteId, i) => ({
    noteId,
    path: i ? noteId + '.md' : note.path,
    changes: i ? 1 : 0,
    draft: false,
    before: i ? '[别名](Seed.md)' : '',
    after: i ? '[别名](seed.md)' : '',
  })),
};
const result: BatchResult = {
  id: 'interrupted',
  previewId: preview.id,
  version: preview.version,
  operationId: 'op',
  status: 'partial',
  items: [],
};
const api = vi.mocked(operations);

function createHost() {
  const saves = vi.fn();
  return {
    saves,
    async withSavedDrafts<T>(fn: () => Promise<T>) {
      saves();
      return fn();
    },
    api: {
      discardPreview: vi.fn(async (_id: string) => {}),
      batches: vi.fn(async (): Promise<BatchResult[]> => []),
    },
    hasUnsaved: vi.fn((_vault?: string, _id?: string) => false),
  };
}
const signal = new AbortController().signal;

beforeEach(() => vi.resetAllMocks());

test('case-only rename reviews five notes and confirms the entire preview once', async () => {
  const host = createHost();
  api.previewRename.mockResolvedValue(preview);
  api.confirmRename.mockResolvedValue({ ...result, status: 'completed' });
  host.hasUnsaved.mockImplementation((v, n) => v !== 'library' || n === 'unrelated');
  const checked = await checkRename(host, note, renameFile('seed'));
  expect(api.previewRename).toHaveBeenCalledWith('library', 'entry', 'seed.md');
  expect(checked.dirty.size).toBe(0);
  expect(checked.preview.items).toHaveLength(5);
  expect(api.confirmRename).not.toHaveBeenCalled();
  expect(host.hasUnsaved.mock.calls.map(([, id]) => id)).toEqual(
    preview.items.map((item) => item.noteId),
  );
  await applyRename(host, checked.preview, signal);
  expect(api.confirmRename).toHaveBeenCalledExactlyOnceWith(
    preview.id,
    preview.version,
    expect.any(String),
  );
  expect(host.saves).toHaveBeenCalledTimes(2);
});

test('new draft in a referencing tab after review invalidates confirmation', async () => {
  const host = createHost();
  api.previewRename.mockResolvedValue(preview);
  const checked = await checkRename(host, note, 'seed.md');
  host.hasUnsaved.mockImplementation((vault, id) => vault === note.vaultId && id === 'winter');
  await expect(applyRename(host, checked.preview, signal)).rejects.toThrow('未保存');
  expect(api.confirmRename).not.toHaveBeenCalled();
  expect(host.api.discardPreview).toHaveBeenCalledWith(preview.id);
});

test('native drafts still show their impact and prevent a write', async () => {
  const host = createHost();
  api.previewRename.mockResolvedValue({
    ...preview,
    items: preview.items.map((item, i) => ({ ...item, draft: i === 2 })),
  });
  const checked = await checkRename(host, note, 'seed.md');
  expect(checked.dirty).toEqual(new Set(['summer']));
  expect(checked.preview.items[2].after).toContain('[别名]');
  await expect(applyRename(host, checked.preview, signal)).rejects.toThrow();
  expect(api.confirmRename).not.toHaveBeenCalled();
});

test('an external change, cancelled dialog or failed editor flush never reaches confirm', async () => {
  const host = createHost();
  const blockers = [{ path: note.path, error: { code: 'conflict', message: '原文有变化' } }];
  await expect(applyRename(host, { ...preview, blockers }, signal)).rejects.toThrow();
  await expect(applyRename(host, preview, AbortSignal.abort())).rejects.toThrow();
  host.withSavedDrafts = async () => {
    throw new Error('请先核对草稿');
  };
  await expect(applyRename(host, preview, signal)).rejects.toThrow('草稿');
  expect(api.confirmRename).not.toHaveBeenCalled();
  expect(host.api.discardPreview).toHaveBeenCalledTimes(3);
});

test('recovery checks the rename journal by batch identity and waits for separate confirmation', async () => {
  const host = createHost();
  const other = { ...result, previewId: 'ordinary', id: 'other' };
  expect(renameBatch([other], other.id)).toBeUndefined();
  expect(renameBatch([other, result], result.id)).toBe(result);
  api.previewRenameRecovery.mockResolvedValue(preview);
  await checkRename(host, undefined, '', result.id);
  expect(api.previewRenameRecovery).toHaveBeenCalledExactlyOnceWith(result.id);
  expect(api.previewRename).not.toHaveBeenCalled();
  expect(api.confirmRename).not.toHaveBeenCalled();
  expect(host.saves).toHaveBeenCalledOnce();
});

test('a lost reply is reconciled against the matching operation, without a second write', async () => {
  const host = createHost();
  api.confirmRename.mockImplementation(async (_id, _version, operationId) => {
    host.api.batches.mockResolvedValue([result, { ...result, id: 'saved', operationId }]);
    throw { code: 'unavailable', message: '连接中断' };
  });
  await expect(applyRename(host, preview, signal)).resolves.toMatchObject({
    id: 'saved',
    status: 'partial',
  });
  expect(api.confirmRename).toHaveBeenCalledTimes(1);
  expect(host.api.discardPreview).not.toHaveBeenCalled();
});

test('different vault and unrelated previous batches cannot stand in for the target', async () => {
  const host = createHost();
  api.previewRename.mockResolvedValue({ ...preview, vaultId: 'another' });
  await expect(checkRename(host, note, 'seed.md')).rejects.toThrow('身份');
  expect(host.api.discardPreview).toHaveBeenCalledWith(preview.id);
  host.api.batches.mockResolvedValue([result]);
  api.confirmRename.mockRejectedValue({ code: 'unavailable', message: '连接中断' });
  await expect(applyRename(host, preview, signal)).rejects.toMatchObject({ code: 'unavailable' });
});

import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, test, vi } from 'vitest';
import { operations, type CleanupPreview, type CleanupResult } from '../operations';
import { applyCleanup, checkImages, restoreImage } from './cleanup';
import { ImageChoices, CleanupResults } from './CleanupTool';

vi.mock('../operations', () => ({
  operations: {
    previewImageCleanup: vi.fn(),
    confirmImageCleanup: vi.fn(),
    cleanupHistory: vi.fn(),
    restoreInterruptedImage: vi.fn(),
  },
}));

const imported = { origin: 'import', path: '图集/花.png', bytes: 490 } as const;
const pasted = { origin: 'paste', path: 'attachments/花.png', bytes: 2048 } as const;
const blocker = { path: '索引.md', error: { code: 'busy', message: '文件正在使用中' } };
const preview: CleanupPreview = {
  id: 'one',
  vaultId: 'a',
  version: 'token-one',
  candidates: [pasted, imported],
  blockers: [],
  retained: [],
};
const renewed = { ...preview, id: 'two', version: 'token-two' };
const review: CleanupResult = {
  id: 'past',
  vaultId: 'a',
  operationId: 'op',
  items: [
    {
      path: pasted.path,
      status: 'review',
      error: { code: 'interruptedCleanup', message: '中断，需核对原图' },
      recycleName: 'held.png',
    },
  ],
};
const signal = new AbortController().signal;
const api = vi.mocked(operations);
function createHost() {
  const saves = vi.fn();
  return {
    saves,
    async withSavedDrafts<T>(fn: () => Promise<T>) {
      saves();
      return fn();
    },
    hasUnsaved: vi.fn((_id?: string) => false),
    api: { discardPreview: vi.fn(async (_id: string) => {}) },
  };
}
const selected = new Set([imported.path]);

beforeEach(() => vi.resetAllMocks());

test('selection starts empty for every candidate and shows the origin and folder', () => {
  const markup = renderToStaticMarkup(
    <ImageChoices
      images={preview.candidates}
      disabled={false}
      selected={new Set()}
      change={() => {}}
    />,
  );
  expect(markup.match(/type="checkbox"/g)).toHaveLength(2);
  expect(markup).not.toContain('checked=');
  expect(markup).toContain('图集');
  expect(markup).toContain('粘贴');
  expect(markup).toContain('导入');
});

test('only approved paths are submitted with the original token after a fresh scan', async () => {
  const host = createHost();
  api.previewImageCleanup.mockResolvedValueOnce(preview).mockResolvedValueOnce(renewed);
  const checked = await checkImages(host, 'a');
  expect(checked.preview).toBe(preview);
  expect(api.confirmImageCleanup).not.toHaveBeenCalled();
  await applyCleanup(host, checked.preview, selected, signal);
  expect(host.saves).toHaveBeenCalledTimes(2);
  expect(host.hasUnsaved.mock.calls.every((args) => args[0] === 'a')).toBe(true);
  expect(api.previewImageCleanup).toHaveBeenCalledTimes(2);
  expect(host.api.discardPreview).toHaveBeenCalledExactlyOnceWith(renewed.id);
  expect(api.confirmImageCleanup).toHaveBeenCalledExactlyOnceWith({
    previewId: preview.id,
    version: preview.version,
    selected: [imported.path],
    operationId: expect.any(String),
  });
});

test.each([
  { label: 'no selection', paths: [] },
  { label: 'unknown path', paths: [pasted.path, 'other.png'] },
  { label: 'blocked inventory', paths: [imported.path], blocked: true },
])('$label cannot be recycled', async ({ paths, blocked }) => {
  await expect(
    applyCleanup(
      createHost(),
      blocked ? { ...preview, blockers: [blocker] } : preview,
      new Set(paths),
      signal,
    ),
  ).rejects.toThrow();
  expect(api.confirmImageCleanup).not.toHaveBeenCalled();
});

test.each([
  { label: 'new reference', fresh: { ...renewed, candidates: [pasted], retained: [blocker] } },
  { label: 'different file', fresh: { ...renewed, candidates: [{ ...imported, bytes: 78 }] } },
  {
    label: 'different provenance',
    fresh: { ...renewed, candidates: [{ ...imported, origin: pasted.origin }] },
  },
  { label: 'different library', fresh: { ...renewed, vaultId: 'b' } },
  { label: 'unreadable inventory', fresh: { ...renewed, blockers: [blocker] } },
])('a $label discovered at confirmation stops the whole selection', async ({ fresh }) => {
  const host = createHost();
  api.previewImageCleanup.mockResolvedValue(fresh);
  await expect(applyCleanup(host, preview, selected, signal)).rejects.toThrow('变化');
  expect(host.api.discardPreview.mock.calls).toEqual([['two'], ['one']]);
  expect(api.confirmImageCleanup).not.toHaveBeenCalled();
});

test('a newly edited draft or unmounted panel during the rescan prevents recycling', async () => {
  const host = createHost();
  const controller = new AbortController();
  api.previewImageCleanup
    .mockImplementationOnce(async () => {
      controller.abort();
      return renewed;
    })
    .mockImplementationOnce(async () => {
      host.hasUnsaved.mockReturnValue(true);
      return renewed;
    });
  await expect(applyCleanup(host, preview, selected, controller.signal)).rejects.toThrow();
  await expect(applyCleanup(host, preview, selected, signal)).rejects.toThrow();
  expect(api.confirmImageCleanup).not.toHaveBeenCalled();
});

test('a lost cleanup reply is reconciled without submitting the paths again', async () => {
  const host = createHost();
  api.previewImageCleanup.mockResolvedValueOnce(renewed);
  api.confirmImageCleanup.mockImplementationOnce(async (request) => {
    api.cleanupHistory.mockResolvedValueOnce([
      review,
      { ...review, id: 'new', operationId: request.operationId },
    ]);
    throw { code: 'unavailable', message: '连接中断' };
  });
  const result = await applyCleanup(host, preview, new Set([pasted.path]), signal);
  expect(result.id).toBe('new');
  expect(api.confirmImageCleanup).toHaveBeenCalledOnce();
  expect(api.restoreInterruptedImage).not.toHaveBeenCalled();
});

test('review is never auto-restored, and a changed history cannot be replayed', async () => {
  const host = createHost();
  api.cleanupHistory.mockResolvedValueOnce([review]).mockResolvedValueOnce([]);
  const markup = renderToStaticMarkup(<CleanupResults result={review} onReview={() => {}} />);
  expect(markup).toContain('核对中断项');
  expect(api.restoreInterruptedImage).not.toHaveBeenCalled();
  await restoreImage(host, review, pasted.path, signal);
  await expect(restoreImage(host, review, pasted.path, signal)).rejects.toThrow();
  expect(api.restoreInterruptedImage).toHaveBeenCalledExactlyOnceWith(review.id, pasted.path);
});

test('a late reference requires recovery through the system bin, never the staging area', async () => {
  const late: CleanupResult = {
    ...review,
    items: [
      { ...review.items[0], error: { code: 'lateReference', message: '回收时引用发生变化' } },
    ],
  };
  api.cleanupHistory.mockResolvedValue([late]);
  const markup = renderToStaticMarkup(<CleanupResults result={late} onReview={() => {}} />);
  expect(markup).toContain('系统回收站');
  expect(markup).toContain('held.png');
  expect(markup).not.toContain('核对中断项');
  await expect(restoreImage(createHost(), late, pasted.path, signal)).rejects.toThrow();
  expect(api.restoreInterruptedImage).not.toHaveBeenCalled();
});

test('unavailable recycle service leaves a retained item with a readable reason', () => {
  const retained: CleanupResult = {
    ...review,
    items: [
      {
        ...review.items[0],
        status: 'retained',
        recycleName: null,
        error: { code: 'unavailable', message: '无法使用系统回收站' },
      },
    ],
  };
  const markup = renderToStaticMarkup(<CleanupResults result={retained} onReview={() => {}} />);
  expect(markup).toContain('已保留');
  expect(markup).toContain('无法使用系统回收站');
  expect(markup).not.toContain('核对中断项');
});

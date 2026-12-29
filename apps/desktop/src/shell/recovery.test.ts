import { expect, test, vi } from 'vitest';
import type { BatchResult, DesktopApi, PreviewItem } from '../bridge';
import { inspectItem } from './Recovery';
import { pendingBatches } from './resources';

const target = {
  id: 'n',
  vaultId: 'a',
  noteId: 'n',
  path: '新名.md',
  status: 'completed',
  beforeVersion: 'one',
  targetVersion: 'one',
  sourceVersion: null,
  error: null,
} as const;
const batch: BatchResult = {
  id: 'old',
  previewId: 'rename-1',
  operationId: 'op',
  status: 'partial',
  version: 'v',
  items: [target, { ...target, id: 'link', noteId: 'link', path: '索引.md', status: 'review' }],
};
const plan: PreviewItem = {
  change: { ...target, baseVersion: 'one', content: '正文', dependsOn: [] },
  before: '正文',
};

test('only retained rename targets can be replanned, disputed copies stay available for review', async () => {
  const ordinary = { ...batch, id: 'other', previewId: 'ordinary' };
  const batches = async () => [
    batch,
    ordinary,
    { ...batch, id: 'released' },
    { ...batch, id: 'copy' },
    { ...batch, id: 'done', status: 'completed' as const },
  ];
  const recoveryItems = vi.fn<DesktopApi['recoveryItems']>(async (id) => {
    if (id === 'copy')
      return [{ ...plan, change: { ...plan.change, id: 'link', noteId: 'link', path: '索引.md' } }];
    return id === batch.id ? [plan] : [];
  });
  const rows = await pendingBatches({ batches, recoveryItems });
  expect(rows.map((r) => [r.batch.id, r.rename, r.canResume])).toEqual([
    ['old', true, true],
    ['other', false, false],
    ['copy', true, false],
  ]);
  expect(recoveryItems.mock.calls.flat()).toEqual(['old', 'released', 'copy']);
});

test('unreadable plans or a different vault never enable recovery confirmation', async () => {
  const api = {
    batches: async () => [batch],
    recoveryItems: vi
      .fn<DesktopApi['recoveryItems']>()
      .mockRejectedValueOnce(new Error('unreadable'))
      .mockResolvedValueOnce([{ ...plan, change: { ...plan.change, vaultId: 'b' } }]),
  };
  expect((await pendingBatches(api))[0]).toMatchObject({ unreadable: true, canResume: false });
  expect((await pendingBatches(api))[0]).toMatchObject({ unreadable: false, canResume: false });
});

test('a moved target retains its before-image while its links are still pending', async () => {
  const api = {
    recoveryItems: vi.fn(async () => [plan]),
    recoveryCopy: vi.fn(),
    readNote: vi.fn().mockResolvedValue({
      info: { id: 'n', vaultId: 'a', path: '旧名.md', version: 'one', readOnly: false },
      content: '正文',
    }),
  } as unknown as DesktopApi;
  const review = await inspectItem(api, 'old', target, true);
  expect(review.planned).toEqual(plan);
  expect(review.disk?.info.path).toEqual('旧名.md');
  expect(api.recoveryCopy).not.toHaveBeenCalled();
});

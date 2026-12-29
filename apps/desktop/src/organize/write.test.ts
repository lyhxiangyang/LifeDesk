import { expect, test } from 'vitest';
import { generate } from './generate';
import { forItem, ledger, memorySummary, pending, replaceConclusion } from './memory';
import { loadReview, plan } from './review';
import { writeSelected, changes } from './write';
import { item, memory, refund, setup, source, stock } from './testSupport';
import type { Target } from './types';

async function ready() {
  const mock = setup();
  const result = await generate(mock.ctx, { mode: 'initial' }, new AbortController().signal);
  if (!('memory' in result)) throw Error('missing preview');
  const review = await loadReview(mock.api, result.memory);
  const plans = review.files.map((f) => plan(f, {}));
  return { ...mock, plans, ids: plans.map((f) => f.id), book: result.memory };
}
const destination: Target = {
  vaultId: 'shop',
  noteId: 'alpha',
  path: '单据/退款须知.md',
  section: '退款条件',
  revision: 'v1',
};
test('previewing or leaving never writes, only selected Markdown changes and retains original bytes', async () => {
  const { api, plans, book, ids, confirm, preview, a, b, store } = await ready();
  expect(plans).toHaveLength(2);
  expect(plans[0].content).toBe(source.replace('## 附注', refund + '\r\n\r\n## 附注'));
  expect(plans[1].content).toContain(stock);
  expect(confirmationIds()).toEqual([]);
  await expect(writeSelected(api, book, plans, [])).rejects.toThrow();
  expect(preview).not.toHaveBeenCalled();
  expect(await memorySummary(api, 'thread')).toEqual({ exists: true, pending: 2 });
  const untouched = structuredClone(b);
  const result = await writeSelected(api, book, plans, [ids[0]]);
  expect(result.rows[0].status).toBe('completed');
  expect(confirmationIds()).toEqual([[ids[0]]]);
  expect(preview.mock.calls[0][0]).toHaveLength(1);
  expect(a.content).toBe(plans[0].content);
  expect(b).toEqual(untouched);
  expect(await memorySummary(api, 'thread')).toEqual({ exists: true, pending: 1 });
  const reopened = await loadReview(api, structuredClone(store.get('thread')!));
  expect(reopened.files.map((f) => f.target.noteId)).toEqual(['beta']);
  await expect(writeSelected(api, book, plans, [ids[0]])).rejects.toThrow();
  expect(confirm).toHaveBeenCalledOnce();
  function confirmationIds() {
    return confirm.mock.calls.map(([req]) => req.selected);
  }
});
test('counts actionable conclusions, regardless of how many target notes are pending', async () => {
  const { api, store } = setup();
  const targets = [
    { vaultId: 'shop', noteId: null, path: '方案甲.md' },
    { vaultId: 'shop', noteId: null, path: '方案乙.md' },
  ];
  const initial = memory([
    { ...item(), targets, manualTargets: true },
    { ...item(stock, 'stock'), targets, manualTargets: true },
    { ...item('未采纳建议。', 'suggestion'), kind: 'suggestion', enabled: false },
    { ...item('已停用结论。', 'hidden'), enabled: false },
  ]);
  store.set('thread', initial);
  expect((await memorySummary(api, 'thread')).pending).toBe(2);
  const files = (await loadReview(api, initial)).files.map((f) => plan(f, {}));
  expect(files).toHaveLength(2);
  const result = await writeSelected(api, initial, files, [files[0].id]);
  expect((await memorySummary(api, 'thread')).pending).toBe(2);
  const remaining = (await loadReview(api, result.memory)).files.map((f) => plan(f, {}));
  expect(remaining).toHaveLength(1);
  expect(remaining[0].edits).toHaveLength(2);
  await writeSelected(api, result.memory, remaining, [remaining[0].id]);
  expect((await memorySummary(api, 'thread')).pending).toBe(0);
  store.set('thread', { ...initial, enabled: false });
  expect((await memorySummary(api, 'thread')).pending).toBe(0);
});
test('one conclusion can stay pending on a second target across an update', async () => {
  const { api, store } = setup();
  const old = {
    ...item(),
    targets: [
      destination,
      {
        vaultId: 'warehouse',
        noteId: 'beta',
        path: '库存流水.md',
        section: '回补校验',
        revision: 'v1',
      },
    ],
  };
  const initial = memory([old]);
  store.set('thread', initial);
  const plans = (await loadReview(api, initial)).files.map((f) => plan(f, {}));
  const written = await writeSelected(api, initial, plans, [plans[0].id]);
  expect(pending(old, written.rows)).toBe(1);
  const newer = replaceConclusion(old, item('退款需两次签收。', 'new'), written.rows);
  expect(pending(newer, written.rows)).toBe(2);
  expect(forItem(written.rows, newer)).toEqual([]);
  expect(forItem(written.rows, old)).toHaveLength(1);
});
test('groups same-file conclusions; successful creation is resolved to its actual identity', async () => {
  const { api, store, docs } = setup();
  const target = { vaultId: 'shop', noteId: null, path: '交接.md' };
  const original = memory([item(), item(stock, 'two')].map((i) => ({ ...i, targets: [target] })));
  store.set('thread', original);
  const plans = (await loadReview(api, original)).files.map((f) => plan(f, {}));
  expect(plans).toHaveLength(1);
  expect(plans[0].content).toBe(refund + '\n\n' + stock);
  const result = await writeSelected(api, original, plans, [plans[0].id]);
  expect(docs).toHaveLength(3);
  expect(await memorySummary(api, 'thread')).toEqual({ exists: true, pending: 0 });
  const newer = replaceConclusion(original.items[0], item('更正退款流程。'), result.rows);
  expect(newer.targets[0].noteId).toBe(docs[2].info.id);
  expect(result.rows[0].entry.owners).toHaveLength(2);
});
test.each(['pending', 'review'] as const)(
  'stops after partial write and restores only the %s document for recheck',
  async (status) => {
    const { api, book, plans, ids, b, failures, store, recovery, confirm, a } = await ready();
    const originalB = b.content;
    failures.set(b.info.path, { status, code: 'busy' });
    const result = await writeSelected(api, book, plans, ids);
    expect(result.rows.map((r) => r.status)).toEqual(['completed', status]);
    expect(b.content).toBe(originalB);
    const originalA = a.content;
    const reopened = await loadReview(api, structuredClone(store.get('thread')!));
    expect(recovery).toHaveBeenCalledOnce();
    expect(reopened.files).toHaveLength(1);
    const remaining = reopened.files[0];
    expect(remaining.recovery).toMatchObject({
      before: originalB,
      change: { content: plans[1].content },
    });
    expect(remaining.issue).toBe(status === 'pending' ? 'busy' : 'review');
    expect(plan(remaining, {}).content).toBeUndefined();
    expect(confirm).toHaveBeenCalledOnce();
    failures.clear();
    const rest = await loadReview(api, reopened.memory, undefined, true);
    const next = plan(rest.files[0], {});
    await writeSelected(api, reopened.memory, [next], [next.id]);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(a.content).toBe(originalA);
    expect(b.content).toBe(plans[1].content);
    expect(await memorySummary(api, 'thread')).toEqual({ exists: true, pending: 0 });
  },
);
test('lost completion reply uses only the native batch and never reissues confirm', async () => {
  const { api, book, plans, ids, confirm } = await ready();
  const persist = confirm.getMockImplementation()!;
  confirm.mockImplementationOnce(async (req) => {
    await persist(req);
    throw { code: 'io' };
  });
  const result = await writeSelected(api, book, plans, ids);
  expect(result.rows.every((r) => r.status === 'completed')).toBe(true);
  expect(confirm).toHaveBeenCalledOnce();
  expect((await loadReview(api, result.memory)).files).toHaveLength(0);
});
test('missing receipt cannot be inferred from equal disk content; mismatched receipts remain under review', async () => {
  const { api, book, plans, ids, confirm, a, batches } = await ready();
  const persist = confirm.getMockImplementation()!;
  confirm.mockImplementationOnce(async (req) => {
    const result = await persist(req);
    result.items[0].sourceVersion = 'foreign';
    batches[0].items[0].sourceVersion = 'foreign';
    return result;
  });
  const result = await writeSelected(api, book, plans, [ids[0]]);
  expect(result.rows[0].status).toBe('review');
  expect(a.content).toBe(plans[0].content);
  batches.length = 0;
  expect((await ledger(api, result.memory))[0].status).toBe('review');
  const reopened = await loadReview(api, result.memory, undefined, true);
  expect(plan(reopened.files[0], {}).content).toBeUndefined();
  expect(confirm).toHaveBeenCalledOnce();
});
test('a second click cannot consume the same source revision while the first is committing', async () => {
  const { api, book, plans, ids, confirm } = await ready();
  const results = await Promise.allSettled([
    writeSelected(api, book, plans, ids),
    writeSelected(api, book, plans, ids),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(confirm).toHaveBeenCalledOnce();
});
test.each(['conflict', 'draftConflict', 'readOnly'])(
  'preflight %s on any selected target stops the whole batch',
  async (code) => {
    const { api, book, plans, ids, confirm, preview, b, drafts, a } = await ready();
    if (code === 'conflict') {
      b.info.version = 'external';
      b.content = '手动修改';
    }
    if (code === 'readOnly') b.info.readOnly = true;
    if (code === 'draftConflict')
      drafts.push({
        tabId: 'editor',
        vaultId: 'warehouse',
        noteId: 'beta',
        baseVersion: 'v1',
        content: '草稿',
        paused: false,
      });
    await expect(writeSelected(api, book, plans, ids)).rejects.toThrow(code);
    expect(confirm).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(a.content).toBe(source);
    await writeSelected(api, book, plans, [ids[0]]);
    expect(confirm).toHaveBeenCalledOnce();
  },
);
test.each(['noSpace', 'busy', 'readOnly', 'draftConflict', 'conflict'])(
  'preserves selected notes and individual %s feedback for blocked batches',
  async (code) => {
    const { api, book, plans, ids, failures, a, b } = await ready();
    failures.set(a.info.path, { status: 'pending', code });
    failures.set(b.info.path, { status: 'pending', code });
    const result = await writeSelected(api, book, plans, ids);
    expect(result.rows.every((row) => row.result?.error?.code === code)).toBe(true);
    expect(a.content).toBe(source);
    expect((await loadReview(api, result.memory)).files[0].issue).toBe(code);
  },
);
test('rejects a native preview with a different body and discards it', async () => {
  const { api, book, plans, ids, confirm, preview, discard } = await ready();
  const normal = preview.getMockImplementation()!;
  preview.mockImplementationOnce(async (changes) => {
    const p = await normal(changes);
    p.items[0].change.content = 'unrelated';
    return p;
  });
  await expect(writeSelected(api, book, plans, ids)).rejects.toThrow('conflict');
  expect(discard).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
});
test('no writes when the operation journal cannot be persisted or its source has been deleted', async () => {
  const { api, book, plans, ids, confirm, put, store } = await ready();
  put.mockRejectedValueOnce({ code: 'noSpace' });
  await expect(writeSelected(api, book, plans, ids)).rejects.toMatchObject({ code: 'noSpace' });
  store.delete('thread');
  await expect(writeSelected(api, book, plans, ids)).rejects.toThrow('memoryChanged');
  expect(confirm).not.toHaveBeenCalled();
});
test('derives local dependencies and never expands a selection or permits a cycle', async () => {
  const { api } = setup();
  const initial = memory(
    ['甲', '乙'].map((name, index) => ({
      ...item(name, String(index)),
      targets: [{ vaultId: 'shop', path: name + '.md', noteId: null }],
    })),
  );
  const { files } = await loadReview(api, initial);
  const a = plan(files[0], { '0': { supplement: '参见 [[乙]]' } });
  const b = plan(files[1], {});
  const ids = [a.id, b.id];
  await expect(changes(initial, [a, b], [a.id])).rejects.toThrow('dependency');
  expect((await changes(initial, [a, b], ids))[0].dependsOn).toEqual([b.id]);
  const cycle = plan(files[1], { '1': { supplement: '[返回](甲.md)' } });
  await expect(changes(initial, [a, cycle], ids)).rejects.toThrow('dependency');
});
test('single-note mode rejects a forged target, even one in the same vault', async () => {
  const { api, book, a, plans, ids, confirm } = await ready();
  const single = { ...book, vaultId: 'shop', docId: 'alpha' };
  await expect(loadReview(api, single, a)).rejects.toThrow('permissionDenied');
  await expect(writeSelected(api, single, plans, [ids[1]], a)).rejects.toThrow('permissionDenied');
  await expect(writeSelected(api, single, plans, ids, a)).rejects.toThrow('permissionDenied');
  expect(confirm).not.toHaveBeenCalled();
});

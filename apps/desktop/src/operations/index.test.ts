import { beforeEach, expect, it, vi } from 'vitest';
import { operations, type ImportProgress } from './index';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    onmessage?: (event: ImportProgress) => void;
  },
}));

beforeEach(() => invoke.mockReset());

function pending() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  invoke.mockReturnValueOnce(
    new Promise((accept, refuse) => {
      resolve = accept;
      reject = refuse;
    }),
  );
  return { resolve, reject };
}

it('passes only a folder name to the native pickers and only the preview ID to execution', async () => {
  invoke
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: 'preview' })
    .mockResolvedValueOnce({ vault: null, warnings: ['已生成副本'] });
  expect(await operations.planImport('副本')).toBeNull();
  const progress = vi.fn();
  const choice = await operations.planImport('副本', { onProgress: progress });
  expect(invoke).toHaveBeenCalledTimes(2);
  const result = await operations.executeImport(choice!.id);
  expect(result.vault).toBeNull();
  expect(result.warnings).toEqual(['已生成副本']);
  for (const [name, args] of invoke.mock.calls) {
    expect(name).toBe('run_import');
    expect(Object.keys(args).sort()).toEqual(['channel', 'command', 'requestId']);
  }
  expect(invoke.mock.calls[1][1].command).toEqual({ action: 'planImport', folderName: '副本' });
  expect(invoke.mock.calls[2][1].command).toEqual({ action: 'executeImport', planId: 'preview' });
  expect(invoke.mock.calls[2][1].requestId).not.toBe(invoke.mock.calls[1][1].requestId);
});

it('aborts before picking and discards a preview that arrives after abort', async () => {
  const already = new AbortController();
  already.abort();
  await expect(operations.planImport('副本', { signal: already.signal })).rejects.toMatchObject({
    code: 'cancelled',
  });
  expect(invoke).not.toHaveBeenCalled();
  const job = pending();
  const controller = new AbortController();
  const result = operations.planImport('副本', { signal: controller.signal });
  const { requestId } = invoke.mock.calls[0][1];
  controller.abort();
  job.resolve({ id: 'late' });
  await expect(result).rejects.toMatchObject({ code: 'cancelled' });
  expect(invoke.mock.calls.slice(1)).toEqual([
    ['cancel_import', { requestId }],
    ['operations', { command: { action: 'discardImport', planId: 'late' } }],
  ]);
});

it('waits for the publication receipt and ignores progress after cancellation or completion', async () => {
  const progress = vi.fn();
  const controller = new AbortController();
  const job = pending();
  const result = operations.executeImport('p', { onProgress: progress, signal: controller.signal });
  const { requestId, channel } = invoke.mock.calls[0][1];
  const event = { phase: 'verify', completed: 4, total: 4 };
  channel.onmessage(event);
  controller.abort();
  channel.onmessage(event);
  expect(invoke.mock.calls[1]).toEqual(['cancel_import', { requestId }]);
  const receipt = { vault: { id: 'v' }, warnings: [] };
  job.resolve(receipt);
  await expect(result).resolves.toBe(receipt);
  channel.onmessage(event);
  expect(progress).toHaveBeenCalledTimes(1);
  expect(progress).toHaveBeenCalledWith(event);
});

it('keeps the isolated directory name and relative diagnostic on cancellation without retrying', async () => {
  const job = pending();
  const controller = new AbortController();
  const result = operations.executeImport('p', { signal: controller.signal });
  controller.abort();
  const issue = {
    code: 'cancelled',
    message: '已取消导入',
    path: '资料/样例.md',
    partialDir: '.lifedesk-import-0123456789abcdef0123456789abcdef.partial',
  };
  job.reject({ ...issue, trace: 'hidden' });
  await expect(result).rejects.toEqual(issue);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('removes listeners after success, guards transport errors and never forwards absolute paths', async () => {
  const controller = new AbortController();
  invoke
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce('internal deserialization detail')
    .mockRejectedValueOnce({ code: 'io', message: 'database failure' })
    .mockRejectedValueOnce({
      code: 'io',
      message: '读写失败',
      path: 'C:/source',
      partialDir: '../../escape',
      payload: 'private',
    });
  await operations.planImport('副本', { signal: controller.signal });
  controller.abort();
  expect(invoke).toHaveBeenCalledTimes(1);
  await expect(operations.importReports()).rejects.toMatchObject({ code: 'unavailable' });
  await expect(operations.cleanupHistory('v')).rejects.toMatchObject({ code: 'unavailable' });
  await expect(operations.planImport('副本')).rejects.toEqual({ code: 'io', message: '读写失败' });
});

it('keeps maintenance, recovery, and report access scoped to their reviewed IDs', async () => {
  const selection = {
    previewId: 'preview',
    version: 'version',
    operationId: 'op',
    selected: ['assets/a.png'],
  };
  const extra = { ...selection, body: 'ignored', vaultId: 'other' };
  await operations.discardImport('plan');
  await operations.importReports();
  await operations.previewRename('v', 'n', '新名.md');
  await operations.previewRenameRecovery('batch');
  await operations.confirmRename('rename-p', 'version', 'op');
  await operations.previewImageCleanup('v');
  await operations.confirmImageCleanup(extra);
  await operations.cleanupHistory('v');
  await operations.restoreInterruptedImage('cleanup', 'assets/a.png');
  expect(invoke.mock.calls).toEqual(
    [
      { action: 'discardImport', planId: 'plan' },
      { action: 'importReports' },
      { action: 'previewRename', vaultId: 'v', noteId: 'n', newName: '新名.md' },
      { action: 'previewRenameRecovery', batchId: 'batch' },
      { action: 'confirmRename', previewId: 'rename-p', version: 'version', operationId: 'op' },
      { action: 'previewImageCleanup', vaultId: 'v' },
      { action: 'confirmImageCleanup', ...selection },
      { action: 'cleanupHistory', vaultId: 'v' },
      { action: 'restoreInterruptedImage', cleanupId: 'cleanup', path: 'assets/a.png' },
    ].map((command) => ['operations', { command }]),
  );
});

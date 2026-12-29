import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  ImportOptions,
  ImportPreview,
  ImportProgress,
  ImportResult,
  OperationError,
  OperationsApi,
} from './types';

export type * from './types';

function unavailable(): OperationError {
  return { code: 'unavailable', message: '无法连接本机应用，请检查操作记录后再继续。' };
}

// Native errors contain fixed Chinese messages, never a filesystem or SQL
// exception. Keep only fields meant for the operation review.
function displayError(raw: unknown): OperationError {
  if (!raw || typeof raw !== 'object') return unavailable();
  const { code, message, path, partialDir, batchId } = raw as Partial<OperationError>;
  if (
    typeof code !== 'string' ||
    !/^[a-zA-Z]+$/.test(code) ||
    typeof message !== 'string' ||
    !/\p{Script=Han}/u.test(message) ||
    /[\\/\r\n]/.test(message)
  )
    return unavailable();
  const issue: OperationError = { code, message };
  if (typeof batchId === 'string' && /^[a-f0-9]{32}$/.test(batchId)) issue.batchId = batchId;
  if (
    typeof path === 'string' &&
    !/[\\:\r\n]/.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
  )
    issue.path = path;
  if (
    typeof partialDir === 'string' &&
    /^\.lifedesk-import-[a-f0-9]{32}\.partial$/.test(partialDir)
  ) {
    issue.partialDir = partialDir;
  }
  return issue;
}

async function local<T>(name: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(name, args);
  } catch (issue) {
    throw displayError(issue);
  }
}

function request<T>(action: keyof OperationsApi, fields: Record<string, unknown> = {}) {
  return local<T>('operations', { command: { action, ...fields } });
}

function cancelled(): OperationError {
  return { code: 'cancelled', message: '已取消导入' };
}

type ImportCommand =
  { action: 'planImport'; folderName: string } | { action: 'executeImport'; planId: string };

async function runImport<T extends ImportPreview | ImportResult | null>(
  command: ImportCommand,
  { signal, onProgress }: ImportOptions = {},
): Promise<T> {
  if (signal?.aborted) throw cancelled();
  let requestId: string;
  let channel: Channel<ImportProgress>;
  try {
    requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
    channel = new Channel<ImportProgress>();
  } catch {
    throw unavailable();
  }
  channel.onmessage = (progress) => {
    if (!signal?.aborted) onProgress?.(progress);
  };
  const abort = () => {
    void local<void>('cancel_import', { requestId }).catch(() => {});
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    // Once the native copy is published, cancellation cannot undo it.
    // Wait for its receipt even if an abort arrives while it is in flight.
    const result = await local<T>('run_import', { requestId, command, channel });
    if (signal?.aborted && command.action === 'planImport') {
      if (result && 'id' in result) await operations.discardImport(result.id).catch(() => {});
      throw cancelled();
    }
    return result;
  } finally {
    signal?.removeEventListener('abort', abort);
    channel.onmessage = () => {};
  }
}

export const operations: OperationsApi = {
  planImport: (folderName, options) =>
    runImport<ImportPreview | null>({ action: 'planImport', folderName }, options),
  executeImport: (planId, options) =>
    runImport<ImportResult>({ action: 'executeImport', planId }, options),
  discardImport: (planId) => request('discardImport', { planId }),
  importReports: () => request('importReports'),
  previewRename: (vaultId, noteId, newName) =>
    request('previewRename', { vaultId, noteId, newName }),
  previewRenameRecovery: (batchId) => request('previewRenameRecovery', { batchId }),
  confirmRename: (previewId, version, operationId) =>
    request('confirmRename', { previewId, version, operationId }),
  previewImageCleanup: (vaultId) => request('previewImageCleanup', { vaultId }),
  confirmImageCleanup: ({ previewId, version, operationId, selected }) =>
    request('confirmImageCleanup', { previewId, version, operationId, selected }),
  cleanupHistory: (vaultId) => request('cleanupHistory', { vaultId }),
  restoreInterruptedImage: (cleanupId, path) =>
    request('restoreInterruptedImage', { cleanupId, path }),
};

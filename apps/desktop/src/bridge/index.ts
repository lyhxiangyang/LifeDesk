import { invoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';
import type { Area, DesktopApi, DesktopError, SearchHit, SearchOptions, StateEntry } from './types';

export type * from './types';

function isDesktopError(issue: unknown): issue is DesktopError {
  return (
    typeof issue === 'object' &&
    issue !== null &&
    'code' in issue &&
    typeof issue.code === 'string' &&
    'message' in issue &&
    typeof issue.message === 'string'
  );
}

async function local<T>(name: string, args: InvokeArgs = {}, options?: InvokeOptions): Promise<T> {
  try {
    return await invoke<T>(name, args, options);
  } catch (issue) {
    if (isDesktopError(issue)) throw issue;
    throw {
      code: 'unavailable',
      message: '无法连接本机应用，请重启后核对当前记录。',
    } satisfies DesktopError;
  }
}

function request<T>(action: keyof DesktopApi, fields: Record<string, unknown> = {}) {
  return local<T>('desktop', { command: { action, ...fields } });
}

function cancelled(): DesktopError {
  return { code: 'cancelled', message: '已取消检索' };
}

async function search(
  query: string,
  vaultIds: string[],
  options: SearchOptions = {},
): Promise<SearchHit[]> {
  const { signal, preferredVaultId, docId, limit, perDocument, charBudget } = options;
  if (signal?.aborted) throw cancelled();
  const requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const pending = local<SearchHit[]>('search_notes', {
    requestId,
    query: { query, vaultIds, preferredVaultId, docId, limit, perDocument, charBudget },
  });
  if (!signal) return pending;

  let abort: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => {
      reject(cancelled());
      void local<void>('cancel_search', { requestId }).catch(() => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    const hits = await Promise.race([pending, stopped]);
    if (signal.aborted) throw cancelled();
    return hits;
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

const images: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export const desktop: DesktopApi = {
  listVaults: () => request('listVaults'),
  pickVault: () => local('choose_vault', { name: null }),
  createVault: (name) => local('choose_vault', { name }),
  scan: (vaultId) => request('scan', { vaultId }),
  createDirectory: (vaultId, path) => request('createDirectory', { vaultId, path }),
  createNote: (vaultId, path, content) => request('createNote', { vaultId, path, content }),
  readNote: (vaultId, noteId) => request('readNote', { vaultId, noteId }),
  saveNote: (requestData) => request('saveNote', { request: requestData }),
  listDrafts: (vaultId) => request('listDrafts', { vaultId }),
  putDraft: (draft) => request('putDraft', { draft }),
  discardDraft: (vaultId, noteId, tabId) => request('discardDraft', { vaultId, noteId, tabId }),
  resumeDraft: (vaultId, noteId, tabId, diskVersion) =>
    request('resumeDraft', { vaultId, noteId, tabId, diskVersion }),
  async pasteImage(vaultId, noteId, file) {
    if (file.size > 32 * 1024 * 1024) {
      throw { code: 'tooLarge', message: '图片不能大于 32 MiB' } satisfies DesktopError;
    }
    if (!Object.values(images).includes(file.type)) {
      throw {
        code: 'invalidInput',
        message: '仅支持 PNG、JPEG、GIF 和 WebP 图片',
      } satisfies DesktopError;
    }
    const bytes = await file.arrayBuffer().catch(() => {
      throw { code: 'io', message: '无法读取图片，请重新选择。' } satisfies DesktopError;
    });
    return local<string>('paste_image', bytes, {
      headers: { 'x-vault-id': vaultId, 'x-note-id': noteId, 'x-image-type': file.type },
    });
  },
  async resolveImage(vaultId, noteId, relativePath) {
    const ext = relativePath.substring(relativePath.lastIndexOf('.') + 1).toLowerCase();
    if (!Object.hasOwn(images, ext)) return null;
    const bytes = await request<ArrayBuffer | null>('resolveImage', {
      vaultId,
      noteId,
      relativePath,
    });
    return bytes ? new Blob([bytes], { type: images[ext] }) : null;
  },
  search,
  backlinks: (vaultId, noteId) => request('backlinks', { vaultId, noteId }),
  resolveLink: (vaultId, noteId, href) => request('resolveLink', { vaultId, noteId, href }),
  indexStatus: () => request('indexStatus'),
  rebuildIndex: () => request('rebuildIndex'),
  backupState: () => local('backup_state'),
  preview: (changes) => request('preview', { changes }),
  confirm: (requestData) => request('confirm', { request: requestData }),
  discardPreview: (previewId) => request('discardPreview', { previewId }),
  batches: () => request('batches'),
  recoveryItems: (batchId) => request('recoveryItems', { batchId }),
  recoveryCopy: (batchId, itemId) => request('recoveryCopy', { batchId, itemId }),
  get: <T>(area: Area, key: string) => request<T | null>('get', { area, key }),
  put: (area, key, value) => request('put', { area, key, value }),
  remove: (area, key) => request('remove', { area, key }),
  list: <T>(area: Area) => request<StateEntry<T>[]>('list', { area }),
};

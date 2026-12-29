import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { desktop } from './index';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);

beforeEach(() => native.mockReset());

it('asks only the native picker for new roots and backup destinations', async () => {
  native.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(false);
  expect(await desktop.pickVault()).toBeNull();
  expect(await desktop.createVault('资料')).toBeNull();
  expect(await desktop.backupState()).toBe(false);
  expect(native.mock.calls.map(([name, args]) => [name, args])).toEqual([
    ['choose_vault', { name: null }],
    ['choose_vault', { name: '资料' }],
    ['backup_state', {}],
  ]);
});

it('keeps recovery commands scoped to the draft, preview or batch item', async () => {
  native
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce('对照');
  await desktop.resumeDraft('v1', 'note', 'tab', 'disk');
  await desktop.discardPreview('preview');
  expect(await desktop.recoveryItems('batch')).toEqual([]);
  expect(await desktop.recoveryCopy('batch', 'item')).toBe('对照');
  expect(native.mock.calls.map(([name, args]) => [name, args])).toEqual([
    [
      'desktop',
      {
        command: {
          action: 'resumeDraft',
          vaultId: 'v1',
          noteId: 'note',
          tabId: 'tab',
          diskVersion: 'disk',
        },
      },
    ],
    ['desktop', { command: { action: 'discardPreview', previewId: 'preview' } }],
    ['desktop', { command: { action: 'recoveryItems', batchId: 'batch' } }],
    ['desktop', { command: { action: 'recoveryCopy', batchId: 'batch', itemId: 'item' } }],
  ]);
});

it('sends an explicit scope, cancels only this request and ignores a late response', async () => {
  const before = new AbortController();
  before.abort();
  await expect(desktop.search('纸', [], { signal: before.signal })).rejects.toMatchObject({
    code: 'cancelled',
  });
  expect(native).not.toHaveBeenCalled();
  const controller = new AbortController();
  let finish!: (value: unknown) => void;
  const delayed = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  native.mockReturnValueOnce(delayed).mockResolvedValueOnce(null);
  const first = desktop.search('纸', ['a'], { docId: 'one', signal: controller.signal });
  const [name, args] = native.mock.calls[0];
  expect(name).toBe('search_notes');
  expect(args).toMatchObject({ query: { query: '纸', vaultIds: ['a'], docId: 'one' } });
  const { requestId, query } = args as Record<string, unknown>;
  expect(query).not.toHaveProperty('signal');
  controller.abort();
  await expect(first).rejects.toMatchObject({ code: 'cancelled' });
  expect(native.mock.calls[1].slice(0, 2)).toEqual(['cancel_search', { requestId }]);
  finish([{ docId: 'late' }]);
  native.mockResolvedValueOnce([]);
  await expect(desktop.search('纸', [], { preferredVaultId: 'a' })).resolves.toEqual([]);
  expect(native.mock.calls[2][1]).toMatchObject({ query: { vaultIds: [] } });
});

it('does not cancel a finished search or retry a stale one', async () => {
  const controller = new AbortController();
  native.mockResolvedValueOnce([]).mockRejectedValueOnce({ code: 'staleNote', message: '已变化' });
  await desktop.search('纸', ['a'], { signal: controller.signal });
  controller.abort();
  await expect(desktop.search('纸', ['a'])).rejects.toMatchObject({ code: 'staleNote' });
  expect(native).toHaveBeenCalledTimes(2);
  expect(native.mock.calls.map(([name]) => name)).toEqual(['search_notes', 'search_notes']);
});

it('transports image bytes and opaque IDs, never a source filename or a remote fetch', async () => {
  const file = new File(['picture'], 'private.gif', { type: 'image/gif' });
  const bytes = await file.arrayBuffer();
  native
    .mockResolvedValueOnce('../attachments/image.gif')
    .mockResolvedValueOnce(bytes)
    .mockResolvedValueOnce(null);
  const path = await desktop.pasteImage('a', 'n', file);
  expect(native.mock.calls[0]).toEqual([
    'paste_image',
    bytes,
    {
      headers: {
        'x-vault-id': 'a',
        'x-note-id': 'n',
        'x-image-type': 'image/gif',
      },
    },
  ]);
  const image = await desktop.resolveImage('a', 'n', path);
  expect(image?.type).toBe('image/gif');
  expect(await image?.text()).toBe('picture');
  expect(await desktop.resolveImage('a', 'n', 'missing.png')).toBeNull();
  expect(await desktop.resolveImage('a', 'n', 'remote.svg')).toBeNull();
  await expect(
    desktop.pasteImage('a', 'n', new File(['svg'], 'a.svg', { type: 'image/svg+xml' })),
  ).rejects.toMatchObject({ code: 'invalidInput' });
  expect(native).toHaveBeenCalledTimes(3);
});

it('preserves business errors and does not expose transport details', async () => {
  const issue = { code: 'conflict', message: '需要核对', batchId: 'b' };
  native.mockRejectedValueOnce(issue).mockRejectedValueOnce('unexpected transport details');
  await expect(desktop.readNote('a', 'b')).rejects.toEqual(issue);
  await expect(desktop.listVaults()).rejects.toEqual({
    code: 'unavailable',
    message: expect.not.stringContaining('transport'),
  });
});

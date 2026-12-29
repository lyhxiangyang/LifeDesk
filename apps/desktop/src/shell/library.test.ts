import { expect, test, vi } from 'vitest';
import type { Catalog, DesktopApi, NoteInfo, VaultInfo } from '../bridge';
import { Library, recentNotes } from './library';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const a = { id: 'a', name: '甲', root: 'alpha' };
const b = { id: 'b', name: '乙', root: 'beta' };
const first: NoteInfo = {
  vaultId: a.id,
  id: 'one',
  path: '清单.md',
  version: 'initial',
  readOnly: false,
};
const second = { ...first, vaultId: b.id };
const catalog = (...notes: NoteInfo[]): Catalog => ({ notes, directories: ['归档'], skipped: [] });
function make(overrides: Partial<DesktopApi>) {
  return new Library({
    listVaults: async () => [a, b],
    scan: async (id) => catalog(id === a.id ? first : second),
    get: async () => null,
    put: async () => {},
    ...overrides,
  } as DesktopApi);
}

test('startup can open chat before any scan completes and an overlapping save wins', async () => {
  const scan = deferred<Catalog>();
  const library = make({ scan: () => scan.promise });
  await library.start();
  expect(library.snapshot().vaults).toEqual([a, b]);
  expect(library.snapshot().scanning).toEqual(['a', 'b']);
  const saved = { ...first, path: '归档/清单.md', version: 'saved' };
  library.updated(saved);
  library.onViewed(first);
  scan.resolve(catalog(first));
  await scan.promise;
  expect(library.snapshot().catalogs.a).toEqual(catalog(saved));
  expect(recentNotes(library.snapshot())).toEqual([saved]);
});

test('a late scan cannot replace a newer catalog or its failure state', async () => {
  const stale = deferred<Catalog>();
  const scan = vi
    .fn<DesktopApi['scan']>()
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(catalog(second))
    .mockResolvedValueOnce(catalog({ ...first, version: 'after' }));
  const library = make({ scan });
  await library.start();
  await library.refresh('a');
  stale.resolve(catalog(first));
  await stale.promise;
  expect(library.snapshot().catalogs.a.notes[0].version).toBe('after');
  scan.mockRejectedValueOnce(new Error());
  await library.refresh('a');
  expect(library.snapshot().unavailable).toEqual(['a']);
  expect(library.snapshot().catalogs.a.notes[0].version).toBe('after');
});

test('a stale list response cannot remove a newly registered vault', async () => {
  const stale = deferred<VaultInfo[]>();
  const listVaults = vi.fn().mockResolvedValueOnce([a]).mockReturnValueOnce(stale.promise);
  const library = make({ listVaults });
  await library.start();
  const reading = library.refresh();
  library.register(b);
  stale.resolve([a]);
  await reading;
  expect(library.snapshot().vaults).toEqual([a, b]);
  expect(library.snapshot().catalogs.b.notes).toEqual([second]);
});

test('recents keep identity across vaults, renames and restart without persisting note bodies or versions', async () => {
  const initial = deferred<Array<Pick<NoteInfo, 'vaultId' | 'id'>>>();
  const put = vi.fn().mockResolvedValue(undefined);
  const library = make({ get: vi.fn().mockReturnValue(initial.promise), put });
  await library.start();
  library.onViewed(first);
  expect(put).not.toHaveBeenCalled();
  initial.resolve([{ vaultId: 'b', id: 'one' }]);
  await library.flush();
  const saved = [
    { vaultId: 'a', id: 'one' },
    { vaultId: 'b', id: 'one' },
  ];
  expect(put).toHaveBeenCalledWith('workspace', expect.any(String), saved);
  const renamed = { ...first, path: '改名.md', version: 'fresh' };
  const reopened = make({
    get: vi.fn().mockResolvedValue(saved),
    scan: async (id) => catalog(id === 'a' ? renamed : second),
  });
  await reopened.start();
  expect(recentNotes(reopened.snapshot())).toEqual([renamed, second]);
  reopened.updated({ ...renamed, version: 'next' });
  expect(recentNotes(reopened.snapshot())[0].version).toBe('next');
});

test('serializes recent writes, retains dirty state on failure and retries the latest order', async () => {
  const pending = deferred<void>();
  const put = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue(undefined);
  const library = make({ put });
  await library.start();
  library.onViewed(first);
  library.onViewed(second);
  expect(put).toHaveBeenCalledTimes(1);
  const saving = library.flush();
  pending.resolve();
  expect(await saving).toBe(false);
  expect(library.snapshot().recentError).toBe(true);
  expect(await library.flush()).toBe(true);
  expect(put.mock.lastCall?.[2][0]).toEqual({ vaultId: 'b', id: 'one' });
});

test('does not overwrite unreadable local state', async () => {
  const put = vi.fn();
  const library = make({ get: vi.fn().mockResolvedValue({ damaged: true }), put });
  await library.start();
  library.onViewed(first);
  expect(await library.flush()).toBe(false);
  expect(put).not.toHaveBeenCalled();
});

test('a failed maintenance scan hides stale recents until an explicit successful refresh', async () => {
  const scan = vi.fn<DesktopApi['scan']>().mockResolvedValue(catalog(first));
  const library = make({ scan, listVaults: async () => [a] });
  await library.start();
  library.onViewed(first);
  scan.mockRejectedValueOnce(new Error('internal'));
  await expect(library.refreshChecked('a')).rejects.toThrow('刷新失败');
  expect(recentNotes(library.snapshot())).toEqual([]);
  const renamed = { ...first, path: '新文件名.md' };
  scan.mockResolvedValueOnce(catalog(renamed));
  await library.refreshChecked('a');
  expect(recentNotes(library.snapshot())).toEqual([renamed]);
});

test('opening an imported copy checks both its registered ID and exact root and scans only that copy', async () => {
  const scan = vi.fn<DesktopApi['scan']>().mockResolvedValue(catalog(second));
  const listVaults = vi.fn<DesktopApi['listVaults']>().mockResolvedValue([a, b]);
  const library = make({ listVaults, scan });
  await expect(library.refreshChecked(undefined, { ...b, root: 'other' })).rejects.toThrow(
    '刷新失败',
  );
  listVaults.mockRejectedValueOnce(new Error());
  await expect(library.refreshChecked(undefined, b)).rejects.toThrow('刷新失败');
  expect(library.snapshot().listError).toBe(true);
  expect(scan).not.toHaveBeenCalled();
  await library.refreshChecked(undefined, b);
  expect(scan).toHaveBeenCalledExactlyOnceWith(b.id);
  expect(library.snapshot().catalogs.b.notes).toEqual([second]);
});

test('a superseded maintenance scan is not a successful receipt', async () => {
  const late = deferred<Catalog>();
  const scan = vi
    .fn<DesktopApi['scan']>()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValue(catalog(first));
  const library = make({ scan });
  const old = library.refreshChecked('a');
  await library.refreshChecked('a');
  late.resolve(catalog());
  await expect(old).rejects.toThrow('刷新失败');
  expect(library.snapshot().catalogs.a.notes).toEqual([first]);
});

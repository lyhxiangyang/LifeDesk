import type { Catalog, DesktopApi, NoteInfo, VaultInfo } from '../bridge';

type Identity = Pick<NoteInfo, 'vaultId' | 'id'>;
const recentKey = 'shell.recent.v1';
const recentLimit = 12;
export const sameNote = (a: Identity, b: Identity) => a.vaultId === b.vaultId && a.id === b.id;

function mergeRecent(latest: Identity[], older: Identity[]) {
  const result: Identity[] = [];
  for (const note of [...latest, ...older]) {
    if (!result.some((other) => sameNote(other, note)))
      result.push({ vaultId: note.vaultId, id: note.id });
    if (result.length === recentLimit) break;
  }
  return result;
}

function withNote(catalog: Catalog, note: NoteInfo): Catalog {
  const index = catalog.notes.findIndex((other) => sameNote(other, note));
  const old = catalog.notes[index];
  if (
    old &&
    old.version === note.version &&
    old.path === note.path &&
    old.readOnly === note.readOnly
  )
    return catalog;
  const notes = catalog.notes.slice();
  if (index < 0) notes.push(note);
  else notes[index] = note;
  return { ...catalog, notes };
}

interface LibraryState {
  vaults: VaultInfo[];
  catalogs: Record<string, Catalog>;
  scanning: string[];
  unavailable: string[];
  recent: Identity[];
  recentError: boolean;
  listError: boolean;
}

export function recentNotes({ recent, catalogs, unavailable }: LibraryState) {
  return recent.flatMap((key) => {
    if (unavailable.includes(key.vaultId)) return [];
    const note = catalogs[key.vaultId]?.notes?.find((item) => sameNote(key, item));
    return note ? [note] : [];
  });
}

// Scans own a per-vault generation. Saves accepted while a scan is in flight
// must survive even if the directory snapshot predates the save.
export class Library {
  private state: LibraryState = {
    vaults: [],
    catalogs: {},
    scanning: [],
    unavailable: [],
    recent: [],
    recentError: false,
    listError: false,
  };
  private listeners = new Set<() => void>();
  private generation = 0;
  private scans = new Map<string, Map<string, NoteInfo>>();
  private loaded = false;
  private dirty = false;
  private reading: Promise<void> | null = null;
  private writing: Promise<void> | null = null;

  constructor(private api: DesktopApi) {}
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private patch(change: Partial<LibraryState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  async start(current: () => boolean = () => true) {
    const entries = await this.api.listVaults();
    if (!current()) return;
    this.patch({ vaults: entries, listError: false });
    void this.loadRecent();
    for (const entry of entries) void this.scan(entry.id);
  }

  register = (vault: VaultInfo) => {
    ++this.generation;
    const vaults = [...this.state.vaults.filter((v) => v.id !== vault.id), vault];
    this.patch({ vaults });
    void this.scan(vault.id);
  };

  refresh = async (vaultId?: string) => {
    if (vaultId) await this.scan(vaultId);
    else await this.listAndScan();
  };

  // A background refresh can keep its last catalog and display the banner.
  // A maintenance receipt needs to know if that catalog is actually current.
  refreshChecked = async (vaultId?: string, copy?: VaultInfo) => {
    const ready = vaultId ? await this.scan(vaultId) : await this.listAndScan(copy);
    if (!ready) throw new Error('目录刷新失败，请检查位置和权限后重试刷新。');
  };

  private async listAndScan(copy?: VaultInfo) {
    const current = ++this.generation;
    try {
      const vaults = await this.api.listVaults();
      if (current !== this.generation) return false;
      const ids = new Set(vaults.map((v) => v.id));
      for (const id of this.scans.keys()) if (!ids.has(id)) this.scans.delete(id);
      this.patch({
        vaults,
        listError: false,
        catalogs: Object.fromEntries(
          Object.entries(this.state.catalogs).filter(([id]) => ids.has(id)),
        ),
        unavailable: this.state.unavailable.filter((id) => ids.has(id)),
        scanning: this.state.scanning.filter((id) => ids.has(id)),
      });
      if (copy) {
        if (!vaults.some((v) => v.id === copy.id && v.root === copy.root)) return false;
        return (await this.scan(copy.id)) && current === this.generation;
      }
      const results = await Promise.all(vaults.map((v) => this.scan(v.id)));
      return results.every(Boolean) && current === this.generation;
    } catch {
      if (current === this.generation) this.patch({ listError: true });
      return false;
    }
  }

  private async scan(id: string) {
    const changes = new Map<string, NoteInfo>();
    this.scans.set(id, changes);
    this.patch({ scanning: [...this.scans.keys()] });
    try {
      let catalog = await this.api.scan(id);
      if (this.scans.get(id) !== changes) return false;
      for (const note of changes.values()) catalog = withNote(catalog, note);
      this.patch({
        catalogs: { ...this.state.catalogs, [id]: catalog },
        unavailable: this.state.unavailable.filter((x) => x !== id),
      });
      return true;
    } catch {
      if (this.scans.get(id) === changes && !this.state.unavailable.includes(id))
        this.patch({ unavailable: [...this.state.unavailable, id] });
      return false;
    } finally {
      if (this.scans.get(id) === changes) {
        this.scans.delete(id);
        this.patch({ scanning: [...this.scans.keys()] });
      }
    }
  }

  updated = (note: NoteInfo) => {
    const { vaultId } = note;
    if (!this.state.vaults.some((v) => v.id === vaultId)) return;
    this.scans.get(vaultId)?.set(note.id, note);
    const before = this.state.catalogs[vaultId];
    const catalog = withNote(before ?? { notes: [], directories: [], skipped: [] }, note);
    if (catalog !== before)
      this.patch({ catalogs: { ...this.state.catalogs, [vaultId]: catalog } });
  };

  onViewed = (note: NoteInfo) => {
    if (this.state.recent[0] && sameNote(this.state.recent[0], note)) return;
    this.dirty = true;
    this.patch({ recent: mergeRecent([note], this.state.recent) });
    if (this.loaded) void this.persist();
  };

  private loadRecent() {
    if (this.reading) return this.reading;
    this.reading = this.api
      .get<Identity[]>('workspace', recentKey)
      .then((saved) => {
        if (
          saved !== null &&
          (!Array.isArray(saved) ||
            !saved.every((i) => i && typeof i.id === 'string' && typeof i.vaultId === 'string'))
        )
          throw new Error();
        this.loaded = true;
        this.patch({ recent: mergeRecent(this.state.recent, saved ?? []), recentError: false });
        if (this.dirty) void this.persist();
      })
      .catch(() => this.patch({ recentError: true }))
      .finally(() => {
        this.reading = null;
      });
    return this.reading;
  }

  private persist(): Promise<void> {
    if (this.writing) return this.writing;
    const value = this.state.recent;
    this.writing = this.api
      .put('workspace', recentKey, value)
      .then(() => {
        this.dirty = this.state.recent !== value;
        this.patch({ recentError: false });
      })
      .catch(() => this.patch({ recentError: true }))
      .finally(() => {
        this.writing = null;
        if (this.dirty && !this.state.recentError) void this.persist();
      });
    return this.writing;
  }

  flush = async () => {
    if (!this.loaded && (this.dirty || this.state.recentError)) await this.loadRecent();
    if (this.dirty && this.loaded) await this.persist();
    while (this.writing) await this.writing;
    return !this.dirty;
  };
}

import type { BatchResult, DesktopApi, Draft, NoteInfo, NoteSnapshot } from '../bridge';
import { keyOf, NoteSession, type DocumentApi } from './document';

type NotebookApi = DocumentApi & Pick<DesktopApi, 'listDrafts'>;
export type Side = 'left' | 'right';
export type CloseChoice = 'save' | 'keep' | 'clean';
export function draftKey(draft: Draft) {
  return keyOf({ vaultId: draft.vaultId, id: draft.noteId });
}

// The two panes point at tab keys. Only the tab owns the editor session.
export class Notebook {
  readonly tabs = new Map<string, NoteSession>();
  readonly unavailable = new Set<string>();
  readonly pending: Draft[] = [];
  private readonly loads = new Map<string, Promise<void>>();
  private readonly opening = new Map<string, Promise<NoteSession>>();
  private readonly deleting = new Set<Draft>();
  private listeners = new Set<() => void>();
  private version = 0;
  private navigation = 0;
  private closing: symbol | null = null;
  locked = false;
  left = '';
  right = '';
  focus: Side = 'left';

  constructor(
    private readonly api: NotebookApi,
    private readonly updated: (info: NoteInfo) => void,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.version;
  private notify = () => {
    this.version++;
    this.listeners.forEach((listener) => listener());
  };

  get current() {
    return this.tabs.get(this[this.focus]);
  }
  get split() {
    return !!this.right;
  }

  async syncRename(batch: BatchResult) {
    if (!batch.previewId.startsWith('rename-')) throw new Error('无法核实改名记录。');
    const checks = [];
    for (const item of batch.items) {
      if (item.status !== 'completed') continue;
      const tab = this.tabs.get(keyOf({ vaultId: item.vaultId, id: item.noteId }));
      if (tab) checks.push(tab.syncRename(item));
    }
    if (!(await Promise.all(checks)).every(Boolean)) throw new Error('请核对已打开的笔记。');
  }

  hasUnsaved(vaultId?: string, noteId?: string) {
    const matches = (v: string, n: string) =>
      (!vaultId || v === vaultId) && (!noteId || n === noteId);
    for (const tab of this.tabs.values()) {
      if (matches(tab.info.vaultId, tab.info.id) && tab.unsaved) return true;
    }
    // A deliberately parked draft needs no second exit prompt. It still
    // blocks operations that specifically target this vault or document.
    return !!vaultId && this.pending.some((d) => matches(d.vaultId, d.noteId));
  }

  loadDrafts(vaultId: string) {
    let load = this.loads.get(vaultId);
    if (!load) {
      load = this.api
        .listDrafts(vaultId)
        .then((drafts) => {
          this.pending.push(...drafts.filter((d) => d.vaultId === vaultId));
          this.unavailable.delete(vaultId);
          this.notify();
        })
        .catch((error) => {
          this.loads.delete(vaultId);
          this.unavailable.add(vaultId);
          this.notify();
          throw error;
        });
      this.loads.set(vaultId, load);
    }
    return load;
  }

  private consume(draft: Draft) {
    const i = this.pending.indexOf(draft);
    if (i >= 0) this.pending.splice(i, 1);
  }

  async discard(draft: Draft) {
    if (
      !this.pending.includes(draft) ||
      this.deleting.has(draft) ||
      this.opening.has(draftKey(draft))
    )
      return false;
    this.deleting.add(draft);
    try {
      await this.api.discardDraft(draft.vaultId, draft.noteId, draft.tabId);
      this.consume(draft);
      return true;
    } finally {
      this.deleting.delete(draft);
      this.notify();
    }
  }

  private async read(info: NoteInfo, preferred?: Draft) {
    await this.loadDrafts(info.vaultId);
    const key = keyOf(info);
    const draft = preferred ?? this.pending.find((item) => draftKey(item) === key);
    if (draft && (this.deleting.has(draft) || !this.pending.includes(draft)))
      throw { code: 'busy' };
    let disk: NoteSnapshot | null = null;
    try {
      disk = await this.api.readNote(info.vaultId, info.id);
    } catch (error) {
      if (!draft) throw error;
    }
    const tab = new NoteSession(this.api, info, disk, draft, this.notify, this.updated);
    if (draft) this.consume(draft);
    this.tabs.set(key, tab);
    this.notify();
    return tab;
  }

  async open(info: NoteInfo, preferred?: Draft) {
    const key = keyOf(info);
    const request = ++this.navigation;
    if (this.current?.composing && !(await this.current.waitForInput())) throw { code: 'busy' };
    if (request !== this.navigation || this.locked) return null;
    let tab = this.tabs.get(key);
    if (tab) {
      void tab.recheck();
    } else {
      let loading = this.opening.get(key);
      if (!loading) {
        loading = this.read(info, preferred).finally(() => {
          this.opening.delete(key);
        });
        this.opening.set(key, loading);
      }
      tab = await loading;
    }
    if (preferred && preferred.tabId !== tab.tabId) throw { code: 'draftConflict' };
    if (request !== this.navigation || this.locked) return null;
    this[this.focus] = tab.key;
    this.notify();
    return tab;
  }

  select(side: Side) {
    if (this.focus === side || !this[side] || this.current?.composing) return;
    this.navigation++;
    this.focus = side;
    this.notify();
  }

  compare() {
    const current = this.current;
    if (!current || current.composing) return;
    this.navigation++;
    this.left = current.key;
    this.focus = 'left';
    this.right = this.split
      ? ''
      : (Array.from(this.tabs.keys()).find((key) => key !== this.left) ?? this.left);
    if (this.right && this.left !== this.right) void this.tabs.get(this.right)?.recheck();
    this.notify();
  }

  async close(tab: NoteSession, choice: CloseChoice) {
    if (this.tabs.get(tab.key) !== tab || this.closing) return false;
    tab.hold(true);
    try {
      if (!(await tab.settle())) return false;
      if (choice === 'save' && !(await tab.save())) return false;
      const revision = tab.revision;
      if (choice === 'keep' && !(await tab.flushDraft())) return false;
      if (
        tab.revision !== revision ||
        tab.composing ||
        tab.writing ||
        this.tabs.get(tab.key) !== tab ||
        (choice !== 'keep' && tab.unsaved)
      )
        return false;
      const draft = tab.draft;
      if (draft) this.pending.push(draft);
      const keys = Array.from(this.tabs.keys());
      tab.retire();
      this.tabs.delete(tab.key);
      if (this.left === tab.key || this.right === tab.key) {
        const index = keys.indexOf(tab.key);
        const other = this.left === tab.key ? this.right : this.left;
        this.left = other && other !== tab.key ? other : (keys[index + 1] ?? keys[index - 1] ?? '');
        this.right = '';
        this.focus = 'left';
        this.navigation++;
        void this.current?.recheck();
      }
      this.notify();
      return true;
    } finally {
      if (this.tabs.has(tab.key)) tab.hold(false);
    }
  }

  async prepareToClose() {
    if (this.closing) return false;
    const request = Symbol();
    this.closing = request;
    const tabs = Array.from(this.tabs.values());
    tabs.forEach((tab) => tab.hold(true, 'flush'));
    const settled = await Promise.all(tabs.map((tab) => tab.settle()));
    // A timed-out close must not resume or unlock a newer close or batch.
    if (this.closing !== request) return false;
    if (!settled.every(Boolean) || this.deleting.size) {
      this.cancelClose();
      return false;
    }
    this.locked = true;
    this.notify();
    const revisions = tabs.map((tab) => tab.revision);
    const saved = await Promise.all(tabs.map((tab) => tab.flushDraft()));
    if (this.closing !== request) return false;
    if (
      !saved.every(Boolean) ||
      tabs.some((tab, i) => tab.revision !== revisions[i] || tab.composing || tab.writing) ||
      Array.from(this.tabs.values()).some((tab) => !tabs.includes(tab) && tab.unsaved)
    ) {
      this.cancelClose();
      return false;
    }
    return true;
  }

  cancelClose() {
    if (!this.closing) return;
    this.locked = false;
    this.closing = null;
    this.tabs.forEach((tab) => tab.hold(false, 'flush'));
    this.notify();
  }
}

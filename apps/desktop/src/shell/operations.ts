import type { AssistantApi } from '../assistant';
import type { DesktopApi } from '../bridge';
import type { WorkbenchHandle } from '../workbench';

// One API instance per window, including conversations and their nested
// organize panels. A request stays pending until the native call settles.
export class Operations {
  private pending = 0;
  private background = 0;
  private tools = 0;
  private configuring?: Promise<unknown>;
  readonly workbench: { current: WorkbenchHandle | null } = { current: null };
  readonly api: DesktopApi;
  readonly assistant: AssistantApi;
  constructor(api: DesktopApi, assistant: AssistantApi) {
    this.api = Object.create(
      api,
      Object.getOwnPropertyDescriptors({
        // Native confirmation checks the drafts for every selected item. Include
        // edits still in memory, even when organization began on the home page.
        confirm: (request) => this.withSavedDrafts(() => api.confirm(request)),
        put: (area, key, value) => this.track(() => api.put(area, key, value), area === 'memories'),
        remove: (area, key) =>
          this.run(async () => {
            await api.remove(area, key);
            if (area === 'memories' && typeof window !== 'undefined')
              window.dispatchEvent(new Event('lifedesk:memory-change'));
          }),
        saveNote: (input) => this.track(() => api.saveNote(input)),
        createDirectory: (vault, path) => this.run(() => api.createDirectory(vault, path)),
        createNote: (vault, path, content) => this.run(() => api.createNote(vault, path, content)),
        putDraft: (draft) => this.track(() => api.putDraft(draft)),
        discardDraft: (...args) => this.track(() => api.discardDraft(...args)),
        resumeDraft: (...args) => this.track(() => api.resumeDraft(...args)),
        pasteImage: (...args) => this.track(() => api.pasteImage(...args)),
        backupState: () => this.run(() => api.backupState()),
        pickVault: () => this.run(() => api.pickVault()),
        createVault: (name) => this.run(() => api.createVault(name)),
      } satisfies Partial<DesktopApi>),
    );
    this.assistant = Object.create(
      assistant,
      Object.getOwnPropertyDescriptors({
        settings: async () => {
          // A native confirmation dialog may outlive the settings route.
          // Read the committed revision, even after partial credential cleanup.
          if (this.configuring) await this.configuring.catch(() => {});
          return assistant.settings();
        },
        send: (request, onDelta) =>
          this.run(() => {
            if (this.configuring) throw { code: 'recipientChanged' };
            // A single-note panel can remain open next to an editable document.
            // Check the live buffer again after search, including pending IME and image input.
            const { vaultId, docId } = request.scope;
            if (docId && vaultId && this.workbench.current?.hasUnsaved(vaultId, docId))
              throw { code: 'draftConflict' };
            return assistant.send(request, onDelta);
          }),
        saveService: (input) => this.configure(() => assistant.saveService(input)),
        removeService: (...args) => this.configure(() => assistant.removeService(...args)),
        setRouting: (...args) => this.configure(() => assistant.setRouting(...args)),
        test: (...args) => this.run(() => assistant.test(...args)),
      } satisfies Partial<AssistantApi>),
    );
  }

  busy = () => this.pending > 0;
  maintaining = () => this.tools > 0;
  hasBackground = () => this.background > 0 || this.maintaining();
  // A tool can issue several calls and check the journal or refresh the
  // catalog between them. Keep the window open across the entire action.
  runTool = async (task: () => Promise<void>) => {
    ++this.tools;
    try {
      await this.track(task);
    } finally {
      --this.tools;
    }
  };
  run = <T>(task: () => Promise<T>) => this.track(task, true);
  private async configure<T>(task: () => Promise<T>) {
    if (this.configuring) throw { code: 'recipientChanged' };
    const pending = this.run(task);
    this.configuring = pending;
    try {
      return await pending;
    } finally {
      this.configuring = undefined;
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('lifedesk:memory-change'));
    }
  }

  // Publish queued edits before native preflight, then keep all tabs frozen
  // until the operation (including its final receipt) has settled.
  withSavedDrafts = async <T>(task: () => Promise<T>) => {
    if (this.background > 0)
      throw Object.assign(new Error('请等待当前操作完成。'), { code: 'busy' });
    const editor = this.workbench.current;
    return this.run(async () => {
      try {
        if (editor && !(await editor.prepareToClose()))
          throw Object.assign(new Error('请先处理未保存的草稿。'), { code: 'draftConflict' });
        return await task();
      } finally {
        editor?.cancelClose();
      }
    });
  };
  private async track<T>(task: () => Promise<T>, background = false): Promise<T> {
    ++this.pending;
    if (background) ++this.background;
    try {
      return await task();
    } finally {
      if (background) --this.background;
      --this.pending;
    }
  }
}

export type CloseIssue = 'notes' | 'state' | 'pending' | 'timeout' | 'window';

export async function closeSafely(
  workbench: WorkbenchHandle | null,
  flush: Array<() => Promise<boolean>>,
  busy: () => boolean,
  destroy: () => Promise<void>,
  current: () => boolean = () => true,
): Promise<CloseIssue | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  async function check(): Promise<CloseIssue | null> {
    const notes = Promise.resolve().then(() => workbench?.prepareToClose() ?? true);
    const [saved, ...other] = await Promise.allSettled([
      notes,
      ...flush.map((save) => Promise.resolve().then(save)),
    ]);
    if (expired || !current()) return 'timeout';
    if (saved.status === 'rejected' || !saved.value) return 'notes';
    if (other.some((result) => result.status === 'rejected' || !result.value)) return 'state';
    return busy() ? 'pending' : null;
  }
  const result = await Promise.race([
    check(),
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve('timeout');
      }, 10000);
    }),
  ]);
  clearTimeout(timer);
  if (!result) {
    try {
      await destroy();
      return null;
    } catch {
      workbench?.cancelClose();
      return 'window';
    }
  }
  workbench?.cancelClose();
  return result;
}

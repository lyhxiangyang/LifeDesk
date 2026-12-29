import type { AssistantApi } from '../assistant';
import type { DesktopApi } from '../bridge';
import type { WorkbenchHandle } from '../workbench';

// One API instance per window, including conversations and their nested
// organize panels. A request stays pending until the native call settles.
export class Operations {
  private pending = 0;
  private background = 0;
  readonly api: DesktopApi;
  readonly assistant: AssistantApi;
  constructor(api: DesktopApi, assistant: AssistantApi) {
    this.api = Object.create(
      api,
      Object.getOwnPropertyDescriptors({
        confirm: (request) => this.run(() => api.confirm(request)),
        put: (area, key, value) => this.track(() => api.put(area, key, value), area === 'memories'),
        remove: (area, key) => this.run(() => api.remove(area, key)),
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
        send: (...args) => this.run(() => assistant.send(...args)),
        saveService: (input) => this.run(() => assistant.saveService(input)),
        removeService: (...args) => this.run(() => assistant.removeService(...args)),
        setRouting: (...args) => this.run(() => assistant.setRouting(...args)),
        test: (...args) => this.run(() => assistant.test(...args)),
      } satisfies Partial<AssistantApi>),
    );
  }

  busy = () => this.pending > 0;
  hasBackground = () => this.background > 0;
  run = <T>(task: () => Promise<T>) => this.track(task, true);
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
    if (expired) {
      if (current()) workbench?.cancelClose();
      return 'timeout';
    }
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

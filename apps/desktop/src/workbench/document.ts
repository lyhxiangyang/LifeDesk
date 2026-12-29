import type { DesktopApi, Draft, ItemResult, NoteInfo, NoteSnapshot } from '../bridge';

export type DocumentApi = Pick<
  DesktopApi,
  'readNote' | 'putDraft' | 'discardDraft' | 'resumeDraft' | 'saveNote' | 'pasteImage'
>;

export function keyOf({ vaultId, id }: Pick<NoteInfo, 'vaultId' | 'id'>) {
  return JSON.stringify([vaultId, id]);
}

export function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

export function explain(error: unknown) {
  const messages: Record<string, string> = {
    conflict: '磁盘原文已变化，请先核对。',
    draftConflict: '这篇笔记还有未处理的草稿，请先核对。',
    busy: '文件正被占用，请解除占用后重试。',
    noSpace: '磁盘空间不足，请清理空间或另存。',
    readOnly: '文件只读，请检查权限或另存。',
    notFound: '找不到原文件，请检查位置或另存。',
    unsafePath: '文件路径不可用，请检查所在目录。',
    alreadyExists: '同名文件或目录已存在，请换一个名称。',
    invalidInput: '名称或内容不符合要求，请检查后重试。',
    state: '无法更新本机记录，请检查可用空间和权限。',
  };
  return messages[errorCode(error)] ?? '操作未完成，请检查文件和权限后重试。';
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Some desktop webviews omit randomUUID on a local application scheme.
function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

// One queue per (vault, note), including the draft journal. A save clears its
// tab's journal on the native side, so a newer draft must follow that save.
export class NoteSession {
  readonly key: string;
  readonly tabId: string;
  value: string;
  revision = 0;
  composing = false;
  writing = false;
  problem = '';
  draftError = '';
  private base: NoteSnapshot | null;
  private stored: Draft | null;
  private restored: boolean;
  private baseline: string;
  private tail = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private journalPending = false;
  private journaling = false;
  private savingAfterComposition = false;
  private pastes = 0;
  private closed = false;
  private holds = new Set<'tab' | 'exit' | 'flush'>();

  private get held() {
    return this.holds.size > 0;
  }

  constructor(
    private readonly api: DocumentApi,
    private readonly origin: NoteInfo,
    disk: NoteSnapshot | null,
    draft: Draft | undefined,
    private readonly changed: () => void,
    private readonly updated: (info: NoteInfo) => void,
  ) {
    this.key = keyOf(origin);
    if (
      (disk && keyOf(disk.info) !== this.key) ||
      (draft && (draft.vaultId !== origin.vaultId || draft.noteId !== origin.id)) ||
      (!draft && !disk)
    )
      throw new Error('文档身份不匹配');
    this.tabId = draft?.tabId ?? newId();
    this.stored = draft ?? null;
    this.restored = !!draft;
    this.baseline = draft?.baseVersion ?? disk!.info.version;
    this.value = draft?.content ?? disk!.content;
    this.base = disk;
    if (draft) {
      this.problem = !disk
        ? '找不到原文件，已打开本机草稿。'
        : draft.baseVersion !== disk.info.version || draft.paused
          ? '磁盘原文或草稿已变化，请先核对。'
          : '已恢复本机草稿，请核对后继续编辑。';
    }
  }

  get info() {
    return this.base?.info ?? this.origin;
  }
  get missing() {
    return this.base === null;
  }
  get dirty() {
    return this.restored || this.value !== this.base?.content;
  }
  get unsaved() {
    return (
      this.dirty ||
      this.writing ||
      this.composing ||
      this.pastes > 0 ||
      this.stored !== null ||
      this.journalPending ||
      this.journaling ||
      !!this.draftError
    );
  }
  get draft() {
    if (!this.dirty) return null;
    return {
      vaultId: this.info.vaultId,
      noteId: this.info.id,
      tabId: this.tabId,
      baseVersion: this.baseline,
      content: this.value,
      paused: !!this.problem,
    } satisfies Draft;
  }

  private enqueue<T>(work: () => Promise<T>) {
    const result = this.tail.then(work);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private autoSave() {
    clearTimeout(this.timer);
    if (
      (!this.dirty && !this.writing) ||
      this.problem ||
      this.composing ||
      this.held ||
      this.closed ||
      this.info.readOnly
    )
      return;
    this.timer = setTimeout(() => {
      void this.save(false);
    }, 1500);
  }

  hold(held: boolean, reason: 'tab' | 'exit' | 'flush' = 'tab') {
    if (held) this.holds.add(reason);
    else this.holds.delete(reason);
    this.autoSave();
  }

  retire() {
    this.closed = true;
    clearTimeout(this.timer);
  }

  edit(value: string) {
    if (this.closed || this.info.readOnly || this.value === value) return;
    this.value = value;
    this.revision++;
    this.changed();
    if (!this.composing) {
      this.scheduleJournal();
      this.autoSave();
    }
  }

  composition(active: boolean) {
    if (this.closed || active === this.composing) return;
    this.composing = active;
    this.changed();
    this.autoSave();
    if (!active) {
      this.scheduleJournal();
      if (this.savingAfterComposition) {
        this.savingAfterComposition = false;
        // The editor commits the final IME transaction at compositionend.
        setTimeout(() => {
          if (!this.held) void this.save();
        }, 0);
      }
    }
  }

  async paste(file: File) {
    if (this.closed || this.held || this.info.readOnly) throw new Error('当前无法粘贴图片');
    this.pastes++;
    this.changed();
    try {
      return await this.api.pasteImage(this.info.vaultId, this.info.id, file);
    } finally {
      // Let the editor apply its asynchronous link insertion before closing.
      setTimeout(() => {
        this.pastes--;
        this.changed();
      }, 0);
    }
  }

  private scheduleJournal() {
    if (this.journalPending) return;
    this.journalPending = true;
    void this.enqueue(async () => {
      this.journalPending = false;
      if (!this.closed && !this.composing) await this.persist();
      this.changed();
    });
  }

  private async persist() {
    this.journaling = true;
    const draft = this.draft;
    try {
      if (draft) {
        if (
          !this.stored ||
          draft.content !== this.stored.content ||
          draft.baseVersion !== this.stored.baseVersion ||
          draft.paused !== this.stored.paused
        ) {
          await this.api.putDraft(draft);
          this.stored = draft;
        }
      } else if (this.stored || this.draftError) {
        await this.discard();
      }
      this.draftError = '';
      return true;
    } catch (error) {
      this.draftError = '本机草稿未同步。' + explain(error);
      if (['draftConflict', 'conflict'].includes(errorCode(error))) this.pause(explain(error));
      return false;
    } finally {
      this.journaling = false;
    }
  }

  private async discard() {
    await this.api.discardDraft(this.info.vaultId, this.info.id, this.tabId);
    this.stored = null;
  }

  private pause(message: string) {
    this.generation++;
    clearTimeout(this.timer);
    this.problem = message;
    this.changed();
  }

  private async read() {
    const disk = await this.api.readNote(this.info.vaultId, this.info.id);
    if (keyOf(disk.info) !== this.key) throw new Error('文档身份不匹配');
    return disk;
  }

  // All checks run behind outstanding writes. A late read cannot replace a
  // buffer typed while the read was in flight.
  private async check() {
    try {
      const disk = await this.read();
      if (
        !this.base ||
        this.info.version !== disk.info.version ||
        this.base.content !== disk.content
      ) {
        this.pause('磁盘原文已变化，请先核对。');
        if (this.dirty && !this.composing) await this.persist();
      } else {
        // A read-only change remounts the editor surface. Let any composition
        // finish against its original writable surface first.
        if (this.info.readOnly !== disk.info.readOnly && !(await this.waitForInput())) {
          this.pause('请完成输入后重新核对。');
          return null;
        }
        this.base = disk;
        if (this.dirty && disk.info.readOnly) this.pause(explain({ code: 'readOnly' }));
      }
      return disk;
    } catch (error) {
      this.pause(explain(error));
      return null;
    } finally {
      this.changed();
    }
  }

  recheck() {
    return this.enqueue(async () => (this.closed ? null : this.check()));
  }

  // Only a completed, reviewed rename can replace an open editor without a
  // conflict prompt. The receipt identifies both the old and published bytes.
  syncRename(item: ItemResult) {
    const revision = this.revision;
    return this.enqueue(async () => {
      if (this.closed) return true;
      if (
        item.status !== 'completed' ||
        item.vaultId !== this.info.vaultId ||
        item.noteId !== this.info.id
      )
        return false;
      try {
        const disk = await this.read();
        if (this.closed) return true;
        if (
          this.unsaved ||
          revision !== this.revision ||
          (this.info.version !== item.beforeVersion && this.info.version !== item.targetVersion) ||
          disk.info.path !== item.path ||
          disk.info.version !== item.targetVersion
        ) {
          this.pause('改名后原文或草稿有变化，请先核对。');
          if (this.dirty && !this.composing) await this.persist();
          return false;
        }
        this.generation++;
        if (this.value !== disk.content) this.revision++;
        this.base = disk;
        this.baseline = disk.info.version;
        this.value = disk.content;
        this.problem = '';
        this.updated(disk.info);
        this.changed();
        return true;
      } catch (error) {
        this.pause(explain(error));
        return false;
      }
    });
  }

  async verified() {
    const disk = await this.recheck();
    return !this.closed && !this.unsaved && !this.problem ? disk : null;
  }

  save(manual = true) {
    clearTimeout(this.timer);
    const generation = this.generation;
    const revision = this.revision;
    return this.enqueue(async () => {
      if (
        this.closed ||
        generation !== this.generation ||
        this.problem ||
        (!manual && (this.held || revision !== this.revision))
      )
        return false;
      if (this.composing) {
        if (manual) this.savingAfterComposition = true;
        return false;
      }
      if (this.info.readOnly) return false;
      if (!this.dirty) {
        const saved = await this.persist();
        this.changed();
        return saved && !this.unsaved;
      }
      const { vaultId, id: noteId, version: baseVersion } = this.info;
      const content = this.value;
      this.writing = true;
      this.changed();
      try {
        const disk = await this.api.saveNote({
          vaultId,
          noteId,
          tabId: this.tabId,
          baseVersion,
          content,
          operationId: newId(),
        });
        if (keyOf(disk.info) !== this.key || disk.content !== content) {
          throw { code: 'conflict' };
        }
        this.base = disk;
        this.baseline = disk.info.version;
        this.stored = null;
        this.restored = false;
        this.problem = '';
        this.draftError = '';
      } catch (error) {
        this.pause(explain(error));
        this.restored = true;
        // The native side may have journalled the attempted (older) text.
        this.stored = null;
        if (!this.composing) await this.persist();
        return false;
      } finally {
        this.writing = false;
        this.changed();
      }
      this.updated(this.info);
      if (this.dirty && !this.composing) await this.persist();
      return !this.unsaved;
    });
  }

  resolve(disk: NoteSnapshot, revision: number, choice: 'disk' | 'draft') {
    return this.enqueue(async () => {
      if (
        this.closed ||
        this.composing ||
        revision !== this.revision ||
        keyOf(disk.info) !== this.key
      )
        return false;
      try {
        const current = await this.read();
        if (
          current.info.version !== disk.info.version ||
          current.content !== disk.content ||
          this.revision !== revision ||
          this.composing
        ) {
          this.pause('内容又有变化，请重新核对。');
          return false;
        }
        if (choice === 'draft') {
          if (!this.dirty || current.info.readOnly || !(await this.persist())) return false;
          await this.api.resumeDraft(
            this.info.vaultId,
            this.info.id,
            this.tabId,
            current.info.version,
          );
          this.stored = { ...this.stored!, baseVersion: current.info.version, paused: false };
        } else if (this.stored || this.dirty || this.draftError) {
          await this.discard();
        }
        this.base = current;
        this.baseline = current.info.version;
        this.restored = false;
        if (revision !== this.revision || this.composing) {
          this.pause('编辑内容已更新，请重新核对。');
          return false;
        }
        this.problem = '';
        this.draftError = '';
        if (choice === 'disk') {
          this.value = current.content;
          this.revision++;
        }
        this.updated(current.info);
        return await this.persist();
      } catch (error) {
        this.pause(explain(error));
        return false;
      } finally {
        this.changed();
      }
    });
  }

  async waitForInput() {
    // Never force-commit or discard an IME candidate on a native window close.
    const deadline = Date.now() + 2000;
    while (this.composing || this.pastes) {
      if (Date.now() >= deadline) return false;
      await delay(20);
    }
    return true;
  }

  async settle() {
    if (!(await this.waitForInput())) return false;
    await this.tail;
    return !this.composing && !this.pastes;
  }

  async flushDraft() {
    if (!(await this.settle())) return false;
    return this.enqueue(async () => {
      if (this.composing || this.pastes || this.closed) return false;
      const revision = this.revision;
      const ok = await this.persist();
      this.changed();
      return ok && revision === this.revision && !this.composing && !this.pastes;
    });
  }
}

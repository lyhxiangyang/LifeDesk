import type { ModelChoice } from '../assistant';
import type { DesktopApi } from '../bridge';
import { cursorAt, hasContent, type Thread, type Turn } from './types';

// Coalesce keystrokes and scroll events. All writes and deletes for this desktop
// pass through one queue, including when the note pane closes and reopens.
class Journal {
  private pending = new Map<string, Thread>();
  private failed = new Map<string, Thread>();
  private tail: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();

  constructor(private api: DesktopApi) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  hasErrors = () => this.failed.size > 0;

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  save(thread: Thread, immediate = false) {
    this.pending.set(thread.scope.conversationId, thread);
    if (immediate) this.commit();
    else this.timer ??= setTimeout(() => this.commit(), 150);
  }

  private commit() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.size) return;
    const batch = this.pending;
    this.pending = new Map();
    void this.serial(() => this.persist(batch));
  }

  private async persist(batch: Map<string, Thread>) {
    for (const [id, thread] of batch) {
      try {
        if (hasContent(thread)) await this.api.put('conversations', id, thread);
        else await this.api.remove('conversations', id);
        this.failed.delete(id);
      } catch {
        this.failed.set(id, thread);
      }
    }
    this.listeners.forEach((fn) => fn());
  }
  async flush() {
    do {
      this.commit();
      const tail = this.tail;
      await tail;
      if (tail === this.tail && !this.pending.size) break;
    } while (true);
    return !this.hasErrors();
  }
  async retry() {
    this.commit();
    // Resolve the failed versions in queue order, before any newer edits.
    await this.serial(() => this.persist(new Map(this.failed)));
    return this.flush();
  }

  async list() {
    await this.flush();
    const stored = await this.api.list<Thread>('conversations');
    const merged = new Map(stored.map(({ key, value }) => [key, value]));
    for (const [id, thread] of this.failed) merged.set(id, thread);
    const threads: Thread[] = [];
    let invalid = false;
    for (const [id, thread] of merged) {
      if (!valid(id, thread)) {
        invalid = true;
        continue;
      }
      if (!hasContent(thread)) continue;
      const last = thread.turns.at(-1);
      threads.push(last?.state === 'running' ? interrupt(thread, last, 'cancelled') : thread);
    }
    return { threads, invalid };
  }

  remove(id: string, withMemory: boolean) {
    this.commit();
    return this.serial(async () => {
      if (withMemory) await this.api.remove('memories', id);
      try {
        await this.api.remove('conversations', id);
        this.failed.delete(id);
        this.listeners.forEach((fn) => fn());
      } catch {
        throw new Error(withMemory ? 'memoryRemoved' : 'remove');
      }
    });
  }
}

const journals = new WeakMap<DesktopApi, Journal>();
export function journalFor(api: DesktopApi) {
  let journal = journals.get(api);
  if (!journal) {
    journal = new Journal(api);
    journals.set(api, journal);
  }
  return journal;
}
export function flushConversations(api: DesktopApi): Promise<boolean> {
  return journalFor(api).flush();
}

export function interrupt(thread: Thread, turn: Turn, error: string): Thread {
  const restore = !turn.appendTo && !thread.draft;
  return {
    ...thread,
    ...(restore ? { draft: turn.question.text, cursor: cursorAt(turn.question.text.length) } : {}),
    turns: [...thread.turns.slice(0, -1), { ...turn, state: 'interrupted', error }],
  };
}

const str = (value: unknown) => typeof value === 'string';
const optional = (value: unknown) => value === null || str(value);
const choice = (value: ModelChoice) =>
  str(value?.model) && !!value.model.trim() && optional(value.effort);
function valid(key: string, t: Thread): boolean {
  return (
    t?.schema === 1 &&
    t.scope?.conversationId === key &&
    (t.selection === undefined ||
      (t.scope.vaultId === null &&
        t.scope.docId === null &&
        str(t.selection?.id) &&
        str(t.selection.recipientId))) &&
    (t.modelOverride === undefined ||
      (choice(t.modelOverride) &&
        str(t.modelOverride.serviceId) &&
        str(t.modelOverride.recipientId) &&
        str(t.modelOverride.baseModel) &&
        optional(t.modelOverride.baseEffort))) &&
    optional(t.scope.vaultId) &&
    optional(t.scope.docId) &&
    optional(t.noteVersion) &&
    Array.isArray(t.scope.vaultIds) &&
    t.scope.vaultIds.every(str) &&
    str(t.draft) &&
    Number.isInteger(t.cursor?.start) &&
    Number.isInteger(t.cursor?.end) &&
    ['forward', 'backward', 'none'].includes(t.cursor.direction) &&
    (t.scroll === null || Number.isFinite(t.scroll)) &&
    Number.isFinite(t.updatedAt) &&
    Array.isArray(t.references) &&
    t.references.every((r) => str(r?.text) && str(r.memoryId) && str(r.itemId) && str(r.version)) &&
    Array.isArray(t.turns) &&
    t.turns.every(
      (turn, index) =>
        turn?.question?.role === 'user' &&
        turn.answer?.role === 'assistant' &&
        str(turn.question.text) &&
        str(turn.answer.text) &&
        str(turn.answer.requestId) &&
        turn.answer.requestId === turn.question.requestId &&
        str(turn.recipientId) &&
        str(turn.serviceId) &&
        str(turn.serviceName) &&
        (turn.error === undefined || str(turn.error)) &&
        (turn.rejectedModel === undefined || choice(turn.rejectedModel)) &&
        (turn.appendTo === undefined || str(turn.appendTo)) &&
        (turn.state === 'interrupted' ||
          turn.state === 'complete' ||
          (turn.state === 'running' && index === t.turns.length - 1)) &&
        Array.isArray(turn.used) &&
        Array.isArray(turn.local) &&
        [...turn.used, ...turn.local].every(
          (n) =>
            str(n?.path) &&
            str(n.docId) &&
            str(n.vaultId) &&
            str(n.revision) &&
            optional(n.section),
        ) &&
        Array.isArray(turn.parents) &&
        turn.parents.every(str) &&
        Array.isArray(turn.memories) &&
        turn.memories.every((m) => str(m?.memoryId) && str(m.itemId) && str(m.version)),
    )
  );
}

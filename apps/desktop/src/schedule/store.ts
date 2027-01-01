import type { DesktopApi } from '../bridge';
import { displayDay } from './calendar';
import {
  change,
  emptySchedule,
  readSchedule,
  ScheduleError,
  type Change,
  type ScheduleData,
} from './model';

type Storage = Pick<DesktopApi, 'get' | 'put'>;
type Undo = { action: Extract<Change, { type: 'complete' | 'reschedule' }>; label: string };
interface Snapshot {
  data: ScheduleData | null;
  saving: boolean;
  toggling: string | null;
  error: { message: string; kind: 'save' | 'read'; blocksClose: boolean } | null;
  undo: Undo | null;
}

const key = 'agenda';
const changed = '日程已变化，请重新读取后再操作。';
const missing = '本机日程记录缺失，请检查备份后重新读取。';
const invalid = '无法读取本机日程，请检查数据和备份后重试。';
const stores = new WeakMap<Storage, ScheduleStore>();

export function scheduleStore(api: Storage) {
  let store = stores.get(api);
  if (!store) {
    store = new ScheduleStore(api);
    stores.set(api, store);
  }
  return store;
}

export async function flushSchedule(api: DesktopApi): Promise<boolean> {
  return scheduleStore(api).flush();
}

class ScheduleStore {
  private state: Snapshot = { data: null, saving: false, toggling: null, error: null, undo: null };
  private listeners = new Set<() => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private stored = false;
  private pending = 0;
  private toggles = 0;
  private drafts = new Set<symbol>();
  private destination: { projectId: string | null } | null = null;

  // The route callback has no arguments. Hand off the project shown in the summary once.
  showProject(projectId: string | null) {
    this.destination = { projectId };
  }
  takeDestination() {
    const destination = this.destination;
    this.destination = null;
    return destination;
  }

  constructor(private api: Storage) {}
  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private update(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  // Both summary surfaces and the full route use the same serialized queue.
  private enqueue<T>(run: () => Promise<T>) {
    const next = this.tail.then(run);
    this.tail = next.catch(() => undefined);
    return next;
  }

  guardDraft() {
    const id = Symbol();
    this.drafts.add(id);
    return () => {
      this.drafts.delete(id);
    };
  }

  async flush() {
    let tail;
    do {
      tail = this.tail;
      await tail;
    } while (tail !== this.tail);
    return !this.drafts.size && !this.state.saving && !this.state.error?.blocksClose;
  }

  private async read() {
    const value = await this.api.get<unknown>('schedule', key);
    if (value === null) {
      if (this.stored) throw new ScheduleError(missing);
      return emptySchedule();
    }
    this.stored = true;
    return readSchedule(value);
  }

  refresh = () =>
    this.enqueue(async () => {
      try {
        const data = await this.read();
        const same = JSON.stringify(data) === JSON.stringify(this.state.data);
        this.update({
          data: same ? this.state.data : data,
          undo: same ? this.state.undo : null,
          error: this.state.error?.kind === 'save' ? this.state.error : null,
        });
        return true;
      } catch (error) {
        this.update({
          error: {
            kind: 'read',
            blocksClose: !!this.state.error?.blocksClose,
            message: error instanceof ScheduleError ? error.message : invalid,
          },
        });
        return false;
      }
    });

  dismiss = () => {
    const { error } = this.state;
    if (error?.kind === 'save') this.update({ error: null });
    else if (error) this.update({ error: { ...error, blocksClose: false } });
    else this.update({ undo: null });
  };

  undo = () => {
    const { undo, data } = this.state;
    if (!undo || !data) return Promise.resolve(false);
    return this.commit(undo.action, data, true);
  };

  commit(action: Change, expected?: ScheduleData, undoing = false) {
    return this.queueWrite(action, expected, undoing);
  }

  // Only another gesture on the same leaf may join the in-flight write.
  toggle(id: string, expected: ScheduleData) {
    if (this.state.error?.kind === 'read' || this.state.data !== expected) return;
    if (this.state.saving) {
      if (this.state.toggling === id) this.toggles++;
      return;
    }
    this.toggles = 1;
    void this.queueWrite({ type: 'toggle', id }, expected, false);
  }

  private queueWrite(
    action: Change | { type: 'toggle'; id: string },
    expected: ScheduleData | undefined,
    undoing: boolean,
  ) {
    this.pending++;
    this.update({ saving: true, toggling: action.type === 'toggle' ? action.id : null });
    return this.enqueue(async () => {
      try {
        if (action.type !== 'toggle') return await this.write(action, expected, undoing);
        // Keep all reversals inside this queue slot so flush waits and failures stop the chain.
        const { id } = action;
        while (this.toggles > 0) {
          this.toggles--;
          const done = expected?.plans.find((plan) => plan.id === id)?.completedAt;
          const at = done ? null : new Date().toISOString();
          if (!(await this.write({ type: 'complete', id, at }, expected, false))) return false;
          expected = this.state.data!;
        }
        return true;
      } finally {
        this.pending--;
        this.update({ saving: this.pending > 0, toggling: null });
      }
    });
  }

  private async write(action: Change, expected: ScheduleData | undefined, undoing: boolean) {
    const { data, error } = this.state;
    let checking = false;
    try {
      if (!data || error?.kind === 'read') return false;
      if (expected && expected !== data) throw new ScheduleError(changed);
      const next = change(data, action);
      if (next === data) return true;
      let undo: Undo | null = null;
      if (!undoing && (action.type === 'complete' || action.type === 'reschedule')) {
        const before = data.plans.find((p) => p.id === action.id)!;
        undo =
          action.type === 'reschedule'
            ? {
                action: { ...action, date: before.date },
                label:
                  '已移至 ' +
                  displayDay(action.date, action.date.slice(0, 4) !== before.date.slice(0, 4)),
              }
            : {
                action: { ...action, at: before.completedAt },
                label: action.at ? '已完成' : '已重开',
              };
      }
      // Verify the local snapshot before replacing the single atomic document.
      checking = true;
      const disk = await this.read();
      if (JSON.stringify(disk) !== JSON.stringify(data)) throw new ScheduleError(changed);
      checking = false;
      await this.api.put('schedule', key, next);
      this.stored = true;
      this.update({ data: next, error: null, undo });
      return true;
    } catch (error) {
      const message =
        error instanceof ScheduleError
          ? error.message
          : checking
            ? invalid
            : (action.type === 'move'
                ? '排序保存失败，已恢复原顺序。'
                : undoing
                  ? '撤销失败，原日程未更改。'
                  : '保存失败，原日程未更改。') + '请检查本机存储后重试。';
      this.update({ error: { kind: checking ? 'read' : 'save', message, blocksClose: true } });
      return false;
    }
  }
}

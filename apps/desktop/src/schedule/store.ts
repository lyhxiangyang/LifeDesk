import type { DesktopApi } from '../bridge';
import {
  change,
  emptySchedule,
  readSchedule,
  ScheduleError,
  type Change,
  type ScheduleData,
} from './model';

type Storage = Pick<DesktopApi, 'get' | 'put'>;
type Undo = { action: Extract<Change, { type: 'complete' }>; label: string };
interface Snapshot {
  data: ScheduleData | null;
  saving: boolean;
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
  private state: Snapshot = { data: null, saving: false, error: null, undo: null };
  private listeners = new Set<() => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private stored = false;
  private pending = 0;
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
    this.pending++;
    this.update({ saving: true });
    return this.enqueue(async () => {
      const { data, error } = this.state;
      let checking = false;
      try {
        if (!data || error?.kind === 'read') return false;
        if (expected && expected !== data) throw new ScheduleError(changed);
        const next = change(data, action);
        let undo: Undo | null = null;
        if (action.type === 'complete' && !undoing) {
          const before = data.plans.find((p) => p.id === action.id)!;
          undo = {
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
                    ? '撤销失败，已保留原进度。'
                    : '保存失败，原日程未更改。') + '请检查本机存储后重试。';
        this.update({ error: { kind: checking ? 'read' : 'save', message, blocksClose: true } });
        return false;
      } finally {
        this.pending--;
        this.update({ saving: this.pending > 0 });
      }
    });
  }
}

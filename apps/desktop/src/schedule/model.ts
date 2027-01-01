import { validDay } from './calendar';

interface Item {
  id: string;
  title: string;
  description: string;
}

export interface Project extends Item {
  start: string;
  end: string;
  startTime: string;
  endTime: string;
}

export interface Plan extends Item {
  projectId: string | null;
  parentId: string | null;
  date: string;
  time: string;
  completedAt: string | null;
}

// Array order is authoritative within each sibling group. A null project is a standalone event.
export interface ScheduleData {
  version: 2;
  projects: Project[];
  plans: Plan[];
}

export function emptySchedule(): ScheduleData {
  return { version: 2, projects: [], plans: [] };
}

export class ScheduleError extends Error {}

function requireValid(
  condition: unknown,
  message = '日程数据不完整，请检查本机备份。',
): asserts condition {
  if (!condition) throw new ScheduleError(message);
}

function record(value: unknown): asserts value is Record<string, unknown> {
  requireValid(typeof value === 'object' && value !== null && !Array.isArray(value));
}

function knownFields(value: Record<string, unknown>, keys: string[]) {
  requireValid(
    Object.keys(value).every((key) => keys.includes(key)),
    '日程包含无法识别的字段，请检查应用版本和备份。',
  );
}

function optionalDate(value: unknown): asserts value is string {
  requireValid(
    typeof value === 'string' && (value === '' || validDay(value)),
    '请选择有效的日期。',
  );
}

function item(value: Record<string, unknown>, legacy: boolean): Item {
  const { id, title, description = legacy ? '' : undefined } = value;
  requireValid(typeof id === 'string' && !!id.trim() && typeof description === 'string');
  requireValid(typeof title === 'string' && !!title.trim(), '请填写标题。');
  return { id, title, description };
}

function optionalTime(time: unknown, date: string): asserts time is string {
  requireValid(
    typeof time === 'string' && (!time || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)),
    '请选择有效的时间。',
  );
  requireValid(!time || date, '请为时间选择日期。');
}

function project(value: unknown, legacy: boolean): Project {
  record(value);
  knownFields(value, ['id', 'title', 'description', 'start', 'end', 'startTime', 'endTime']);
  const {
    start,
    end,
    startTime = legacy ? '' : undefined,
    endTime = legacy ? '' : undefined,
  } = value;
  optionalDate(start);
  optionalDate(end);
  optionalTime(startTime, start);
  optionalTime(endTime, end);
  requireValid(
    !start || !end || start < end || (start === end && (!endTime || startTime <= endTime)),
    '结束不能早于开始。',
  );
  return { ...item(value, legacy), start, end, startTime, endTime };
}

function plan(value: unknown, legacy: boolean): Plan {
  record(value);
  knownFields(value, [
    'id',
    'title',
    'description',
    'projectId',
    'parentId',
    'date',
    'time',
    'completedAt',
  ]);
  const { projectId, parentId, date, time = legacy ? '' : undefined, completedAt } = value;
  requireValid(projectId === null || typeof projectId === 'string');
  requireValid(parentId === null || typeof parentId === 'string');
  optionalDate(date);
  optionalTime(time, date);
  requireValid(
    completedAt === null ||
      (typeof completedAt === 'string' &&
        Number.isFinite(Date.parse(completedAt)) &&
        new Date(completedAt).toISOString() === completedAt),
    '完成时间无效。',
  );
  return { ...item(value, legacy), projectId, parentId, date, time, completedAt };
}

export function readSchedule(value: unknown): ScheduleData {
  record(value);
  knownFields(value, ['version', 'projects', 'plans']);
  requireValid(
    value.version === 2 || value.version === 1,
    '无法识别日程版本，请检查应用版本和备份。',
  );
  requireValid(Array.isArray(value.projects) && Array.isArray(value.plans));
  const legacy = value.version === 1;
  const data: ScheduleData = {
    version: 2,
    projects: value.projects.map((entry) => project(entry, legacy)),
    plans: value.plans.map((entry) => plan(entry, legacy)),
  };
  const projects = new Set(data.projects.map((p) => p.id));
  const plans = new Map(data.plans.map((p) => [p.id, p]));
  requireValid(
    projects.size === data.projects.length && plans.size === data.plans.length,
    '日程中有重复的编号。',
  );
  for (const child of data.plans) {
    requireValid(!projects.has(child.id), '计划编号与项目重复。');
    requireValid(child.projectId === null || projects.has(child.projectId), '找不到所属项目。');
    let parentId = child.parentId;
    const ancestors = new Set([child.id]);
    while (parentId !== null) {
      requireValid(!ancestors.has(parentId), '上级不能是自己或下级计划。');
      ancestors.add(parentId);
      requireValid(ancestors.size <= 3, '计划最多分为三级，请选择其他上级。');
      const parent = plans.get(parentId);
      requireValid(
        parent && child.projectId !== null && child.projectId === parent.projectId,
        '上级须是同一项目中的计划。',
      );
      requireValid(parent.completedAt === null, '请先重开已完成的计划，再添加子计划。');
      parentId = parent.parentId;
    }
  }
  return data;
}

export interface Progress {
  done: number;
  total: number;
}

export function count(plans: Plan[]): Progress {
  return { done: plans.filter((p) => p.completedAt).length, total: plans.length };
}

export const percentage = ({ done, total }: Progress) =>
  total ? Math.round((100 * done) / total) : 0;

export function indexSchedule(data: ScheduleData) {
  const children = new Map<string | null, Plan[]>();
  for (const plan of data.plans) {
    const key = plan.parentId ?? plan.projectId;
    const list = children.get(key) ?? [];
    list.push(plan);
    children.set(key, list);
  }
  const under = (id: string | null) => children.get(id) ?? [];
  const progress = new Map<string, Progress>();
  const depth = new Map<string, number>();
  const height = new Map<string, number>();
  const leaves: Plan[] = [];
  function visit(plan: Plan, level: number): Progress {
    depth.set(plan.id, level);
    const subs = under(plan.id);
    let max = 0;
    const stats: Progress = { done: 0, total: 0 };
    if (!subs.length) {
      leaves.push(plan);
      stats.done = plan.completedAt ? 1 : 0;
      stats.total = 1;
    }
    for (const sub of subs) {
      const child = visit(sub, level + 1);
      stats.done += child.done;
      stats.total += child.total;
      max = Math.max(max, height.get(sub.id)!);
    }
    height.set(plan.id, max + 1);
    progress.set(plan.id, stats);
    return stats;
  }
  for (const p of data.projects) {
    const stats = { done: 0, total: 0 };
    for (const root of under(p.id)) {
      const child = visit(root, 1);
      stats.done += child.done;
      stats.total += child.total;
    }
    progress.set(p.id, stats);
  }
  under(null).forEach((root) => visit(root, 1));
  return {
    data,
    under,
    progress,
    depth,
    height,
    leaves,
    projects: new Map(data.projects.map((p) => [p.id, p])),
    plans: new Map(data.plans.map((p) => [p.id, p])),
  };
}

export type ScheduleIndex = ReturnType<typeof indexSchedule>;

export function branch(index: ScheduleIndex, id: string): Plan[] {
  return index.under(id).flatMap((child) => [child, ...branch(index, child.id)]);
}

export function parentsFor(index: ScheduleIndex, plan: Plan) {
  if (!plan.projectId) return [];
  const exclude = new Set([plan.id, ...branch(index, plan.id).map((p) => p.id)]);
  const levels = index.height.get(plan.id) ?? 1;
  return branch(index, plan.projectId).filter(
    (p) => !exclude.has(p.id) && index.depth.get(p.id)! + levels <= 3,
  );
}

export type Change =
  | { type: 'project'; value: Project }
  | { type: 'plan'; value: Plan }
  | { type: 'remove'; id: string }
  | { type: 'complete'; id: string; at: string | null }
  | { type: 'reschedule'; id: string; date: string }
  | { type: 'move'; id: string; to: number };

function upsert<T extends Item>(items: T[], entry: T) {
  return items.some((it) => it.id === entry.id)
    ? items.map((it) => (it.id === entry.id ? entry : it))
    : [...items, entry];
}

export function change(data: ScheduleData, action: Change): ScheduleData {
  const index = indexSchedule(data);
  if (action.type === 'project') {
    return readSchedule({ ...data, projects: upsert(data.projects, action.value) });
  }
  if (action.type === 'plan') {
    const value = action.value;
    const old = index.plans.get(value.id);
    requireValid(value.completedAt === (old?.completedAt ?? null), '请单独更新完成状态。');
    const moved = old && (value.parentId !== old.parentId || value.projectId !== old.projectId);
    const plans = moved ? data.plans.filter((p) => p.id !== value.id) : data.plans;
    return readSchedule({ ...data, plans: upsert(plans, value) });
  }
  if (action.type === 'remove') {
    requireValid(
      index.plans.has(action.id) || index.projects.has(action.id),
      '找不到要删除的项目或计划。',
    );
    const ids = new Set([action.id, ...branch(index, action.id).map((p) => p.id)]);
    return {
      ...data,
      projects: data.projects.filter((p) => !ids.has(p.id)),
      plans: data.plans.filter((p) => !ids.has(p.id)),
    };
  }
  const target = index.plans.get(action.id);
  requireValid(target, '计划已变动，请重新读取。');
  if (action.type === 'reschedule') {
    requireValid(target.date && validDay(action.date), '请选择有效的日期。');
    if (action.date === target.date) return data;
    return { ...data, plans: upsert(data.plans, { ...target, date: action.date }) };
  }
  if (action.type === 'complete') {
    requireValid(!index.under(target.id).length, '仅最下级计划可勾选完成。');
    return readSchedule({
      ...data,
      plans: upsert(data.plans, { ...target, completedAt: action.at }),
    });
  }
  const key = target.parentId ?? target.projectId;
  const order = index.under(key).slice();
  requireValid(
    Number.isInteger(action.to) && action.to >= 0 && action.to < order.length,
    '排序位置无效。',
  );
  order.splice(order.indexOf(target), 1);
  order.splice(action.to, 0, target);
  let position = 0;
  return {
    ...data,
    plans: data.plans.map((p) => ((p.parentId ?? p.projectId) === key ? order[position++] : p)),
  };
}

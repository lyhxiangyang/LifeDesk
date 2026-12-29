import type { Plan } from './model';

const pad = (n: number) => String(n).padStart(2, '0');

export function localDay(at = new Date()) {
  return [
    String(at.getFullYear()).padStart(4, '0'),
    pad(at.getMonth() + 1),
    pad(at.getDate()),
  ].join('-');
}

export function validDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000')) return false;
  const date = new Date(day + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(day);
}

// Calendar arithmetic on civil dates. Midnight and even the length of a day vary by zone.
export function shift(day: string, days: number) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  const value = date.toISOString().slice(0, 10);
  return validDay(value) ? value : day;
}

export function displayDay(day: string, year = false) {
  const [y, m, d] = day.split('-');
  return (year ? y + ' 年 ' : '') + Number(m) + ' 月 ' + Number(d) + ' 日';
}

export function shortDay(day: string, today: string, relative = false) {
  if (!day) return '未排期';
  if (day === today) return '今天';
  if (relative && day === shift(today, 1)) return '明天';
  if (relative && day === shift(today, -1)) return '昨天';
  return day.slice(day.slice(0, 4) === today.slice(0, 4) ? 5 : 0).replaceAll('-', '/');
}

export function dueText(plan: Plan, today: string) {
  return [shortDay(plan.date, today), plan.time].filter(Boolean).join(' ');
}

export type Group = { title: string; plans: Plan[] };

export function byDate(a: Plan, b: Plan) {
  if (a.date === b.date) return a.time.localeCompare(b.time);
  return (a.date || '~') < (b.date || '~') ? -1 : 1;
}

export function completionDay(plan: Plan) {
  return plan.completedAt ? localDay(new Date(plan.completedAt)) : '';
}

export function upcoming(leaves: Plan[], today: string): Group[] {
  const first = shift(today, -2);
  const last = shift(today, 7);
  const overdue: Plan[] = [],
    current: Plan[] = [],
    future: Plan[] = [],
    recent: Plan[] = [];
  for (const plan of leaves) {
    if (!plan.date) continue;
    if (plan.completedAt) {
      const day = completionDay(plan);
      if (day === today) current.push(plan);
      else if (first <= day && day < today) recent.push(plan);
    } else if (plan.date < today) overdue.push(plan);
    else if (plan.date === today) current.push(plan);
    else if (plan.date <= last) future.push(plan);
  }
  return [
    { title: '逾期未完成', plans: overdue.sort(byDate) },
    { title: '今天 · ' + displayDay(today), plans: current.sort(byDate) },
    { title: '未来七天', plans: future.sort(byDate) },
    {
      title: '前两天已完成',
      plans: recent.sort((a, b) => b.completedAt!.localeCompare(a.completedAt!)),
    },
  ].filter((group) => group.plans.length);
}

export type DateFilter = 'recent' | 'all' | 'undated' | 'day';

export function dateGroups(plans: Plan[], filter: DateFilter, day: string): Group[] {
  const groups = new Map<string, Plan[]>();
  for (const plan of [...plans].sort(byDate)) {
    if ((filter === 'day' && plan.date !== day) || (filter === 'undated' && plan.date)) continue;
    const group = groups.get(plan.date) ?? [];
    group.push(plan);
    groups.set(plan.date, group);
  }
  return Array.from(groups, ([date, plans]) => ({
    title: date ? displayDay(date, true) : '未排期',
    plans,
  }));
}

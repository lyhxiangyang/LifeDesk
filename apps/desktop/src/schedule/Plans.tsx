import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { displayDay, dueText, type Group } from './calendar';
import { count, percentage, type Plan, type Project, type ScheduleIndex } from './model';
import { Check } from './Common';
import { isPlainClick, useRecent, type Agenda } from './hooks';
import { makePlan, makeProject, type EditorEntry } from './Editor';
import { OrderList } from './OrderList';
import styles from './schedule.module.css';
import down from './icons/down.svg';
import edit from './icons/write.svg';
import plus from './icons/plus.svg';
import create from './icons/create.svg';
import forward from './icons/forward.svg';
import calendar from './icons/calendar.svg';
import date from './icons/date.svg';

export interface ViewProps {
  agenda: Agenda;
  index: ScheduleIndex;
  open: (entry: EditorEntry, action?: 'delete') => void;
}

function EditButton({ value, open }: { value: EditorEntry; open: ViewProps['open'] }) {
  return (
    <button
      type="button"
      title={'编辑「' + value.title + '」'}
      className={styles.edit}
      aria-label={'编辑「' + value.title + '」'}
      onClick={() => open(value)}
    >
      <img src={edit} alt="" />
    </button>
  );
}

interface GroupsProps extends ViewProps {
  groups: Group[];
  pin?: (plan: Plan | null) => void;
  showProject?: (id: string | null, planId: string) => void;
}
export function Recent({
  plans,
  ...props
}: Omit<GroupsProps, 'groups' | 'pin'> & { plans: Plan[] }) {
  const { groups, pin } = useRecent(props.agenda, plans);
  return <Groups {...props} groups={groups} pin={pin} />;
}

export function Groups({ agenda, index, groups, pin, showProject, open }: GroupsProps) {
  if (groups.length === 0)
    return <p className={styles.hint}>{pin ? '近期暂无日程' : '没有符合条件的日程'}</p>;
  return (
    <>
      {groups.map((group) => {
        const stats = count(group.plans.filter((p) => !index.under(p.id).length));
        return (
          <section className={styles.group} key={group.title}>
            <header>
              <h3>{group.title}</h3>
              {!!stats.total && (
                <span>
                  <b>{stats.done}</b> / {stats.total} 已完成
                </span>
              )}
            </header>
            {group.plans.map((plan) => {
              const parent = index.under(plan.id).length > 0;
              const project = plan.projectId && index.projects.get(plan.projectId);
              const progress = index.progress.get(plan.id)!;
              return (
                <div key={plan.id} className={styles.row}>
                  {parent ? (
                    <button
                      type="button"
                      className={styles.parent}
                      onClick={(event) =>
                        isPlainClick(event) && showProject?.(plan.projectId, plan.id)
                      }
                    >
                      <span>{plan.title}</span>
                      <small>
                        {progress.done} / {progress.total}
                      </small>
                    </button>
                  ) : (
                    <Check {...{ plan, agenda, pin }} />
                  )}
                  {showProject && (
                    <button
                      className={styles.origin}
                      type="button"
                      onClick={() => showProject(plan.projectId, plan.id)}
                      title={project ? project.title : '独立日程'}
                    >
                      {project ? project.title : '独立日程'}
                    </button>
                  )}
                  <EditButton value={plan} open={open} />
                </div>
              );
            })}
          </section>
        );
      })}
    </>
  );
}

interface TreeProps extends ViewProps {
  active: boolean;
  owner: string | null;
  collapsed: Set<string>;
  fold: (id: string) => void;
}

function Tree(props: TreeProps) {
  const { agenda, index, active, owner, collapsed, fold, open } = props;
  return (
    <OrderList
      items={index.under(owner)}
      active={active}
      disabled={agenda.saving || agenda.error?.kind === 'read'}
      move={(id, to) => agenda.store.commit({ type: 'move', id, to }, index.data)}
    >
      {(plan, handle) => {
        const level = index.depth.get(plan.id)!;
        const parent = index.under(plan.id).length > 0;
        const stats = index.progress.get(plan.id)!;
        const expanded = !collapsed.has(plan.id);
        return (
          <>
            <div
              className={styles.row}
              data-parent={parent || undefined}
              data-row={plan.id}
              style={{ paddingLeft: (level - 1) * 16 }}
            >
              {handle}
              {parent ? (
                <button
                  className={styles.parent}
                  type="button"
                  aria-expanded={expanded}
                  title={plan.description || plan.title}
                  onClick={(event) => event.detail <= 1 && isPlainClick(event) && fold(plan.id)}
                >
                  <img src={down} alt="" />
                  <span>{plan.title}</span>
                  {plan.date && <small>{dueText(plan, agenda.today)}</small>}
                  <small>
                    {stats.done} / {stats.total}
                  </small>
                </button>
              ) : (
                <Check {...{ plan, agenda }} />
              )}
              {plan.projectId && level < 3 && (
                <button
                  type="button"
                  className={styles.child}
                  title="新建子计划"
                  aria-label={'在「' + plan.title + '」下新建子计划'}
                  onClick={() => open(makePlan(plan.projectId, plan.id))}
                >
                  <img src={plus} alt="" />
                </button>
              )}
              <EditButton value={plan} open={open} />
            </div>
            {parent && expanded && <Tree {...props} owner={plan.id} />}
          </>
        );
      }}
    </OrderList>
  );
}

function projectDates(project: Project) {
  const { start, end, startTime, endTime } = project;
  const startLabel = start && [displayDay(start, true), startTime].filter(Boolean).join(' ');
  const endLabel = end && [displayDay(end, true), endTime].filter(Boolean).join(' ');
  if (start && end) return startLabel + ' 至 ' + endLabel;
  return start ? '开始于 ' + startLabel : end ? '截止于 ' + endLabel : '';
}

export interface Target {
  id: string;
}

interface ProjectProps extends ViewProps {
  project: Project | undefined;
  active: boolean;
  reveal: Target | null;
  showDates: () => void;
  showStandalone: () => void;
}

function Empty({
  children,
  label,
  click,
}: {
  children: ReactNode;
  label: string;
  click: () => void;
}) {
  return (
    <div className={styles.empty}>
      {children}
      <button type="button" className={styles.primary} onClick={click}>
        <img src={create} alt="" />
        {label}
      </button>
    </div>
  );
}

export function ProjectView(props: ProjectProps) {
  const { index, agenda, project, open, active, showDates, showStandalone, reveal } = props;
  const owner = project?.id ?? null;
  const plans = index.under(owner);
  const leaves = index.leaves.filter((p) => p.projectId === owner);
  const stats = owner === null ? count(leaves) : index.progress.get(owner)!;
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const area = useRef<HTMLElement>(null);
  const range = project && projectDates(project);
  const newPlan = () => open(makePlan(owner, null, project ? '' : agenda.today));
  const empty = !plans.length;
  const first = !index.data.projects.length && !index.data.plans.length;
  const fold = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
  };
  useLayoutEffect(() => {
    if (!reveal) return;
    const plan = index.plans.get(reveal.id);
    if (!plan || plan.projectId !== owner) return;
    const next = new Set(collapsed);
    let parent = plan.parentId;
    while (parent) {
      next.delete(parent);
      parent = index.plans.get(parent)?.parentId ?? null;
    }
    if (next.size !== collapsed.size) setCollapsed(next);
    const frame = requestAnimationFrame(() => {
      const rows = area.current?.querySelectorAll<HTMLElement>('[data-row]');
      const row = rows && Array.from(rows).find((row) => row.dataset.row === reveal.id);
      row?.scrollIntoView({ block: 'nearest' });
      row
        ?.querySelector<HTMLButtonElement>('[role=checkbox],[aria-expanded]')
        ?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);

  return (
    <>
      <section
        ref={area}
        className={styles.plans}
        data-schedule-scroll=""
        data-empty={empty || undefined}
      >
        {!first && (
          <header className={styles.heading}>
            <h2>{project ? project.title : '独立日程'}</h2>
            {project && <EditButton value={project} open={open} />}
            {!empty && (
              <button type="button" className={styles.link} onClick={newPlan}>
                <img src={plus} alt="" />
                {project ? '新建计划' : '添加日程'}
              </button>
            )}
          </header>
        )}
        {!!stats.total && (
          <div className={styles.stats}>
            已完成 <b>{stats.done}</b> / {stats.total} <span>·</span> <b>{percentage(stats)} %</b>
          </div>
        )}
        {project?.description && <p className={styles.description}>{project.description}</p>}
        {empty && range && <p className={styles.hint}>{range}</p>}
        {!first && <div className={styles.rule} />}
        {first ? (
          <Empty label="新建项目" click={() => open(makeProject())}>
            暂无项目
            <button type="button" className={styles.link} onClick={newPlan}>
              添加独立日程
            </button>
          </Empty>
        ) : empty ? (
          <Empty label={project ? '新建计划' : '添加日程'} click={newPlan}>
            {project ? '暂无计划' : '暂无独立日程'}
          </Empty>
        ) : (
          <Tree {...{ index, agenda, active, owner, collapsed, fold, open }} />
        )}
        {!empty && range && (
          <div className={styles.range}>
            <img src={date} alt="" />
            {range}
          </div>
        )}
      </section>
      {!empty && project && (
        <aside className={styles.recent}>
          <header className={styles.heading}>
            <h2>近期与未来</h2>
            <button className={styles.link} type="button" onClick={showDates}>
              <img src={forward} alt="" />
              按日期查看
            </button>
          </header>
          <Recent {...{ agenda, index, open }} plans={leaves} />
          <button className={styles.standalone} type="button" onClick={showStandalone}>
            <img src={calendar} alt="" />
            查看独立日程
          </button>
        </aside>
      )}
    </>
  );
}

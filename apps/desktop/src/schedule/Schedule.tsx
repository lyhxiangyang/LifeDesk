import { useLayoutEffect, useState } from 'react';
import { SidePane, useNavigation, useNavigationLock } from '../shell/Navigation';
import type { DesktopApi } from '../bridge';
import { isPlainClick, useSchedule, type Agenda } from './hooks';
import { displayDay, dueText } from './calendar';
import { percentage, type ScheduleIndex } from './model';
import { Bar, completion, Feedback } from './Common';
import { Editor, makePlan, makeProject, type EditorEntry } from './Editor';
import { Dates, type DateView } from './Dates';
import { ProjectView, type Target } from './Plans';
import styles from './schedule.module.css';
import write from './icons/write.svg';
import add from './icons/add.svg';
import create from './icons/create.svg';
import calendar from './icons/calendar.svg';

export interface ScheduleProps {
  api: DesktopApi;
  active: boolean;
  goHome: (vaultId?: string) => void;
  newChat: () => void;
}

type Scope = string | null | undefined;
interface Navigation {
  dated: boolean;
  selected: Scope;
  select: (scope: Scope) => void;
  index: ScheduleIndex;
}

function Sidebar({
  index,
  dated,
  selected,
  select,
  agenda,
  open,
}: Navigation & {
  agenda: Agenda;
  open: (entry: EditorEntry) => void;
}) {
  const { today } = agenda;
  return (
    <nav className={styles.sidebar} aria-label="项目与独立日程">
      {dated && (
        <button
          className={styles.project}
          type="button"
          aria-pressed={selected === undefined}
          onClick={() => select(undefined)}
        >
          全部日程
        </button>
      )}
      <h3>我的项目</h3>
      <button type="button" className={styles.link} onClick={() => open(makeProject())}>
        <img src={add} alt="" />
        新建项目
      </button>
      {index.data.projects.map((project) => {
        const stats = index.progress.get(project.id)!;
        return (
          <button
            className={styles.project}
            key={project.id}
            type="button"
            aria-pressed={project.id === selected}
            onClick={() => select(project.id)}
          >
            <span>
              <span>{project.title}</span>
              {!!stats.total && (
                <small>
                  {stats.done} / {stats.total}
                </small>
              )}
            </span>
            {!stats.total ? (
              <small>暂无计划</small>
            ) : (
              selected === project.id && (
                <>
                  <Bar stats={stats} />
                  <small>已完成 {percentage(stats)}%</small>
                </>
              )
            )}
          </button>
        );
      })}
      <div className={styles.rule} />
      <button
        className={styles.scope}
        type="button"
        aria-pressed={selected === null}
        onClick={() => select(null)}
      >
        独立日程
      </button>
      {index.under(null).map((plan) => {
        const { title, hint } = completion(agenda, plan, () => open(plan));
        return (
          <button
            key={plan.id}
            type="button"
            className={styles.event}
            {...title}
            title={plan.title + ' · ' + hint}
          >
            <img src={calendar} alt="" />
            <span data-done={!!plan.completedAt}>{plan.title}</span>
            <small>{dueText(plan, today)}</small>
          </button>
        );
      })}
      <time dateTime={today}>
        {displayDay(today, true)} 周{'日一二三四五六'[new Date(today + 'T00:00:00Z').getUTCDay()]}
      </time>
    </nav>
  );
}

function Selector({ index, dated, selected, select }: Navigation) {
  return (
    <select
      aria-label="选择项目或独立日程"
      className={styles.selectScope}
      value={selected === undefined ? 'all' : selected === null ? 'event' : 'id:' + selected}
      onChange={(event) => {
        const value = event.target.value;
        select(value === 'all' ? undefined : value === 'event' ? null : value.slice(3));
      }}
    >
      {dated && <option value="all">全部日程</option>}
      {index.data.projects.map((project) => (
        <option key={project.id} value={'id:' + project.id}>
          {project.title}
        </option>
      ))}
      <option value="event">独立日程</option>
    </select>
  );
}

export function Schedule(props: ScheduleProps) {
  const { api, active, goHome, newChat } = props;
  const frame = useNavigation();
  const agenda = useSchedule(api, active);
  const { index, today } = agenda;
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [dated, setDated] = useState(false);
  const [noticeAbove, setNoticeAbove] = useState(false);
  const [dates, setDates] = useState<DateView>({ scope: undefined, filter: 'month' });
  const [current, setCurrent] = useState<Scope>();
  const [entry, setEntry] = useState<{ entry: EditorEntry; deleteOnly: boolean } | null>(null);
  useNavigationLock(active && !!entry);
  const [target, reveal] = useState<Target | null>(null);
  const windows = typeof navigator !== 'undefined' && navigator.platform.startsWith('Win');
  const project =
    current === null
      ? undefined
      : (current && index?.projects.get(current)) || index?.data.projects[0];
  const owner = project?.id ?? null;
  const scope = dates.scope && !index?.projects.has(dates.scope) ? undefined : dates.scope;
  const selected = dated ? scope : owner;
  const locked = !index || agenda.saving || agenda.error?.kind === 'read';

  const open = (item: EditorEntry, action?: 'delete') => {
    if (locked) return;
    frame?.close();
    setEntry({ entry: item, deleteOnly: action === 'delete' });
  };
  function showProject(id: Scope, planId?: string) {
    setCurrent(id);
    reveal(planId ? { id: planId } : null);
    setDated(false);
  }
  useLayoutEffect(() => {
    if (active) {
      const intent = agenda.store.takeDestination();
      if (intent) showProject(intent.projectId);
    }
  }, [active, agenda.store]);
  function select(id: Scope) {
    frame?.close();
    if (dated) setDates({ ...dates, scope: id, unscheduled: false });
    else showProject(id);
  }
  function saved(value: EditorEntry, removed: boolean) {
    setEntry(null);
    if ('projectId' in value) {
      if (!removed && !dated) showProject(value.projectId, value.id);
      if (!removed && dated) {
        if (dates.filter === 'month') {
          setDates({ ...dates, day: value.date || dates.day, unscheduled: !value.date });
          return;
        }
        const filter = !value.date ? 'undated' : 'day';
        setDates({
          scope: scope === undefined ? undefined : value.projectId,
          day: value.date || undefined,
          filter,
        });
      }
    } else if (!removed) showProject(value.id);
    else if (owner === value.id) setCurrent(undefined);
  }
  const navigation = index && { index, dated, selected, select };
  const month = dated && dates.filter === 'month';
  function addPlan() {
    const day =
      month || (dated && dates.filter === 'day')
        ? (dates.day ?? today)
        : dated && dates.filter === 'undated'
          ? ''
          : today;
    open(makePlan(month ? (scope ?? null) : null, null, day));
  }

  return (
    <div className={styles.shell} data-win={windows || undefined}>
      <SidePane page="schedule" add={addPlan} disabled={locked}>
        <div className={styles.shell + ' ' + styles.side} data-win={windows || undefined}>
          {navigation && <Sidebar {...navigation} agenda={agenda} open={open} />}
        </div>
      </SidePane>
      <header className={styles.toolbar} data-month={month}>
        {month ? <div ref={setToolbar} className={styles.monthControls} /> : <h1>日程</h1>}
        <div className={styles.views} role="group" aria-label="日程视图">
          <button type="button" aria-pressed={dated} onClick={() => setDated(true)}>
            按日期
          </button>
          <button
            type="button"
            aria-pressed={!dated}
            onClick={() => showProject(dated && scope !== undefined ? scope : current)}
          >
            按项目
          </button>
        </div>
        {navigation && <Selector {...navigation} />}
        <div className={styles.actions}>
          {frame?.compact && (
            <>
              <button
                type="button"
                className={styles.add}
                aria-label="添加日程"
                title="添加日程"
                disabled={locked}
                onClick={addPlan}
              >
                <img src={add} alt="" />
                <span>
                  添加<span>日程</span>
                </span>
              </button>
              <button
                type="button"
                className={styles.primary}
                aria-label="新建项目"
                title="新建项目"
                disabled={locked}
                onClick={() => open(makeProject())}
              >
                <img src={create} alt="" />
                <span>新建项目</span>
              </button>
            </>
          )}
          <button
            type="button"
            className={styles.write}
            onClick={newChat}
            aria-label="记下新知识"
            title="记下新知识"
          >
            <img src={write} alt="" />
          </button>
        </div>
      </header>
      {index && navigation ? (
        <div
          className={styles.workspace}
          onClickCapture={(event) => {
            if (!month || !isPlainClick(event)) return;
            const button = (event.target as Element).closest('button[data-gesture]');
            if (button) {
              const bottom = event.currentTarget.getBoundingClientRect().bottom;
              setNoticeAbove(bottom - button.getBoundingClientRect().bottom < 64);
            }
          }}
        >
          {dated ? (
            <Dates
              {...{ agenda, index, open, showProject, toolbar }}
              noticeAbove={setNoticeAbove}
              view={{ ...dates, scope }}
              setView={setDates}
            />
          ) : (
            <ProjectView
              key={owner === null ? 'independent' : 'project:' + owner}
              {...{ agenda, index, open, project }}
              active={active && !entry && !frame?.drawer}
              reveal={target}
              showStandalone={() => showProject(null)}
              showDates={() => {
                setDates({ scope: owner, day: dates.day, filter: 'month' });
                setDated(true);
              }}
            />
          )}
          {month && (agenda.error || agenda.undo || agenda.saving) && (
            <footer
              className={styles.status}
              data-month="true"
              data-above={noticeAbove}
              data-unscheduled={dates.unscheduled}
            >
              <Feedback agenda={agenda} />
            </footer>
          )}
        </div>
      ) : (
        <div className={styles.empty} aria-busy={!agenda.error}>
          {!agenda.error && <div className={styles.placeholder} aria-hidden="true" />}
          <Feedback agenda={agenda} />
          {agenda.error && (
            <button type="button" className={styles.link} onClick={() => goHome()}>
              返回知识库
            </button>
          )}
        </div>
      )}
      {index && !month && (
        <footer className={styles.status}>
          <Feedback agenda={agenda} />
          <span>仅本机保存</span>
        </footer>
      )}
      {entry && index && (
        <Editor {...entry} {...{ agenda, index, active, saved }} close={() => setEntry(null)} />
      )}
    </div>
  );
}

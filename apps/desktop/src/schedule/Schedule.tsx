import { useLayoutEffect, useState } from 'react';
import type { DesktopApi } from '../bridge';
import { useSchedule } from './hooks';
import { displayDay, dueText } from './calendar';
import { percentage, type ScheduleIndex } from './model';
import { Bar, Feedback } from './Common';
import { Editor, makePlan, makeProject, type EditorEntry } from './Editor';
import { Dates, type DateView } from './Dates';
import { ProjectView, type Target } from './Plans';
import styles from './schedule.module.css';
import settings from './icons/settings.svg';
import brand from './icons/brand.svg';
import menu from './icons/menu.svg';
import sidebar from './icons/sidebar.svg';
import library from './icons/library.svg';
import schedule from './icons/schedule.svg';
import search from './icons/search.svg';
import write from './icons/write.svg';
import back from './icons/back.svg';
import add from './icons/add.svg';
import create from './icons/create.svg';
import calendar from './icons/calendar.svg';

export interface ScheduleProps {
  api: DesktopApi;
  active: boolean;
  goHome: (vaultId?: string) => void;
  newChat: () => void;
  openSettings: (section?: string) => void;
  globalSearch: () => void;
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
  today,
  open,
}: Navigation & {
  today: string;
  open: (entry: EditorEntry) => void;
}) {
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
      {index.data.projects.length === 0 && (
        <button type="button" className={styles.link} onClick={() => open(makeProject())}>
          新建第一个项目
        </button>
      )}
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
      {index.under(null).map((plan) => (
        <button key={plan.id} type="button" className={styles.event} onClick={() => open(plan)}>
          <img src={calendar} alt="" />
          <span data-done={!!plan.completedAt}>{plan.title}</span>
          <small>{dueText(plan, today)}</small>
        </button>
      ))}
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
  const { api, active, goHome, openSettings, globalSearch, newChat } = props;
  const agenda = useSchedule(api, active);
  const { index, today } = agenda;
  const [aside, toggleAside] = useState(true);
  const [dated, setDated] = useState(false);
  const [dates, setDates] = useState<DateView>({ scope: undefined, filter: 'recent' });
  const [current, setCurrent] = useState<Scope>();
  const [entry, setEntry] = useState<EditorEntry | null>(null);
  const [target, reveal] = useState<Target | null>(null);
  const windows = typeof navigator !== 'undefined' && navigator.platform.startsWith('Win');
  const shortcut = windows ? 'Ctrl+' : '⌘';
  const project =
    current === null
      ? undefined
      : (current && index?.projects.get(current)) || index?.data.projects[0];
  const owner = project?.id ?? null;
  const scope = dates.scope && !index?.projects.has(dates.scope) ? undefined : dates.scope;
  const selected = dated ? scope : owner;
  const locked = !index || agenda.saving || agenda.error?.kind === 'read';

  const open = (item: EditorEntry) => {
    if (!locked) setEntry(item);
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
    if (dated) setDates({ ...dates, scope: id });
    else showProject(id);
  }
  function saved(value: EditorEntry, removed: boolean) {
    setEntry(null);
    if ('projectId' in value) {
      if (!removed && !dated) showProject(value.projectId, value.id);
      if (!removed && dated) {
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
  return (
    <div className={styles.shell} data-win={windows || undefined} data-aside={aside}>
      <header className={styles.top}>
        {!windows && (
          <span className={styles.brand}>
            <img src={brand} alt="" />
            LifeDesk<span>知行空间</span>
          </span>
        )}
        <button
          type="button"
          className={styles.drawer}
          aria-pressed={aside}
          aria-label="显示项目侧栏"
          onClick={() => toggleAside(!aside)}
          title="切换项目侧栏"
        >
          <img src={windows ? menu : sidebar} alt="" />
        </button>
        <nav aria-label="主导航">
          <button type="button" onClick={() => goHome()}>
            <img src={library} alt="" />
            知识库
          </button>
          <span aria-current="page">
            <img src={schedule} alt="" />
            日程
          </span>
        </nav>
        <button
          type="button"
          className={styles.search}
          onClick={globalSearch}
          aria-label="搜索所有知识库"
        >
          <img src={search} alt="" />
          <span>搜索所有知识库</span>
          <kbd>{shortcut}K</kbd>
        </button>
        <button type="button" onClick={() => openSettings()} aria-label="设置" title="设置">
          <img src={settings} alt="" />
        </button>
        <button type="button" className={styles.write} onClick={newChat} aria-label="记下新知识">
          <img src={write} alt="" />
          <span>记下新知识</span>
          <kbd>{shortcut}N</kbd>
        </button>
      </header>
      <header className={styles.toolbar}>
        <h1>日程</h1>
        <div className={styles.tabs} role="group" aria-label="日程视图">
          <button
            type="button"
            aria-pressed={!dated}
            onClick={() => showProject(dated && scope !== undefined ? scope : current)}
          >
            按项目
          </button>
          <button type="button" aria-pressed={dated} onClick={() => setDated(true)}>
            按日期
          </button>
        </div>
        {navigation && <Selector {...navigation} />}
        <div className={styles.actions}>
          <button type="button" className={styles.back} onClick={() => goHome()}>
            <img src={back} alt="" />
            返回知识库
          </button>
          <button
            type="button"
            className={styles.add}
            disabled={locked}
            onClick={() =>
              open(
                makePlan(
                  null,
                  null,
                  dated && dates.filter === 'day'
                    ? (dates.day ?? today)
                    : dated && dates.filter === 'undated'
                      ? ''
                      : today,
                ),
              )
            }
          >
            <img src={add} alt="" />
            添加日程
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={locked}
            onClick={() => open(makeProject())}
          >
            <img src={create} alt="" />
            新建项目
          </button>
        </div>
      </header>
      {index && navigation ? (
        <div className={styles.workspace}>
          {aside && <Sidebar {...navigation} today={today} open={open} />}
          {dated ? (
            <Dates
              {...{ agenda, index, open, showProject }}
              view={{ ...dates, scope }}
              setView={setDates}
            />
          ) : (
            <ProjectView
              key={owner === null ? 'independent' : 'project:' + owner}
              {...{ agenda, index, open, project }}
              active={active && !entry}
              reveal={target}
              showStandalone={() => showProject(null)}
              showDates={() => {
                setDates({ ...dates, scope: owner, filter: 'recent' });
                setDated(true);
              }}
            />
          )}
        </div>
      ) : (
        <div className={styles.empty}>
          <Feedback agenda={agenda} />
        </div>
      )}
      <footer className={styles.status}>
        {index && <Feedback agenda={agenda} />}
        <span>仅本机保存</span>
      </footer>
      {entry && index && (
        <Editor {...{ entry, agenda, index, active, saved }} close={() => setEntry(null)} />
      )}
    </div>
  );
}

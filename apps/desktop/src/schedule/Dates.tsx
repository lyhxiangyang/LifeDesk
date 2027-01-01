import { useState } from 'react';
import { dateGroups, shift, validDay, type DateFilter } from './calendar';
import { Month } from './Month';
import { Groups, Recent, type ViewProps } from './Plans';
import { makePlan } from './Editor';
import back from './icons/back.svg';
import forward from './icons/forward.svg';
import plus from './icons/plus.svg';
import styles from './schedule.module.css';

export interface DateView {
  scope: string | null | undefined;
  filter: DateFilter | 'month';
  day?: string;
  unscheduled?: boolean;
}

interface DatesProps extends ViewProps {
  toolbar?: HTMLElement | null;
  noticeAbove: (above: boolean) => void;
  view: DateView;
  setView: (next: DateView) => void;
  showProject: (id: string | null, planId: string) => void;
}

const filters = [
  ['recent', '近期'],
  ['day', '单日'],
  ['all', '全部'],
  ['undated', '未排期'],
] as const;

export function Dates({
  view,
  setView,
  showProject,
  agenda,
  index,
  open,
  toolbar,
  noticeAbove,
}: DatesProps) {
  const { scope, filter } = view;
  const day = view.day ?? agenda.today;
  const [list, setList] = useState<DateFilter>();
  if (filter === 'month') {
    return (
      <Month
        {...{ scope, day, agenda, index, open, toolbar, noticeAbove }}
        select={(day) => setView({ scope, filter, day })}
        returning={!!list}
        unscheduled={view.unscheduled}
        showList={(filter = list ?? 'recent') => setView({ scope, filter, day: view.day })}
      />
    );
  }
  const selectDay = (day?: string) => setView({ ...view, day, filter: 'day' });
  const recent = filter === 'recent';
  const plans = (recent ? index.leaves : index.data.plans).filter(
    (p) => scope === undefined || p.projectId === scope,
  );
  return (
    <section className={styles.dates}>
      <header className={styles.heading}>
        <h2>
          {scope === undefined
            ? '全部日程'
            : scope === null
              ? '独立日程'
              : index.projects.get(scope)?.title}
        </h2>
        <button
          type="button"
          className={styles.link}
          onClick={() =>
            open(
              makePlan(
                scope ?? null,
                null,
                filter === 'day' ? day : filter === 'undated' ? '' : agenda.today,
              ),
            )
          }
        >
          <img src={plus} alt="" />
          {scope ? '新建计划' : '添加日程'}
        </button>
      </header>
      <nav className={styles.dateNav} aria-label="日期范围">
        <div className={styles.tabs}>
          <button
            autoFocus
            type="button"
            onClick={() => {
              setList(filter);
              setView({ ...view, filter: 'month' });
            }}
          >
            月历
          </button>
          {filters.map(([value, title]) => (
            <button
              type="button"
              key={value}
              aria-pressed={filter === value}
              onClick={() => setView({ ...view, filter: value })}
            >
              {title}
            </button>
          ))}
        </div>
        <div className={styles.days}>
          <button type="button" aria-label="前一天" onClick={() => selectDay(shift(day, -1))}>
            <img src={back} alt="" />
          </button>
          <input
            type="date"
            aria-label="查看日期"
            min="0001-01-01"
            max="9999-12-31"
            value={day}
            onChange={(e) => {
              if (validDay(e.target.value)) selectDay(e.target.value);
            }}
          />
          <button type="button" aria-label="后一天" onClick={() => selectDay(shift(day, 1))}>
            <img src={forward} alt="" />
          </button>
          <button className={styles.link} type="button" onClick={() => selectDay()}>
            今天
          </button>
        </div>
      </nav>
      {recent ? (
        <Recent {...{ agenda, index, open, plans, showProject }} />
      ) : (
        <Groups {...{ agenda, index, open, showProject }} groups={dateGroups(plans, filter, day)} />
      )}
    </section>
  );
}

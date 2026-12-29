import { useState } from 'react';
import type { DesktopApi } from '../bridge';
import { upcoming } from './calendar';
import { useSchedule } from './hooks';
import { Bar, Check, Feedback } from './Common';
import down from './icons/down.svg';
import styles from './schedule.module.css';

export interface HomeScheduleProps {
  api: DesktopApi;
  active: boolean;
  goSchedule: () => void;
}

export function HomeSchedule({ api, active, goSchedule }: HomeScheduleProps) {
  const agenda = useSchedule(api, active);
  const { today, index } = agenda;
  const [collapsed, collapse] = useState(false);
  const [expanded, expand] = useState(false);
  const groups = upcoming(index?.leaves ?? [], today);
  const plans = groups.flatMap((group) => group.plans);
  const ordered = [...plans.filter((p) => !p.completedAt), ...plans.filter((p) => p.completedAt)];
  const showDetails = expanded && plans.length > 2;
  const first = ordered.find((plan) => plan.projectId);
  const project = first?.projectId ? index?.projects.get(first.projectId) : index?.data.projects[0];
  const stats = project && index?.progress.get(project.id);
  const count = stats?.total ? stats.done + '/' + stats.total : '暂无计划';
  const title = project ? project.title + ' · ' + count : '';
  const empty = index?.leaves.length ? '近期暂无日程' : project ? '去日程添加计划' : '去日程添加';
  function open() {
    if (index) agenda.store.showProject(project?.id ?? null);
    goSchedule();
  }
  return (
    <section className={styles.summary} aria-label="日程摘要">
      <div className={styles.summaryBody}>
        <div className={styles.summaryHeading}>
          <button
            type="button"
            className={styles.open}
            onClick={open}
            title={title || '打开日程'}
            aria-label={'打开日程 ' + title}
          >
            <span>日程</span>
            {project && (
              <>
                <span className={styles.name}>{project.title}</span>
                {stats?.total ? <Bar stats={stats} /> : null}
                <span>{count}</span>
              </>
            )}
          </button>
          {!!plans.length && (
            <>
              {plans.length > 2 && !collapsed && (
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => expand(!expanded)}
                  aria-label={expanded ? '收起更多日程' : '显示所有近期日程'}
                  className={styles.more}
                >
                  {expanded ? '收起' : '+' + (plans.length - 2)}
                </button>
              )}
              <button
                className={styles.fold}
                type="button"
                aria-expanded={!collapsed}
                aria-label={collapsed ? '展开日程摘要' : '折叠日程摘要'}
                onClick={() => collapse(!collapsed)}
              >
                <img src={down} alt="" />
              </button>
            </>
          )}
        </div>
        {index && !collapsed && (
          <div className={styles.preview}>
            {plans.length === 0 ? (
              <button type="button" onClick={open}>
                {empty}
              </button>
            ) : (
              !showDetails &&
              ordered
                .slice(0, 2)
                .map((plan) => <Check key={plan.id} {...{ agenda, plan }} recent summary />)
            )}
          </div>
        )}
      </div>
      {!collapsed && showDetails && (
        <div className={styles.summaryDetails}>
          {groups.map((group) => (
            <div key={group.title}>
              <strong>{group.title}</strong>
              {group.plans.map((plan) => (
                <Check key={plan.id} {...{ agenda, plan }} recent summary />
              ))}
            </div>
          ))}
        </div>
      )}
      <Feedback agenda={agenda} />
    </section>
  );
}

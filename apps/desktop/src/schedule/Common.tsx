import type { Agenda } from './hooks';
import type { Plan, Progress } from './model';
import { percentage } from './model';
import { completionDay, dueText, shortDay } from './calendar';
import check from './icons/check.svg';
import todo from './icons/todo.svg';
import styles from './schedule.module.css';

export function Bar({ stats }: { stats: Progress }) {
  return (
    <span aria-hidden="true" className={styles.bar}>
      <span style={{ width: percentage(stats) + '%' }} />
    </span>
  );
}

export function Feedback({ agenda, modal = false }: { agenda: Agenda; modal?: boolean }) {
  const { error, saving, undo, store, data } = agenda;
  if (saving)
    return (
      <div className={styles.notice} role="status">
        正在保存…
      </div>
    );
  if (error)
    return (
      <div className={styles.notice} role="alert">
        <span>{error.message}</span>
        {error.kind === 'read' && (
          <button onClick={() => void store.refresh()} type="button">
            重新读取
          </button>
        )}
        {error.blocksClose && (
          <button type="button" onClick={store.dismiss}>
            知道了
          </button>
        )}
      </div>
    );
  if (!data)
    return (
      <div className={styles.notice} role="status">
        正在读取日程…
      </div>
    );
  if (modal || !undo) return null;
  return (
    <div className={styles.notice} role="status">
      {undo.label}
      <button type="button" onClick={() => void store.undo()}>
        撤销
      </button>
      <button type="button" aria-label="关闭提示" onClick={store.dismiss}>
        ×
      </button>
    </div>
  );
}

interface CheckProps {
  plan: Plan;
  agenda: Agenda;
  summary?: boolean;
  recent?: boolean;
}

export function Check({ plan, agenda, summary, recent }: CheckProps) {
  const { store, data, today, saving, error } = agenda;
  const disabled = saving || error?.kind === 'read';
  const done = plan.completedAt !== null;
  const due = dueText(plan, today);
  const date = done && recent ? completionDay(plan) : plan.date;
  const label = summary
    ? [shortDay(date, today, true), !done && plan.time].filter(Boolean).join(' ')
    : recent && done
      ? shortDay(date, today)
      : due;
  const late = !done && date && date < today;
  const context =
    plan.projectId && summary ? agenda.index?.projects.get(plan.projectId)?.title : '';
  const details = [
    context,
    plan.title,
    plan.date || '未排期',
    plan.time,
    done ? '完成于 ' + completionDay(plan) : '',
    plan.description,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={done}
      aria-disabled={disabled}
      className={styles.check}
      title={details}
      aria-label={
        (done ? '撤销完成' : '标记完成') +
        '「' +
        plan.title +
        '」 ' +
        (late ? '逾期 ' : '') +
        label +
        (context ? '，' + context : '')
      }
      onClick={() => {
        if (!disabled && data)
          void store.commit(
            { type: 'complete', id: plan.id, at: done ? null : new Date().toISOString() },
            data,
          );
      }}
    >
      <span className={styles.box} aria-hidden="true">
        {done ? <img src={check} alt="" /> : summary ? <img src={todo} alt="" /> : null}
      </span>
      <span className={styles.checkTitle}>{plan.title}</span>
      <span className={late ? styles.late : date === today ? styles.today : styles.when}>
        {late ? '逾期 ' : ''}
        {label}
      </span>
    </button>
  );
}

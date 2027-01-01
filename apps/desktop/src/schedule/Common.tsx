import type { MouseEvent } from 'react';
import { isPlainClick, type Agenda } from './hooks';
import type { Plan, Progress } from './model';
import { percentage } from './model';
import { completionDay, dueText, shortDay } from './calendar';
import check from './icons/check.svg';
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
      <div className={styles.notice} role="status" data-saving="">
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

type Pin = (plan: Plan | null) => void;

export function completion(agenda: Agenda, plan: Plan, edit?: () => void, pin?: Pin) {
  const { data, store, saving, toggling, error, active, titleClick } = agenda;
  const done = !!plan.completedAt;
  const disabled = !active || error?.kind === 'read' || (saving && toggling !== plan.id);
  const action = done ? '撤销完成' : '标记完成';
  const label = action + '「' + plan.title + '」';
  function toggle() {
    if (!disabled && data) {
      pin?.(plan);
      store.toggle(plan.id, data);
    }
  }
  return {
    hint: '双击' + action + (edit ? '，单击编辑' : ''),
    checkbox: {
      'data-gesture': 'check',
      'aria-checked': done,
      'aria-disabled': disabled,
      'aria-label': label,
      onClick(event: MouseEvent<HTMLButtonElement>) {
        if (event.detail <= 1 && isPlainClick(event)) toggle();
      },
    },
    title: {
      'data-gesture': 'title',
      'aria-disabled': disabled,
      onClick(event: MouseEvent<HTMLButtonElement>) {
        if (disabled) return;
        titleClick(
          event,
          toggle,
          edit &&
            (() => {
              const now = store.snapshot();
              if (now.data === data && !now.saving && now.error?.kind !== 'read') edit();
            }),
        );
      },
    },
  };
}

interface CheckProps {
  plan: Plan;
  agenda: Agenda;
  summary?: boolean;
  pin?: Pin;
}

export function Check({ plan, agenda, summary, pin }: CheckProps) {
  const { today } = agenda;
  const recent = !!pin;
  const { checkbox, title, hint } = completion(agenda, plan, undefined, pin);
  const done = plan.completedAt !== null;
  const due = summary
    ? [shortDay(plan.date, today, true), plan.time].filter(Boolean).join(' ')
    : dueText(plan, today);
  const date = done && recent ? completionDay(plan) : plan.date;
  const label = recent && done ? shortDay(date, today, summary) : due;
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
    hint,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div
      className={styles.check}
      data-done={done || undefined}
      onPointerLeave={() => pin?.(null)}
      onBlur={(event) => {
        if (!event.currentTarget.matches(':hover')) pin?.(null);
      }}
    >
      <button
        type="button"
        role="checkbox"
        {...checkbox}
        className={styles.toggle}
        aria-label={
          checkbox['aria-label'] +
          ' ' +
          (late ? '逾期 ' : '') +
          label +
          (context ? '，' + context : '')
        }
      >
        <span className={styles.box} aria-hidden="true">
          <img src={check} alt="" />
        </span>
      </button>
      <button type="button" {...title} className={styles.subject} title={details} tabIndex={-1}>
        <span className={styles.checkTitle} data-done={done}>
          {plan.title}
        </span>
        <span
          className={late ? styles.late : date === today ? styles.today : styles.when}
          data-due={(plan.date && plan.date < today ? '逾期 ' : '') + due}
        >
          <span>
            {late ? '逾期 ' : ''}
            {label}
          </span>
        </span>
      </button>
    </div>
  );
}

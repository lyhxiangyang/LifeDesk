import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  branch,
  change,
  parentsFor,
  ScheduleError,
  type Plan,
  type Project,
  type ScheduleData,
  type ScheduleIndex,
} from './model';
import type { Agenda } from './hooks';
import { Feedback } from './Common';
import styles from './schedule.module.css';

export type EditorEntry = Project | Plan;

// getRandomValues is also available under custom WebView URL schemes.
function itemId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export function makePlan(
  projectId: string | null,
  parentId: string | null = null,
  date = '',
): Plan {
  return {
    id: itemId(),
    title: '',
    description: '',
    projectId,
    parentId,
    date,
    time: '',
    completedAt: null,
  };
}

export function makeProject(): Project {
  return {
    id: itemId(),
    title: '',
    description: '',
    start: '',
    end: '',
    startTime: '',
    endTime: '',
  };
}

interface EditorProps {
  entry: EditorEntry;
  deleteOnly?: boolean;
  agenda: Agenda;
  index: ScheduleIndex;
  active: boolean;
  saved: (entry: EditorEntry, removed: boolean) => void;
  close: () => void;
}

function DateFields({
  label,
  date,
  time,
  onChange,
}: {
  label: string;
  date: string;
  time: string;
  onChange: (date: string, time: string) => void;
}) {
  return (
    <div className={styles.fields}>
      <label>
        {label}日期
        <input
          type="date"
          value={date}
          min="0001-01-01"
          max="9999-12-31"
          onChange={(e) => onChange(e.target.value, e.target.value ? time : '')}
        />
      </label>
      <label>
        {label}时间
        <input
          type="time"
          disabled={!date}
          value={time}
          onChange={(e) => onChange(date, e.target.value)}
        />
      </label>
      <button
        type="button"
        className={styles.link}
        disabled={!date}
        onClick={() => onChange('', '')}
        aria-label={'清除' + label + '日期和时间'}
      >
        清除
      </button>
    </div>
  );
}

export function Editor({
  entry,
  deleteOnly = false,
  agenda,
  index,
  active,
  saved,
  close,
}: EditorProps) {
  const { store, saving } = agenda;
  const [base, setBase] = useState<ScheduleData>(index.data);
  const [value, setValue] = useState(entry);
  const [message, setMessage] = useState('');
  const [deleting, confirmDelete] = useState(deleteOnly);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const plan = 'projectId' in value ? value : null;
  const project = 'start' in value ? value : null;
  const exists = plan ? index.plans.has(entry.id) : index.projects.has(entry.id);
  const parent = plan?.parentId ? index.plans.get(plan.parentId) : undefined;
  const type = plan ? (plan.projectId ? '计划' : '日程') : '项目';
  const label = (deleting ? '删除' : exists ? '编辑' : plan?.parentId ? '新建子' : '新建') + type;
  const dirty = JSON.stringify(entry) !== JSON.stringify(value);
  const stale = base !== index.data;

  useLayoutEffect(() => {
    if (dirty) return store.guardDraft();
  }, [store, dirty]);

  useLayoutEffect(() => {
    const element = dialog.current!;
    if (active) {
      element.showModal();
      element.querySelector('input')?.focus();
    }
    return () => element.close();
  }, [active]);

  useLayoutEffect(() => {
    if (deleting) dialog.current?.querySelector<HTMLButtonElement>('[data-cancel]')?.focus();
  }, [deleting]);

  function cancel() {
    if (saving) return;
    if (deleting && !deleteOnly) confirmDelete(false);
    else close();
  }
  async function reopen() {
    if (!parent || stale || saving) return;
    if (await store.commit({ type: 'complete', id: parent.id, at: null }, base)) {
      setBase(store.snapshot().data!);
      setMessage('');
      dialog.current?.querySelector('input')?.focus();
    }
  }
  async function submit() {
    if (saving || stale || (!deleting && parent?.completedAt)) return;
    const fields = { title: value.title.trim(), description: value.description };
    const action = deleting
      ? { type: 'remove' as const, id: value.id }
      : plan
        ? { type: 'plan' as const, value: { ...plan, ...fields } }
        : { type: 'project' as const, value: { ...project!, ...fields } };
    try {
      change(base, action);
    } catch (error) {
      setMessage(error instanceof ScheduleError ? error.message : '请检查填写的内容。');
      return;
    }
    setMessage('');
    if (await store.commit(action, base)) saved(value, deleting);
  }

  const descendants = branch(index, value.id).length;
  return (
    <dialog
      className={styles.dialog}
      ref={dialog}
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onChange={() => setMessage('')}
      >
        <h2 id={heading}>{label}</h2>
        {deleting ? (
          <p>
            确定删除「{entry.title}」{descendants ? '及其中的 ' + descendants + ' 项计划' : ''}
            ？删除后无法撤销。
          </p>
        ) : (
          <fieldset disabled={saving}>
            <label>
              标题
              <input
                required
                value={value.title}
                placeholder={type + '标题'}
                autoComplete="off"
                onChange={(e) => setValue({ ...value, title: e.target.value })}
              />
            </label>
            {plan?.projectId && (
              <label>
                上级计划
                <select
                  aria-label="上级计划"
                  value={plan.parentId ?? ''}
                  onChange={(e) => setValue({ ...plan, parentId: e.target.value || null })}
                >
                  <option value="">无上级 · {index.projects.get(plan.projectId)?.title}</option>
                  {parentsFor(index, plan).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.parentId ? index.plans.get(p.parentId)?.title + ' / ' : ''}
                      {p.title}
                      {p.completedAt ? '（已完成）' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {parent?.completedAt && (
              <div className={styles.warning} role="alert">
                上级计划已完成。要添加子计划，请先重开「{parent.title}」。
                <button
                  className={styles.link}
                  type="button"
                  disabled={stale}
                  onClick={() => void reopen()}
                >
                  重开上级计划
                </button>
              </div>
            )}
            <label>
              描述
              <textarea
                rows={3}
                value={value.description}
                placeholder="选填"
                onChange={(e) => setValue({ ...value, description: e.target.value })}
              />
            </label>
            {plan && (
              <DateFields
                label=""
                date={plan.date}
                time={plan.time}
                onChange={(date, time) => setValue({ ...plan, date, time })}
              />
            )}
            {project && (
              <>
                <DateFields
                  label="开始"
                  date={project.start}
                  time={project.startTime}
                  onChange={(start, startTime) => setValue({ ...project, start, startTime })}
                />
                <DateFields
                  label="结束"
                  date={project.end}
                  time={project.endTime}
                  onChange={(end, endTime) => setValue({ ...project, end, endTime })}
                />
              </>
            )}
            <p className={styles.hint}>
              {project
                ? '日期可留空。调整项目范围不会改动计划日期。'
                : '不填日期的事项可在「未排期」中查看。'}
            </p>
          </fieldset>
        )}
        {stale && (
          <p role="alert" className={styles.warning}>
            日程已变化。请保留填写的内容，取消后重新打开核对。
          </p>
        )}
        {message && (
          <p role="alert" className={styles.warning}>
            {message}
          </p>
        )}
        <Feedback agenda={agenda} modal />
        <footer>
          {!deleting && exists && (
            <button
              className={styles.danger}
              disabled={saving || stale}
              type="button"
              onClick={() => confirmDelete(true)}
            >
              删除{type}
            </button>
          )}
          <button data-cancel="" type="button" onClick={cancel} disabled={saving}>
            {deleting && !deleteOnly ? '返回' : '取消'}
          </button>
          <button
            type="submit"
            disabled={
              saving ||
              stale ||
              agenda.error?.kind === 'read' ||
              (!deleting && !!parent?.completedAt)
            }
            className={deleting ? styles.remove : styles.primary}
          >
            {deleting ? '确认删除' : exists ? '保存' : '创建'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

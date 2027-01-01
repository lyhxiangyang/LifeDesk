import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  byDate,
  displayDay,
  lunarLabel,
  monthWeeks,
  shift,
  shiftMonth,
  type DateFilter,
} from './calendar';
import { makePlan, type EditorEntry } from './Editor';
import { completion } from './Common';
import { isPlainClick } from './hooks';
import type { Plan } from './model';
import type { ViewProps } from './Plans';
import { startDateDrag } from './dateDrag';
import { MonthMenu, type MenuTarget } from './MonthMenu';
import common from './schedule.module.css';
import check from './icons/check.svg';
import back from './icons/back.svg';
import forward from './icons/forward.svg';
import plus from './icons/plus.svg';
import styles from './month.module.css';

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const weekdayHeight = 32;

interface MonthProps extends ViewProps {
  day: string;
  scope: string | null | undefined;
  select: (day?: string) => void;
  showList: (filter?: DateFilter) => void;
  returning: boolean;
  unscheduled?: boolean;
  toolbar?: HTMLElement | null;
  noticeAbove: (above: boolean) => void;
}

interface RowProps extends ViewProps {
  plan: Plan;
  tabIndex: number;
}

function Entry({ plan, agenda, index, open, tabIndex }: RowProps) {
  const { checkbox, title, hint } = completion(agenda, plan, () => open(plan));
  const done = !!plan.completedAt;
  const parent = index.under(plan.id).length > 0;
  const stats = index.progress.get(plan.id)!;
  const project = plan.projectId ? index.projects.get(plan.projectId)?.title : '独立日程';
  const context = [plan.time, project, plan.parentId && index.plans.get(plan.parentId)?.title]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className={styles.entry} data-entry={plan.id} data-done={done || undefined}>
      {!parent && (
        <button
          type="button"
          tabIndex={tabIndex}
          className={styles.check}
          role="checkbox"
          {...checkbox}
        >
          <span>
            <img src={check} alt="" />
          </span>
        </button>
      )}
      <button
        type="button"
        className={styles.edit}
        tabIndex={tabIndex}
        aria-label={'编辑「' + plan.title + '」'}
        aria-keyshortcuts="Shift+F10"
        title={[plan.title, context, !parent && hint].filter(Boolean).join(' · ')}
        {...(parent
          ? {
              'data-gesture': 'title',
              'aria-disabled': agenda.saving || agenda.error?.kind === 'read',
              onClick: (event) => event.detail <= 1 && isPlainClick(event) && open(plan),
            }
          : title)}
      >
        <span className={styles.title} data-done={parent ? undefined : done}>
          {plan.title}
        </span>
        {parent && (
          <span className={styles.progress}>
            {stats.done}/{stats.total}
          </span>
        )}
        <span className={styles.context}>{context}</span>
      </button>
    </div>
  );
}

export function Month({
  day,
  scope,
  select,
  showList,
  returning,
  unscheduled,
  toolbar,
  noticeAbove,
  agenda,
  index,
  open,
}: MonthProps) {
  const locked = agenda.saving || agenda.error?.kind === 'read';
  const month = day.slice(0, 7);
  const title = month.slice(0, 4) + ' 年 ' + Number(month.slice(5)) + ' 月';
  const previous = shiftMonth(day, -1);
  const next = shiftMonth(day, 1);
  const weeks = useMemo(() => monthWeeks(month), [month]);
  const lunar = useMemo(() => new Map(weeks.flat().map((d) => [d, d && lunarLabel(d)])), [weeks]);
  const plans = useMemo(() => {
    const days = new Map<string, Plan[]>();
    for (const date of weeks.flat()) if (date) days.set(date, []);
    for (const plan of index.data.plans) {
      if (scope === undefined || scope === plan.projectId) days.get(plan.date)?.push(plan);
    }
    for (const items of days.values()) items.sort(byDate);
    return days;
  }, [weeks, scope, index]);

  const area = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const dayAdd = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const resizeFallback = useRef<HTMLButtonElement | null>(null);
  const [layout, setLayout] = useState<'wide' | 'medium' | 'compact'>('wide');
  const [height, setHeight] = useState<'tall' | 'regular' | 'short'>('tall');
  const limit = height === 'short' ? 8 : 15;
  const [expanded, setExpanded] = useState<string | null>(null);
  const compact = layout === 'compact';
  const details = !compact && expanded === day;
  const gridHidden = details && layout === 'medium';
  const entries = plans.get(day)!;
  const drag = useRef<(() => void) | null>(null);
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const live = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    setMenu(null);
    return () => drag.current?.();
  }, [day, details, layout, height, scope, index, agenda.active, locked, unscheduled]);

  // Native dialogs restore their trigger, except when a move or deletion removed it.
  const editing = useRef(false);
  function edit(entry: EditorEntry, action?: 'delete') {
    if (locked) return;
    editing.current = true;
    open(entry, action);
  }
  useEffect(() => {
    if (!editing.current || agenda.saving || document.querySelector('dialog[open]')) return;
    editing.current = false;
    if (document.activeElement === document.body && !area.current?.closest('[inert],[hidden]')) {
      (dayAdd.current ?? selected.current)?.focus({ preventScroll: true });
    }
  });

  useLayoutEffect(() => {
    const element = area.current!;
    const viewport = body.current!;
    function resize() {
      drag.current?.();
      const width = element.clientWidth;
      const available = viewport.clientHeight - weekdayHeight;
      const active = document.activeElement;
      resizeFallback.current =
        active && viewport.contains(active)
          ? (active.closest('[data-day]')?.querySelector('button') ?? selected.current)
          : null;
      if (width > 0) setLayout(width < 840 ? 'compact' : width < 1120 ? 'medium' : 'wide');
      // Keep the last measured density while hidden. A new, unmeasured grid shows all 15.
      if (available > 0) {
        // The tall spacing needs 312px for twelve entries plus four 112px weeks.
        setHeight(available <= 680 ? 'short' : available < 760 ? 'regular' : 'tall');
      }
    }
    resize();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', resize);
      return () => window.removeEventListener('resize', resize);
    }
    const observer = new ResizeObserver(resize);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [toolbar, unscheduled]);

  useLayoutEffect(() => {
    // An overflow link or the focused ninth entry can disappear at a breakpoint.
    if (document.activeElement === document.body && !area.current?.closest('[inert],[hidden]')) {
      resizeFallback.current?.focus();
    }
    resizeFallback.current = null;
  }, [height, layout]);

  const focus = useRef<'day' | 'details' | 'trigger' | null>(null);
  const lastDay = useRef(day);
  useLayoutEffect(() => {
    if (expanded && !details) setExpanded(null);
    if (compact && lastDay.current !== day) body.current!.scrollTop = 0;
    if (focus.current === 'details' && details) backButton.current?.focus();
    else if (focus.current === 'trigger' && trigger.current?.isConnected) trigger.current.focus();
    else if (focus.current) selected.current?.focus();
    else if (!compact && lastDay.current !== day && !area.current?.closest('[inert],[hidden]')) {
      selected.current?.scrollIntoView?.({ block: 'nearest' });
    }
    lastDay.current = day;
    focus.current = null;
  }, [day, details, expanded, compact]);

  function showDay(date: string, button: HTMLButtonElement) {
    if (details && day === date) {
      backButton.current?.focus();
      return;
    }
    if (compact) {
      if (day !== date) focus.current = 'day';
    } else {
      trigger.current = button;
      focus.current = 'details';
      setExpanded(date);
    }
    select(date);
  }

  function closeDay() {
    focus.current = 'trigger';
    setExpanded(null);
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>, week: (string | null)[]) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const date = (event.target as HTMLElement).closest<HTMLElement>('[data-day]')?.dataset.day;
    if (!date) return;
    const moves: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -7,
      ArrowDown: 7,
    };
    let target;
    if (event.key === 'PageUp') target = shiftMonth(date, -1);
    else if (event.key === 'PageDown') target = shiftMonth(date, 1);
    else if (event.key === 'Home') target = week.find(Boolean);
    else if (event.key === 'End') target = week.filter(Boolean).at(-1);
    else if (typeof moves[event.key] === 'number') target = shift(date, moves[event.key]);
    if (!target) return;
    event.preventDefault();
    if (target === day) selected.current?.focus();
    else {
      focus.current = 'day';
      select(target);
    }
  }

  function add(date: string) {
    if (!locked) edit(makePlan(scope ?? null, null, date));
  }

  function reschedule(plan: Plan, date: string) {
    const now = agenda.store.snapshot();
    if (date === plan.date || now.saving || now.data !== index.data || now.error?.kind === 'read')
      return;
    editing.current = true;
    return agenda.store.commit({ type: 'reschedule', id: plan.id, date }, index.data);
  }

  function beginDrag(event: PointerEvent<HTMLDivElement>) {
    if (
      !agenda.active ||
      locked ||
      gridHidden ||
      event.button !== 0 ||
      !event.isPrimary ||
      event.pointerType === 'touch' ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const source = (event.target as Element).closest<HTMLButtonElement>(
      'button[data-gesture="title"]',
    );
    const plan = source && index.plans.get(source.parentElement!.dataset.entry!);
    if (!source || !plan) return;
    drag.current = startDateDrag({
      press: event.nativeEvent,
      source,
      plan,
      grid: grid.current!,
      scroll: compact ? body.current! : grid.current!,
      onLift() {
        agenda.cancelTitleClick();
        live.current!.textContent = '已拿起「' + plan.title + '」，拖至其他日期，按 Esc 取消。';
      },
      onEnd(cell, lifted) {
        drag.current = null;
        if (!lifted) return;
        if (live.current) live.current.textContent = cell ? '' : '已取消改期。';
        if (!cell) return;
        noticeAbove(
          body.current!.getBoundingClientRect().bottom - cell.getBoundingClientRect().bottom < 64,
        );
        return reschedule(plan, cell.dataset.day!);
      },
    });
  }

  function context(event: MouseEvent | KeyboardEvent) {
    if (!agenda.active) return;
    const element = event.target as HTMLElement;
    const cell = element.closest<HTMLElement>('[data-day]');
    const row = element.closest<HTMLElement>('[data-entry]');
    const plan = row && index.plans.get(row.dataset.entry!);
    const daily = element.closest<HTMLElement>('[data-daily]');
    const date = plan?.date ?? cell?.dataset.day ?? daily?.dataset.daily;
    const trigger =
      element.closest('button') ?? (row ?? cell)?.querySelector('button') ?? dayAdd.current;
    if (!date || !trigger) return;
    event.preventDefault();
    event.stopPropagation();
    if (drag.current) return drag.current();
    const rect = trigger.getBoundingClientRect();
    noticeAbove(body.current!.getBoundingClientRect().bottom - rect.bottom < 64);
    const pointer = 'clientX' in event && !!(event.clientX || event.clientY);
    setMenu({
      trigger,
      date,
      plan: plan ?? undefined,
      keyboard: !pointer,
      x: pointer ? event.clientX : rect.left,
      y: pointer ? event.clientY : rect.bottom,
    });
  }

  const controls = (
    <div className={styles.controls} data-month-toolbar="">
      <h2 aria-live="polite">{title}</h2>
      <div className={styles.pager}>
        <button
          type="button"
          aria-label="上个月"
          disabled={previous === day}
          onClick={() => select(previous)}
        >
          <img src={back} alt="" />
        </button>
        <button
          type="button"
          onClick={() => {
            setExpanded(null);
            select();
            if (compact) body.current!.scrollTop = 0;
            else if (day === agenda.today) selected.current?.scrollIntoView?.({ block: 'nearest' });
          }}
        >
          今天
        </button>
        <button
          type="button"
          aria-label="下个月"
          disabled={next === day}
          onClick={() => select(next)}
        >
          <img src={forward} alt="" />
        </button>
      </div>
      <button type="button" autoFocus={returning} onClick={() => showList()}>
        列表
      </button>
    </div>
  );

  function cell(date: string) {
    const items = plans.get(date)!;
    const current = date === day;
    const tabIndex = current ? 0 : -1;
    const label = lunar.get(date);
    return (
      <div
        key={date}
        role="gridcell"
        aria-selected={current}
        className={styles.cell}
        data-day={date}
        data-selected={current || undefined}
        data-outside={!date.startsWith(month) || undefined}
      >
        <button
          type="button"
          ref={current ? selected : null}
          tabIndex={tabIndex}
          className={styles.date}
          aria-current={date === agenda.today ? 'date' : undefined}
          aria-label={'查看 ' + date + ' 的日程'}
          aria-keyshortcuts="Shift+F10"
          title={displayDay(date, true) + ' · ' + items.length + ' 项'}
          onClick={(event) => showDay(date, event.currentTarget)}
        >
          <time dateTime={date}>{Number(date.slice(8))}</time>
          {compact && items.length > 0 && <span>{items.length}</span>}
        </button>
        {!compact && (
          <>
            <button
              type="button"
              className={styles.add}
              tabIndex={tabIndex}
              aria-disabled={locked}
              aria-label={'在 ' + date + ' 添加日程'}
              onClick={() => add(date)}
            >
              <img src={plus} alt="" />
            </button>
            <span className={styles.lunar} data-first={label?.endsWith('月') || undefined}>
              {label}
            </span>
            {items.slice(0, limit).map((plan) => (
              <Entry key={plan.id} {...{ agenda, index, plan, tabIndex }} open={edit} />
            ))}
            {items.length > limit && (
              <button
                type="button"
                tabIndex={tabIndex}
                className={styles.more}
                onClick={(event) => showDay(date, event.currentTarget)}
              >
                还有 {items.length - limit} 项
              </button>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <section
      ref={area}
      aria-label="月历"
      className={styles.month}
      data-layout={layout}
      onKeyDown={(event) => {
        if (details && event.key === 'Escape') {
          event.stopPropagation();
          closeDay();
        }
      }}
    >
      {toolbar ? createPortal(controls, toolbar) : controls}
      {unscheduled && (
        <div className={styles.notice} role="status">
          已保存至「未排期」
          <button type="button" onClick={() => showList('undated')}>
            查看未排期
          </button>
          <button type="button" aria-label="关闭未排期提示" onClick={() => select(day)}>
            ×
          </button>
        </div>
      )}
      <span ref={live} role="status" className={common.sr} />
      <div
        className={styles.body}
        ref={body}
        onPointerDown={beginDrag}
        onContextMenu={context}
        onKeyDown={(event) => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
            context(event);
        }}
      >
        <div
          ref={grid}
          role="grid"
          aria-label={title}
          className={styles.grid}
          hidden={gridHidden}
          data-height={height}
          style={{ '--weekday-height': weekdayHeight + 'px' } as CSSProperties}
        >
          <div role="row" className={styles.weekdays}>
            {weekdays.map((name) => (
              <span role="columnheader" key={name}>
                {name}
              </span>
            ))}
          </div>
          {weeks.map((week) => (
            <div
              role="row"
              className={styles.week}
              key={week.join()}
              onKeyDown={(event) => navigate(event, week)}
            >
              {week.map((date, i) => (date ? cell(date) : <div role="gridcell" key={i} />))}
            </div>
          ))}
        </div>
        {(compact || details) && (
          <section className={styles.daily} aria-label="当日日程" data-daily={day}>
            <header>
              {!compact && (
                <button type="button" ref={backButton} onClick={closeDay}>
                  <img src={back} alt="" />
                  返回月历
                </button>
              )}
              <h3 aria-live="polite">
                {displayDay(day)} · {entries.length} 项
              </h3>
              <button type="button" ref={dayAdd} aria-disabled={locked} onClick={() => add(day)}>
                <img src={plus} alt="" />
                添加日程
              </button>
            </header>
            {!entries.length && <p>当天暂无日程</p>}
            {entries.map((plan) => (
              <Entry key={plan.id} {...{ agenda, index, plan }} open={edit} tabIndex={0} />
            ))}
          </section>
        )}
      </div>
      {menu && (
        <MonthMenu
          target={menu}
          agenda={agenda}
          close={() => setMenu(null)}
          add={() => add(menu.date)}
          show={
            (compact || details) && day === menu.date
              ? undefined
              : () => showDay(menu.date, menu.trigger)
          }
          move={reschedule}
          edit={edit}
        />
      )}
    </section>
  );
}

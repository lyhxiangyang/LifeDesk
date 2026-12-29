import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MaintenanceIssue } from '../operations';
import type { ToolProps } from '../shell/extensions';
import { failure } from './common';
import s from './maintenance.module.css';

export function useTask(runTool?: ToolProps['runTool']) {
  const current = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(
    () => () => {
      current.current?.abort();
    },
    [],
  );
  const start = useCallback(
    async (task: (signal: AbortSignal) => Promise<void>) => {
      if (current.current) return;
      const controller = new AbortController();
      current.current = controller;
      setBusy(true);
      setError('');
      try {
        if (runTool) await runTool(() => task(controller.signal));
        else await task(controller.signal);
      } catch (e) {
        setError(failure(e).message);
      } finally {
        current.current = null;
        setBusy(false);
      }
    },
    [runTool],
  );
  return { busy, error, setError, start, cancel: () => current.current?.abort() };
}

// Plans belong to native code. Release abandoned plans, but never discard one
// concurrently with a confirmation which has taken ownership of the token.
export function usePreview<T extends { id: string }>(discard: (id: string) => Promise<void>) {
  const held = useRef<T | null>(null);
  const [preview, setPreview] = useState<T | null>(null);
  const release = useCallback(() => {
    const previous = held.current;
    held.current = null;
    if (previous) void discard(previous.id).catch(() => {});
  }, [discard]);
  useLayoutEffect(() => release, [release]);
  const replace = useCallback(
    (next: T | null) => {
      release();
      held.current = next;
      setPreview(next);
    },
    [release],
  );
  function take() {
    const value = held.current;
    held.current = null;
    setPreview(null);
    return value;
  }
  return { preview, replace, take };
}

export function useRecords<T>(read: () => Promise<T[]>) {
  const [state, setState] = useState<{ items: T[]; error?: string }>({ items: [] });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void read().then(
      (items) => {
        if (active) setState({ items });
      },
      (e) => {
        if (active) setState({ items: [], error: failure(e).message });
      },
    );
    return () => {
      active = false;
    };
  }, [read, revision]);
  return { ...state, reload: () => setRevision((n) => n + 1) };
}

export function Panel({
  children,
  step,
  onEscape,
  dialog = false,
}: {
  children: ReactNode;
  step: string;
  onEscape?: () => void;
  dialog?: boolean;
}) {
  const region = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = region.current;
    if (!node) return;
    const focus = node.querySelector<HTMLElement>('[data-focus]') ?? node;
    focus.focus();
    if (focus instanceof HTMLInputElement) {
      const end = focus.value.replace(/\.md$/i, '').length;
      focus.setSelectionRange(0, end);
    }
  }, [step]);
  return (
    <div
      className={s.panel}
      data-dialog={dialog}
      tabIndex={-1}
      ref={region}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          onEscape &&
          !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229
        ) {
          event.stopPropagation();
          event.preventDefault();
          onEscape();
        }
      }}
    >
      {children}
    </div>
  );
}

export function Notice({ children, warning = false }: { children: ReactNode; warning?: boolean }) {
  return (
    <div
      className={warning ? s.warning : s.notice}
      role={warning ? 'alert' : 'status'}
      tabIndex={-1}
    >
      {children}
    </div>
  );
}

export function Issues({ title, items }: { title: string; items: MaintenanceIssue[] }) {
  if (!items.length) return null;
  return (
    <section className={s.stack}>
      <h4>
        {title} · {items.length}
      </h4>
      <ul className={s.list}>
        {items.map(({ path, error }, i) => (
          <li key={i}>
            <bdi>{path}</bdi>
            <span>{failure(error).message}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function RecordsError({ error, reload }: { error: string; reload: () => void }) {
  return (
    <Notice warning>
      无法读取历史记录。{error}{' '}
      <button type="button" className={s.link} onClick={reload}>
        重新读取
      </button>
    </Notice>
  );
}

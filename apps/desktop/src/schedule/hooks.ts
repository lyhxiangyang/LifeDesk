import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { DesktopApi } from '../bridge';
import { localDay } from './calendar';
import { indexSchedule } from './model';
import { scheduleStore } from './store';

function clock() {
  const date = new Date();
  return {
    today: localDay(date),
    offset: date.getTimezoneOffset(),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function useSchedule(api: DesktopApi, active: boolean) {
  const store = scheduleStore(api);
  const snapshot = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [time, setTime] = useState(clock);
  useEffect(() => {
    if (!active) return;
    const sync = () => {
      const now = clock();
      setTime((prev) =>
        now.today !== prev.today || now.offset !== prev.offset || now.zone !== prev.zone
          ? now
          : prev,
      );
    };
    function wake() {
      if (!document.hidden) {
        sync();
        void store.refresh();
      }
    }
    void store.refresh();
    let timer: number;
    function tick() {
      sync();
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(
        tick,
        Math.max(1, Math.min(30000, midnight.getTime() - Date.now())),
      );
    }
    tick();
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [store, active]);
  const index = useMemo(() => snapshot.data && indexSchedule(snapshot.data), [snapshot.data]);
  return { store, index, ...snapshot, today: time.today };
}

export type Agenda = ReturnType<typeof useSchedule>;

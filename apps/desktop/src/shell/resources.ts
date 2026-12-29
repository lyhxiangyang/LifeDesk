import { useEffect, useState } from 'react';
import type { DesktopApi, IndexStatus } from '../bridge';

export function useResource<T>(load: () => Promise<T>) {
  const [serial, setSerial] = useState(0);
  const [value, setValue] = useState<T>();
  const [failed, setFailed] = useState(false);
  function reload() {
    setValue(undefined);
    setFailed(false);
    setSerial((v) => v + 1);
  }
  useEffect(() => {
    let current = true;
    void load().then(
      (result) => {
        if (current) setValue(result);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [load, serial]);
  return { value, failed, reload };
}

export function useIndex(api: DesktopApi, scanning: boolean) {
  const [status, setStatus] = useState<IndexStatus>();
  const [failed, setFailed] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildError, setRebuildError] = useState(false);
  const [serial, setSerial] = useState(0);
  const reload = () => setSerial((v) => v + 1);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const updated = await api.indexStatus();
        if (!active) return;
        setStatus(updated);
        setFailed(false);
        if (updated.pending || scanning) timer = setTimeout(poll, 1500);
      } catch {
        if (active) setFailed(true);
      }
    }
    if (!rebuilding) void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, scanning, rebuilding, serial]);
  async function rebuild() {
    if (rebuilding) return;
    setRebuilding(true);
    setRebuildError(false);
    try {
      await api.rebuildIndex();
      setFailed(false);
    } catch {
      setRebuildError(true);
    } finally {
      setRebuilding(false);
    }
  }
  return { status, failed, rebuilding, rebuildError, rebuild, reload };
}

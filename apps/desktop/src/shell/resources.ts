import { useCallback, useEffect, useState } from 'react';
import type { DesktopApi, IndexStatus } from '../bridge';

// Completing a recovery releases the original plans but preserves the old
// batch status as history. A disputed copy may remain for inspection only.
export async function pendingBatches(api: Pick<DesktopApi, 'batches' | 'recoveryItems'>) {
  const pending = [];
  for (const batch of await api.batches()) {
    if (batch.status === 'completed') continue;
    const rename = !!batch.previewId?.startsWith('rename-');
    let canResume = false;
    let unreadable = false;
    if (rename) {
      try {
        const items = await api.recoveryItems(batch.id);
        if (!items.length) continue;
        const target = batch.items[0];
        canResume = items.some(
          ({ change }) =>
            target &&
            change.id === target.id &&
            change.noteId === target.noteId &&
            change.vaultId === target.vaultId &&
            change.path === target.path,
        );
      } catch {
        unreadable = true;
      }
    }
    pending.push({ batch, rename, canResume, unreadable });
  }
  return pending;
}

export function useResource<T>(load: () => Promise<T>) {
  const [serial, setSerial] = useState(0);
  const [value, setValue] = useState<T>();
  const [failed, setFailed] = useState(false);
  const reload = useCallback(() => {
    setValue(undefined);
    setFailed(false);
    setSerial((v) => v + 1);
  }, []);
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

export function usePendingBatches(api: DesktopApi) {
  return useResource(useCallback(() => pendingBatches(api), [api]));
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

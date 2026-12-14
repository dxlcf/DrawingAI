import { useCallback, useEffect, useRef, useState } from 'react';
import type { DrawingRecord } from '../types/drawing';
import { storageError } from './drawingLibrary';
import { listTasks, setConcurrency, stopTask } from './taskClient';
import { libraryChanges } from './storage';
import type { TaskSnapshot } from './parseQueue';

const empty: TaskSnapshot = { concurrency: 1, jobs: [] };

export function useBackendQueue(
  ready: boolean,
  onStored: (records: DrawingRecord[], removed: string[]) => void,
) {
  const [snapshot, setSnapshot] = useState(empty);
  const [syncError, setSyncError] = useState('');
  const [connected, setConnected] = useState(false);
  const [revision, setRevision] = useState(0);
  const version = useRef(0);
  const refresh = useCallback((next?: TaskSnapshot) => {
    version.current++;
    if (next) setSnapshot(next);
    setRevision((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const startVersion = version.current;
    let timer: number;
    let disposed = false;
    const current = () => !disposed && version.current === startVersion;
    async function poll() {
      let delay = 3500;
      try {
        const next = await listTasks();
        if (!current()) return;
        setConnected(true);

        if (next.jobs.some((j) => j.status === 'running' || j.status === 'queued')) delay = 750;
        const changes = await libraryChanges();
        if (!current()) return;
        setSnapshot(next);
        setSyncError('');
        if (changes.records.length || changes.removed.length) {
          onStored(changes.records, changes.removed);
          changes.commit();
        }
      } catch (error) {
        if (current()) {
          setConnected(false);
          setSyncError(storageError(error) + ' 正在重连。');
        }
      } finally {
        if (current()) timer = window.setTimeout(poll, delay);
      }
    }
    const wake = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener('visibilitychange', wake);
    void poll();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [ready, revision, refresh, onStored]);

  async function configure(value: number) {
    await setConcurrency(value);
    setSnapshot((s) => ({ ...s, concurrency: value }));
    refresh();
  }
  async function cancel(id: string) {
    try {
      await stopTask(id);
    } finally {
      refresh();
    }
  }
  return { snapshot, syncError, connected, configure, cancel, refresh };
}

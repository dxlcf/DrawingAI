import { useEffect, useMemo, useState } from 'react';
import type { AppSettings, DrawingRecord } from '../types/drawing';
import { drawingStatus, hasResult, storageError } from './drawingLibrary';
import type { PageData, TaskInfo } from './parseQueue';
import type { ParseTrace } from './progress';
import { fetchPage, submitTasks } from './taskClient';
import { useBackendQueue } from './useBackendQueue';
import { alignStoredPage } from './pdfPipeline';
import { positioningVersion } from './alignDrawing';

export function useParsing(
  drawings: DrawingRecord[],
  settings: AppSettings,
  save: (record: DrawingRecord) => Promise<void>,
  ready: boolean,
  onStored: (records: DrawingRecord[], removed: string[]) => void
) {
  const backend = useBackendQueue(ready, onStored);
  const { jobs, concurrency } = backend.snapshot;
  const [submitting, setSubmitting] = useState<string[]>([]);
  const [pinned, setPinned] = useState<string>();
  const [draft, setDraft] = useState<DrawingRecord>();
  const [saving, setSaving] = useState(false);
  const [closed, setClosed] = useState<ParseTrace>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ job: string; data: PageData }>();

  const byId = useMemo(() => new Map(drawings.map((d) => [d.id, d])), [drawings]);
  const { batch, active, waiting, syncing } = useMemo(() => {
    const batch: DrawingRecord[] = [];
    const active = new Map<string, TaskInfo>();
    const waiting = new Map<string, TaskInfo>();
    const syncing = new Set<string>();
    const latest = jobs.filter(job => byId.has(job.drawingId)).at(-1)?.batch;
    for (const task of jobs) {
      const drawing = byId.get(task.drawingId);
      if (!drawing) continue;
      if (task.batch === latest) batch.push(drawing);
      if (task.status === 'running') active.set(drawing.id, task);
      if (task.status === 'queued') waiting.set(drawing.id, task);
      if (task.needsSync) syncing.add(drawing.id);
    }
    return { batch, active, waiting, syncing };
  }, [jobs, byId]);
  const runningId = active.keys().next().value;
  const id = pinned && byId.has(pinned) ? pinned : runningId ?? waiting.keys().next().value ?? batch.at(-1)?.id;
  const current = id ? active.get(id) : undefined;
  const currentPreview = current?.preview ? current.id : undefined;
  useEffect(() => {
    if (!currentPreview) {
      setPreview(undefined);
      return;
    }
    let disposed = false;
    fetchPage(currentPreview).then((data) => {
      if (!disposed) setPreview({ job: currentPreview, data });
    }).catch(() => { /* A finished task delivers its page with the result. */ });
    return () => { disposed = true; };
  }, [currentPreview]);

  const running = !!current;
  const queued = id ? waiting.get(id) : undefined;
  const saved = id ? byId.get(id) : undefined;
  const [aligned, setAligned] = useState<{ source: DrawingRecord; result: DrawingRecord }>();
  const legacy = !running && !queued && !draft && saved?.resultStatus === 'parsed' &&
    (saved.extraction.positioningVersion ?? 0) < positioningVersion && saved.imageDataUrl ? saved : undefined;
  useEffect(() => {
    if (!legacy) return;
    let disposed = false;
    alignStoredPage(legacy).then(result => {
      if (!disposed) setAligned({ source: legacy, result });
    }).catch(() => { /* Keep the original boxes if a legacy preview cannot be read. */ });
    return () => { disposed = true; };
  }, [legacy]);
  const record = useMemo(() => {
    if (draft) return draft;
    if (current && saved && preview?.job === current.id) return { ...saved, ...preview.data };
    if (current && saved && current.trace?.page !== (saved.activePage ?? 1)) return { ...saved, imageDataUrl: '' };
    return aligned && aligned.source === legacy ? aligned.result : saved;
  }, [draft, current?.id, current?.trace?.page, preview, saved, aligned, legacy]);
  const progress = running ? current.trace : !queued && record?.lastAttempt !== closed ? record?.lastAttempt : undefined;
  const dirty = !!draft;
  const locked = (key: string) => active.has(key) || waiting.has(key) || submitting.includes(key) ||
    syncing.has(key) || (key === id && saving);
  const busy = !!id && locked(id);
  const status = (d: DrawingRecord) => syncing.has(d.id) ? 'syncing' : drawingStatus(d, active.has(d.id) ? d.id : undefined, waiting);

  // Leaving the page cannot stop accepted tasks. Only unsent files or edits need protection.
  const unfinished = dirty || submitting.length > 0 || saving;
  useEffect(() => {
    if (!unfinished) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unfinished]);

  function clear() {
    setPinned(undefined);
    setDraft(undefined);
    setClosed(undefined);
    setMessage('');
    setError('');
  }

  function select(next?: DrawingRecord) {
    if (saving) return false;
    if (next && next.id === id) {
      setPinned(next.id);
      return true;
    }
    if (dirty && !window.confirm('当前图纸还有未保存的更改，放弃更改并切换图纸？')) return false;
    clear();
    setPinned(next?.id);
    return true;
  }

  async function enqueue(targets: DrawingRecord[], options: { page?: number; batch?: boolean; retry?: boolean; upload?: boolean } = {}) {
    const records = targets.filter((d) => !locked(d.id));
    if (!records.length || submitting.length) return false;
    const existing = records.filter(hasResult).length;
    if (!options.upload && (existing || dirty)) {
      const warning = (dirty ? '当前图纸未保存的更改将丢失。' : '') +
        (existing ? existing + ' 份图纸已有结果。解析成功后会替换，失败或停止会保留原结果。' : '');
      if (!window.confirm(warning + '继续解析？')) return false;
    }
    setSubmitting(records.map((r) => r.id));
    setError('');
    try {
      const next = await submitTasks(records, settings, options.retry, options.page);
      backend.refresh(next);
      if (!options.upload) {
        clear();
        if (!options.batch) setPinned(records[0].id);
      }
      return true;
    } catch (err) {
      backend.refresh();
      const reason = '任务提交失败。' + storageError(err);
      if (options.upload) throw new Error(reason);
      setError(reason);
      return false;
    } finally {
      setSubmitting([]);
    }
  }

  function edit(next: DrawingRecord) {
    if (busy) return;
    setPinned(next.id);
    setDraft(next);
    setMessage('');
  }

  async function review() {
    if (!record || busy || !hasResult(record)) return;
    setPinned(record.id);
    setSaving(true);
    setError('');
    try {
      await save({ ...record, extraction: { ...record.extraction, audit: undefined, review_notes: undefined },
        resultStatus: 'reviewed', lastAttempt: undefined, updatedAt: new Date().toISOString() });
      setDraft(undefined);
      setMessage('校对结果已保存。');
    } catch (err) {
      setError('校对保存失败。' + storageError(err));
    } finally {
      setSaving(false);
    }
  }

  async function cancel(key?: string) {
    const task = jobs.find((j) => j.drawingId === key);
    if (!task) return;
    try { await backend.cancel(task.id); }
    catch (err) { setError(storageError(err)); }
  }
  return {
    record, dirty, busy, saving: saving || !!submitting.length, running, queued, progress, message,
    error, syncError: backend.syncError, submitting: submitting.length,
    tasks: drawings, batch, runningId, active, waiting, syncing, concurrency, serverNow: backend.snapshot.serverNow,
    configure: backend.configure, connected: backend.connected, liveLayout: current?.layout ?? [],
    following: !pinned, locked, status, select, clear, edit, review,
    addUploads: (records: DrawingRecord[]) => enqueue(records, { upload: true }),
    start: (target: DrawingRecord, page?: number) => enqueue([target], { page }),
    startBatch: (targets: DrawingRecord[]) => enqueue(targets, { batch: true }),
    retry: (target: DrawingRecord, page?: number) => enqueue([target], { retry: true, page }),
    retryBatch: (targets: DrawingRecord[]) => enqueue(targets, { retry: true, batch: true }),
    remove: cancel,
    showAttempt: () => setClosed(undefined),
    stop: () => cancel(id),
    closeProgress: (target = record) => setClosed(target?.lastAttempt),
    dismiss: () => { setError(''); setMessage(''); },
  };
}

export type ParsingSession = ReturnType<typeof useParsing>;

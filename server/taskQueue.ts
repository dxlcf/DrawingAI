import { DrawingStore, SHARED } from './drawingStore.ts';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { analysisSteps, applyStep, finishTrace, newTrace, planRemaining, type ParseTrace } from '../src/lib/progress.ts';
import { AUTO_RETRY_DELAYS_MS, validConcurrency, type PageData, type TaskInfo, type TaskOutput, type TaskSnapshot } from '../src/lib/parseQueue.ts';
import { preparationSteps, prepareDrawing, type Analyze, type WorkItem } from './prepare.ts';
import { Progress } from './progress.ts';

interface Job {
  id: string;
  owner: string;
  item: WorkItem;
  trace: ParseTrace;
  retryAt?: number;
  progress?: Progress;
  layout?: TaskInfo['layout'];
  preview?: PageData;
}

export class QueueError extends Error {}

function canRetry(error: unknown, step: Progress['failedStep']) {
  // Model and CAD errors carry the status before any user-facing redaction.
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return [408, 425, 429].includes(error.status) || (error.status >= 500 && error.status < 600);
  }
  // Network failures, interrupted streams and malformed model output often have no HTTP status.
  return step !== 'input' && step !== 'dxf' && step !== 'preview';
}

export function discardFiles(files: string[]) {
  for (const file of files) void unlink(file).catch(() => {});
}

// One scheduler per server. Only running jobs hold decoded drawings in memory.
// API credentials stay in the in-memory WorkItem, never in status responses or SQLite.
export class TaskQueue {
  readonly library: DrawingStore;
  private db: DatabaseSync;
  private pending: Job[] = [];
  private running = new Map<string, Job>();
  private wake?: ReturnType<typeof setTimeout>;
  private closed = false;
  private analyze: Analyze;
  private describe: (error: unknown) => string;
  private limit: number;

  constructor(path: string, analyze: Analyze, describe: (error: unknown) => string) {
    this.analyze = analyze;
    this.describe = describe;
    this.db = new DatabaseSync(path);
    // Only one process may schedule or recover jobs in a given data directory.
    this.db.exec(`
      PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, drawing TEXT NOT NULL, batch TEXT NOT NULL,
        status TEXT NOT NULL, trace TEXT, files TEXT, output TEXT, UNIQUE(owner, drawing)
      );
    `);
    this.library = new DrawingStore(this.db);
    const setting = this.db.prepare("SELECT value FROM settings WHERE key='concurrency'").get();
    this.limit = validConcurrency(setting?.value) ? setting.value : 1;
    // A server restart loses in-memory credentials. Do not silently repeat paid calls.
    for (const row of this.db.prepare("SELECT id, status, trace, files FROM jobs WHERE status IN ('running','queued')").all()) {
      const trace = finishTrace(JSON.parse(String(row.trace)), 'error', '服务已重启，请重试该任务。');
      if (row.status === 'queued' && trace.retryPausedAt == null) trace.neverStarted = true;
      this.complete(String(row.id), { trace });
      discardFiles(JSON.parse(String(row.files)));
    }
  }

  configure(value: number) {
    if (!validConcurrency(value)) throw new QueueError('并发数量无效。');
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES ('concurrency', ?)").run(value);
    this.limit = value;
    this.pump();
  }

  submit(owner: string, items: WorkItem[], retry: boolean) {
    const latest = this.db.prepare('SELECT batch FROM jobs WHERE owner=? ORDER BY rowid DESC LIMIT 1').get(owner);
    const existing = this.db.prepare('SELECT status, batch, output IS NOT NULL AS unsynced FROM jobs WHERE owner=? AND drawing=?');
    const active = this.db.prepare("SELECT batch FROM jobs WHERE owner=? AND status IN ('queued','running') LIMIT 1").get(owner);
    const sameBatch = retry && latest && items.every((item) => existing.get(owner, item.input.drawingId)?.batch === latest.batch);
    const batch = active?.batch ?? (sameBatch ? latest.batch : randomUUID());
    const jobs: Job[] = [];
    const insert = this.db.prepare(`INSERT OR REPLACE INTO jobs
      (id, owner, drawing, batch, status, trace, files) VALUES (?, ?, ?, ?, 'queued', ?, ?)`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const { drawingId, fileName, page } = item.input;
        if (item.input.storedSheet && owner !== SHARED) throw new QueueError('分图必须来自共享图纸库。');
        if (owner === SHARED) {
          const row = this.db.prepare("SELECT json_extract(record,'$.dwgSheet.key') AS frame FROM drawings WHERE id=? AND record IS NOT NULL").get(drawingId);
          if (!row) throw new QueueError('请先将图纸保存到共享图纸库。');
          if (row.frame != null && (item.input.format !== 'dwg' || item.input.paired))
            throw new QueueError('分图任务必须使用原始 DWG。');
          if (item.input.storedSheet && row.frame == null) throw new QueueError('分图记录不存在。');
          if (row.frame != null) item.readSheet = () => this.library.sourceBytes(drawingId);
          item.input.frameKey = row.frame == null ? undefined : String(row.frame);
        }
        const old = existing.get(owner, drawingId);
        if (old?.status === 'running' || old?.status === 'queued' || old?.unsynced) {
          throw new QueueError('图纸正在处理或等待同步，请刷新任务列表后重试。');
        }
        const trace = newTrace(fileName, page, preparationSteps(item.input));
        const id = randomUUID();
        insert.run(id, owner, drawingId, batch, JSON.stringify(trace), JSON.stringify(item.files));
        jobs.push({ id, owner, item, trace });
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.pending.push(...jobs);
    this.pump();
  }

  pump() {
    clearTimeout(this.wake);
    if (this.closed) return;
    const projects = this.library.projects;
    if (this.running.size + projects.running < this.limit) projects.startNext(() => this.pump());
    while (this.running.size + projects.running < this.limit && this.pending.length) {
      const now = Date.now();
      const index = this.pending.findIndex((j) => !j.retryAt || j.retryAt <= now);
      if (index === -1) {
        // Only delayed retries remain. They consume no concurrency slots.
        const next = this.pending.reduce((min, j) => Math.min(min, j.retryAt!), Infinity);
        this.wake = setTimeout(() => this.pump(), next - now);
        return;
      }
      const [job] = this.pending.splice(index, 1);
      if (job.retryAt) {
        const { fileName, page, startedAt, autoRetries } = job.trace;
        job.trace = {
          ...newTrace(fileName, page, preparationSteps(job.item.input)),
          startedAt, autoRetries: (autoRetries ?? 0) + 1,
          retryWaitMs: (job.trace.retryWaitMs ?? 0) + now - job.trace.retryPausedAt!,
        };
        job.retryAt = undefined;
      } else {
        job.trace.startedAt = now;
      }
      this.running.set(job.id, job);
      this.db.prepare("UPDATE jobs SET status='running', trace=? WHERE id=?").run(JSON.stringify(job.trace), job.id);
      void this.execute(job).catch((err) => {
        // execute() already retries a failed output write with just the error trace.
        console.error('无法保存任务状态，请检查任务目录和磁盘空间。', err);
      }).finally(() => {
        this.running.delete(job.id);
        if (!job.retryAt && !this.closed) discardFiles(job.item.files);
        this.pump();
      });
    }
  }

  private requeue(job: Job, delay: number) {
    job.trace.retryPausedAt = Date.now();
    this.db.prepare("UPDATE jobs SET status='queued', trace=? WHERE id=?").run(JSON.stringify(job.trace), job.id);
    // Retain the last steps for a stop during backoff, but release the decoded drawing.
    job.progress = undefined;
    job.layout = undefined;
    job.preview = undefined;
    job.retryAt = Date.now() + delay;
    this.pending.push(job);
  }

  private complete(id: string, output: TaskOutput) {
    this.library.transaction(() => {
      const row = this.db.prepare('SELECT owner,drawing FROM jobs WHERE id=?').get(id);
      if (row?.owner === SHARED) this.library.finish(String(row.drawing), id, output);
      this.db.prepare('UPDATE jobs SET status=?, files=NULL, trace=NULL, output=? WHERE id=?')
        .run(output.trace.status, row?.owner === SHARED ? null : JSON.stringify(output), id);
    });
  }

  private async execute(job: Job) {
    const progress = new Progress(undefined, undefined, (event) => {
      if (progress.signal.aborted) return;
      if (event.type === 'step') job.trace = applyStep(job.trace, event);
      if (event.type === 'layout') job.layout = event.regions;
    });
    job.progress = progress;
    let saving = false;
    try {
      const { data, analysis } = await prepareDrawing(job.item, progress);
      progress.signal.throwIfAborted();
      job.preview = data;
      job.trace = planRemaining(job.trace, analysisSteps(!!analysis.dwgBase64));
      const extraction = await this.analyze(analysis, progress);
      progress.signal.throwIfAborted();
      saving = true;
      this.complete(job.id, { trace: finishTrace(job.trace, 'done'), page: data, extraction });
    } catch (err) {
      if (this.closed) return;
      const stopped = progress.signal.aborted;
      progress.cancel();
      const delay = AUTO_RETRY_DELAYS_MS[job.trace.autoRetries ?? 0];
      if (!stopped && !saving && delay !== undefined && canRetry(err, progress.failedStep)) {
        this.requeue(job, delay);
        return;
      }
      const trace = stopped ? finishTrace(job.trace, 'stopped')
        : finishTrace(job.trace, 'error', this.describe(err), progress.failedStep);
      this.complete(job.id, { trace });
    }
  }

  snapshot(owner: string): TaskSnapshot {
    const rows = this.db.prepare(`SELECT id, drawing, batch, status, output IS NOT NULL AS unsynced
      FROM jobs WHERE owner=? ORDER BY rowid`).all(owner);
    // SQLite row order is the submission order. A retry rejoins at the back of the queue.
    const waiting = new Map<string, Pick<TaskInfo, 'queuePosition' | 'retry' | 'firstStartedAt'>>();
    const now = Date.now();
    let position = 0;
    for (const job of this.pending) {
      if (job.owner !== owner) continue;
      const seconds = Math.max(0, Math.ceil(((job.retryAt ?? now) - now) / 1000));
      waiting.set(job.id, {
        firstStartedAt: job.retryAt ? job.trace.startedAt : undefined,
        queuePosition: seconds ? undefined : ++position,
        retry: job.retryAt ? { number: (job.trace.autoRetries ?? 0) + 1, seconds } : undefined,
      });
    }
    const jobs = rows.map((row): TaskInfo => {
      const live = this.running.get(String(row.id));
      return {
        id: String(row.id), drawingId: String(row.drawing), batch: String(row.batch),
        status: row.status as TaskInfo['status'], needsSync: !!row.unsynced,
        ...waiting.get(String(row.id)),
        trace: live?.trace, layout: live?.layout, preview: !!live?.preview,
      };
    });
    return { concurrency: this.limit, jobs, serverNow: now };
  }

  result(owner: string, id: string) {
    return this.db.prepare('SELECT output FROM jobs WHERE owner=? AND id=?').get(owner, id)?.output;
  }

  preview(owner: string, id: string) {
    const job = this.running.get(id);
    return job?.owner === owner ? job.preview : undefined;
  }

  acknowledge(owner: string, id: string) {
    this.db.prepare('UPDATE jobs SET output=NULL WHERE owner=? AND id=?').run(owner, id);
  }

  cancel(owner: string, id: string) {
    const active = this.running.get(id);
    if (active?.owner === owner) {
      active.progress?.cancel();
      return;
    }
    const index = this.pending.findIndex((j) => j.owner === owner && j.id === id);
    if (index < 0) throw new QueueError('任务已结束或不存在。');
    const [job] = this.pending.splice(index, 1);
    if (job.retryAt) {
      this.complete(id, { trace: finishTrace(job.trace, 'stopped') });
    } else {
      this.db.prepare('DELETE FROM jobs WHERE id=? AND owner=?').run(id, owner);
    }
    discardFiles(job.item.files);
    this.pump();
  }

  forget(owner: string, drawingId: string) {
    const row = this.db.prepare('SELECT status FROM jobs WHERE owner=? AND drawing=?').get(owner, drawingId);
    if (row?.status === 'queued' || row?.status === 'running') throw new QueueError('请先移出或停止任务。');
    this.db.prepare('DELETE FROM jobs WHERE owner=? AND drawing=?').run(owner, drawingId);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.wake);
    for (const job of this.running.values()) job.progress?.cancel();
    this.library.projects.close();
    this.db.close();
  }
}

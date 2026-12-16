import type { AppSettings, DrawingRecord, LayoutRegion, SourceFileFormat } from '../types/drawing.ts';
import type { ParseTrace } from './progress.ts';

export const MAX_CONCURRENCY = 100;
export const AUTO_RETRY_DELAYS_MS = [5_000, 15_000] as const;
export function validConcurrency(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CONCURRENCY;
}

export interface TaskInput {
  drawingId: string;
  fileName: string;
  page: number;
  format: SourceFileFormat | 'preview';
  paired: boolean;
  frameKey?: string;
  storedSheet?: boolean;
  dxfTextContext?: string;
}

export interface Submission {
  inputs: TaskInput[];
  settings: AppSettings;
  retry: boolean;
}

export interface TaskInfo {
  id: string;
  drawingId: string;
  batch: string;
  status: 'queued' | ParseTrace['status'];
  queuePosition?: number;
  firstStartedAt?: number;
  retry?: { number: number; seconds: number };
  trace?: ParseTrace;
  layout?: LayoutRegion[];
  preview?: boolean;
  needsSync: boolean;
}

export interface TaskSnapshot {
  serverNow?: number;
  concurrency: number;
  jobs: TaskInfo[];
}

export function batchElapsed(
  batch: DrawingRecord[], active: Map<string, TaskInfo>, waiting: Map<string, TaskInfo>, now: number
) {
  let start = Infinity;
  let end = 0;
  for (const drawing of batch) {
    const pending = waiting.get(drawing.id);
    const running = active.get(drawing.id);
    if (pending || running) {
      start = Math.min(start, running?.trace?.startedAt ?? pending?.firstStartedAt ?? Infinity);
      end = now;
      continue;
    }
    const trace = drawing.lastAttempt ?? drawing.parseTrace;
    if (!trace || trace.neverStarted || trace.endedAt == null) continue;
    start = Math.min(start, trace.startedAt);
    end = Math.max(end, trace.endedAt);
  }
  return Number.isFinite(start) ? Math.max(0, end - start) : undefined;
}

export type PageData = Pick<DrawingRecord, 'imageDataUrl' | 'thumbnailDataUrl' | 'pdfBase64' |
  'activePage' | 'pageCount' | 'dxfTextContext' | 'dxfTextCount'>;

export interface TaskOutput {
  trace: ParseTrace;
  page?: PageData;
  extraction?: DrawingRecord['extraction'];
}

export function mergeOutput(record: DrawingRecord, jobId: string, output: TaskOutput): DrawingRecord {
  if (record.syncedJobId === jobId) return record;
  const updatedAt = new Date(output.trace.endedAt ?? Date.now()).toISOString();
  const base = { ...record, syncedJobId: jobId, updatedAt };
  if (output.trace.status !== 'done' || !output.extraction) {
    return { ...base, lastAttempt: output.trace };
  }
  return {
    ...base, ...output.page, extraction: output.extraction, parseTrace: output.trace,
    resultStatus: 'parsed', lastAttempt: undefined,
  };
}

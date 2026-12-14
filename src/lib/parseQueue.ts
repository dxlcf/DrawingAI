import type { AppSettings, DrawingRecord, LayoutRegion, SourceFileFormat } from '../types/drawing.ts';
import type { ParseTrace } from './progress.ts';

export const MAX_CONCURRENCY = 8;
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
  retry?: { number: number; seconds: number };
  trace?: ParseTrace;
  layout?: LayoutRegion[];
  preview?: boolean;
  needsSync: boolean;
}

export interface TaskSnapshot {
  concurrency: number;
  jobs: TaskInfo[];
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

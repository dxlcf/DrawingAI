import { drawingStatus, statusLabels, type DrawingStatus } from '../lib/drawingLibrary';
import type { DrawingRecord } from '../types/drawing';

const tones: Record<DrawingStatus, string> = {
  pending: 'text-amber-700 bg-amber-50',
  queued: 'text-indigo-700 bg-indigo-50',
  retrying: 'text-amber-800 bg-amber-50',
  running: 'text-blue-700 bg-blue-50 motion-safe:animate-pulse',
  syncing: 'text-blue-700 bg-blue-50',
  parsed: 'text-teal-700 bg-teal-50',
  passed: 'text-emerald-700 bg-emerald-50',
  needs_review: 'text-amber-800 bg-amber-100',
  reviewed: 'text-emerald-700 bg-emerald-50',
  error: 'text-red-700 bg-red-50',
  stopped: 'text-slate-600 bg-slate-100',
};

export function StatusBadge({ record, status = drawingStatus(record) }: { record: DrawingRecord; status?: DrawingStatus }) {
  return (
    <span className={'inline-flex shrink-0 items-center gap-1.5 rounded px-2 py-1 text-[11px] font-medium ' + tones[status]}>
      <span className="size-1.5 rounded-full bg-current" />
      {statusLabels[status]}
    </span>
  );
}

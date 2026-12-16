import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Clock3, PanelLeftClose, RotateCw, Search, X } from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import { matchesDrawing } from '../lib/drawingLibrary';
import { AUTO_RETRY_DELAYS_MS, batchElapsed } from '../lib/parseQueue';
import { formatElapsed, parseElapsed, stepNames } from '../lib/progress';
import type { ParsingSession } from '../lib/useParsing';
import { StatusBadge } from './DrawingStatus';

interface Props {
  drawings: DrawingRecord[];
  session: ParsingSession;
  onCollapse: () => void;
}

export function QueueProgress({ session }: { session: ParsingSession }) {
  const { batch, active, runningId, waiting, following, syncing } = session;
  if (!batch.length) return null;
  const pendingSync = batch.filter((d) => syncing.has(d.id)).length;
  const retrying = [...waiting.values()].filter((task) => task.retry).length;
  const done = batch.length - waiting.size - active.size - pendingSync;
  const failed = batch.filter((d) => session.status(d) === 'error').length;
  const stopped = batch.filter((d) => session.status(d) === 'stopped').length;
  const success = done - failed - stopped;
  const passed = batch.filter(d => session.status(d) === 'passed').length;
  const flagged = batch.filter(d => session.status(d) === 'needs_review').length;
  const elapsed = batchElapsed(batch, active, waiting, session.serverNow ?? Date.now());
  const current = batch.find((d) => d.id === runningId);
  return (
    <section aria-label="批量解析进度" className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-600 tabular-nums">
      <div className="flex items-center gap-2">
        <span className="font-medium text-slate-900">本次任务</span>
        <span>{done} / {batch.length} 已结束</span>
        <div className="flex h-1.5 w-24 overflow-hidden rounded-full bg-slate-100 sm:w-32"
          role="progressbar" aria-label="已结束任务" aria-valuemin={0} aria-valuemax={batch.length} aria-valuenow={done}>
          <div className="bg-emerald-500" style={{ width: 100 * success / batch.length + '%' }} />
          <div className="bg-red-500" style={{ width: 100 * failed / batch.length + '%' }} />
          <div className="bg-slate-400" style={{ width: 100 * stopped / batch.length + '%' }} />
        </div>
      </div>
      {elapsed != null && (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap" title="从首张图纸开始解析计时，并发任务不重复累加">
          <Clock3 className="size-3.5" />队列总耗时
          <span className="font-medium text-slate-900">{formatElapsed(elapsed)}</span>
        </span>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <span className="text-emerald-700">成功 {success}</span>
        {passed > 0 && <span className="text-emerald-700">自动通过 {passed}</span>}
        {flagged > 0 && <span className="font-medium text-amber-800">待复核 {flagged}</span>}
        <span className={failed ? 'text-red-700' : ''}>失败 {failed}</span>
        {stopped > 0 && <span>已停止 {stopped}</span>}
        <span className="text-blue-700">解析中 {active.size} · 并发上限 {session.concurrency}</span>
        <span>排队 {waiting.size - retrying}</span>
        {retrying > 0 && <span className="text-amber-700">等待重试 {retrying}</span>}
        {pendingSync > 0 && <span>同步中 {pendingSync}</span>}
      </div>
      {(active.size > 0 || waiting.size > 0) && <span className="text-slate-500">后端执行中，可关闭页面</span>}
      {current && (
        <button className="flex min-w-0 items-center gap-1 text-blue-700 hover:underline lg:ml-auto"
          title={current.relativePath || current.fileName} onClick={() => session.select()} disabled={session.saving}>
          <span className="size-1.5 shrink-0 rounded-full bg-blue-600 motion-safe:animate-pulse" />
          <span className="max-w-52 truncate">{current.fileName}</span>
          <span className="shrink-0">{following ? '跟随中' : '跟随进度'}</span>
          {!following && <ChevronRight className="size-3" />}
        </button>
      )}
    </section>
  );
}

export function ParseTaskList({ drawings, session, onCollapse }: Props) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'batch' | 'failed' | 'review'>('all');
  const { batch, active, waiting } = session;
  const selectedId = session.record?.id;
  const selectedJob = selectedId && (active.get(selectedId) ?? waiting.get(selectedId))?.id;
  const activeRow = useRef<HTMLDivElement>(null);
  const inBatch = new Set(batch.map((d) => d.id));
  const all = [...batch, ...drawings.filter((d) => !inBatch.has(d.id))];
  const failed = all.filter((d) => session.status(d) === 'error');
  const review = all.filter(d => d.resultStatus === 'parsed' && d.extraction.audit?.status === 'needs_review');
  const list = scope === 'batch' ? batch : scope === 'failed' ? failed : scope === 'review' ? review : all;
  const filtered = list.filter((d) => matchesDrawing(d, query));
  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, selectedJob]);

  return (
    <section className="flex h-full min-h-0 flex-col rounded-lg border border-slate-200 bg-white">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h2 className="text-sm font-semibold">解析任务</h2>
        <button className="icon-action" aria-label="收起任务列表" onClick={onCollapse}><PanelLeftClose className="size-4" /></button>
      </div>
      <label className="relative mx-2">
        <Search className="absolute top-2 left-2 size-3.5 text-slate-400" />
        <input className="library-input h-8 w-full pl-7" type="search" placeholder="文件名、路径、图号或图名"
          aria-label="搜索解析任务" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <div className="grid grid-cols-4 gap-1 px-2 py-2">
        {([['all', '全部', all.length], ['batch', '本次', batch.length], ['review', '待复核', review.length], ['failed', '失败', failed.length]] as const)
          .map(([value, name, count]) => (
            <button key={value} className="flex-1 rounded py-1 text-[11px] text-slate-600 hover:bg-slate-50 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
              aria-pressed={scope === value} onClick={() => setScope(value)}>{name}
              <span className={'block tabular-nums ' + (value === 'review' && count ? 'font-semibold text-amber-800' : '')}>{count}</span></button>
          ))}
      </div>
      {scope === 'failed' && filtered.length > 1 && (
        <button className="action-secondary mx-2 mb-2 text-blue-700" disabled={session.saving}
          onClick={async () => {
            if (await session.retryBatch(filtered)) setScope('batch');
          }}>
          <RotateCw className="size-3.5" />
          {query.trim() ? '重试匹配的 ' : '重试全部 '}{filtered.length} 项
        </button>
      )}
      <div className="relative min-h-0 flex-1 overflow-y-auto border-t border-slate-200">
        {filtered.map((d) => {
          const status = session.status(d);
          const path = d.relativePath || d.fileName;
          const selected = d.id === selectedId;
          const isRunning = status === 'running';
          const trace = active.get(d.id)?.trace;
          const queued = waiting.get(d.id);
          const timing = queued || status === 'syncing' ? undefined : trace ?? d.lastAttempt ?? d.parseTrace;
          const retry = queued?.retry;
          const action = retry ? '停止自动重试' : '移出队列';
          const steps = trace?.steps ?? [];
          const stage = steps.filter((s) => s.status === 'running').map((s) => stepNames[s.id]).join('、');
          const completed = steps.filter((s) => s.status === 'done').length;
          return (
            <div key={d.id} ref={selected ? activeRow : null}
              className={'relative isolate border-b border-b-slate-200 border-l-2 px-3 py-2.5 text-xs ' +
                (selected ? 'border-l-blue-600 bg-blue-50/80' : 'border-l-transparent hover:bg-slate-50')}>
              <button className="block w-full text-left after:absolute after:inset-0 after:z-10 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-blue-600 focus-visible:after:ring-inset" disabled={session.saving} aria-pressed={selected}
                onClick={() => session.select(d)} title={path}>
                <span className="block truncate font-medium">{d.fileName}</span>
                {d.relativePath && <span className="mt-1 block truncate text-[11px] text-slate-500">{d.relativePath}</span>}
                {d.extraction.title_block.part_name && (
                  <span className="mt-1 block truncate text-[11px] text-slate-500">{d.extraction.title_block.part_name} · {d.extraction.title_block.part_number}</span>
                )}
              </button>
              <div className="mt-1.5 flex items-center justify-between gap-1">
                <StatusBadge record={d} status={status} />
                {timing && !timing.neverStarted && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-slate-600 tabular-nums"
                    title="解析耗时（不含排队和自动重试等待）">
                    <Clock3 className="size-3" aria-hidden="true" />
                    <span className="sr-only">解析耗时</span>
                    {formatElapsed(parseElapsed(timing, session.serverNow ?? Date.now()))}
                  </span>
                )}
                {isRunning && <span className="truncate text-[11px] text-blue-700" title={stage}>{stage || '处理中'} · {completed}/{steps.length}</span>}
                {queued && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-slate-600 tabular-nums">
                    {retry && <span>{retry.number}/{AUTO_RETRY_DELAYS_MS.length} ·</span>}
                    {retry?.seconds ? retry.seconds + ' 秒后' : '第 ' + queued.queuePosition + ' 位'}
                    <button className="relative z-20 inline-flex size-6 items-center justify-center rounded hover:bg-red-50 hover:text-red-700"
                      title={action} aria-label={action + ' ' + path} onClick={() => session.remove(d.id)}>
                      <X className="size-3.5" />
                    </button>
                  </span>
                )}
                {(status === 'error' || status === 'stopped') && (
                  <button className="relative z-20 inline-flex items-center gap-1 rounded bg-white px-1.5 py-1 text-blue-700 ring-1 ring-slate-200 hover:bg-blue-50"
                    aria-label={'重试 ' + path} onClick={() => session.retry(d)} disabled={session.saving || session.locked(d.id)}>
                    <RotateCw className="size-3" />重试
                  </button>
                )}
              </div>
              {!!trace?.autoRetries && (
                <p className="mt-1 text-[11px] text-blue-700">自动重试 {trace.autoRetries}/{AUTO_RETRY_DELAYS_MS.length}</p>
              )}
              {status === 'error' && !!d.lastAttempt?.autoRetries && (
                <p className="mt-1 text-[11px] text-slate-500">已自动重试 {d.lastAttempt.autoRetries} 次</p>
              )}
              {status === 'error' && <p className="mt-1.5 line-clamp-2 break-all text-[11px] text-red-700" title={d.lastAttempt?.error}>{d.lastAttempt?.error}</p>}
              {d.resultStatus === 'parsed' && d.extraction.audit?.status === 'needs_review' &&
                <p className="mt-1 line-clamp-2 break-words text-[11px] text-amber-800">{d.extraction.audit.issues[0]?.message}</p>}
            </div>
          );
        })}
        {!filtered.length && <p className="px-2 py-8 text-center text-xs text-slate-500">暂无匹配任务</p>}
      </div>
    </section>
  );
}

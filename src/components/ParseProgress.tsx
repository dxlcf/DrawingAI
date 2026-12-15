import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock3,
  Cpu,
  FileScan,
  GitFork,
  History,
  Loader2,
  RotateCw,
  Square,
  Workflow,
  X,
} from 'lucide-react';
import { parseElapsed, stepNames, type ParseStep, type ParseTrace } from '../lib/progress';
import { AUTO_RETRY_DELAYS_MS } from '../lib/parseQueue';

function duration(ms: number) {
  return ms < 1 ? '<1 ms' : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
}

function clock(ms: number) {
  ms = Math.round(ms / 100) * 100;
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');
  return pad(ms / 60000) + ':' + pad((ms / 1000) % 60) + '.' + (Math.floor(ms / 100) % 10);
}

export function TraceButton({ trace, onOpen }: { trace: ParseTrace; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full shrink-0 items-center gap-2 rounded-md bg-white border border-slate-200 hover:border-blue-300 hover:bg-blue-50/40 text-left px-3 py-2 mb-2 text-xs text-slate-600 cursor-pointer transition-colors"
    >
      <CircleCheck className="size-4 text-emerald-600" />
      <span className="font-medium text-slate-800">解析完成</span>
      <span className="font-mono tabular-nums">
        {!trace.neverStarted && duration(parseElapsed(trace, trace.startedAt))}
      </span>
      <span className="ml-auto inline-flex items-center gap-1 text-blue-700 font-medium">
        <History className="size-3.5" />
        查看过程
        <ChevronRight className="size-3" />
      </span>
    </button>
  );
}

function StepRow({ step, index, now, ended }: { step: ParseStep; index: number; now: number; ended: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const output = step.output?.filter(([, value]) => value) ?? [];
  const { status, id, detail } = step;
  const parallel = id === 'layout' || id === 'semantic';
  const running = status === 'running';
  const elapsed = step.duration ?? (step.startedAt ? now - step.startedAt : 0);
  const label = {
    running: '进行中',
    done: '完成',
    waiting: ended ? '未执行' : '等待中',
    error: '失败',
    stopped: '已停止',
  }[status];
  const activeText = running
    ? 'text-blue-700'
    : status === 'error'
      ? 'text-red-700'
      : status === 'waiting'
        ? 'text-slate-500'
        : 'text-slate-800';
  return (
    <li data-stage={id} data-status={status} className="relative flex items-start gap-3 group">
      <div
        aria-hidden
        className={
          'absolute top-5 bottom-0 left-[9.5px] w-px group-last:hidden ' +
          (status === 'done' ? 'bg-emerald-200' : 'bg-slate-200')
        }
      />
      <span aria-label={label} className="mt-0.5 shrink-0 bg-white relative">
        {status === 'done' ? (
          <span className="flex size-5 items-center justify-center bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-full">
            <Check className="size-3" strokeWidth={3} />
          </span>
        ) : running ? (
          <Loader2 className="size-5 motion-safe:animate-spin text-blue-600" />
        ) : status === 'error' ? (
          <CircleAlert className="size-5 text-red-600" />
        ) : status === 'stopped' ? (
          <X className="size-5 text-slate-500" />
        ) : (
          <span className="flex items-center justify-center size-5 rounded-full border border-slate-200 font-mono text-[11px] text-slate-500">
            {index + 1}
          </span>
        )}
      </span>
      <div className="flex-1 min-w-0 pb-3.5 group-last:pb-0">
        <div className="flex items-center gap-1.5 min-h-6">
          <h4 className={'text-[13px] font-semibold ' + activeText}>
            {output.length ? (
              <button
                type="button"
                aria-expanded={expanded}
                title="查看步骤输出"
                onClick={() => setExpanded((v) => !v)}
                className="flex items-center gap-1 cursor-pointer hover:text-blue-700"
              >
                {stepNames[id]}
                <ChevronRight
                  className={'size-3.5 text-slate-500 transition-transform ' + (expanded ? 'rotate-90' : '')}
                />
              </button>
            ) : (
              stepNames[id]
            )}
          </h4>
          {parallel && (
            <span className="inline-flex items-center gap-0.5 text-[10px] px-1 py-px rounded bg-blue-50 text-blue-700">
              <GitFork className="size-3 rotate-90" />
              并行
            </span>
          )}
          <span
            className={
              'ml-auto font-mono text-[11px] whitespace-nowrap tabular-nums ' +
              (running ? 'text-blue-600' : 'text-slate-500')
            }
          >
            {status === 'waiting' || status === 'stopped' ? label : duration(elapsed)}
          </span>
        </div>
        {detail && (
          <div
            className={'text-xs leading-[18px] break-words ' + (running ? 'text-blue-700' : 'text-slate-500')}
          >
            {detail}
          </div>
        )}
        {running && (
          <span className="mt-1 flex items-center gap-1.5 text-[11px] font-medium text-blue-600">
            <span className="size-1.5 rounded-full bg-blue-500 motion-safe:animate-pulse" />
            {step.chars
              ? '已接收 ' + step.chars.toLocaleString() + ' 个字符'
              : step.model
                ? '等待模型响应'
                : '进行中'}
          </span>
        )}
        {status === 'done' && step.tokens && (
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
            输入 {step.tokens.input.toLocaleString()} · 输出 {step.tokens.output.toLocaleString()} tokens
          </div>
        )}
        {step.retries?.map(
          (retry, i) =>
            status !== 'running' && (
              <div key={i} className="mt-1 text-[11px] text-amber-700">
                {retry}
              </div>
            )
        )}
        {expanded && (
          <dl className="mt-2 rounded-md border border-slate-200 text-xs divide-y divide-slate-100 break-words">
            {output.map(([key, value], i) => (
              <div key={i} className="grid grid-cols-[minmax(4rem,28%)_minmax(0,1fr)] leading-5">
                <dt className="bg-slate-50 text-slate-500 py-1 px-2">{key}</dt>
                <dd className="py-1 px-2 text-slate-800">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </li>
  );
}

export function ParseProgress({
  trace,
  onStop,
  onClose,
  onRetry,
}: {
  trace: ParseTrace;
  onStop: () => void;
  onClose: () => void;
  onRetry: () => void;
}) {
  const live = trace.status === 'running';
  const complete = trace.status === 'done';
  const [now, setNow] = useState(Date.now);
  const list = useRef<HTMLOListElement>(null);
  const done = trace.steps.filter((step) => step.status === 'done').length;
  const current = trace.steps
    .filter((step) => step.status === 'running')
    .map((step) => stepNames[step.id])
    .join('、');
  const failed = trace.steps.find((step) => step.status === 'error');
  const model = trace.steps.find((step) => step.model)?.model;
  const title = { running: '解析中', error: '解析失败', stopped: '已停止', done: '已完成' }[trace.status];
  const tone = {
    running: 'text-blue-700 bg-blue-50',
    done: 'text-emerald-700 bg-emerald-50',
    stopped: 'text-slate-600 bg-slate-100',
    error: 'text-red-700 bg-red-50',
  }[trace.status];

  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [live]);
  useEffect(() => {
    if (complete || !list.current) return;
    const active = list.current.querySelectorAll<HTMLElement>('[data-status="running"], [data-status="error"]');
    const last = active[active.length - 1];
    if (last && last.offsetTop + last.clientHeight > list.current.scrollTop + list.current.clientHeight) {
      list.current.scrollTop = last.offsetTop + last.clientHeight - list.current.clientHeight + 14;
    }
  }, [current, complete]);

  return (
    <section
      aria-label="解析过程"
      className="flex max-h-[min(60dvh,560px)] flex-col overflow-hidden rounded-lg border border-slate-200 bg-white"
    >
      <div className="px-4 pt-3.5 pb-3 border-b border-slate-100 shrink-0">
        <div className="flex items-center gap-2">
          <Workflow className="size-4 text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-900">解析过程</h3>
          <span className={'text-[11px] font-medium rounded px-1.5 py-0.5 ' + tone}>{title}</span>
          <div className="ml-auto inline-flex gap-1.5 items-center text-[13px] font-mono tabular-nums text-slate-700">
            <Clock3 className="size-3.5 text-slate-400" />
            {!trace.neverStarted && clock(parseElapsed(trace, now))}
          </div>
        </div>
        <div className="flex items-center gap-2 mt-2 text-xs text-slate-500">
          <span title={trace.fileName} className="truncate">
            {trace.fileName}
          </span>
          <span className="shrink-0">第 {trace.page} 页</span>
          <span className="shrink-0 ml-auto tabular-nums">
            已完成 {done} / {trace.steps.length} 步
          </span>
        </div>
        {!!trace.autoRetries && (
          <p className="mt-2 text-xs text-slate-600">
            {live ? `自动重试 ${trace.autoRetries}/${AUTO_RETRY_DELAYS_MS.length}` : `已自动重试 ${trace.autoRetries} 次`}
          </p>
        )}
        <div
          role="progressbar"
          aria-label="已完成步骤"
          aria-valuemin={0}
          aria-valuenow={done}
          aria-valuemax={trace.steps.length}
          className="flex gap-1 mt-2.5"
        >
          {trace.steps.map((s) => (
            <span
              key={s.id}
              className={
                'h-[3px] flex-1 rounded-sm transition-colors ' +
                (s.status === 'done'
                  ? 'bg-emerald-500'
                  : s.status === 'running'
                    ? 'bg-blue-500 motion-safe:animate-pulse'
                    : s.status === 'error'
                      ? 'bg-red-500'
                      : 'bg-slate-200')
              }
            />
          ))}
        </div>
        <div role="status" className="sr-only">
          {title} {current}，共 {trace.steps.length} 步，完成 {done} 步
        </div>
      </div>

      <ol ref={list} className="relative flex-1 min-h-0 overflow-y-auto px-4 py-4">
        {trace.steps.map((step, index) => (
          <StepRow key={step.id} step={step} index={index} now={now} ended={!live} />
        ))}
      </ol>

      {trace.error && (
        <div
          role="alert"
          className="bg-red-50 border-t border-red-100 px-4 py-2.5 text-xs leading-5 text-red-800 break-words max-h-32 overflow-y-auto"
        >
          <strong className="block">{failed ? stepNames[failed.id] + '失败' : '解析失败'}</strong>
          {trace.error}
        </div>
      )}
      <div className="flex items-center gap-2 border-t border-slate-200 bg-slate-50/70 px-3 py-2.5 text-xs shrink-0">
        {live || complete ? (
          <span title={model} className="flex min-w-0 gap-1.5 items-center font-mono text-slate-600">
            <Cpu className="size-3.5 text-slate-400 shrink-0" />
            <span className="truncate">{model || '图纸预处理'}</span>
          </span>
        ) : (
          <button
            className="inline-flex gap-1 items-center px-2 py-1.5 text-slate-600 hover:text-slate-900 cursor-pointer"
            onClick={onClose}
          >
            <ArrowLeft className="size-3.5" />
            返回工作台
          </button>
        )}
        {live ? (
          <button
            onClick={onStop}
            className="ml-auto inline-flex items-center gap-1.5 shrink-0 bg-white border border-slate-300 hover:text-red-700 hover:border-red-300 rounded-md px-2.5 py-1.5 text-slate-700 cursor-pointer"
          >
            <Square className="size-3" />
            停止解析
          </button>
        ) : (
          <button
            onClick={complete ? onClose : onRetry}
            className="ml-auto inline-flex items-center gap-1.5 shrink-0 rounded-md bg-blue-600 hover:bg-blue-700 px-3 py-1.5 text-white cursor-pointer"
          >
            {complete ? (
              <>
                查看结果
                <ArrowRight className="size-3.5" />
              </>
            ) : (
              <>
                <RotateCw className="size-3.5" />
                重试
              </>
            )}
          </button>
        )}
      </div>
    </section>
  );
}

export function PreparingDrawing({ trace }: { trace: ParseTrace }) {
  const stage = trace.steps.find((s) => s.status === 'running');
  const failed = trace.steps.find((s) => s.status === 'error');
  return (
    <div className="cad-viewport-grid flex flex-col items-center justify-center h-full min-w-0 border border-slate-200 rounded-lg px-6 text-center">
      <div className="flex flex-col items-center justify-center bg-white border border-slate-300 shadow-sm w-44 aspect-[210/297] relative p-6 max-w-full">
        <div className="absolute inset-2 border border-slate-200 pointer-events-none" />
        <FileScan
          className={'size-10 mb-4 ' + (stage ? 'text-blue-600 motion-safe:animate-pulse' : 'text-slate-400')}
          strokeWidth={1.4}
        />
        <span className="text-sm font-medium text-slate-700">
          {stage ? stepNames[stage.id] : failed ? stepNames[failed.id] + '失败' : trace.status === 'error' ? '解析失败' : '解析已停止'}
        </span>
        <span className="mt-1.5 text-xs text-slate-500 max-w-full break-all line-clamp-3">
          {trace.fileName}
        </span>
      </div>
    </div>
  );
}

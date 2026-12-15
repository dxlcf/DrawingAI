import { useState } from 'react';
import { ArrowRight, CheckCircle2, ChevronDown, CircleAlert, CircleStop, Loader2, MessageSquare, Square } from 'lucide-react';
import type { BomJob } from '../types/bom';
import { buildSummary } from '../lib/chat';

interface Props {
  job: BomJob;
  stale: boolean;
  onStop: () => void;
  stopping: boolean;
  onInspect: (key: string) => void;
  onAsk: (question: string) => void;
  sending: boolean;
  onReview: (filter: 'all' | 'ai') => void;
  recommendations: number;
  pending: number;
}

export function BomBuildProgress({ job, stale, onStop, stopping, onInspect, onReview, onAsk, sending, pending, recommendations }: Props) {
  const [expanded, setExpanded] = useState(false);
  const live = job.status === 'running' || job.status === 'queued';
  const done = job.status === 'done';
  const trace = job.trace;
  const counts = trace?.counts;
  const rows = trace?.rows ?? [];
  const visible = live || expanded;
  const title = { queued: '等待构建', running: '正在构建', done: '构建完成', stopped: '已停止构建', error: '构建失败' }[job.status];
  const Icon = live ? Loader2 : done ? CheckCircle2 : job.status === 'error' ? CircleAlert : CircleStop;

  return <div className="space-y-4">
    <section aria-label="BOM 构建过程" className="rounded-lg border border-slate-200 text-xs leading-5">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <Icon className={'size-4 shrink-0 ' + (live ? 'animate-spin text-blue-600' : done ? 'text-emerald-600' : 'text-amber-600')} />
        <h3 className="font-semibold text-slate-900" role="status">{title}</h3>
        <span className="text-slate-500">{job.scope} 张装配图</span>
        {live ? <button className="ml-auto inline-flex items-center gap-1 text-slate-600 hover:text-red-700"
          disabled={stopping} onClick={onStop}><Square className="size-3" />停止构建</button>
          : !!trace && <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            className="ml-auto inline-flex items-center gap-1 text-blue-700 hover:underline">
            {expanded ? '收起过程' : '查看过程'}<ChevronDown className={'size-3.5 transition-transform ' + (expanded ? 'rotate-180' : '')} />
          </button>}
      </div>
      {visible && <div className="border-t border-slate-100 px-3 py-2.5">
        {trace && <p className="text-slate-600">{trace.summary}</p>}
        {live && <p role="status" className="mt-1 text-blue-700">{job.message}</p>}
        {!!job.total && <div className="mt-2 flex items-center gap-2">
          <progress aria-label="候选比对进度" max={job.total} value={job.completed} className="h-1.5 min-w-0 flex-1 accent-blue-600" />
          <span className="font-mono text-[11px] tabular-nums text-slate-500">{job.completed} / {job.total}</span>
        </div>}
        {rows.length > 0 && <div className="mt-2 max-h-[min(40dvh,360px)] divide-y divide-slate-100 overflow-auto border-t border-slate-100 pr-1">
          {job.completed + rows.filter(row => !row.result).length > rows.length &&
            <p className="py-1 text-[11px] text-slate-500">仅显示最近 {rows.length} 项。{done && '完整推荐见待确认列表。'}</p>}
          {rows.map((row, index) => <article className="space-y-1 py-2.5 last:pb-0" key={row.key ?? index}>
            <h4 className="font-medium text-slate-900">{row.item}</h4>
            <p className="text-slate-500">候选依据 · {row.evidence}</p>
            <p className={live || done ? 'text-blue-800' : 'text-slate-500'}>
              {row.result ?? (live ? '正在比对…' : '分析未完成')}
            </p>
            {(!stale || job.revision === undefined) && (live || done) && <div className="flex gap-4 pt-0.5 text-blue-700">
              <button type="button" className="inline-flex items-center gap-1 hover:underline disabled:opacity-50"
                disabled={sending} onClick={() => onAsk(`请对比「${row.item}」的候选子图，说明匹配依据和需核对的差异。`)}>
                <MessageSquare className="size-3" />追问此项
              </button>
              {done && !stale && row.key && <button type="button" className="inline-flex items-center gap-1 hover:underline"
                onClick={() => onInspect(row.key!)}>校对此项<ArrowRight className="size-3" /></button>}
            </div>}
          </article>)}
        </div>}
      </div>}
    </section>

    {!live && <div role={job.status === 'error' ? 'alert' : 'status'} className="space-y-1.5">
      <h3 className="font-semibold text-slate-900">{done ? '构建总结' : '构建已中断'}</h3>
      {done && counts && <dl className="my-3 grid grid-cols-3 divide-x divide-slate-200 rounded-md bg-slate-50 py-2.5 text-center text-xs text-slate-600">
        {([['检查明细', counts.checked, ''], ['已关联', counts.linked, 'text-teal-700'], ['待确认', counts.pending, 'text-amber-700']] as const)
          .map(([name, number, color]) => <div key={name}>
            <dt>{name}</dt><dd className={'mt-1 font-mono text-lg font-semibold tabular-nums ' + color}>{number}</dd>
          </div>)}
      </dl>}
      <p>{buildSummary(job)}</p>
      {stale && <p className="text-xs text-amber-700">以上为历史构建记录。问答和校对使用当前 BOM。</p>}
      {pending > 0 && <div className="flex flex-wrap gap-3 pt-1 text-xs font-medium text-blue-700">
        {recommendations > 0 && <button className="inline-flex items-center gap-1 hover:underline" onClick={() => onReview('ai')}>
          查看 AI 推荐 ({recommendations})<ArrowRight className="size-3.5" />
        </button>}
        <button className="inline-flex items-center gap-1 hover:underline" onClick={() => onReview('all')}>
          全部待确认 ({pending})<ArrowRight className="size-3.5" />
        </button>
      </div>}
    </div>}
  </div>;
}

import { ArrowRight } from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import type { ParsingSession } from '../lib/useParsing';
import { resultSummary, type ParseTrace } from '../lib/progress';
import { parsingKnowledge } from '../lib/chat';
import { AUTO_RETRY_DELAYS_MS } from '../lib/parseQueue';
import { AiChatPanel, type ChatSettings } from './AiChatPanel';
import { ParseProgress, TraceButton } from './ParseProgress';

interface Props extends ChatSettings {
  session: ParsingSession;
  record: DrawingRecord;
  otherPage: boolean;
  trace?: ParseTrace;
  expanded: boolean;
  onExpand: () => void;
  onClose: () => void;
}

export function ParsingChat({ session, record, otherPage, trace, expanded, onExpand, onClose, ...config }: Props) {
  const { queued, running } = session;
  const ready = !queued && !running && !otherPage && record.resultStatus !== 'pending' && (!trace || trace.status === 'done');
  const page = trace?.page ?? record.activePage ?? 1;
  const { title_block: title, flags } = record.extraction;
  const prompts = ready ? ['概括这张图纸的关键尺寸和公差', '哪些技术要求需要重点核对？', '列出明细中的材料和用量']
    : running ? ['当前已经完成了哪些步骤？'] : ['分析本次解析中断的原因和处理建议'];
  return (
    <AiChatPanel key={JSON.stringify([record.id, page, trace?.startedAt])}
      {...config} mode="parsing" scope={`第 ${page} 页 · ${record.fileName}${session.dirty ? ' · 未保存' : ''}`}
      drawings={ready ? [record] : []} onOpenDrawing={onClose}
      prompts={prompts} placeholder={ready ? '询问这页图纸的尺寸、材料或技术要求…' : '询问当前解析步骤…'}
      disabledReason={queued ? '任务开始后可询问解析进度' : !ready && !trace ? '请先解析当前页' : undefined}
      getKnowledgeBase={() => parsingKnowledge(record, trace)}>
      {queued ? <div className="space-y-2">
        <h3 className="font-semibold">
          {queued.retry ? `等待自动重试 · ${queued.retry.number}/${AUTO_RETRY_DELAYS_MS.length}` : `排队中 · 第 ${queued.queuePosition} 位`}
        </h3>
        <p className="text-slate-600">
          {queued.retry?.seconds ? `上次解析未成功，约 ${queued.retry.seconds} 秒后排队重试。`
            : queued.retry ? `排队第 ${queued.queuePosition} 位，轮到时自动重试。` : '前面的任务结束后会自动开始解析。'}
        </p>
        <button className="action-secondary" onClick={() => session.remove(record.id)}>
          {queued.retry ? '停止自动重试' : '移出队列'}
        </button>
      </div> : trace ? (
        trace.status === 'done' && !expanded
          ? <TraceButton trace={trace} onOpen={onExpand} />
          : <ParseProgress key={trace.startedAt} trace={trace} onStop={session.stop}
              onClose={onClose} onRetry={() => session.retry(record)} />
      ) : !ready && <p>{otherPage ? '当前页尚未解析。每份图纸保留一页结果，解析当前页成功后将替换原有结果。'
        : '点击「开始解析」后，这里会显示处理步骤、解析总结和问答。'}</p>}

      {ready && <div role="status" className="space-y-2">
        <h3 className="font-semibold text-slate-900">解析总结</h3>
        <p>{[title.part_name || record.fileName, title.part_number, title.material].filter(Boolean).join(' · ')}</p>
        <p className="text-xs text-slate-600">{resultSummary(record.extraction).detail}</p>
        {flags.summary && <p>{flags.summary}</p>}
        {record.extraction.review_notes?.map(note => <p key={note} className="text-amber-800">{note}</p>)}
        {(!expanded || !trace) && <button className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline"
          onClick={onClose}>查看结果<ArrowRight className="size-3.5" /></button>}
      </div>}
    </AiChatPanel>
  );
}

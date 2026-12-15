import { memo, useState } from 'react';
import { Bot, Brain, Braces, ChevronDown, CornerDownRight, Database, Wrench } from 'lucide-react';
import type { ChatTraceEvent } from '../types/chat';
import type { SearchTrace } from '../types/search';

function JsonBody({ content, full = false }: { content: string; full?: boolean }) {
  const [expanded, setExpanded] = useState(full);
  let text = content;
  try {
    const value = JSON.parse(content);
    text = JSON.stringify(value, null, 2);
    if (!full && text.length < 120) text = JSON.stringify(value);
  } catch { /* Keep malformed tool arguments inspectable. */ }
  const long = text.length > 360 || text.split('\n').length > 8;
  return <div className="mt-1 rounded-md bg-slate-50 text-slate-700">
    <pre tabIndex={0} className={'overflow-auto px-2.5 py-2 font-mono text-[11px] leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere] ' +
      (expanded ? 'max-h-96' : 'max-h-28')}>{text}</pre>
    {long && <button type="button" className="w-full border-t border-slate-200 py-1 text-[11px] text-blue-700 hover:bg-blue-50"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起' : '展开查看 · ' + content.length + ' 字符'}
    </button>}
  </div>;
}

export const AgentTrace = memo(function AgentTrace({ events, steps, running }: {
  events: ChatTraceEvent[];
  steps?: SearchTrace[];
  running: boolean;
}) {
  const [raw, setRaw] = useState(false);
  const [open, setOpen] = useState(true);
  if (!events.length && !steps?.length) return null;
  const turns = events.filter(e => e.type === 'turn');
  const messages = events.filter(e => e.type === 'assistant' || e.type === 'tool').map(e => e.message);
  const calls = messages.flatMap(m => m.role === 'assistant' ? m.tool_calls ?? [] : []);
  const results = new Set(messages.flatMap(m => m.role === 'tool' ? [m.tool_call_id] : []));
  return (
    <section aria-label="Agent Trace" className="mb-3 text-xs leading-5 text-slate-600">
      {!!turns.length && <div className="mb-2 flex items-center justify-between gap-1">
        <button type="button" className="flex items-center gap-1.5 font-medium text-slate-700 hover:text-blue-700"
          aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronDown size={14} className={open ? '' : '-rotate-90'} />
          Agent Trace <span className="font-normal text-slate-500">{turns.length} 轮 · {calls.length} 次调用</span>
        </button>
        <button type="button" aria-pressed={raw} onClick={() => { setRaw(!raw); setOpen(true); }}
          className="flex items-center gap-1 text-[11px] text-blue-700 hover:underline">
          <Braces size={13} />{raw ? '消息视图' : '原始消息'}
        </button>
      </div>}
      {open && (raw ? <JsonBody full content={JSON.stringify(turns[0]?.input ? [turns[0].input, ...messages] : messages)} /> :
        <ol className="space-y-2.5">
          {events.map((event, index) => {
            switch (event.type) {
              case 'turn':
                return <li key={index} className="flex items-center gap-1.5 border-t border-slate-100 pt-2">
                  <Bot size={15} className="shrink-0 text-blue-600" />
                  <strong className="shrink-0 font-medium text-slate-900">第 {event.round} 轮 · assistant</strong>
                  <span className="ml-auto truncate text-[11px] text-slate-500" title={event.model}>{event.model}</span>
                </li>;
              case 'assistant':
                // The final assistant message is rendered below with verified citations.
                if (!event.message.tool_calls) return null;
                return <li key={index} className="space-y-2">
                  {event.message.content && <p className="whitespace-pre-wrap text-[13px] text-slate-800">{event.message.content}</p>}
                  {event.message.tool_calls.map(call =>
                    <div key={call.id} className="border-l-2 border-blue-200 pl-2.5">
                      <div className="flex items-center gap-1.5 text-blue-700">
                        <Wrench size={13} /><code className="font-semibold">{call.function.name}</code>
                        {!results.has(call.id) && <span className="ml-auto">{running ? '执行中…' : '未返回'}</span>}
                      </div>
                      <code className="block text-[10px] leading-4 text-slate-500">{call.id}</code>
                      <JsonBody content={call.function.arguments} />
                    </div>
                  )}
                </li>;
              case 'tool':
                return <li key={index} className="border-l-2 border-emerald-200 pl-2.5">
                  <div className="flex items-center gap-1.5 text-emerald-800">
                    <CornerDownRight size={13} /><code className="font-semibold">tool</code>
                    <code className="text-[10px] leading-4 text-slate-500">{event.message.tool_call_id}</code>
                  </div>
                  <JsonBody content={event.message.content} />
                </li>;
              case 'summary':
                return <li key={index} className="whitespace-pre-wrap">
                  <Brain size={13} className="mr-1 inline text-blue-600" />思考摘要 · {event.text}
                </li>;
              case 'local':
                return <li key={index}><Database size={13} className="mr-1 inline" />{event.text}</li>;
              case 'compat':
                return <li key={index}>{event.label}<JsonBody content={JSON.stringify(event.data)} /></li>;
            }
          })}
        </ol>)}
      {!!steps?.length && !calls.length && <details className="mt-1 text-[11px] text-slate-500">
        <summary className="cursor-pointer hover:text-blue-700">本地检索明细</summary>
        {steps.map(({ tool, detail }, i) => <p key={i}><code>{tool}</code> · {detail}</p>)}
      </details>}
    </section>
  );
});

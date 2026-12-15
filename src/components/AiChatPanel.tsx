import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle, ChartColumn, Check, Copy, FileSearch, Network, ArrowUp, ArrowUpRight, ExternalLink, Loader2, MessageSquarePlus,
  PanelRightClose, RotateCw, Settings2, Sparkles, Square,
} from 'lucide-react';
import type { AppSettings, DrawingRecord, RagMessage } from '../types/drawing';
import { askAssistant, citationMatches, type ChatMode } from '../lib/chat';
import { askSearch, type SearchContext } from '../lib/searchClient';
import type { SearchAnswer } from '../types/search';
import type { ChatListener, ChatTraceEvent } from '../types/chat';
import { AgentTrace } from './AgentTrace';

type Message = RagMessage & { result?: SearchAnswer; trace?: ChatTraceEvent[]; interrupted?: string };

export interface ChatSettings {
  settings: AppSettings;
  onOpenSettings: () => void;
}

interface Props extends ChatSettings {
  mode: ChatMode;
  scope: string;
  prompts: string[];
  placeholder: string;
  disabledReason?: string;
  getKnowledgeBase?: () => unknown[];
  search?: SearchContext;
  drawings: DrawingRecord[];
  onOpenDrawing: (record: DrawingRecord) => void;
  onAmbiguous?: (value: string) => void;
  onClose?: () => void;
  children: ReactNode | ((ask: (question: string) => void, sending: boolean) => ReactNode);
}

const titles = { parsing: '图纸解析', search: '图纸检索', bom: 'BOM 构建' };
const waiting = { parsing: '正在核对本页解析信息', search: '正在检索项目图纸', bom: '正在核对装配关系和候选依据' };

// Search citation numbers are reassigned after verification. Never turn provisional
// numbers or a partial path into a link while chunks are still arriving.
function previewText(text: string) {
  return text.replace(/\[(?:证据|图号|文件)[:：][^\]\n]*\]/g, '')
    .replace(/\[(?:证(?:据)?|图(?:号)?|文(?:件)?)?(?:[:：][^\]\n]*)?$/, '');
}

export function desktopChat() {
  return window.matchMedia('(min-width: 64rem)').matches;
}

// Keep the conversation mounted when the work area is maximized.
export function ChatSidebar({ open, onClose, ...props }: Props & { open: boolean; onClose: () => void }) {
  const drawer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && !desktopChat()) drawer.current?.focus();
  }, [open]);
  return (
    <div ref={drawer} tabIndex={-1} hidden={!open} className={'min-h-0 shrink-0 outline-none max-lg:fixed max-lg:inset-0 max-lg:z-40 ' +
      (props.mode === 'search' ? 'lg:w-[clamp(350px,27vw,470px)]' : 'lg:w-[clamp(348px,29vw,464px)]')}
      onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
      <button aria-label="返回工作区" className="absolute inset-0 bg-slate-900/30 lg:hidden" onClick={onClose} />
      <div className="relative ml-auto h-full max-lg:w-[min(100%,440px)] max-lg:bg-white max-lg:shadow-xl">
        <AiChatPanel {...props} onClose={onClose} />
      </div>
    </div>
  );
}

export function AiChatPanel(props: Props) {
  const { mode, scope, prompts, disabledReason, settings, onOpenSettings, onClose, children } = props;
  const [messages, setMessages] = useState<Message[]>([]);
  const [trace, setTrace] = useState<ChatTraceEvent[]>([]);
  const [draft, setDraft] = useState('');
  const [question, setQuestion] = useState('');
  const [error, setError] = useState('');
  const [partial, setPartial] = useState('');
  const [stage, setStage] = useState('');
  const follow = useRef(true);
  const request = useRef<AbortController | null>(null);
  const stream = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const isSearch = mode === 'search';
  const latest = useRef<HTMLDivElement>(null);
  const sending = !!question && !error;
  const visible: Message[] = question ? [...messages,
    { id: 'u-' + messages.length, role: 'user', text: question, timestamp: '' },
    { id: 'm-' + messages.length, role: 'model', text: partial, trace, timestamp: '' },
  ] : messages;

  useEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    const el = stream.current;
    if (!el || !follow.current) return;
    if (latest.current && !question && isSearch) {
      // Start at the user's question so the first turn remains visible.
      el.scrollTop += latest.current.getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
    } else el.scrollTop = messages.length || question ? el.scrollHeight : 0;
  }, [messages, question, error, trace, partial, stage, isSearch]);

  // Keep interrupted turns visible, but never feed partial or unverified answers
  // back to the model as conversation history.
  function rememberInterruption(reason: string) {
    if (!partial && !trace.length) return;
    const timestamp = new Date().toISOString();
    setMessages(visible.map((m, i) => i < messages.length ? m : { ...m, timestamp, interrupted: reason }));
  }

  function cancel(clear = false) {
    request.current?.abort();
    request.current = null;
    if (!clear) {
      if (!draft) setDraft(question);
      rememberInterruption('已停止生成，以上内容不完整');
    }
    setQuestion('');
    setPartial('');
    setTrace([]);
    follow.current = true;
    setError('');
  }

  async function send(text: string) {
    const query = text.trim();
    if (!query || disabledReason || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    follow.current = true;
    if (error) rememberInterruption(error);
    setPartial('');
    setTrace([]);
    setStage(waiting[mode]);
    setError('');
    setQuestion(query);
    if (query === draft.trim()) setDraft('');
    const timestamp = new Date().toISOString();
    let events: ChatTraceEvent[] = [];
    let buffer = '';
    let shown = 0;
    let painting: Promise<void> | undefined;
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Coalesce tiny tokens, limiting any burst to at most 16 updates.
    async function paint() {
      do {
        await new Promise(resolve => window.setTimeout(resolve, 16));
        if (request.current !== controller || controller.signal.aborted) return;
        const step = smooth && !document.hidden ? Math.max(5, Math.ceil(buffer.length / 16)) : buffer.length;
        shown = Math.min(buffer.length, shown + step);
        if (/[\uD800-\uDBFF]/.test(buffer.charAt(shown - 1)) && shown < buffer.length) shown++;
        setPartial(previewText(buffer.slice(0, shown)));
      } while (shown < buffer.length);
      painting = undefined;
    }
    const notify: ChatListener = event => {
      if (request.current !== controller) return;
      if (event.type === 'status') return setStage(event.message);
      if (event.type !== 'delta') {
        // A streamed assistant prefix may turn out to precede tool calls.
        // Its text now lives on the assistant message, not in the final answer.
        if ((event.type === 'assistant' && event.message.tool_calls) || event.type === 'local') {
          shown = 0;
          buffer = '';
          setPartial('');
        }
        if (event.type === 'turn') setStage('等待第 ' + event.round + ' 轮模型响应');
        const last = events.at(-1);
        events = event.type === 'summary' && last?.type === 'summary'
          ? [...events.slice(0, -1), { type: 'summary', text: last.text + event.text }]
          : [...events, event];
        setTrace(events);
        return;
      }
      buffer += event.text;
      painting ??= paint();
    };
    try {
      const history = messages.filter(m => !m.interrupted);
      const result = props.search ? await askSearch(props.search, query, history, settings.llm, controller.signal, notify) : undefined;
      const answer = result?.answer ?? await askAssistant(mode, query, history, props.getKnowledgeBase?.() ?? [], settings.llm, controller.signal, notify);
      if (controller.signal.aborted) return;
      // Older servers may still send a single JSON response.
      if (!buffer) buffer = answer;
      if (result?.excerpts?.length) buffer = answer.split('\n', 1)[0];
      if (shown < buffer.length && !document.hidden && smooth) await (painting ?? paint());
      if (controller.signal.aborted) return;
      setPartial('');
      setTrace([]);
      setMessages(prev => [...prev,
        { id: 'u-' + prev.length, role: 'user', text: query, timestamp },
        { id: 'm-' + prev.length, role: 'model', text: answer, result, trace: events, timestamp: new Date().toISOString() },
      ]);
      setQuestion('');
    } catch (err) {
      if (!controller.signal.aborted) {
        setPartial('');
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  function citation(part: string, key: number, result?: SearchAnswer, named = false) {
    if (result) {
      const match = part.match(/^\[证据[:：](\d+)\]$/);
      if (!match) return part;
      const evidence = result.citations[Number(match[1])-1];
      const record = evidence && props.drawings.find(d=>d.id===evidence.drawing);
      if (!record || record.version!==evidence.version) return <span className="text-amber-700" key={key}>（证据已更新）</span>;
      return <button type="button" key={key} onClick={()=>props.search?.onEvidence(evidence)}
        title={(record.relativePath||record.fileName)+' · '+evidence.label+' · '+evidence.raw}
        aria-label={'查看引用 ' + match[1] + ' · ' + (record.extraction.title_block.part_name || record.fileName) + ' · ' + evidence.label}
        className={'inline-flex max-w-full items-center justify-center rounded-md bg-blue-50 align-text-bottom text-blue-700 tabular-nums hover:bg-blue-600 hover:text-white ' +
          (named ? 'gap-1.5 px-2 py-1 text-xs' : 'mx-0.5 h-[19px] min-w-[19px] px-1 text-[11px] font-semibold')}>
        <span className={named ? 'text-[10px] font-semibold opacity-75' : ''}>{match[1]}</span>
        {named && <span className="truncate">{record.extraction.title_block.part_name || record.fileName}</span>}
      </button>;
    }
    const byFile = part.startsWith('[文件');
    const value = part.slice(4, -1).trim();
    const found = citationMatches(props.drawings, value, byFile);
    const available = found.length === 1 || (found.length > 1 && !!props.onAmbiguous);
    return <button key={key} type="button" disabled={!available}
      title={available ? '查看图纸 ' + value : '未找到唯一的图纸 ' + value}
      onClick={() => found.length === 1 ? props.onOpenDrawing(found[0]) : props.onAmbiguous?.(value)}
      className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 align-middle font-mono text-[11px] text-blue-700 hover:bg-blue-100 disabled:border-slate-200 disabled:bg-slate-50 disabled:text-slate-500">
      <span className="truncate">{byFile ? value.split('/').at(-1) : '图号:' + value}</span>{available && <ExternalLink className="size-3 shrink-0" />}
    </button>;
  }

  const userBubble = (text: string) => (
    <div className="ml-auto w-fit max-w-[92%] rounded-xl rounded-tr-sm bg-blue-600 px-3.5 py-2 whitespace-pre-wrap text-white">{text}</div>
  );

  return (
    <aside aria-label={titles[mode] + ' AI 助手'}
      className={'flex h-full min-h-0 min-w-0 flex-col overflow-hidden border-slate-200 bg-white text-xs text-slate-800 ' +
        (isSearch ? 'border-l' : 'rounded-lg border')}>
      <header className="flex shrink-0 items-center gap-2.5 border-b border-slate-200 px-3.5 py-3">
        <div className={'grid size-8 shrink-0 place-items-center rounded-lg ' + (isSearch ? 'bg-blue-600 text-white' : 'bg-blue-50 text-blue-700')}>
          <Sparkles className="size-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-slate-900">{isSearch ? 'AI 图纸助手' : <>AI 助手 <span className="font-normal text-slate-400">/</span> {titles[mode]}</>}</h2>
          <p className="mt-0.5 truncate text-[11px] text-slate-500" title={scope}>{scope}</p>
        </div>
        {(messages.length > 0 || error) && <button type="button" className="icon-action" aria-label="新建对话" title="清空问答，保留任务记录"
          disabled={sending} onClick={() => { cancel(true); setMessages([]); setDraft(''); input.current?.focus(); }}>
          <MessageSquarePlus className="size-4" />
        </button>}
        {onClose && <button type="button" className="icon-action" aria-label="收起 AI 助手" title="收起 AI 助手" onClick={onClose}>
          <PanelRightClose className="size-4" />
        </button>}
      </header>

      <div ref={stream} onScroll={e => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3.5 text-[13px] leading-[1.7] [overflow-wrap:anywhere]">
        {isSearch ? !messages.length && !question && (
          <div className="pt-[clamp(8px,7vh,72px)]">
            <SearchIllustration />
            <h3 className="mb-2 text-center text-lg font-semibold tracking-tight text-slate-900">想了解哪些图纸？</h3>
            {typeof children !== 'function' && children}
          </div>
        ) : typeof children === 'function' ? children(send, sending) : children}
        {!messages.length && !question && !disabledReason && !!prompts.length && (
          <div className={isSearch ? 'mx-auto max-w-sm space-y-2 pt-4' : 'space-y-1.5'}>
            <h3 className="mb-2 text-xs text-slate-500">可以这样问</h3>
            {prompts.map((prompt,i) => {
              const Icon = [FileSearch, ChartColumn, Network][i] || FileSearch;
              return <button key={prompt} type="button" onClick={() => void send(prompt)}
              className={'group flex w-full items-center gap-2.5 border border-slate-200 px-3 text-left leading-5 text-slate-700 transition-colors hover:border-blue-300 hover:bg-blue-50/40 hover:text-blue-700 ' +
                (isSearch ? 'rounded-xl py-3 text-[13px] shadow-xs' : 'rounded-md py-2 text-xs')}>
              {isSearch && <Icon size={16} className="shrink-0 text-blue-600" />}
              {prompt}<ArrowUpRight className="ml-auto size-3.5 shrink-0 text-slate-400 group-hover:text-blue-600" />
            </button>})}
          </div>
        )}
        <div role="log" aria-label="问答记录" className="space-y-4">
          {visible.map((m,i) => <div key={m.id} ref={i === visible.length - 2 ? latest : undefined}>
            {m.trace && <AgentTrace events={m.trace} steps={m.result?.steps} running={i >= messages.length && sending} />}
            {m.role === 'model' && m.text && <div
              className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-800">
              <Sparkles size={15} className="text-blue-600" />{isSearch ? '图纸助手' : 'AI 助手'}回复
              {m.result && <CopyAnswer result={m.result} drawings={props.drawings} />}
            </div>}
            {m.result?.warnings.map(w=><p key={w} className="mb-1 text-xs text-amber-700">{w}</p>)}
            {m.role === 'user' ? userBubble(m.text) : m.text && <Answer excerpts={m.result?.excerpts} compact={!!m.result} text={m.text}
              citation={(part,key,named)=>citation(part,key,m.result,named)} />}
            {m.role === 'model' && m.interrupted && <p className="mt-2 text-xs text-slate-500">{m.interrupted}</p>}
            {m.result && !!m.result.matches.length && <details className="mt-3 border-t border-slate-100 pt-2 text-[11px] text-slate-500">
              <summary className="cursor-pointer hover:text-blue-700">相关图纸 · {m.result.matches.length} 张 · {m.result.citations.length} 条引用</summary>
              {m.result.matches.map(({evidence,channels})=>{
                const record=props.drawings.find(d=>d.id===evidence.drawing);
                if(!record||record.version!==evidence.version) return null;
                return <button key={evidence.drawing} type="button" onClick={()=>props.search?.onEvidence(evidence)}
                  title={evidence.label+' · '+evidence.raw} className="mt-1 flex w-full items-center gap-2 rounded p-1 text-left hover:bg-blue-50">
                  {record.thumbnailDataUrl&&<img className="h-8 w-12 shrink-0 rounded border border-slate-200 object-contain" src={record.thumbnailDataUrl} alt=""/>}
                  <span className="min-w-0"><span className="block truncate text-blue-700">{record.extraction.title_block.part_name||record.fileName}</span>
                    <span className="block truncate">{channels.join(' · ')} · {evidence.label}</span></span>
                </button>;
              })}
            </details>}
          </div>)}
          {sending && <div role="status" className="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 className="size-4 animate-spin text-blue-600" />{partial ? '正在生成回答' : stage}…
          </div>}
          {error && <div role="alert" className="rounded-md border border-red-100 bg-red-50 p-3 text-xs leading-5 text-red-800">
            <AlertCircle className="mr-1 inline size-4" />{error}
            <button type="button" disabled={!!disabledReason} className="ml-2 inline-flex items-center gap-1 font-medium hover:underline"
              onClick={() => void send(question)}><RotateCw className="size-3" />重试</button>
          </div>}
        </div>
      </div>

      <form className={'m-3 mt-0 shrink-0 border border-slate-300 p-2.5 transition-shadow focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-100 ' +
        (isSearch ? 'rounded-2xl shadow-[0_3px_16px_#1e3a8a0d]' : 'rounded-lg')}
        onSubmit={e => { e.preventDefault(); void send(draft); }}>
        <textarea ref={input} rows={2} value={draft} disabled={!!disabledReason} aria-label="向 AI 提问"
          placeholder={disabledReason || props.placeholder} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            void send(draft);
          }}
          className="block max-h-32 min-h-12 w-full resize-none bg-transparent px-1 text-[13px] leading-5 outline-none field-sizing-content placeholder:text-slate-400" />
        <div className="mt-1 flex items-center justify-between gap-2">
          <button type="button" title="打开模型设置" onClick={onOpenSettings} className="flex min-w-0 items-center gap-1.5 px-1 text-[11px] text-slate-500 hover:text-blue-700">
            <Settings2 className="size-3.5 shrink-0" /><span className="truncate">{settings.llm.modelName || '服务端默认模型'}</span>
          </button>
          {sending ? <button key="stop" type="button" className="icon-action border border-slate-200" aria-label="停止回答" onClick={() => cancel()}>
            <Square className="size-3.5" />
          </button> : <button key="send" type="submit" aria-label="发送" title="Enter 发送，Shift + Enter 换行"
            disabled={!draft.trim() || !!disabledReason}
            className="grid size-8 shrink-0 place-items-center rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-100 disabled:text-slate-400">
            <ArrowUp className="size-4.5" strokeWidth={2.5} />
          </button>}
        </div>
      </form>
    </aside>
  );
}

// Render only the supported formatting and citations, never HTML from a model.
function Answer({
  text,
  citation,
  compact,
  excerpts,
}: {
  text: string;
  compact?: boolean;
  excerpts?: SearchAnswer['excerpts'];
  citation: (part: string, key: number, named?: boolean) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const expand = (n: number) => (
    <button
      type="button"
      className="w-full bg-slate-50 py-2 text-center text-xs font-medium text-blue-700 hover:bg-blue-50"
      aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}
    >
      {expanded ? '收起明细' : '展开其余 ' + n + ' 项'}
    </button>
  );
  function inline(line: string): ReactNode {
    return line.split(/(\[(?:图号|文件|证据)[:：][^\]]+\]|\*\*[^*]+\*\*)/g).map((part, i) => {
      if (/^\[(?:图号|文件|证据)[:：].+\]$/.test(part)) return citation(part, i);
      if (part.startsWith('**') && part.endsWith('**'))
        return <strong key={i}>{inline(part.slice(2, -2))}</strong>;
      return part;
    });
  }
  const lines = text.split('\n').map((line) => line.trim());
  if (excerpts?.length) {
    return (
      <div className="space-y-3">
        <p className="leading-6">{inline(lines[0])}</p>
        {(expanded ? excerpts : excerpts.slice(0, 5)).map(({ text, refs }, i) => (
          <section key={i} className="rounded-xl border border-slate-200 p-3">
            <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
              <FileSearch size={13} />
              工艺摘录
              <span className="ml-auto">{refs.length} 张图纸</span>
            </div>
            <p className="leading-[1.7] text-slate-900">{text}</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {refs.map((n) => citation('[证据:' + n + ']', n, true))}
            </div>
          </section>
        ))}
        {excerpts.length > 5 && expand(excerpts.length - 5)}
      </div>
    );
  }
  const blocks: ReactNode[] = [];
  const cells = (line: string) =>
    line
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((cell) => cell.trim());
  for (let i = 0; i < lines.length; i++) {
    const content = lines[i];
    if (!content) continue;
    if (
      content.includes('|') &&
      lines[i + 1]?.includes('|') &&
      cells(lines[i + 1]).every((c) => /^:?-{2,}:?$/.test(c))
    ) {
      const head = cells(content);
      const rows: string[][] = [];
      i++;
      while (lines[i + 1]?.includes('|')) rows.push(cells(lines[++i]));
      blocks.push(
        <div key={i} className="overflow-x-auto rounded-md border border-slate-200">
          <table className="w-full text-left text-xs leading-5">
            <thead className="bg-slate-50">
              <tr>
                {head.map((label, j) => (
                  <th key={j} className="min-w-20 px-2 py-1.5 font-medium">
                    {inline(label)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(compact && !expanded ? rows.slice(0, 5) : rows).map((row, r) => (
                <tr key={r} className="border-t border-slate-100">
                  {row.map((cell, j) => (
                    <td key={j} className="px-2 py-1.5 align-top">
                      {inline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {compact && rows.length > 5 && expand(rows.length - 5)}
        </div>
      );
    } else if (/^#{1,4} /.test(content)) {
      blocks.push(
        <h4 key={i} className="font-semibold">
          {inline(content.replace(/^#+ /, ''))}
        </h4>
      );
    } else if (/^[-*] /.test(content)) {
      blocks.push(
        <div key={i} className="flex gap-2">
          <span className="text-slate-400">•</span>
          <div className="min-w-0">{inline(content.slice(2))}</div>
        </div>
      );
    } else blocks.push(<p key={i}>{inline(content)}</p>);
  }
  if (compact && blocks.length > 7)
    return (
      <div className="space-y-2.5">
        {expanded ? blocks : blocks.slice(0, 6)}
        {expand(blocks.length - 6)}
      </div>
    );
  return <div className={compact ? 'space-y-2.5 leading-6' : 'space-y-1.5'}>{blocks}</div>;
}

function CopyAnswer({ result, drawings }: { result: SearchAnswer; drawings: DrawingRecord[] }) {
  const [label, setLabel] = useState('复制回答');
  useEffect(() => {
    if (label === '复制回答') return;
    const timer = setTimeout(() => setLabel('复制回答'), 2000);
    return () => clearTimeout(timer);
  }, [label]);
  async function copy() {
    const refs = result.citations.map((ev, i) => {
      const d = drawings.find((d) => d.id === ev.drawing);
      return '[' + (i + 1) + '] ' + (d?.relativePath || d?.fileName || '') + ' · ' + ev.label;
    });
    try {
      await navigator.clipboard.writeText(
        [result.answer.replace(/\[证据[:：](\d+)\]/g, '[$1]'), ...refs].join('\n')
      );
      setLabel('已复制');
    } catch {
      setLabel('复制失败，请手动选择');
    }
  }
  return (
    <button
      type="button"
      onClick={copy}
      aria-label="复制回答"
      title="复制完整回答及引用来源"
      className="ml-auto flex items-center gap-1 text-[11px] font-normal text-slate-500 hover:text-blue-700"
    >
      {label === '已复制' ? <Check size={13} /> : <Copy size={13} />} {label}
    </button>
  );
}

function SearchIllustration() {
  return (
    <svg
      viewBox="0 0 170 104"
      aria-hidden="true"
      className="mx-auto mb-3 h-24 w-40"
      fill="none"
      strokeLinejoin="round"
    >
      <path stroke="#dbeafe" strokeDasharray="3 3" d="M13 63 98 16M72 90l83-46M16 38l89 50M66 14l88 49M85 0v103" />
      {[26, 13, 0].map((y, i) => (
        <g
          key={y}
          transform={'translate(0 ' + y + ')'}
          stroke={['#93b9fc', '#548eff', '#2364ed'][i]}
          strokeWidth="1.5"
        >
          <path d="m36 37 49-26 49 26v5L85 68 36 42Z" fill={['#e7efff', '#b6d1ff', '#3679f6'][i]} />
          <path d="m36 37 49-26 49 26-49 26Z" fill={i === 2 ? '#f3f8ff' : '#fff'} />
        </g>
      ))}
      <g stroke="#2563eb">
        <ellipse cx="85" cy="37" rx="22" ry="11.5" fill="#dbeafe" strokeWidth="1.5" />
        <ellipse cx="85" cy="37" rx="11" ry="5.5" fill="white" />
        <path strokeDasharray="4 2" d="M54 37h62M85 20v34" />
        <path d="M131 9q1 10 10 11-9 1-10 11-1-10-10-11 9-1 10-11Z" fill="#2563eb" />
        <path d="M44 14v10m-5-5h10m82 54v8m-4-4h8" strokeWidth="1.5" />
      </g>
    </svg>
  );
}

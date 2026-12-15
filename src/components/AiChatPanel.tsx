import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle, ArrowUp, ArrowUpRight, ExternalLink, Loader2, MessageSquarePlus,
  PanelRightClose, RotateCw, Settings2, Sparkles, Square,
} from 'lucide-react';
import type { AppSettings, DrawingRecord, RagMessage } from '../types/drawing';
import { askAssistant, citationMatches, type ChatMode } from '../lib/chat';
import { askSearch, type SearchContext } from '../lib/searchClient';
import type { SearchAnswer } from '../types/search';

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
    <div ref={drawer} tabIndex={-1} hidden={!open} className="min-h-0 shrink-0 outline-none max-lg:fixed max-lg:inset-0 max-lg:z-40 lg:w-[clamp(348px,29vw,464px)]"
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
  const [messages, setMessages] = useState<(RagMessage & { result?: SearchAnswer })[]>([]);
  const [draft, setDraft] = useState('');
  const [question, setQuestion] = useState('');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const stream = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const sending = !!question && !error;

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const el = stream.current;
    if (el) el.scrollTop = messages.length || question ? el.scrollHeight : 0;
  }, [messages, question, error]);

  function cancel() {
    request.current?.abort();
    request.current = null;
    if (!draft) setDraft(question);
    setQuestion('');
    setError('');
  }

  async function send(text: string) {
    const query = text.trim();
    if (!query || disabledReason || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setQuestion(query);
    if (query === draft.trim()) setDraft('');
    const timestamp = new Date().toISOString();
    try {
      const result = props.search ? await askSearch(props.search, query, messages, settings.llm, controller.signal) : undefined;
      const answer = result?.answer ?? await askAssistant(mode, query, messages, props.getKnowledgeBase?.() ?? [], settings.llm, controller.signal);
      if (controller.signal.aborted) return;
      setMessages(prev => [...prev,
        { id: 'u-' + prev.length, role: 'user', text: query, timestamp },
        { id: 'm-' + prev.length, role: 'model', text: answer, result, timestamp: new Date().toISOString() },
      ]);
      setQuestion('');
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  function citation(part: string, key: number, result?: SearchAnswer) {
    if (result) {
      const match = part.match(/^\[证据[:：](\d+)\]$/);
      if (!match) return part;
      const evidence = result.citations[Number(match[1])-1];
      const record = evidence && props.drawings.find(d=>d.id===evidence.drawing);
      if (!record || record.version!==evidence.version) return <span className="text-amber-700" key={key}>（证据已更新）</span>;
      return <button type="button" key={key} onClick={()=>props.search?.onEvidence(evidence)}
        title={(record.relativePath||record.fileName)+' · '+evidence.label+' · '+evidence.raw}
        className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 text-[11px] text-blue-700 hover:bg-blue-100">
        <span className="truncate">{match[1]} · {record.extraction.title_block.part_name||record.fileName} · {evidence.label}</span><ExternalLink className="size-3 shrink-0" />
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
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white text-xs text-slate-800">
      <header className="flex shrink-0 items-center gap-2.5 border-b border-slate-200 px-3.5 py-3">
        <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-700">
          <Sparkles className="size-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-slate-900">AI 助手 <span className="font-normal text-slate-400">/</span> {titles[mode]}</h2>
          <p className="mt-0.5 truncate text-[11px] text-slate-500" title={scope}>{scope}</p>
        </div>
        {(messages.length > 0 || error) && <button type="button" className="icon-action" aria-label="新建对话" title="清空问答，保留任务记录"
          disabled={sending} onClick={() => { cancel(); setMessages([]); setDraft(''); input.current?.focus(); }}>
          <MessageSquarePlus className="size-4" />
        </button>}
        {onClose && <button type="button" className="icon-action" aria-label="收起 AI 助手" title="收起 AI 助手" onClick={onClose}>
          <PanelRightClose className="size-4" />
        </button>}
      </header>

      <div ref={stream} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3.5 text-[13px] leading-[1.7] [overflow-wrap:anywhere]">
        {typeof children === 'function' ? children(send, sending) : children}
        {!messages.length && !question && !disabledReason && !!prompts.length && (
          <div className="space-y-1.5">
            <h3 className="mb-2 text-xs text-slate-500">可以这样问</h3>
            {prompts.map(prompt => <button key={prompt} type="button" onClick={() => void send(prompt)}
              className="group flex w-full items-center justify-between gap-3 rounded-md border border-slate-200 px-3 py-2 text-left text-xs leading-5 text-slate-700 transition-colors hover:border-blue-300 hover:bg-blue-50/40 hover:text-blue-700">
              {prompt}<ArrowUpRight className="size-3.5 shrink-0 text-slate-400 group-hover:text-blue-600" />
            </button>)}
          </div>
        )}
        <div role="log" aria-label="问答记录" className="space-y-4">
          {messages.map(m => <div key={m.id}>
            {m.result && <details className="mb-2 text-[11px] text-slate-500">
              <summary className="cursor-pointer hover:text-blue-700">检索过程 · {m.result.steps.length} 项操作 · {m.result.citations.length} 条引用</summary>
              <ol className="mt-1 space-y-1 border-l-2 border-blue-100 pl-2">
                {m.result.steps.map((s,i)=><li key={i}><span className="mr-1 font-medium text-slate-700" title={s.tool}>{toolNames[s.tool]||s.tool}</span>{s.detail}</li>)}
              </ol>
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
            {m.result?.warnings.map(w=><p key={w} className="mb-1 text-xs text-amber-700">{w}</p>)}
            {m.role === 'user' ? userBubble(m.text) : <Answer text={m.text} citation={(part,key)=>citation(part,key,m.result)} />}
          </div>)}
          {question && userBubble(question)}
          {sending && <div role="status" className="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 className="size-4 animate-spin text-blue-600" />{waiting[mode]}…
          </div>}
          {error && <div role="alert" className="rounded-md border border-red-100 bg-red-50 p-3 text-xs leading-5 text-red-800">
            <AlertCircle className="mr-1 inline size-4" />{error}
            <button type="button" disabled={!!disabledReason} className="ml-2 inline-flex items-center gap-1 font-medium hover:underline"
              onClick={() => void send(question)}><RotateCw className="size-3" />重试</button>
          </div>}
        </div>
      </div>

      <form className="m-3 mt-0 shrink-0 rounded-lg border border-slate-300 p-2.5 transition-shadow focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-100"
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
          {sending ? <button key="stop" type="button" className="icon-action border border-slate-200" aria-label="停止回答" onClick={cancel}>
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

const toolNames: Record<string,string> = { search_structured:'条件筛选',search_fulltext:'关键词',search_semantic:'文本向量',
  search_visual:'整图检索',query_bom:'装配关系',aggregate:'汇总',get_evidence:'证据核对',rerank:'重排',refine:'补充检索' };

// Render only the supported formatting and citations, never HTML from a model.
function Answer({ text, citation }: { text: string; citation: (part: string, key: number) => ReactNode }) {
  function inline(line: string): ReactNode {
    return line.split(/(\[(?:图号|文件|证据)[:：][^\]]+\]|\*\*[^*]+\*\*)/g).map((part, i) => {
      if (/^\[(?:图号|文件|证据)[:：].+\]$/.test(part)) return citation(part, i);
      if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{inline(part.slice(2, -2))}</strong>;
      return part;
    });
  }
  const lines = text.split('\n').map(line => line.trim());
  const blocks: ReactNode[] = [];
  const cells = (line: string) => line.replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  for (let i = 0; i < lines.length; i++) {
    const content = lines[i];
    if (!content) continue;
    if (content.includes('|') && lines[i + 1]?.includes('|') && cells(lines[i + 1]).every(c => /^:?-{2,}:?$/.test(c))) {
      const head = cells(content);
      const rows: string[][] = [];
      i++;
      while (lines[i + 1]?.includes('|')) rows.push(cells(lines[++i]));
      blocks.push(<div key={i} className="overflow-x-auto rounded-md border border-slate-200">
        <table className="w-full text-left text-xs leading-5">
          <thead className="bg-slate-50"><tr>{head.map((label, j) =>
            <th key={j} className="min-w-20 px-2 py-1.5 font-medium">{inline(label)}</th>)}</tr></thead>
          <tbody>{rows.map((row, r) => <tr key={r} className="border-t border-slate-100">
            {row.map((cell, j) => <td key={j} className="px-2 py-1.5 align-top">{inline(cell)}</td>)}
          </tr>)}</tbody>
        </table>
      </div>);
    } else if (/^#{1,4} /.test(content)) {
      blocks.push(<h4 key={i} className="font-semibold">{inline(content.replace(/^#+ /, ''))}</h4>);
    } else if (/^[-*] /.test(content)) {
      blocks.push(<div key={i} className="flex gap-2">
        <span className="text-slate-400">•</span><div className="min-w-0">{inline(content.slice(2))}</div>
      </div>);
    } else blocks.push(<p key={i}>{inline(content)}</p>);
  }
  return <div className="space-y-1.5">{blocks}</div>;
}

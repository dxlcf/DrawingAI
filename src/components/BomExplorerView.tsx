import { useMemo, useState } from 'react';
import {
  Boxes, ChevronRight, ClipboardCheck, FileJson, FileSpreadsheet, FolderTree, GitFork, List,
  Loader2, MessageSquare, Search, ShieldAlert, Sparkles, Square, X,
} from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import type { BomGraph, BomLink } from '../types/bom';
import type { Projects } from '../lib/useProjects';
import { bomIssues, expandBom, exportTree, needsReview, sheetName, visibleRows } from '../lib/bom';
import { storageError } from '../lib/drawingLibrary';
import { exportAggregatedBomCsv, exportBomTreeJson, exportMaterialSummary } from '../lib/exportUtils';
import { BomTable, ReviewTable } from './BomTable';
import { BomReview } from './BomReview';
import { ChatSidebar, desktopChat, type ChatSettings } from './AiChatPanel';
import { BomBuildProgress } from './BomBuildProgress';
import { bomKnowledge } from '../lib/chat';

interface Props extends ChatSettings {
  drawings: DrawingRecord[];
  onOpenDrawing: (record: DrawingRecord) => void;
  store: Projects;
  selected: string[];
}

export function BomExplorerView(props: Props) {
  if (props.store.legacy) return <div className="p-8 text-sm text-slate-500">请重启后端以加载 BOM 服务。原有单图明细仍可在解析结果中查看。</div>;
  if (!props.store.graph) return <div className="p-8 text-sm text-slate-500">正在同步项目装配关系…</div>;
  return <Explorer {...props} graph={props.store.graph} />;
}

function Explorer({ drawings, onOpenDrawing, store, settings, onOpenSettings, selected, graph }: Props & {graph: BomGraph}) {
  const [chatOpen, setChatOpen] = useState(desktopChat);
  const [tab, setTab] = useState<'tree' | 'flat' | 'summary' | 'pending' | 'issues'>('tree');
  const [query, setQuery] = useState('');
  const [reviewFilter, setReviewFilter] = useState<'all' | 'candidates' | 'ai' | 'none'>('all');
  const [rootId, setRootId] = useState('');
  const [wholeProject, setWholeProject] = useState(!selected.length);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const { sheets, assemblies, pending, issues } = useMemo(() => ({
    sheets: new Map(graph.sheets.map(s => [s.id, s])),
    assemblies: graph.sheets.filter(s => s.items.length),
    pending: graph.links.filter(needsReview), issues: bomIssues(graph),
  }), [graph]);
  const root = assemblies.some(d => d.id === rootId) ? rootId : '';
  const { rows, summary, overflow } = useMemo(() => expandBom(graph, root), [graph, root]);
  const visible = useMemo(() => visibleRows(tab === 'summary' ? summary : rows, query, collapsed, tab === 'tree'),
    [tab, rows, summary, query, collapsed]);
  const job = store.current?.job;
  const stale = !!job && job.revision !== graph.revision;
  const running = job && ['queued','running'].includes(job.status);
  const selectedOnly = !wholeProject && selected.length > 0;
  const parents = selectedOnly ? selected : undefined;
  const candidates = pending.filter(e => !e.locked && e.candidates.length && ['review','conflict'].includes(e.status));
  const modelCount = candidates.filter(e => !parents || parents.includes(e.parent)).length;
  const recommendations = candidates.filter(e => e.candidates.some(c => c.ai));
  const noCandidates = pending.filter(e => !e.candidates.length);
  const filtered = { all: pending, candidates: pending.filter(e => e.candidates.length), ai: recommendations, none: noCandidates }[reviewFilter];
  const search = query.trim().toLowerCase();
  const reviewLinks = !search ? filtered : filtered.filter(edge => {
    const parent = sheets.get(edge.parent)!;
    const item = parent.items[edge.index];
    return [sheetName(parent), parent.file, item.name, item.part_number, item.material, item.notes,
      ...edge.candidates.map(c => sheetName(sheets.get(c.id)!))].some(field => field.toLowerCase().includes(search));
  });
  const detail = graph.links.find(e => e.key === editing);
  const review = tab === 'pending' || tab === 'issues';
  const count = tab === 'pending' ? reviewLinks.length : tab === 'issues' ? issues.length : visible.length;
  const tabs = [
    ['tree', '装配树', FolderTree], ['flat', '多级明细', List], ['summary', '物料汇总', Boxes],
    ['pending', '待确认', ClipboardCheck, pending.length], ['issues', '异常检查', ShieldAlert, issues.length],
  ] as const;

  function preview(id: string) {
    const record = drawings.find(d => d.id === id);
    if (record) onOpenDrawing(record);
    else setError('正在同步图纸，请稍后重试。');
  }
  function inspect(edge: BomLink) { setEditing(edge.key); }
  const actions = { sheets, inspect, preview };
  function toggle(path: string) {
    setQuery('');
    setCollapsed(old => {
      const next = new Set(old);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  async function run(action: () => Promise<void>) {
    setSubmitting(true);
    setError('');
    try { await action(); }
    catch (err) { setError(storageError(err)); }
    finally { setSubmitting(false); }
  }

  function stop() {
    if (job) void run(() => store.stop(job.id));
  }
  function showReview(filter: 'all' | 'ai') {
    setTab('pending');
    setReviewFilter(filter);
    setQuery('');
    if (!desktopChat()) setChatOpen(false);
  }
  const workspace = (
    <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-auto">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="hidden size-10 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 text-blue-700 sm:flex">
            <GitFork className="size-5 rotate-180" />
          </div>
          <div>
            <h2 className="text-base font-semibold tracking-tight">装配关系与物料明细</h2>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-slate-500 tabular-nums">
              <span>{graph.sheets.length} 份已解析图纸</span><span>{assemblies.length} 张装配图</span>
              <span>{graph.links.length} 项明细</span>
              <span className="text-teal-700">{graph.links.filter(l => l.child).length} 项已关联</span>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!running && !!modelCount && <span className="text-slate-500">可分析 {modelCount} 项</span>}
          {!!selected.length && <select aria-label="构建范围" value={selectedOnly ? 'selected' : 'project'}
            className="library-input" disabled={running} onChange={e => setWholeProject(e.target.value === 'project')}>
            <option value="selected">已选 {selected.length} 张装配图</option>
            <option value="project">整个项目</option>
          </select>}
          {!chatOpen && <button className="action-secondary" onClick={() => setChatOpen(true)}>
            {running ? <Loader2 className="size-4 animate-spin" /> : <MessageSquare className="size-4" />}
            {running ? '查看构建进度' : 'AI 问答'}
          </button>}
          {running ? !chatOpen && <button className="action-secondary" disabled={submitting} onClick={stop}>
            <Square className="size-3" />停止构建
          </button> : <button className="action-primary" disabled={submitting || !assemblies.length || !!store.error}
            title="检查项目内的装配关系，仅对有歧义的候选调用已配置的模型"
            onClick={() => { setChatOpen(true); void run(() => store.build(settings.llm, parents)); }}>
            {submitting ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
            智能构建 BOM
          </button>}
        </div>
      </header>

      {error && !chatOpen && <div role="alert" className="flex justify-between rounded-md bg-red-50 p-3 text-red-800">
        {error}<button aria-label="关闭提示" onClick={() => setError('')}><X className="size-4" /></button>
      </div>}

      <section className="flex min-h-[310px] flex-1 flex-col rounded-lg border border-slate-200 bg-white">
        <nav className="flex shrink-0 justify-between gap-1 overflow-x-auto border-b border-slate-200 px-2 sm:justify-start sm:gap-5 sm:px-5" aria-label="BOM 视图">
          {tabs.map(([id, label, Icon, n]) => (
            <button key={id} className="library-tab shrink-0 whitespace-nowrap max-sm:gap-1" aria-pressed={tab === id}
              onClick={() => { setTab(id); setQuery(''); setReviewFilter('all'); }}>
              <Icon className="hidden size-4 sm:block" /><span className="hidden sm:block">{label}</span>
              <span className="sm:hidden">{{tree:'装配树',flat:'明细',summary:'汇总',pending:'待确认',issues:'异常'}[id]}</span>
              {n !== undefined && <span className={'rounded px-1.5 py-0.5 font-mono text-[11px] ' +
                (n ? 'bg-amber-50 text-amber-800' : 'bg-slate-100 text-slate-500')}>{n}</span>}
            </button>
          ))}
        </nav>

        {!review ? <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 p-3">
          <select className="library-input w-48 max-w-full max-sm:w-30 max-sm:min-w-0" value={root} aria-label="选择总装"
            onChange={e => { setRootId(e.target.value); setCollapsed(new Set()); }}>
            <option value="">全部顶层图纸</option>
            {assemblies.map(s => <option key={s.id} value={s.id}>{sheetName(s)} · {s.file}</option>)}
          </select>
          <label className="relative min-w-36 flex-1">
            <Search className="absolute top-2.5 left-3 size-4 text-slate-400" />
            <input type="search" className="library-input w-full pl-9" placeholder="搜索图号、名称、材料或备注"
              value={query} aria-label="搜索 BOM" onChange={e => setQuery(e.target.value)} />
          </label>
          <div className="ml-auto flex gap-2">
            {tab === 'tree' && <button className="action-secondary" disabled={!rows.length} onClick={() => {
              setQuery('');
              setCollapsed(collapsed.size ? new Set() : new Set(rows.filter(r => !r.level).map(r => r.path)));
            }}>{collapsed.size ? '全部展开' : '全部收起'}</button>}
            {tab !== 'summary' && <button className="action-secondary" title="导出所选范围的完整装配树"
              disabled={!rows.length} onClick={() => exportBomTreeJson(exportTree(rows))}><FileJson className="size-4" />JSON</button>}
            <button className="action-secondary" title="导出所选范围的完整数据，忽略搜索和折叠"
              disabled={tab === 'summary' ? !summary.length : !rows.length}
              onClick={() => tab === 'summary' ? exportMaterialSummary(summary) : exportAggregatedBomCsv(rows)}>
              <FileSpreadsheet className="size-4 text-emerald-700" />{tab === 'summary' ? '汇总 CSV' : '多级 CSV'}
            </button>
          </div>
        </div> : tab === 'pending' ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-3">
            <select className="library-input" aria-label="候选状态" value={reviewFilter}
              onChange={e => setReviewFilter(e.target.value as typeof reviewFilter)}>
              <option value="all">全部待确认 · {pending.length}</option>
              <option value="ai">AI 推荐 · {recommendations.length}</option>
              <option value="candidates">有候选 · {pending.length - noCandidates.length}</option>
              <option value="none">无候选 · {noCandidates.length}</option>
            </select>
            <label className="relative min-w-32 flex-1">
              <Search className="absolute top-2.5 left-3 size-4 text-slate-400" />
              <input type="search" aria-label="搜索待确认关系" value={query} onChange={e => setQuery(e.target.value)}
                className="library-input w-full pl-9" placeholder="搜索父图、物料或候选子图" />
            </label>
          </div>
        ) : <p className="border-b border-slate-200 px-4 py-3 leading-5 text-slate-500">
          检查整个项目的重复图号、版本冲突、缺失图纸、失效关联及循环引用。
        </p>}

        <div className="@container min-h-0 flex-1 overflow-auto">
          {!review && overflow ? <Empty text="装配展开超过 30,000 行，请选择单个总装或子装配查看。" /> :
            !count ? <Empty text={!graph.sheets.length ? '项目中暂无解析结果，请先上传并解析图纸。' :
              tab === 'issues' ? '当前项目未发现装配异常。' : tab === 'pending' ?
                (pending.length ? '没有符合筛选条件的待确认明细。' : '当前项目没有待确认的明细。') :
              query ? '没有匹配的物料，请调整搜索条件。' : '该范围没有可汇总的明细。'} /> :
            tab === 'pending' ? <ReviewTable links={reviewLinks} {...actions} /> :
            tab === 'issues' ? <ul className="divide-y divide-slate-100">
              {issues.map((issue,i) => {
                const parent = sheets.get(issue.parent)!;
                const item = issue.link && parent.items[issue.link.index];
                return <li key={i} className="flex flex-wrap items-center gap-3 px-4 py-3.5">
                  <span className="rounded bg-amber-50 px-2 py-1 font-medium text-amber-800">{issue.label}</span>
                  <div className="min-w-36 flex-1">
                    {item && <p className="mb-1 font-medium">{sheetName(parent)} · #{item.seq} {item.name}</p>}
                    <p className="break-words text-slate-600">{issue.details}</p>
                  </div>
                  <button className="inline-flex items-center gap-1 text-blue-700 hover:underline"
                    onClick={() => issue.link ? inspect(issue.link) : preview(parent.id)}>
                    {issue.link ? '校对关系' : '查看图纸'}<ChevronRight className="size-3.5" />
                  </button>
                </li>;
              })}
            </ul> :
            <BomTable rows={visible} mode={tab} collapsed={query ? new Set() : collapsed} toggle={toggle} {...actions} />}
        </div>
        <footer className="flex shrink-0 items-center gap-3 border-t border-slate-200 px-4 py-2.5 text-[11px] leading-4 text-slate-500">
          <span className="shrink-0 font-mono">{count} 项</span>
          <span>{tab === 'summary' ? '按路径累乘并合并末级物料。未确认行保留直属用量，循环引用不计入汇总。' :
            '保存解析结果后自动匹配。智能构建仅将有歧义的明细和候选信息发送至已配置的模型。'}</span>
        </footer>
      </section>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 gap-4 p-3 text-xs sm:p-4">
      {workspace}
      <ChatSidebar key={JSON.stringify([job?.id, graph.sheets.map(s => s.id)])}
        mode="bom" open={chatOpen} onClose={() => setChatOpen(false)} settings={settings} onOpenSettings={onOpenSettings}
        scope={`${store.current?.name} · ${assemblies.length} 张装配图 · ${graph.links.length} 项明细`}
        prompts={[
          running ? '本次构建进展如何？' : recommendations.length ? '哪些 AI 推荐需要优先核对？' : '哪些明细需要人工确认？',
          '找出缺图和版本冲突，列出涉及的父图',
          '按总装汇总末级物料用量',
        ]}
        placeholder="询问匹配依据、装配关系或物料用量…"
        disabledReason={!graph.sheets.length ? '请先解析项目图纸' : undefined}
        drawings={drawings} onOpenDrawing={onOpenDrawing}
        onAmbiguous={number => { setTab('tree'); setRootId(''); setQuery(number); if (!desktopChat()) setChatOpen(false); }}
        getKnowledgeBase={() => bomKnowledge(graph, job)}>
        {(ask, sending) => <>
          {error && <div role="alert" className="text-red-700">{error}</div>}
          {job ? <BomBuildProgress job={job} stale={stale} onInspect={setEditing} onReview={showReview}
            onAsk={ask} sending={sending} pending={pending.length} recommendations={recommendations.length}
            stopping={submitting} onStop={stop} />
            : <p>{assemblies.length
              ? '可以直接询问项目中的装配关系和用量。点击「智能构建 BOM」后，这里会展示候选依据、比对进度和构建总结。'
              : '请先解析带明细栏的装配图，再构建 BOM。'}</p>}
        </>}
      </ChatSidebar>
      {detail && <BomReview graph={graph} link={detail} onOpen={preview} onSave={store.decide} onClose={() => setEditing('')} />}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="flex h-full min-h-32 flex-col items-center justify-center gap-3 p-4 text-center text-sm text-slate-500">
    <FolderTree className="size-8 text-slate-400" strokeWidth={1.5} />{text}
  </div>;
}

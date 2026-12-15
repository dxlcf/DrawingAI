import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  FileImage,
  FolderOpen,
  LayoutGrid,
  List,
  Maximize2,
  ImagePlus,
  Loader2,
  MessageSquare,
  RotateCcw,
  ScanSearch,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import type { BomGraph } from '../types/bom';
import type { Evidence, SearchFilters, SearchHit, SearchResult } from '../types/search';
import { normalized, sheetName } from '../lib/bom';
import { acceptedExtensions } from '../lib/drawingLibrary';
import { searchApi } from '../lib/searchClient';
import { canonical, dimensionParts, materialParts } from '../lib/searchValues';
import { ChatSidebar, desktopChat, type ChatSettings } from './AiChatPanel';
import { IndexControl, ReferenceDialog, type Reference } from './SearchControls';

interface Props extends ChatSettings {
  projectId: string;
  graph?: BomGraph;
  drawings: DrawingRecord[];
  onOpenDrawing: (record: DrawingRecord, source?: Evidence) => void;
}
const tagsOf = (d: DrawingRecord) => {
  const f = d.extraction.flags;
  return [...f.drawing_category, ...f.material_tags, ...f.process_and_precision_flags];
};
const unique = (values: string[]) =>
  [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
const input = 'library-input h-8 w-full min-w-0 border-slate-200';
const prompts = [
  '哪些图纸有表面处理或防腐要求？',
  '按材料统计项目中的图纸数量',
  '列出装配图及需要确认的子图',
];

export function DrawingSearchView({
  projectId,
  graph,
  drawings,
  onOpenDrawing,
  settings,
  onOpenSettings,
}: Props) {
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<SearchFilters>({});
  const [grid, setGrid] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [visual, setVisual] = useState(false);
  const [chatOpen, setChatOpen] = useState(desktopChat);
  const [reference, setReference] = useState<Reference>();
  const [file, setFile] = useState<File>();
  const [result, setResult] = useState<SearchResult>();
  const request = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  const [searching, setSearching] = useState(false);
  const choose = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const records = useMemo(() => new Map(drawings.map((d) => [d.id, d])), [drawings]);
  const stamp = drawings.map((d) => d.id + '-' + d.version).join('/');
  const options = useMemo(
    () => ({
      material: unique(
        drawings.flatMap((d) => {
          const v = d.extraction.title_block.material;
          return [v, materialParts(v).grade];
        })
      ),
      version: unique(drawings.map((d) => d.extraction.title_block.version)),
      category: unique(drawings.flatMap((d) => d.extraction.semantic_dimensions.map((x) => x.category))),
      unit: unique(
        drawings.flatMap((d) => d.extraction.semantic_dimensions.map((x) => dimensionParts(x).unit))
      ),
      tags: unique(drawings.flatMap(tagsOf)),
    }),
    [drawings]
  );
  const filterCount = Object.values(filters).filter((v) =>
    Array.isArray(v) ? v.length : v != null && v !== ''
  ).length;
  const text = useMemo(() => {
    const related = new Map<string, string[]>();
    const docs = new Map(graph?.sheets.map((d) => [d.id, d]));
    for (const edge of graph?.links || []) {
      const parent = docs.get(edge.parent),
        child = edge.child && docs.get(edge.child);
      if (parent && child) {
        for (const [a, b] of [
          [parent, child],
          [child, parent],
        ])
          related.set(a.id, [...(related.get(a.id) || []), sheetName(b), b.file]);
      }
    }
    return new Map(
      drawings.map((d) => {
        const e = d.extraction;
        return [
          d.id,
          normalized(
            [
              d.relativePath || d.fileName,
              ...Object.values(e.title_block),
              ...tagsOf(d),
              e.flags.summary,
              ...e.technical_requirements,
              ...e.standalone_texts.map((x) => x.text),
              ...e.layout_regions.map((x) => x.label),
              ...e.semantic_dimensions.map((x) => x.semantic_key + ' ' + x.value),
              ...e.bom_items.map((x) => [x.part_number, x.name, x.material, x.notes].join(' ')),
              ...e.other_tables.flatMap((t) => [t.table_name, ...t.headers, ...t.rows.flat()]),
              ...(related.get(d.id) || []),
            ].join('|')
          ),
        ];
      })
    );
  }, [drawings, graph]);

  function clearResult() {
    request.current?.abort();
    request.current = null;
    setSearching(false);
    setResult(undefined);
    setError('');
    if (list.current) list.current.scrollTop = 0;
  }
  useEffect(() => {
    clearResult();
    return () => request.current?.abort();
  }, [stamp]);
  function filter(changes: SearchFilters) {
    clearResult();
    setFilters((old) => ({ ...old, ...changes }));
  }
  function reset() {
    clearResult();
    setQuery('');
    setFilters({});
    setReference(undefined);
    setVisual(false);
  }
  async function submit(ref = reference, offset = 0) {
    request.current?.abort();
    const ctl = (request.current = new AbortController());
    setError('');
    setSearching(true);
    if (!offset) {
      setResult(undefined);
      if (list.current) list.current.scrollTop = 0;
    }
    try {
      const data = await searchApi<SearchResult>(
        projectId,
        '',
        { query, filters, reference: ref?.source, visual, offset, limit: 20 },
        ctl.signal
      );
      if (!ctl.signal.aborted)
        setResult((prev) => (offset && prev ? { ...data, hits: [...prev.hits, ...data.hits] } : data));
    } catch (e) {
      if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : '检索失败');
    } finally {
      if (request.current === ctl) {
        request.current = null;
        setSearching(false);
      }
    }
  }
  function selectReference(value: Reference) {
    setFile(undefined);
    setReference(value);
    void submit(value);
  }
  function openEvidence(e: Evidence) {
    const d = records.get(e.drawing);
    if (!d || d.version !== e.version) {
      setError('图纸已更新，请重新检索');
      return;
    }
    onOpenDrawing(d, e);
  }
  const rows = useMemo(() => {
    if (result)
      return result.hits.flatMap((hit) => {
        const d = records.get(hit.id);
        return d ? [{ d, hit }] : [];
      });
    const key = normalized(query),
      f = filters;
    return drawings
      .filter((d) => {
        const e = d.extraction;
        if (key && !text.get(d.id)?.includes(key)) return false;
        if (
          f.material &&
          ![canonical(e.title_block.material), materialParts(e.title_block.material).grade].includes(
            canonical(f.material)
          )
        )
          return false;
        if (f.version && f.version !== e.title_block.version) return false;
        if (f.flags?.some((t) => !tagsOf(d).includes(t))) return false;
        if (
          f.dimension ||
          f.category ||
          f.unit ||
          f.measure ||
          f.quantity != null ||
          f.min != null ||
          f.max != null
        )
          return e.semantic_dimensions.some((x) => {
            const { value, unit, feature, quantity, measure } = dimensionParts(x);
            return (
              (!f.dimension ||
                canonical(x.semantic_key + x.value + x.category).includes(canonical(f.dimension)) ||
                feature.includes(canonical(f.dimension))) &&
              (!f.unit || f.unit === unit) &&
              (!f.category || f.category === x.category) &&
              (!f.measure || f.measure === measure) &&
              (f.quantity == null || quantity === f.quantity) &&
              (f.min == null || (value != null && value >= f.min)) &&
              (f.max == null || (value != null && value <= f.max))
            );
          });
        return true;
      })
      .map((d) => ({ d, hit: undefined as SearchHit | undefined }));
  }, [result, records, query, drawings, filters, text]);

  const select = (key: 'material' | 'version' | 'unit' | 'category', label: string) => (
    <select
      className={input}
      aria-label={label}
      value={filters[key] || ''}
      onChange={(e) => filter({ [key]: e.target.value })}
    >
      <option value="">全部{label}</option>
      {options[key].map((x) => (
        <option key={x} value={x}>
          {label} · {x}
        </option>
      ))}
    </select>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#f5f7fb]">
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-3 sm:px-6">
        <h1 className="mr-auto text-sm font-semibold sm:text-[17px]">
          图纸检索{' '}
          <span className="ml-2 hidden text-xs font-normal text-slate-500 sm:inline">
            {drawings.length} 张已解析
          </span>
        </h1>
        <IndexControl project={projectId} drawings={drawings} />
        {!chatOpen && (
          <button className="action-secondary" onClick={() => setChatOpen(true)}>
            <MessageSquare size={14} />
            AI 问答
          </button>
        )}
      </header>
      <div className="flex min-h-0 flex-1">
        <section
          aria-label="检索工作区"
          className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto text-xs"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="shrink-0 border-b border-slate-200 bg-white px-3 py-3 @lg:px-6 @lg:py-4"
          >
            <div className="flex items-center gap-1 rounded-xl border border-slate-300 bg-white p-1 shadow-xs transition-shadow focus-within:border-blue-500 focus-within:ring-3 focus-within:ring-blue-100">
              <div className="flex h-9 min-w-0 flex-1 items-center gap-2 pl-2 @lg:pl-3">
                <Search size={16} className="shrink-0 text-slate-400" />
                <input
                  className="min-w-0 flex-1 text-sm outline-none"
                  aria-label="搜索图纸"
                  value={query}
                  onChange={(e) => {
                    clearResult();
                    setQuery(e.target.value);
                  }}
                  placeholder="搜索图号、零件名称或技术要求"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="清除关键词"
                    onClick={() => {
                      clearResult();
                      setQuery('');
                    }}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
              <input
                hidden
                type="file"
                accept={acceptedExtensions}
                ref={choose}
                aria-label="上传参考图"
                onChange={(e) => {
                  setFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="flex shrink-0 items-center gap-1.5 rounded-lg p-2 text-slate-600 hover:bg-blue-50 hover:text-blue-700"
                aria-label={reference ? '更换参考图' : '以图搜图'}
                title="上传参考图"
                onClick={() => choose.current?.click()}
              >
                <ImagePlus size={15} />
                <span className="hidden @lg:inline">{reference ? '更换参考图' : '以图搜图'}</span>
              </button>
              <button
                type="submit"
                disabled={searching || !drawings.length}
                className="action-primary h-9 gap-0 rounded-lg px-4 text-[13px] @lg:px-5"
              >
                {searching && <Loader2 size={15} className="animate-spin" />}
                {searching ? (
                  '检索中'
                ) : (
                  <>
                    <span className="hidden @sm:inline">混合</span>检索
                  </>
                )}
              </button>
            </div>
            {reference && (
              <div className="mt-2 flex items-center gap-2 rounded-md bg-blue-50 px-2 py-1.5 text-blue-800">
                <img
                  alt="已选参考图"
                  src={reference.preview}
                  className="h-10 w-16 rounded border border-blue-100 bg-white object-contain"
                />
                <div className="min-w-0 flex-1">
                  <strong>参考图</strong>
                  <div className="truncate">{reference.title}</div>
                </div>
                <button
                  type="button"
                  className="icon-action"
                  aria-label="移除参考图"
                  onClick={() => {
                    clearResult();
                    setReference(undefined);
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            )}
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <div className="hidden w-36 @lg:block">{select('material', '材料')}</div>
              <button
                type="button"
                aria-pressed={visual}
                className="action-secondary h-8 border-slate-200 aria-pressed:border-blue-400 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                title="使用文字描述外观，加入整图向量检索"
                onClick={() => {
                  clearResult();
                  setVisual(!visual);
                }}
              >
                <ScanSearch size={15} />
                外形匹配
              </button>
              <button
                type="button"
                className="action-secondary h-8 border-slate-200 aria-expanded:bg-blue-50 aria-expanded:text-blue-700"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                <SlidersHorizontal size={14} />
                筛选 {filterCount || ''}
                <ChevronDown className={expanded ? 'rotate-180' : ''} size={13} />
              </button>
              <button
                type="button"
                disabled={!query && !filterCount && !reference && !visual && !result && !searching}
                className="ml-auto inline-flex items-center gap-1 text-slate-500 hover:text-blue-700 disabled:cursor-default disabled:text-slate-400"
                title="重置筛选"
                onClick={reset}
              >
                <RotateCcw size={13} />
                重置
              </button>
            </div>
            {expanded && (
              <div className="mt-3 space-y-3 border-t border-slate-100 pt-3">
                <div className="grid grid-cols-2 gap-2 @xl:grid-cols-4">
                  <div className="@lg:hidden">{select('material', '材料')}</div>
                  {select('version', '版次')}
                  {select('category', '标注类型')}
                  {select('unit', '单位')}
                  <select
                    className={input}
                    aria-label="尺寸类型"
                    value={filters.measure || ''}
                    onChange={(e) => filter({ measure: e.target.value })}
                  >
                    <option value="">全部尺寸类型</option>
                    {['直径', '半径', '粗糙度', '角度'].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                  <input
                    className={input}
                    placeholder="标注关键词"
                    aria-label="标注关键词"
                    value={filters.dimension || ''}
                    onChange={(e) => filter({ dimension: e.target.value })}
                  />
                  <input
                    className={input}
                    type="number"
                    min={1}
                    step={1}
                    aria-label="同组孔数"
                    placeholder="同组孔数"
                    value={filters.quantity ?? ''}
                    onChange={(e) =>
                      filter({ quantity: e.target.value === '' ? undefined : Number(e.target.value) })
                    }
                  />
                  {(['min', 'max'] as const).map((k) => (
                    <input
                      key={k}
                      type="number"
                      step="any"
                      className={input}
                      aria-label={k === 'min' ? '数值下限' : '数值上限'}
                      placeholder={k === 'min' ? '数值下限 ≥' : '数值上限 ≤'}
                      value={filters[k] ?? ''}
                      onChange={(e) =>
                        filter({ [k]: e.target.value === '' ? undefined : Number(e.target.value) })
                      }
                    />
                  ))}
                </div>
                <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                  {options.tags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      aria-pressed={filters.flags?.includes(tag) || false}
                      className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-600 hover:border-blue-300 aria-pressed:border-blue-500 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                      onClick={() =>
                        filter({
                          flags: filters.flags?.includes(tag)
                            ? filters.flags.filter((t) => t !== tag)
                            : [...(filters.flags || []), tag],
                        })
                      }
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </form>
          {((error || result?.warnings.length) && (
            <p
              role="alert"
              className="mx-3 mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900"
            >
              {error || result?.warnings.join(' · ')}
            </p>
          )) ||
            null}
          <div className="flex shrink-0 items-center gap-2 px-3 py-3 text-slate-500 @lg:px-6">
            <strong className="text-sm font-semibold text-slate-900">
              {searching
                ? '正在检索'
                : result?.ranked
                  ? '相关候选'
                  : result
                    ? '精确结果'
                    : query || filterCount
                      ? '快速筛选'
                      : '全部图纸'}
            </strong>
            <span className="tabular-nums" aria-live="polite">
              {result?.total ?? rows.length} 张
            </span>
            {result?.ranked && <span className="hidden @sm:inline">· 按相关性排序</span>}
            {searching && (
              <button className="text-blue-700" onClick={clearResult}>
                取消
              </button>
            )}
            <div
              aria-label="结果视图"
              role="group"
              className="ml-auto flex gap-0.5 rounded-lg border border-slate-200 bg-white p-0.5"
            >
              {(
                [
                  ['网格视图', LayoutGrid, true],
                  ['列表视图', List, false],
                ] as const
              ).map(([label, Icon, value]) => (
                <button
                  key={label}
                  title={label}
                  aria-label={label}
                  aria-pressed={grid === value}
                  className="grid h-6 w-8 place-items-center rounded-md hover:text-blue-700 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                  onClick={() => setGrid(value)}
                >
                  <Icon size={15} />
                </button>
              ))}
            </div>
          </div>
          <div
            ref={list}
            aria-busy={searching}
            className="min-h-44 flex-1 overflow-y-auto px-3 pb-5 @lg:px-6"
          >
            {searching && !result ? (
              <div className="flex min-h-40 items-center justify-center gap-2 text-slate-500">
                <Loader2 size={16} className="animate-spin" />
                正在查找匹配图纸
              </div>
            ) : !rows.length ? (
              <div className="rounded-lg border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
                {!drawings.length
                  ? '请先在当前项目中解析图纸'
                  : result
                    ? '没有找到符合条件的图纸'
                    : '没有直接匹配，按回车搜索相关内容'}
              </div>
            ) : (
              <div
                className={
                  grid
                    ? 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,244px),1fr))] gap-3.5'
                    : 'space-y-3'
                }
              >
                {rows.map(({ d, hit }, i) => {
                  const e = d.extraction,
                    t = e.title_block;
                  const path = d.relativePath || d.fileName;
                  const title = t.part_name || d.fileName;
                  const folder = path
                    .split(/[\\/]/)
                    .slice(0, -1)
                    .join(' / ')
                    .replace(/[\uE000-\uF8FF]/g, ' · ');
                  const meta = [
                    t.part_number,
                    t.version && '版次 ' + t.version,
                    folder || (t.part_name && d.fileName),
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  const tags = [
                    ...new Set(
                      [
                        t.material,
                        ...e.flags.drawing_category,
                        ...e.flags.process_and_precision_flags,
                      ].filter(Boolean)
                    ),
                  ];
                  return (
                    <article
                      key={d.id}
                      className={
                        'flex min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs transition hover:border-blue-300 hover:shadow-md ' +
                        (grid ? 'flex-col' : 'flex-row')
                      }
                    >
                      <button
                        aria-label={'查看结果 ' + title}
                        onClick={() => onOpenDrawing(d)}
                        className={
                          'drawing-sheet group relative flex shrink-0 items-center justify-center overflow-hidden p-3 ' +
                          (grid
                            ? 'h-44 border-b border-slate-200'
                            : 'w-[30%] max-w-60 border-r border-slate-200 @max-md:p-1.5')
                        }
                      >
                        {d.thumbnailDataUrl || d.imageDataUrl ? (
                          <img
                            loading="lazy"
                            className="max-h-36 max-w-full bg-white object-contain shadow-[0_1px_5px_#33415526] transition-transform duration-300 group-hover:scale-105"
                            alt={title}
                            src={d.thumbnailDataUrl || d.imageDataUrl}
                          />
                        ) : (
                          <FileImage size={28} className="text-slate-400" />
                        )}
                        <span className="absolute top-2 left-2 rounded border border-slate-200 bg-white/95 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                          {result?.ranked
                            ? '#' + String(i + 1).padStart(2, '0')
                            : d.fileName.split('.').at(-1)?.toUpperCase().slice(0, 6)}
                        </span>
                        <span className="absolute top-2 right-2 rounded-md bg-white p-1.5 text-blue-700 opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                          <Maximize2 size={14} />
                        </span>
                      </button>
                      <div className="flex min-w-0 flex-1 flex-col p-3.5">
                        <button
                          className="block w-full truncate text-left text-[15px] font-semibold leading-5 text-slate-900 hover:text-blue-700"
                          title={title}
                          onClick={() => onOpenDrawing(d)}
                        >
                          {title}
                        </button>
                        {meta && (
                          <p
                            className="mt-1 flex items-center gap-1.5 text-[11px] leading-4 text-slate-500"
                            title={path}
                          >
                            <FolderOpen size={12} className="shrink-0" />
                            <span className="truncate">{meta}</span>
                          </p>
                        )}
                        {e.flags.summary && (
                          <p
                            className="mt-2 line-clamp-2 text-[13px] leading-5 text-slate-600"
                            title={e.flags.summary}
                          >
                            {e.flags.summary}
                          </p>
                        )}
                        <div className="mt-auto flex items-center gap-1.5 pt-3">
                          <div
                            className={
                              'flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden ' +
                              (grid ? '' : '@max-md:[&>span:not(:first-child)]:hidden')
                            }
                          >
                            {hit?.channels.slice(0, grid ? 1 : 3).map((c) => (
                              <span
                                key={c}
                                className="truncate rounded bg-teal-50 px-1.5 py-1 text-[11px] text-teal-800"
                                title={hit.channels.join(' · ')}
                              >
                                {c}
                              </span>
                            ))}
                            {tags.slice(0, grid ? (hit ? 1 : 2) : 4).map((v) => (
                              <span
                                className="truncate rounded bg-slate-100 px-1.5 py-1 text-[11px] text-slate-600"
                                title={v}
                                key={v}
                              >
                                {v}
                              </span>
                            ))}
                          </div>
                          <button
                            className="ml-auto inline-flex shrink-0 items-center gap-1 rounded py-1 text-blue-700 hover:underline"
                            onClick={() =>
                              selectReference({
                                source: { drawing: d.id },
                                title: path,
                                preview: d.thumbnailDataUrl || d.imageDataUrl,
                              })
                            }
                          >
                            <ScanSearch size={14} />
                            找相似图
                          </button>
                        </div>
                        {hit && hit.evidence.length > 0 && (
                          <details className="mt-2 border-t border-slate-100 pt-2">
                            <summary className="cursor-pointer truncate text-slate-600 hover:text-blue-700">
                              <span className="font-medium text-blue-700">
                                查看依据 · {hit.evidence.length}
                              </span>
                              　{hit.evidence[0].label}　{hit.evidence[0].raw}
                            </summary>
                            <div className="mt-1.5 max-h-60 overflow-auto">
                              {hit.evidence.map((ev) => (
                                <button
                                  key={ev.id}
                                  onClick={() => openEvidence(ev)}
                                  className="flex w-full items-start gap-2 rounded px-2 py-1.5 text-left leading-5 hover:bg-blue-50"
                                >
                                  <span className="w-1/3 shrink-0 break-words text-slate-500">
                                    {ev.label}
                                  </span>
                                  <span className="min-w-0 flex-1 break-words text-slate-800">{ev.raw}</span>
                                  <ArrowUpRight size={14} className="mt-0.5 shrink-0 text-blue-600" />
                                </button>
                              ))}
                            </div>
                          </details>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
            {result && result.hits.length < result.total && (
              <button
                className="action-secondary mt-3 w-full"
                disabled={searching}
                onClick={() => submit(reference, result.hits.length)}
              >
                加载更多
              </button>
            )}
          </div>
        </section>
        <ChatSidebar
          key={stamp}
          open={chatOpen}
          onClose={() => setChatOpen(false)}
          mode="search"
          scope={
            '当前项目 · ' +
            (filterCount ? filterCount + ' 项条件' : '全部图纸') +
            (reference ? ' · 已附参考图' : '')
          }
          prompts={reference ? ['找出结构相似的图纸并说明差异', '哪些装配图使用了相似的零件？'] : prompts}
          placeholder="询问尺寸、材料、技术要求或装配关系"
          disabledReason={!drawings.length ? '请先完成图纸解析' : undefined}
          drawings={drawings}
          onOpenDrawing={(d) => onOpenDrawing(d)}
          settings={settings}
          onOpenSettings={onOpenSettings}
          search={{ projectId, filters, reference: reference?.source, onEvidence: openEvidence }}
        >
          <p className="mx-auto max-w-64 text-center text-xs leading-5 text-slate-500">
            根据当前筛选条件和参考图查找答案，点击引用编号即可查看图纸原文。
          </p>
        </ChatSidebar>
      </div>
      {file && (
        <ReferenceDialog
          file={file}
          project={projectId}
          close={() => setFile(undefined)}
          select={selectReference}
        />
      )}
    </div>
  );
}

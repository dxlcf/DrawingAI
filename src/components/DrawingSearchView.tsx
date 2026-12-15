import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  FileImage,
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
const input = 'library-input w-full min-w-0';
const prompts = ['哪些图纸有表面处理或防腐要求？', '按材料统计项目中的图纸数量', '列出装配图及需要确认的子图'];

export function DrawingSearchView({ projectId, graph, drawings, onOpenDrawing, settings, onOpenSettings }: Props) {
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<SearchFilters>({});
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
      unit: unique(drawings.flatMap((d) => d.extraction.semantic_dimensions.map((x) => dimensionParts(x).unit))),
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
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-2.5 sm:px-5">
        <h1 className="mr-auto text-sm font-semibold sm:text-base">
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
      <div className="flex min-h-0 flex-1 gap-3 p-3 sm:p-4">
        <main className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto text-xs">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="shrink-0 rounded-lg border border-slate-200 bg-white p-3 shadow-xs"
          >
            <div className="flex gap-2">
              <label className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-md border border-slate-300 px-3 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-100">
                <Search size={16} className="shrink-0 text-slate-400" />
                <input
                  className="min-w-0 flex-1 text-sm outline-none"
                  aria-label="搜索图纸"
                  value={query}
                  onChange={(e) => {
                    clearResult();
                    setQuery(e.target.value);
                  }}
                  placeholder="输入图号、零件特征或技术要求"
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
              </label>
              <button type="submit" disabled={searching || !drawings.length} className="action-primary px-4">
                {searching ? <Loader2 size={15} className="animate-spin" /> : <Search size={15} />}
                {searching ? '检索中' : '混合检索'}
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
              <button type="button" className="action-secondary" onClick={() => choose.current?.click()}>
                <ImagePlus size={15} />
                {reference ? '更换参考图' : '以图搜图'}
              </button>
              <button
                type="button"
                aria-pressed={visual}
                className="action-secondary aria-pressed:border-blue-400 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                title="使用文字描述外观，加入整图向量检索"
                onClick={() => {
                  clearResult();
                  setVisual(!visual);
                }}
              >
                <ScanSearch size={15} />
                外形匹配
              </button>
              <div className="hidden min-w-24 max-w-48 flex-1 xl:block">{select('material', '材料')}</div>
              <button
                type="button"
                className="action-secondary"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                <SlidersHorizontal size={14} />
                筛选 {filterCount || ''}
                <ChevronDown className={expanded ? 'rotate-180' : ''} size={13} />
              </button>
              <button
                type="button"
                className="ml-auto inline-flex items-center gap-1 text-slate-500 hover:text-blue-700"
                title="重置筛选"
                onClick={reset}
              >
                <RotateCcw size={13} />
                重置
              </button>
            </div>
            {expanded && (
              <div className="mt-3 space-y-3 border-t border-slate-100 pt-3">
                <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                  <div className="xl:hidden">{select('material', '材料')}</div>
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
                      onChange={(e) => filter({ [k]: e.target.value === '' ? undefined : Number(e.target.value) })}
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
            <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
              {error || result?.warnings.join(' · ')}
            </p>
          )) ||
            null}
          <div className="flex shrink-0 items-center gap-2 px-1 text-slate-500">
            <strong className="text-slate-800">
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
            <span className="tabular-nums">{result?.total ?? rows.length} 张</span>
            {result?.ranked && <span className="ml-auto">按相关性排序</span>}
            {searching && (
              <button className="ml-auto text-blue-700" onClick={clearResult}>
                取消
              </button>
            )}
          </div>
          <div
            ref={list}
            aria-busy={searching}
            className="min-h-44 space-y-2 overflow-y-auto pr-0.5 max-lg:shrink-0 lg:flex-1"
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
              rows.map(({ d, hit }, i) => {
                const e = d.extraction,
                  t = e.title_block;
                return (
                  <article
                    key={d.id}
                    className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-3 transition-colors hover:border-blue-300 sm:flex-row"
                  >
                    <button
                      onClick={() => onOpenDrawing(d)}
                      className="group relative flex h-32 shrink-0 items-center justify-center overflow-hidden rounded-md border border-slate-200 bg-slate-50 sm:w-40 xl:w-48"
                    >
                      {d.thumbnailDataUrl || d.imageDataUrl ? (
                        <img
                          className="size-full bg-white object-contain transition-transform group-hover:scale-105"
                          alt={t.part_name || d.fileName}
                          src={d.thumbnailDataUrl || d.imageDataUrl}
                        />
                      ) : (
                        <FileImage size={28} className="text-slate-400" />
                      )}
                      {result?.ranked && (
                        <span className="absolute top-1 left-1 rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[10px] text-white">
                          {String(i + 1).padStart(2, '0')}
                        </span>
                      )}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <button
                            className="block max-w-full truncate text-left text-sm font-semibold hover:text-blue-700"
                            onClick={() => onOpenDrawing(d)}
                          >
                            {t.part_name || d.fileName}
                          </button>
                          <p className="mt-1 truncate text-slate-500" title={d.relativePath || d.fileName}>
                            <span className="font-mono text-blue-700">{t.part_number || '未编号'}</span>
                            {t.version && ' · 版次 ' + t.version} · {d.relativePath || d.fileName}
                          </p>
                        </div>
                        <button
                          className="flex shrink-0 items-center gap-1 text-blue-700 hover:underline"
                          onClick={() => onOpenDrawing(d)}
                        >
                          查看结果
                          <ArrowUpRight size={14} />
                        </button>
                      </div>
                      {e.flags.summary && (
                        <p className="mt-2 line-clamp-2 leading-5 text-slate-600">{e.flags.summary}</p>
                      )}
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {hit?.channels.map((c) => (
                          <span key={c} className="rounded bg-teal-50 px-1.5 py-1 text-[11px] text-teal-800">
                            {c}
                          </span>
                        ))}
                        {[
                          ...new Set(
                            [
                              t.material,
                              ...e.flags.drawing_category,
                              ...e.flags.process_and_precision_flags,
                            ].filter(Boolean)
                          ),
                        ]
                          .slice(0, 4)
                          .map((v) => (
                            <span className="rounded bg-slate-100 px-1.5 py-1 text-[11px] text-slate-600" key={v}>
                              {v}
                            </span>
                          ))}
                        <button
                          className="ml-auto inline-flex items-center gap-1 py-1 text-blue-700 hover:underline"
                          onClick={() =>
                            selectReference({
                              source: { drawing: d.id },
                              title: d.relativePath || d.fileName,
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
                            <span className="font-medium text-blue-700">查看依据 · {hit.evidence.length}</span>　
                            {hit.evidence[0].label}　{hit.evidence[0].raw}
                          </summary>
                          <div className="mt-1.5 max-h-60 overflow-auto">
                            {hit.evidence.map((ev) => (
                              <button
                                key={ev.id}
                                onClick={() => openEvidence(ev)}
                                className="flex w-full items-start gap-2 rounded px-2 py-1.5 text-left leading-5 hover:bg-blue-50"
                              >
                                <span className="w-1/3 shrink-0 break-words text-slate-500">{ev.label}</span>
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
              })
            )}
            {result && result.hits.length < result.total && (
              <button
                className="action-secondary w-full"
                disabled={searching}
                onClick={() => submit(reference, result.hits.length)}
              >
                加载更多
              </button>
            )}
          </div>
        </main>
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
          <p className="text-xs leading-5 text-slate-500">
            助手共享当前筛选条件和参考图。点击回答中的引用可查看图纸原文。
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

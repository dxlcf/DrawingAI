import React, { useMemo, useState } from 'react';
import { ExternalLink, MessageSquare, RotateCcw, Search, SlidersHorizontal } from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import { relationLabels, type BomGraph } from '../types/bom';
import { sheetName } from '../lib/bom';
import { drawingKnowledge } from '../lib/chat';
import { ChatSidebar, desktopChat, type ChatSettings } from './AiChatPanel';

interface DrawingSearchViewProps extends ChatSettings {
  graph?: BomGraph;
  drawings: DrawingRecord[];
  onOpenDrawing: (record: DrawingRecord) => void;
}

const SAMPLE_PROMPTS = [
  '项目里有哪些装配图？列出图号和主要部件',
  '对比轴类零件的材料和关键配合尺寸',
  '按总装汇总多级 BOM 用量，列出待确认的子图',
];

export const DrawingSearchView: React.FC<DrawingSearchViewProps> = ({
  graph,
  drawings,
  onOpenDrawing,
  settings,
  onOpenSettings,
}) => {
  // Structured Precision Filter State
  const [keyword, setKeyword] = useState('');
  const [selectedMaterial, setSelectedMaterial] = useState('全部');
  const [selectedFlags, setSelectedFlags] = useState<string[]>([]);
  const [dimKeyword, setDimKeyword] = useState('');
  const [dimMin, setDimMin] = useState('');
  const [dimMax, setDimMax] = useState('');

  const [chatOpen, setChatOpen] = useState(desktopChat);

  const relations = useMemo(() => {
    const docs = new Map(graph?.sheets.map(d => [d.id, d]));
    const map = new Map(drawings.map(d => [d.id, { parents: [] as string[], children: [] as string[] }]));
    for (const edge of graph?.links ?? []) {
      const parent = docs.get(edge.parent);
      const child = edge.child && docs.get(edge.child);
      if (!parent || !map.has(parent.id)) continue;
      const item = parent.items[edge.index];
      const target = child && map.has(child.id) ? sheetName(child) + ' / ' + child.file : '';
      map.get(parent.id)!.children.push([item.seq, item.name, '×' + item.quantity, relationLabels[edge.status], target].join(' '));
      if (child) map.get(child.id)?.parents.push(sheetName(parent) + ' / ' + parent.file);
    }
    return map;
  }, [drawings, graph]);

  // Extract distinct materials and all FLAG tags across stored drawings
  const { allMaterials, allFlags } = useMemo(() => {
    const mats = new Set<string>();
    const flags = new Set<string>();
    for (const d of drawings) {
      const m = d.extraction.title_block.material.trim();
      if (m) mats.add(m);
      for (const t of d.extraction.flags.drawing_category) flags.add(t);
      for (const t of d.extraction.flags.material_tags) flags.add(t);
      for (const t of d.extraction.flags.process_and_precision_flags) flags.add(t);
    }
    return {
      allMaterials: Array.from(mats),
      allFlags: Array.from(flags),
    };
  }, [drawings]);

  const toggleFlag = (tag: string) => {
    setSelectedFlags((prev) =>
      prev.includes(tag) ? prev.filter((f) => f !== tag) : [...prev, tag]
    );
  };

  const resetFilters = () => {
    setKeyword('');
    setSelectedMaterial('全部');
    setSelectedFlags([]);
    setDimKeyword('');
    setDimMin('');
    setDimMax('');
  };

  // Evaluate structured filters + return matched dimensions for visual proof
  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    const dq = dimKeyword.trim().toLowerCase();
    const minVal = dimMin.trim() !== '' ? Number(dimMin) : null;
    const maxVal = dimMax.trim() !== '' ? Number(dimMax) : null;
    const hasDimFilter = Boolean(dq) || minVal !== null || maxVal !== null;

    return drawings
      .map((d) => {
        const tb = d.extraction.title_block;
        const allDrawingFlags = [
          ...d.extraction.flags.drawing_category,
          ...d.extraction.flags.material_tags,
          ...d.extraction.flags.process_and_precision_flags,
        ];

        // 1. Keyword match (including other_tables cells & headers)
        if (q) {
          const tableText = (d.extraction.other_tables || []).flatMap((tbl) => [
            tbl.table_name,
            tbl.table_type,
            ...tbl.headers,
            ...tbl.rows.flat(),
          ]);
          const hay = [
            tb.part_number,
            tb.part_name,
            tb.material,
            d.fileName,
            d.relativePath,
            ...relations.get(d.id)!.parents,
            ...relations.get(d.id)!.children,
            d.extraction.flags.summary,
            ...d.extraction.technical_requirements,
            ...d.extraction.semantic_dimensions.map((s) => `${s.semantic_key} ${s.value}`),
            ...d.extraction.bom_items.flatMap((item) => [item.part_number, item.name, item.material, item.notes]),
            ...tableText,
          ]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return null;
        }

        // 2. Material match
        if (selectedMaterial !== '全部') {
          const matMatch =
            tb.material.trim() === selectedMaterial ||
            d.extraction.flags.material_tags.includes(selectedMaterial);
          if (!matMatch) return null;
        }

        // 3. Multi-select FLAG match (AND semantics so stacking narrows precisely)
        if (selectedFlags.length > 0) {
          const hasAll = selectedFlags.every((f) => allDrawingFlags.includes(f));
          if (!hasAll) return null;
        }

        // 4. Semantic dimension keyword + numeric range filter
        let matchedDims = d.extraction.semantic_dimensions;
        if (hasDimFilter) {
          matchedDims = d.extraction.semantic_dimensions.filter((dim) => {
            if (dq) {
              const target = `${dim.semantic_key} ${dim.value} ${dim.category}`.toLowerCase();
              if (!target.includes(dq)) return false;
            }
            if (minVal !== null) {
              if (dim.numeric_value === null || dim.numeric_value < minVal) return false;
            }
            if (maxVal !== null) {
              if (dim.numeric_value === null || dim.numeric_value > maxVal) return false;
            }
            return true;
          });
          if (matchedDims.length === 0) return null;
        }

        return {
          record: d,
          matchedDims: hasDimFilter ? matchedDims : d.extraction.semantic_dimensions.slice(0, 3),
          isDimFiltered: hasDimFilter,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [drawings, relations, keyword, selectedMaterial, selectedFlags, dimKeyword, dimMin, dimMax]);


  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Top Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-base font-semibold text-slate-900 whitespace-nowrap shrink-0">
            图纸检索
          </h1>
          <span className="hidden md:inline text-xs text-slate-500">
            · 可检索 <span className="font-mono tabular-nums text-slate-800">{drawings.length}</span> 份图纸
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button className="action-secondary" onClick={resetFilters}>
            <RotateCcw className="size-3.5" />重置筛选
          </button>
          {!chatOpen && <button className="action-primary" onClick={() => setChatOpen(true)}>
            <MessageSquare className="size-3.5" />AI 问答
          </button>}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 gap-4 p-3 sm:p-4">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto">
          {/* Precision Filter Panel */}
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3 shrink-0">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <SlidersHorizontal className="w-3.5 h-3.5 text-blue-600" />
                <span>筛选条件</span>
              </div>
              <span className="text-xs text-slate-500 font-mono tabular-nums">
                命中 {filteredItems.length} / {drawings.length}
              </span>
            </div>

            {/* Row 1: General Keyword + Material */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
              <div className="sm:col-span-8 relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  placeholder="搜索图号、名称、物料、父子图或技术要求"
                  className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                />
              </div>
              <div className="sm:col-span-4">
                <select
                  value={selectedMaterial}
                  onChange={(e) => setSelectedMaterial(e.target.value)}
                  aria-label="按材料筛选"
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-md bg-white text-slate-700 focus:outline-none focus:border-blue-600"
                >
                  <option value="全部">全部材料</option>
                  {allMaterials.map((m) => (
                    <option key={m} value={m}>
                      材料：{m}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Row 2: Semantic Dimension Keyword + Numeric Range */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-2 border-t border-slate-100">
              <div className="sm:col-span-6">
                <input
                  type="text"
                  value={dimKeyword}
                  onChange={(e) => setDimKeyword(e.target.value)}
                  placeholder="标注关键词"
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                />
              </div>
              <div className="sm:col-span-3">
                <input
                  type="number"
                  step="any"
                  value={dimMin}
                  onChange={(e) => setDimMin(e.target.value)}
                  placeholder="数值下限 (≥)"
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                />
              </div>
              <div className="sm:col-span-3">
                <input
                  type="number"
                  step="any"
                  value={dimMax}
                  onChange={(e) => setDimMax(e.target.value)}
                  placeholder="数值上限 (≤)"
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                />
              </div>
            </div>

            {/* Row 3: Interactive Multi-Select FLAG Filter Buttons */}
            {allFlags.length > 0 && (
              <div className="pt-2 border-t border-slate-100">
                <div className="flex max-h-32 flex-wrap items-center gap-1.5 overflow-y-auto">
                  <span className="text-[11px] text-slate-500 mr-1">图纸标签</span>
                  {allFlags.map((flag) => {
                    const active = selectedFlags.includes(flag);
                    return (
                      <button
                        key={flag}
                        type="button"
                        onClick={() => toggleFlag(flag)}
                        className={`px-2 py-1 rounded text-[11px] font-medium border transition-colors cursor-pointer ${
                          active
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:border-slate-300 hover:bg-slate-100'
                        }`}
                      >
                        {flag}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Drawing Archive Cards */}
          <div className="min-h-48 space-y-3 overflow-y-auto pr-0.5 max-lg:shrink-0 lg:flex-1">
            {filteredItems.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
                {drawings.length ? '没有找到符合条件的图纸，请调整筛选条件。' : '暂无可检索的图纸，请先在图纸管理中选择图纸并开始解析。'}
              </div>
            ) : (
              filteredItems.map(({ record, matchedDims, isDimFiltered }) => {
                const tb = record.extraction.title_block;
                const flags = [
                  ...record.extraction.flags.drawing_category,
                  ...record.extraction.flags.process_and_precision_flags,
                ];
                return (
                  <article
                    key={record.id}
                    className="bg-white border border-slate-200 hover:border-slate-300 rounded-lg p-4 transition-colors flex flex-col sm:flex-row gap-4"
                  >
                    {/* Thumbnail */}
                    <button
                      type="button"
                      onClick={() => onOpenDrawing(record)}
                      className="sm:w-44 h-32 rounded border border-slate-200 bg-slate-50 overflow-hidden shrink-0 cursor-pointer group relative"
                      title="点击查看解析结果"
                    >
                      <img
                        src={record.thumbnailDataUrl || record.imageDataUrl}
                        alt={tb.part_name || record.fileName}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-contain bg-white group-hover:scale-[1.03] transition-transform"
                      />
                    </button>

                    {/* Body */}
                    <div className="flex-1 min-w-0 flex flex-col justify-between">
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h3 className="text-sm font-semibold text-slate-900 truncate">
                              {tb.part_name || record.fileName}
                            </h3>
                            {/* Unboxed clean metadata with separators */}
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                              <span className="font-mono font-semibold text-blue-700">
                                {tb.part_number || '未编号'}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>{tb.material || '未标注材料'}</span>
                              {tb.scale && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono">比例 {tb.scale}</span>
                                </>
                              )}
                            {!!relations.get(record.id)?.parents.length && (
                              <span className="text-blue-700" title={relations.get(record.id)!.parents.join('、')}>
                                用于 {relations.get(record.id)!.parents.length} 项装配
                              </span>
                            )}
                            {tb.version && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono">{tb.version}</span>
                                </>
                              )}
                              {record.extraction.other_tables.length > 0 && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="text-teal-700 font-medium">
                                    {record.extraction.other_tables.length} 张工程附表
                                  </span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => onOpenDrawing(record)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded transition-colors cursor-pointer"
                            >
                              <span>查看结果</span>
                              <ExternalLink className="w-3 h-3" />
                            </button>
                          </div>
                        </div>

                        {record.extraction.flags.summary && (
                          <p className="mt-2 text-xs text-slate-600 leading-relaxed line-clamp-2">
                            {record.extraction.flags.summary}
                          </p>
                        )}

                        {/* Matched / Key Semantic Dimensions */}
                        {matchedDims.length > 0 && (
                          <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                            {matchedDims.slice(0, 4).map((d) => (
                              <div
                                key={d.id}
                                className={`inline-flex items-center gap-1 ${
                                  isDimFiltered ? 'text-blue-800 font-medium' : 'text-slate-600'
                                }`}
                              >
                                <span className="text-slate-500">{d.semantic_key}:</span>
                                <span className="font-mono font-semibold text-slate-900">
                                  {d.value}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Quiet FLAG inline list */}
                      {flags.length > 0 && (
                        <div className="mt-2.5 pt-2 border-t border-slate-100 flex flex-wrap gap-1.5 text-[11px] text-slate-600">
                          {flags.slice(0, 6).map((f) => (
                            <span
                              key={f}
                              className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700"
                            >
                              {f}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </div>

        <ChatSidebar key={JSON.stringify(drawings.map(d => d.id).sort())}
          mode="search" open={chatOpen} onClose={() => setChatOpen(false)}
          scope={`当前项目 · ${drawings.length} 份已解析图纸`} settings={settings} onOpenSettings={onOpenSettings}
          prompts={SAMPLE_PROMPTS} placeholder="提问或对比图号、尺寸、材料…"
          disabledReason={!drawings.length ? '请先完成至少一份图纸的解析' : undefined}
          drawings={drawings} onOpenDrawing={onOpenDrawing}
          onAmbiguous={number => { resetFilters(); setKeyword(number); if (!desktopChat()) setChatOpen(false); }}
          getKnowledgeBase={() => drawings.map(d => ({ ...drawingKnowledge(d), bom_relations: relations.get(d.id) }))}>
          <p>可以查询项目内的已解析图纸和 BOM 装配关系。问答范围不受左侧筛选条件影响。</p>
        </ChatSidebar>
      </div>
    </div>
  );
};

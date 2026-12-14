import React, { useMemo, useRef, useState } from 'react';
import {
  Search,
  SlidersHorizontal,
  Send,
  Trash2,
  ExternalLink,
  MessageSquare,
  Loader2,
  RotateCcw,
  Sparkles,
  AlertCircle,
} from 'lucide-react';
import type { AppSettings, DrawingRecord, RagMessage } from '../types/drawing';

interface KnowledgeRagViewProps {
  drawings: DrawingRecord[];
  onOpenDrawing: (record: DrawingRecord) => void;
  onDeleteDrawing: (id: string) => Promise<void>;
  settings: AppSettings;
  onOpenSettings: () => void;
}

const SAMPLE_PROMPTS = [
  '查询机械过滤器 GL-2026-301 的设计数据表参数和全部管口表规格',
  '找出所有使用45号钢且粗糙度小于Ra1.6的轴类零件，并对比它们的关键配合尺寸',
  '汇总行星减速器输出端装配体的全部BOM物料与技术特性参数表内容',
];

export const KnowledgeRagView: React.FC<KnowledgeRagViewProps> = ({
  drawings,
  onOpenDrawing,
  onDeleteDrawing,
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

  // RAG Chat State
  const [messages, setMessages] = useState<RagMessage[]>([
    {
      id: 'welcome',
      role: 'model',
      text: '已接入当前知识库图纸数据，可直接提问检索或对比。',
      timestamp: new Date().toISOString(),
    },
  ]);
  const [inputQuery, setInputQuery] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);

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
            d.extraction.flags.summary,
            ...d.extraction.technical_requirements,
            ...d.extraction.semantic_dimensions.map((s) => `${s.semantic_key} ${s.value}`),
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
  }, [drawings, keyword, selectedMaterial, selectedFlags, dimKeyword, dimMin, dimMax]);

  const handleOpenByPartNumber = (partNo: string) => {
    const target = partNo.trim().toUpperCase();
    const found = drawings.find(
      (d) =>
        d.extraction.title_block.part_number.trim().toUpperCase() === target ||
        d.fileName.toUpperCase().includes(target)
    );
    if (found) {
      onOpenDrawing(found);
    }
  };

  const handleSendRag = async (overrideText?: string) => {
    const query = (overrideText ?? inputQuery).trim();
    if (!query || isSending) return;

    setChatError(null);
    const userMsg: RagMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: query,
      timestamp: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg]);
    if (!overrideText) setInputQuery('');
    setIsSending(true);

    setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 40);

    try {
      // Inject lightweight structured JSON corpus (strip heavy base64 images/PDFs)
      const corpus = drawings.map((d) => ({
        file_name: d.fileName,
        title_block: d.extraction.title_block,
        bom_items: d.extraction.bom_items.map(({ id: _id, ...rest }) => rest),
        other_tables: (d.extraction.other_tables || []).map(
          ({ id: _id, box_2d: _box, ...rest }) => rest
        ),
        technical_requirements: d.extraction.technical_requirements,
        semantic_dimensions: d.extraction.semantic_dimensions.map(
          ({ id: _id, box_2d: _box, ...rest }) => rest
        ),
        flags: d.extraction.flags,
      }));

      const historyPayload = messages
        .filter((m) => m.id !== 'welcome')
        .map((m) => ({ role: m.role, text: m.text }));

      const res = await fetch('/api/ai/rag-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          history: historyPayload,
          knowledgeBase: corpus,
          llmConfig: settings.llm,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `RAG 查询失败 (HTTP ${res.status})`);
      }

      const aiMsg: RagMessage = {
        id: `m-${Date.now()}`,
        role: 'model',
        text: data.answer || '未收到模型回复。',
        timestamp: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, aiMsg]);
      setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 40);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSending(false);
    }
  };

  // Safe React parser rendering inline **bold** and clickable [图号:XXX] citation chips
  const renderRichRagLine = (line: string, lineKey: number) => {
    const tokenRegex = /(\[图号:[^\]]+\]|\*\*[^*]+\*\*)/g;
    const parts = line.split(tokenRegex);

    return (
      <span key={lineKey}>
        {parts.map((part, idx) => {
          const citeMatch = part.match(/^\[图号:([^\]]+)\]$/);
          if (citeMatch) {
            const partNo = citeMatch[1].trim();
            const exists = drawings.some(
              (d) =>
                d.extraction.title_block.part_number.trim().toUpperCase() ===
                partNo.toUpperCase()
            );
            return (
              <button
                key={idx}
                type="button"
                onClick={() => handleOpenByPartNumber(partNo)}
                disabled={!exists}
                title={exists ? `点击在工作台打开图纸 ${partNo}` : `未在当前知识库中找到 ${partNo}`}
                className={`inline-flex items-center gap-1 mx-0.5 px-1.5 py-0.5 rounded font-mono text-[11px] font-semibold align-baseline transition-colors ${
                  exists
                    ? 'bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-600 hover:text-white cursor-pointer'
                    : 'bg-slate-100 text-slate-500 border border-slate-200 cursor-default'
                }`}
              >
                <span>图号:{partNo}</span>
                {exists && <ExternalLink className="w-2.5 h-2.5" />}
              </button>
            );
          }

          const boldMatch = part.match(/^\*\*([^*]+)\*\*$/);
          if (boldMatch) {
            return (
              <strong key={idx} className="font-semibold text-slate-900">
                {boldMatch[1]}
              </strong>
            );
          }

          return <React.Fragment key={idx}>{part}</React.Fragment>;
        })}
      </span>
    );
  };

  const renderRagText = (text: string) => {
    const lines = text.split('\n');
    return (
      <div className="space-y-1.5 text-xs leading-relaxed text-slate-800">
        {lines.map((line, i) => {
          const trimmed = line.trim();
          if (!trimmed) return <div key={i} className="h-1" />;
          if (trimmed.startsWith('### ')) {
            return (
              <h4 key={i} className="font-semibold text-slate-900 text-sm pt-1">
                {renderRichRagLine(trimmed.slice(4), i)}
              </h4>
            );
          }
          if (trimmed.startsWith('## ')) {
            return (
              <h4 key={i} className="font-semibold text-slate-900 text-sm pt-1">
                {renderRichRagLine(trimmed.slice(3), i)}
              </h4>
            );
          }
          if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
            return (
              <div key={i} className="flex items-start gap-1.5 pl-1">
                <span className="text-slate-400 select-none">•</span>
                <div className="flex-1">{renderRichRagLine(trimmed.slice(2), i)}</div>
              </div>
            );
          }
          return <p key={i}>{renderRichRagLine(line, i)}</p>;
        })}
      </div>
    );
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Top Bar */}
      <header className="flex items-center justify-between gap-4 px-6 py-3 bg-white border-b border-slate-200 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-base font-semibold text-slate-900 whitespace-nowrap shrink-0">
            知识库与混合 RAG 检索
          </h1>
          <span className="hidden md:inline text-xs text-slate-500">
            · 已归档 <span className="font-mono tabular-nums text-slate-800">{drawings.length}</span> 份全要素工程图纸
          </span>
        </div>

        <button
          type="button"
          onClick={resetFilters}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>重置筛选条件</span>
        </button>
      </header>

      {/* Dual-Column Layout: Left Structured KB & Precision Filter + Right AI RAG Chat */}
      <div className="flex-1 min-h-0 p-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* LEFT 7 COLS: Structured Precision Filtering + Archive Grid */}
        <div className="lg:col-span-7 flex flex-col min-h-0 gap-4">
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
                  placeholder="搜索图号、名称、附表或技术要求"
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
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-slate-500 mr-1">FLAG 筛选：</span>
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
          <div className="flex-1 overflow-y-auto space-y-3 pr-0.5">
            {filteredItems.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-500">
                没有找到符合当前筛选条件的工程图纸，请放宽数值范围或清除部分 FLAG 标签。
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
                      title="点击在工作台打开图纸"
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
                              <span>打开审核</span>
                              <ExternalLink className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void onDeleteDrawing(record.id)}
                              className="p-1.5 text-slate-400 hover:text-red-600 rounded transition-colors cursor-pointer"
                              title="从知识库删除"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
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

        {/* RIGHT 5 COLS: AI RAG Engineering Q&A */}
        <div className="lg:col-span-5 flex flex-col min-h-[480px] bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 bg-slate-50/80 shrink-0 gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <MessageSquare className="w-4 h-4 text-blue-600 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900 whitespace-nowrap">
                AI RAG 工程问答
              </h2>
            </div>
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-[11px] font-mono text-slate-500 hover:text-blue-700 truncate max-w-[180px] transition-colors cursor-pointer"
              title="点击切换 AI 模型引擎"
            >
              {settings.llm.provider === 'openai_compatible'
                ? `模型: ${settings.llm.modelName || '未填写'}`
                : '模型: 内置 Gemini'}
            </button>
          </div>

          {/* Chat Message Stream */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${
                  msg.role === 'user' ? 'items-end' : 'items-start'
                }`}
              >
                <div
                  className={`max-w-[92%] rounded-lg px-3.5 py-2.5 ${
                    msg.role === 'user'
                      ? 'bg-blue-600 text-white text-xs leading-relaxed'
                      : 'bg-slate-50 border border-slate-200 text-slate-800'
                  }`}
                >
                  {msg.role === 'user' ? msg.text : renderRagText(msg.text)}
                </div>
              </div>
            ))}

            {isSending && (
              <div className="flex items-center gap-2 text-xs text-slate-500 px-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                <span>正在检索全库图纸 JSON 语料并生成对比分析...</span>
              </div>
            )}

            {chatError && (
              <div className="flex items-start gap-2 p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-700">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{chatError}</span>
              </div>
            )}

            <div ref={chatEndRef} />
          </div>

          {/* Quick Prompt Suggestions */}
          <div className="px-3.5 py-2 border-t border-slate-100 bg-slate-50/60 shrink-0">
            <div className="flex items-center gap-1 text-[11px] text-slate-500 mb-1.5">
              <Sparkles className="w-3 h-3 text-blue-600" />
              <span>推荐工程检索问句：</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {SAMPLE_PROMPTS.map((p) => (
                <button
                  key={p}
                  type="button"
                  disabled={isSending || drawings.length === 0}
                  onClick={() => void handleSendRag(p)}
                  className="text-left text-[11px] px-2 py-1 rounded bg-white border border-slate-200 hover:border-blue-500 hover:text-blue-700 text-slate-600 transition-colors cursor-pointer disabled:opacity-40 line-clamp-1"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          {/* Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendRag();
            }}
            className="p-3 border-t border-slate-200 bg-white flex items-center gap-2 shrink-0"
          >
            <input
              type="text"
              value={inputQuery}
              onChange={(e) => setInputQuery(e.target.value)}
              disabled={isSending || drawings.length === 0}
              placeholder={
                drawings.length === 0
                  ? '请先保存至少一张图纸到知识库...'
                  : '输入自然语言提问，如：对比所有45号钢轴类零件的轴承段尺寸...'
              }
              className="flex-1 px-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
            <button
              type="submit"
              disabled={isSending || !inputQuery.trim() || drawings.length === 0}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-40 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>发送</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};

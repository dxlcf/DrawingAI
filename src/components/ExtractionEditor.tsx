import React, { useEffect, useRef, useState } from 'react';
import { dimensionNumber } from '../lib/searchValues';
import { isLogoField, isLogoRegion, titleKeys, titleLabels } from '../lib/titleFields';
import {
  Plus,
  Trash2,
  AlertTriangle,
  X,
  Columns3,
  Crosshair,
} from 'lucide-react';
import type {
  AuditSection,
  DrawingAudit,
  DimensionCategory,
  DrawingExtractionResult,
  OtherTable,
  SemanticDimension,
} from '../types/drawing';

export type InspectorSectionId =
  | 'title'
  | 'dimensions'
  | 'bom'
  | 'tables'
  | 'tech'
  | 'standalone'
  | 'flags';

export type InspectorTabId = 'attributes' | 'tables' | 'texts';

function sectionToTab(section: InspectorSectionId): InspectorTabId {
  if (section === 'bom' || section === 'tables') return 'tables';
  if (section === 'tech' || section === 'standalone' || section === 'flags') return 'texts';
  return 'attributes';
}

function selectedIdToTab(
  selectedId: string | null,
  extraction: DrawingExtractionResult
): InspectorTabId | null {
  if (!selectedId) return null;
  if (selectedId.startsWith('title:')) return 'attributes';
  if (selectedId.startsWith('bom:')) return 'tables';
  if (selectedId.startsWith('tech:')) return 'texts';
  if (extraction.semantic_dimensions.some((d) => d.id === selectedId)) return 'attributes';
  if (extraction.other_tables.some((t) => t.id === selectedId)) return 'tables';
  if (extraction.standalone_texts.some((t) => t.id === selectedId)) return 'texts';
  return null;
}

interface ExtractionEditorProps {
  extraction: DrawingExtractionResult;
  reviewIssues?: DrawingAudit['issues'];
  onChange: (next: DrawingExtractionResult) => void;
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
  onHoverId: (id: string | null) => void;
  scrollRequest?: { section: InspectorSectionId; nonce: number; rowId?: string; table?: { id: string; row?: number } } | null;
}

function AutoTextArea({ className, ...props }: React.ComponentPropsWithoutRef<'textarea'>) {
  return (
    <textarea
      rows={1}
      className={`block field-sizing-content resize-y supports-[field-sizing:content]:resize-none wrap-anywhere ${className}`}
      {...props}
    />
  );
}

const CATEGORIES: DimensionCategory[] = [
  '尺寸',
  '公差',
  '粗糙度',
  '形位公差',
  '基准',
  '视图标识',
  '引线注释',
];

const TABLE_TYPES = [
  '设计数据表',
  '管口表',
  '技术特性表',
  '参数表',
  '端子接线表',
  '修订记录表',
  '其他表格',
];

export const TITLE_FIELDS = titleKeys.map(key => ({
  key,
  label: titleLabels[key],
  mono: ['part_number', 'version', 'scale', 'sheet_size', 'general_tolerance', 'sheet_number'].includes(key),
}));

function extractNumericFromValue(val: string, category: DimensionCategory): number | null {
  if (category === '视图标识' || category === '引线注释' || category === '基准') {
    return null;
  }
  return dimensionNumber(val);
}

export const ExtractionEditor: React.FC<ExtractionEditorProps> = ({
  extraction,
  reviewIssues,
  onChange,
  selectedId,
  onSelectId,
  onHoverId,
  scrollRequest,
}) => {
  const hasLogo = extraction.layout_regions.some(isLogoRegion);
  const titleFields = TITLE_FIELDS.filter(({ key }) =>
    key in extraction.title_block || key === 'projection_method' || key === 'general_tolerance' || (hasLogo && isLogoField(key)));
  const needsReview = (section: AuditSection) =>
    reviewIssues?.some((issue) => issue.section === section);

  const sectionClass = (section: AuditSection) =>
    `scroll-mt-9 px-3.5 py-3 ${needsReview(section) ? 'bg-amber-50 ring-1 ring-inset ring-amber-200' : ''}`;

  const sectionHeading = (section: AuditSection, label: string) => {
    const review = needsReview(section);
    return (
      <h3 className={`flex items-center gap-1.5 text-[11px] font-semibold ${review ? 'text-amber-800' : 'text-slate-500'}`}>
        {label}
        {review && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px]">待复核</span>}
      </h3>
    );
  };

  const sectionRefs = useRef<Record<InspectorSectionId, HTMLElement | null>>({
    title: null,
    dimensions: null,
    bom: null,
    tables: null,
    tech: null,
    standalone: null,
    flags: null,
  });

  const [activeTab, setActiveTab] = useState<InspectorTabId>('attributes');
  const [newTagInputs, setNewTagInputs] = useState({
    drawing_category: '',
    material_tags: '',
    process_and_precision_flags: '',
  });
  const [addDimCategory, setAddDimCategory] = useState<DimensionCategory>('尺寸');
  const selectedDimension = useRef<HTMLDivElement>(null);
  const reviewTable = useRef<HTMLDivElement>(null);
  const reviewRow = useRef<HTMLElement | null>(null);
  const lastScrollNonce = useRef<number | null>(null);
  const prevSelectedId = useRef<string | null>(selectedId);
  const bindReviewRow = (el: HTMLElement | null) => { reviewRow.current = el; };
  const reviewProps = (id: string) => scrollRequest?.rowId === id
    ? { ref: bindReviewRow, 'data-review-selected': selectedId === id || undefined }
    : {};
  const target = scrollRequest?.table;

  useEffect(() => {
    if (prevSelectedId.current === selectedId) return;
    prevSelectedId.current = selectedId;
    const nextTab = selectedIdToTab(selectedId, extraction);
    if (nextTab) {
      setActiveTab(nextTab);
    }
  }, [selectedId, extraction]);

  useEffect(() => {
    if (!scrollRequest) return;
    const targetTab = sectionToTab(scrollRequest.section);
    if (activeTab !== targetTab) {
      setActiveTab(targetTab);
      return;
    }
    if (lastScrollNonce.current === scrollRequest.nonce) return;
    lastScrollNonce.current = scrollRequest.nonce;

    const targetRow = reviewRow.current ?? reviewTable.current;
    if (targetRow) {
      targetRow.scrollIntoView({ behavior: 'smooth', block: reviewRow.current ? 'center' : 'start', inline: 'nearest' });
      return;
    }
    if (scrollRequest.section === 'dimensions' && selectedDimension.current) {
      selectedDimension.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    const el = sectionRefs.current[scrollRequest.section];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [scrollRequest, activeTab]);

  // --- Title Block ---
  const updateTitleField = (
    field: keyof DrawingExtractionResult['title_block'],
    value: string
  ) => {
    onChange({
      ...extraction,
      title_block: { ...extraction.title_block, [field]: value },
    });
  };

  // --- View-Region Semantic Annotations ---
  const updateDimension = (id: string, patch: Partial<SemanticDimension>) => {
    onChange({
      ...extraction,
      semantic_dimensions: extraction.semantic_dimensions.map((d) =>
        d.id === id ? { ...d, ...patch } : d
      ),
    });
  };

  const addDimension = (category: DimensionCategory) => {
    const newId = `dim-${Date.now()}`;
    onChange({
      ...extraction,
      semantic_dimensions: [
        ...extraction.semantic_dimensions,
        {
          id: newId,
          semantic_key: '',
          value: '',
          numeric_value: null,
          unit:
            category === '粗糙度'
              ? 'μm'
              : category === '视图标识' || category === '引线注释' || category === '基准'
              ? ''
              : 'mm',
          category,
          confidence: 1,
          box_2d: [0, 0, 0, 0],
        },
      ],
    });
    onSelectId(newId);
  };

  const deleteDimension = (id: string) => {
    onChange({
      ...extraction,
      semantic_dimensions: extraction.semantic_dimensions.filter((d) => d.id !== id),
    });
    if (selectedId === id) onSelectId(null);
  };

  // --- BOM Items ---
  const updateBomRow = (
    id: string,
    field: keyof DrawingExtractionResult['bom_items'][number],
    value: string | number
  ) => {
    onChange({
      ...extraction,
      bom_items: extraction.bom_items.map((item) =>
        item.id === id ? { ...item, [field]: value } : item
      ),
    });
  };

  const addBomRow = () => {
    const nextSeq = String(extraction.bom_items.length + 1);
    onChange({
      ...extraction,
      bom_items: [
        ...extraction.bom_items,
        {
          id: `bom-${Date.now()}`,
          seq: nextSeq,
          part_number: '',
          name: '',
          material: '',
          quantity: 1,
          unit_weight: '',
          notes: '',
        },
      ],
    });
  };

  const deleteBomRow = (id: string) => {
    onChange({
      ...extraction,
      bom_items: extraction.bom_items.filter((item) => item.id !== id),
    });
    if (selectedId === `bom:${id}`) onSelectId(null);
  };

  // --- Other Engineering Tables ---
  const addOtherTable = () => {
    const newTable: OtherTable = {
      id: `tbl-${Date.now()}`,
      table_name: `附表 ${extraction.other_tables.length + 1}`,
      table_type: '设计数据表',
      headers: ['项目', '数值', '备注'],
      rows: [['', '', '']],
    };
    onChange({
      ...extraction,
      other_tables: [...extraction.other_tables, newTable],
    });
  };

  const deleteOtherTable = (tableId: string) => {
    onChange({
      ...extraction,
      other_tables: extraction.other_tables.filter((t) => t.id !== tableId),
    });
    if (selectedId === tableId) onSelectId(null);
  };

  const updateOtherTable = (tableId: string, updater: (t: OtherTable) => OtherTable) => {
    onChange({
      ...extraction,
      other_tables: extraction.other_tables.map((t) => (t.id === tableId ? updater(t) : t)),
    });
  };

  // --- Technical Requirements ---
  const updateTechReq = (idx: number, val: string) => {
    const next = [...extraction.technical_requirements];
    next[idx] = val;
    onChange({ ...extraction, technical_requirements: next });
  };

  const addTechReq = () => {
    const nextNum = extraction.technical_requirements.length + 1;
    onChange({
      ...extraction,
      technical_requirements: [...extraction.technical_requirements, `${nextNum}. `],
    });
  };

  const deleteTechReq = (idx: number) => {
    onChange({
      ...extraction,
      technical_requirements: extraction.technical_requirements.filter((_, i) => i !== idx),
    });
    if (selectedId === `tech:${idx}`) onSelectId(null);
  };

  // --- Standalone Texts ---
  const updateStandaloneText = (id: string, field: 'text' | 'type', val: string) => {
    onChange({
      ...extraction,
      standalone_texts: extraction.standalone_texts.map((t) =>
        t.id === id ? { ...t, [field]: val } : t
      ),
    });
  };

  const addStandaloneText = () => {
    onChange({
      ...extraction,
      standalone_texts: [
        ...extraction.standalone_texts,
        {
          id: `txt-${Date.now()}`,
          text: '',
          type: '通用附注',
          box_2d: [0, 0, 0, 0],
        },
      ],
    });
  };

  const deleteStandaloneText = (id: string) => {
    onChange({
      ...extraction,
      standalone_texts: extraction.standalone_texts.filter((t) => t.id !== id),
    });
    if (selectedId === id) onSelectId(null);
  };

  // --- Flags ---
  const addFlag = (
    group: 'drawing_category' | 'material_tags' | 'process_and_precision_flags'
  ) => {
    const raw = newTagInputs[group].trim();
    if (!raw) return;
    const current = extraction.flags[group];
    if (current.includes(raw)) {
      setNewTagInputs((prev) => ({ ...prev, [group]: '' }));
      return;
    }
    onChange({
      ...extraction,
      flags: {
        ...extraction.flags,
        [group]: [...current, raw],
      },
    });
    setNewTagInputs((prev) => ({ ...prev, [group]: '' }));
  };

  const removeFlag = (
    group: 'drawing_category' | 'material_tags' | 'process_and_precision_flags',
    tag: string
  ) => {
    onChange({
      ...extraction,
      flags: {
        ...extraction.flags,
        [group]: extraction.flags[group].filter((t) => t !== tag),
      },
    });
  };

  const groupedDimensions = CATEGORIES.map((cat) => ({
    category: cat,
    items: extraction.semantic_dimensions.filter((d) => d.category === cat),
  })).filter((g) => g.items.length > 0);

  const attributeCount = titleFields.length + extraction.semantic_dimensions.length;
  const tableCount = (extraction.bom_items.length > 0 ? 1 : 0) + extraction.other_tables.length;
  const textCount = extraction.technical_requirements.length + extraction.standalone_texts.length;

  const tabHasReview: Record<InspectorTabId, boolean> = {
    attributes: Boolean(needsReview('title')),
    tables: Boolean(needsReview('bom') || needsReview('tables')),
    texts: Boolean(needsReview('tech') || needsReview('standalone')),
  };

  const tabs: Array<{
    id: InspectorTabId;
    label: string;
    count: number;
    dotClass: string;
  }> = [
    { id: 'attributes', label: '属性', count: attributeCount, dotClass: 'bg-blue-600' },
    { id: 'tables', label: '表格', count: tableCount, dotClass: 'bg-violet-600' },
    { id: 'texts', label: '文本', count: textCount, dotClass: 'bg-amber-600' },
  ];

  return (
    <div className="flex flex-col h-full bg-white border border-slate-200 rounded-lg overflow-hidden">
      {/* 3-Module Tab Switcher */}
      <div className="border-b border-slate-200 bg-slate-50/80 shrink-0 p-1.5">
        <div
          role="tablist"
          aria-label="校对结果模块"
          className="grid grid-cols-3 gap-1"
        >
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            const hasReview = tabHasReview[tab.id];
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setActiveTab(tab.id)}
                className={`relative flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium transition-all cursor-pointer ${
                  isActive
                    ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/90'
                    : 'text-slate-500 hover:text-slate-800 hover:bg-slate-200/50'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    isActive ? tab.dotClass : 'bg-slate-300'
                  }`}
                />
                <span className="truncate">{tab.label}</span>
                <span
                  className={`text-[10px] font-mono tabular-nums px-1 py-0.2 rounded ${
                    isActive
                      ? 'bg-slate-100 text-slate-700'
                      : 'text-slate-400'
                  }`}
                >
                  {tab.count}
                </span>
                {hasReview && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
                    title="包含待复核项"
                    aria-label="待复核"
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab Panel Content */}
      <div
        role="tabpanel"
        className="flex-1 overflow-y-auto [&_[data-review-selected]]:bg-amber-200 [&_[data-review-selected]]:ring-1 [&_[data-review-selected]]:ring-inset [&_[data-review-selected]]:ring-amber-500"
      >
        {/* ============================================================
            MODULE 1: 参数属性（键值对：标题栏 + 视图区语义标注）
           ============================================================ */}
        {activeTab === 'attributes' && (
          <div className="divide-y divide-slate-200">
            {/* 1.1 标题栏 */}
            <section
              ref={(el) => {
                sectionRefs.current.title = el;
              }}
              className={sectionClass('title')}
            >
              <div className="mb-2">{sectionHeading('title', '标题栏')}</div>
              <div className="border border-slate-200 rounded-md divide-y divide-slate-100 overflow-hidden">
                {titleFields.map((f) => {
                  const rowId = `title:${f.key}`;
                  const isSelected = selectedId === rowId;
                  return (
                    <div
                      key={f.key}
                      {...reviewProps(rowId)}
                      onClick={() => onSelectId(rowId)}
                      onMouseEnter={() => onHoverId(rowId)}
                      onMouseLeave={() => onHoverId(null)}
                      className={`flex items-center text-xs transition-colors cursor-pointer ${
                        isSelected ? 'bg-blue-50/80' : 'bg-white hover:bg-slate-50/70'
                      }`}
                    >
                      <span className="w-24 shrink-0 px-2.5 py-1.5 text-slate-500 bg-slate-50/70 border-r border-slate-100 select-none">
                        {f.label}
                      </span>
                      <input
                        type="text"
                        aria-label={f.label}
                        value={extraction.title_block[f.key] ?? ''}
                        onFocus={() => onSelectId(rowId)}
                        onChange={(e) => updateTitleField(f.key, e.target.value)}
                        className={`flex-1 min-w-0 px-2.5 py-1.5 text-slate-900 bg-transparent focus:bg-white focus:outline-none ${
                          f.mono ? 'font-mono tabular-nums' : ''
                        }`}
                        placeholder="-"
                      />
                      {isSelected && (
                        <span className="pr-2 shrink-0 text-blue-600">
                          <Crosshair className="w-3 h-3" />
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 1.2 视图区标注 */}
            <section
              ref={(el) => {
                sectionRefs.current.dimensions = el;
              }}
              className="px-3.5 py-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-[11px] font-semibold text-slate-500">视图区标注</h3>
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">
                    {extraction.semantic_dimensions.length}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <select
                    value={addDimCategory}
                    onChange={(e) => setAddDimCategory(e.target.value as DimensionCategory)}
                    aria-label="新增标注类型"
                    className="px-1.5 py-0.5 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-blue-600"
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => addDimension(addDimCategory)}
                    className="inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded transition-colors cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    <span>新增</span>
                  </button>
                </div>
              </div>

              {groupedDimensions.length > 0 && (
                <div className="mt-2.5 space-y-3">
                  {groupedDimensions.map((group, gIdx) => {
                    const isTextGroup =
                      group.category === '视图标识' || group.category === '引线注释';
                    return (
                      <div
                        key={group.category}
                        className={gIdx > 0 ? 'pt-2.5 border-t border-slate-100' : ''}
                      >
                        <div className="flex items-center justify-between mb-1.5">
                          <span className="text-[11px] font-medium text-slate-500">
                            {group.category}
                          </span>
                          <span className="text-[10px] font-mono tabular-nums text-slate-400">
                            {group.items.length}
                          </span>
                        </div>

                        <div className="border border-slate-200 rounded-md divide-y divide-slate-100 overflow-hidden">
                          {group.items.map((dim) => {
                            const isLow = dim.confidence < 0.75;
                            const isSelected = selectedId === dim.id;
                            return (
                              <div
                                key={dim.id}
                                ref={isSelected ? selectedDimension : undefined}
                                onClick={() => onSelectId(dim.id)}
                                onMouseEnter={() => onHoverId(dim.id)}
                                onMouseLeave={() => onHoverId(null)}
                                className={`group flex items-center text-xs transition-colors cursor-pointer ${
                                  isSelected
                                    ? 'bg-blue-50/80'
                                    : isLow
                                    ? 'bg-amber-50/60 hover:bg-amber-50'
                                    : 'bg-white hover:bg-slate-50/70'
                                }`}
                              >
                                <input
                                  value={dim.semantic_key}
                                  onFocus={() => onSelectId(dim.id)}
                                  onChange={(e) =>
                                    updateDimension(dim.id, { semantic_key: e.target.value })
                                  }
                                  aria-label="语义键名"
                                  className="flex-1 min-w-0 px-2.5 py-1.5 text-slate-700 bg-transparent border-r border-slate-100 focus:bg-white focus:outline-none truncate"
                                  placeholder="键名"
                                />
                                <input
                                  value={dim.value}
                                  onFocus={() => onSelectId(dim.id)}
                                  onChange={(e) => {
                                    const nextVal = e.target.value;
                                    updateDimension(dim.id, {
                                      value: nextVal,
                                      numeric_value: extractNumericFromValue(
                                        nextVal,
                                        dim.category
                                      ),
                                    });
                                  }}
                                  aria-label="标注值"
                                  className={`w-36 shrink-0 px-2 py-1.5 bg-transparent focus:bg-white focus:outline-none ${
                                    isTextGroup
                                      ? 'text-sky-900 font-medium'
                                      : 'font-mono font-semibold text-blue-800'
                                  }`}
                                  placeholder="值"
                                />
                                <div className="w-7 shrink-0 flex items-center justify-center">
                                  {isSelected ? (
                                    <Crosshair className="w-3 h-3 text-blue-600 group-hover:hidden" />
                                  ) : isLow ? (
                                    <AlertTriangle
                                      className="w-3 h-3 text-amber-600 group-hover:hidden"
                                      aria-label="低置信度"
                                    />
                                  ) : null}
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      deleteDimension(dim.id);
                                    }}
                                    className="hidden group-hover:inline-flex p-0.5 text-slate-400 hover:text-red-600 cursor-pointer"
                                    title="删除"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* ============================================================
            MODULE 2: 工程表格（明细栏 / BOM + 工程附表）
           ============================================================ */}
        {activeTab === 'tables' && (
          <div className="divide-y divide-slate-200">
            {/* 2.1 明细栏 / BOM */}
            <section
              ref={(el) => {
                sectionRefs.current.bom = el;
              }}
              className={sectionClass('bom')}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {sectionHeading('bom', '明细栏 / BOM')}
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">
                    {extraction.bom_items.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={addBomRow}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded transition-colors cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>新增</span>
                </button>
              </div>

              {extraction.bom_items.length > 0 && (
                <div className="mt-2 border border-slate-200 rounded-md overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                        <th className="py-1.5 px-1.5 text-left font-medium w-10">序号</th>
                        <th className="py-1.5 px-1.5 text-left font-medium min-w-[105px]">图号</th>
                        <th className="py-1.5 px-1.5 text-left font-medium min-w-14">版本</th>
                        <th className="py-1.5 px-1.5 text-left font-medium min-w-[95px]">名称</th>
                        <th className="py-1.5 px-1.5 text-left font-medium min-w-[70px]">材料</th>
                        <th className="py-1.5 px-1.5 text-right font-medium w-12">数量</th>
                        <th className="py-1.5 px-1.5 text-left font-medium w-16">单重</th>
                        <th className="py-1.5 px-1.5 text-left font-medium min-w-[70px]">备注</th>
                        <th className="w-6" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {extraction.bom_items.map((item) => {
                        const rowId = `bom:${item.id}`;
                        const isSelected = selectedId === rowId;
                        return (
                          <tr
                            key={item.id}
                            {...reviewProps(rowId)}
                            onClick={() => onSelectId(rowId)}
                            onMouseEnter={() => onHoverId(rowId)}
                            onMouseLeave={() => onHoverId(null)}
                            className={`transition-colors cursor-pointer ${
                              isSelected ? 'bg-sky-50/80' : 'hover:bg-slate-50/70'
                            }`}
                          >
                            <td className="p-1">
                              <input
                                value={item.seq}
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) => updateBomRow(item.id, 'seq', e.target.value)}
                                className="w-full px-1 py-0.5 font-mono tabular-nums bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1">
                              <input
                                value={item.part_number}
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) =>
                                  updateBomRow(item.id, 'part_number', e.target.value)
                                }
                                className="w-full px-1 py-0.5 font-mono text-slate-900 bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1">
                              <input
                                value={item.version ?? ''}
                                aria-label="子图版本"
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) => updateBomRow(item.id, 'version', e.target.value)}
                                className="w-full px-1 py-0.5 font-mono bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1">
                              <input
                                value={item.name}
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) => updateBomRow(item.id, 'name', e.target.value)}
                                className="w-full px-1 py-0.5 text-slate-900 bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1">
                              <input
                                value={item.material}
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) => updateBomRow(item.id, 'material', e.target.value)}
                                className="w-full px-1 py-0.5 text-slate-700 bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1">
                              <input
                                type="number"
                                min={0}
                                value={item.quantity}
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) =>
                                  updateBomRow(item.id, 'quantity', Number(e.target.value) || 0)
                                }
                                className="w-full px-1 py-0.5 text-right font-mono tabular-nums bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1">
                              <input
                                value={item.unit_weight}
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) =>
                                  updateBomRow(item.id, 'unit_weight', e.target.value)
                                }
                                className="w-full px-1 py-0.5 font-mono tabular-nums bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1">
                              <AutoTextArea
                                value={item.notes}
                                onFocus={() => onSelectId(rowId)}
                                onChange={(e) => updateBomRow(item.id, 'notes', e.target.value)}
                                className="w-full px-1 py-0.5 text-slate-600 bg-transparent focus:bg-white rounded focus:outline-none"
                              />
                            </td>
                            <td className="p-1 text-center">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  deleteBomRow(item.id);
                                }}
                                className="p-0.5 text-slate-300 hover:text-red-600 cursor-pointer"
                                title="删除"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* 2.2 工程附表 */}
            <section
              ref={(el) => {
                sectionRefs.current.tables = el;
              }}
              className={sectionClass('tables')}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {sectionHeading('tables', '工程附表')}
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">
                    {extraction.other_tables.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={addOtherTable}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] font-medium text-violet-700 bg-violet-50 hover:bg-violet-100 rounded transition-colors cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>新增</span>
                </button>
              </div>

              {extraction.other_tables.length > 0 && (
                <div className="mt-2 space-y-3">
                  {extraction.other_tables.map((tbl) => (
                    <div
                      key={tbl.id}
                      ref={target?.id === tbl.id ? reviewTable : undefined}
                      onClick={() => onSelectId(tbl.id)}
                      onMouseEnter={() => onHoverId(tbl.id)}
                      onMouseLeave={() => onHoverId(null)}
                      className={`border rounded-md overflow-hidden transition-colors cursor-pointer ${
                        selectedId === tbl.id
                          ? 'border-violet-600 ring-1 ring-violet-600/20'
                          : 'border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5 px-2 py-1.5 bg-slate-50 border-b border-slate-200">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <input
                            value={tbl.table_name}
                            onFocus={() => onSelectId(tbl.id)}
                            onChange={(e) =>
                              updateOtherTable(tbl.id, (t) => ({
                                ...t,
                                table_name: e.target.value,
                              }))
                            }
                            className="min-w-0 flex-1 text-xs font-semibold text-slate-900 bg-transparent focus:bg-white rounded px-1 py-0.5 focus:outline-none"
                          />
                          <select
                            value={tbl.table_type}
                            onChange={(e) =>
                              updateOtherTable(tbl.id, (t) => ({
                                ...t,
                                table_type: e.target.value,
                              }))
                            }
                            className="text-[11px] text-slate-600 bg-white border border-slate-200 rounded px-1.5 py-0.5 focus:outline-none shrink-0"
                          >
                            {TABLE_TYPES.map((tt) => (
                              <option key={tt} value={tt}>
                                {tt}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              updateOtherTable(tbl.id, (t) => ({
                                ...t,
                                headers: [...t.headers, `列${t.headers.length + 1}`],
                                rows: t.rows.map((r) => [...r, '']),
                              }));
                            }}
                            className="p-1 text-slate-500 hover:text-slate-900 rounded cursor-pointer"
                            title="加列"
                          >
                            <Columns3 className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              updateOtherTable(tbl.id, (t) => ({
                                ...t,
                                rows: [...t.rows, Array(Math.max(1, t.headers.length)).fill('')],
                              }));
                            }}
                            className="p-1 text-slate-500 hover:text-slate-900 rounded cursor-pointer"
                            title="加行"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              deleteOtherTable(tbl.id);
                            }}
                            className="p-1 text-slate-400 hover:text-red-600 rounded cursor-pointer"
                            title="删除"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>

                      <div className="overflow-x-auto">
                        <table className="w-full text-xs border-collapse">
                          <thead>
                            <tr className="bg-slate-50/70 border-b border-slate-200">
                              {tbl.headers.map((header, cIdx) => (
                                <th key={cIdx} className="p-1 text-left min-w-[78px]">
                                  <div className="flex items-center gap-0.5">
                                    <input
                                      value={header}
                                      onFocus={() => onSelectId(tbl.id)}
                                      onChange={(e) =>
                                        updateOtherTable(tbl.id, (t) => {
                                          const nextHeaders = [...t.headers];
                                          nextHeaders[cIdx] = e.target.value;
                                          return { ...t, headers: nextHeaders };
                                        })
                                      }
                                      className="w-full px-1 py-0.5 font-medium text-slate-700 bg-transparent focus:bg-white rounded focus:outline-none"
                                    />
                                    {tbl.headers.length > 1 && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          updateOtherTable(tbl.id, (t) => ({
                                            ...t,
                                            headers: t.headers.filter((_, i) => i !== cIdx),
                                            rows: t.rows.map((r) =>
                                              r.filter((_, i) => i !== cIdx)
                                            ),
                                          }));
                                        }}
                                        className="text-slate-300 hover:text-red-500 cursor-pointer"
                                        title="删列"
                                      >
                                        <X className="w-2.5 h-2.5" />
                                      </button>
                                    )}
                                  </div>
                                </th>
                              ))}
                              <th className="w-6" />
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {tbl.rows.map((row, rIdx) => (
                              <tr key={rIdx}
                                ref={target?.id === tbl.id && target.row === rIdx + 1 ? bindReviewRow : undefined}
                                className={selectedId === tbl.id && target?.id === tbl.id && target.row === rIdx + 1
                                  ? 'bg-amber-200 ring-1 ring-inset ring-amber-500' : 'hover:bg-slate-50/60'}>
                                {tbl.headers.map((_, cIdx) => (
                                  <td key={cIdx} className="p-1">
                                    <AutoTextArea
                                      value={row[cIdx] ?? ''}
                                      onFocus={() => onSelectId(tbl.id)}
                                      onChange={(e) =>
                                        updateOtherTable(tbl.id, (t) => {
                                          const nextRows = t.rows.map((r, i) => {
                                            if (i !== rIdx) return r;
                                            const copy = [...r];
                                            while (copy.length < t.headers.length) copy.push('');
                                            copy[cIdx] = e.target.value;
                                            return copy;
                                          });
                                          return { ...t, rows: nextRows };
                                        })
                                      }
                                      className="w-full px-1 py-0.5 text-slate-800 bg-transparent focus:bg-white rounded focus:outline-none"
                                    />
                                  </td>
                                ))}
                                <td className="p-1 text-center">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      updateOtherTable(tbl.id, (t) => ({
                                        ...t,
                                        rows: t.rows.filter((_, i) => i !== rIdx),
                                      }));
                                    }}
                                    className="p-0.5 text-slate-300 hover:text-red-600 cursor-pointer"
                                    title="删行"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {/* ============================================================
            MODULE 3: 文本说明（技术要求 + 独立说明 + 分类与摘要）
           ============================================================ */}
        {activeTab === 'texts' && (
          <div className="divide-y divide-slate-200">
            {/* 3.1 技术要求 */}
            <section
              ref={(el) => {
                sectionRefs.current.tech = el;
              }}
              className={sectionClass('tech')}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {sectionHeading('tech', '技术要求')}
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">
                    {extraction.technical_requirements.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={addTechReq}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded transition-colors cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>新增</span>
                </button>
              </div>

              {extraction.technical_requirements.length > 0 && (
                <div className="mt-2 border border-slate-200 rounded-md divide-y divide-slate-100 overflow-hidden">
                  {extraction.technical_requirements.map((req, idx) => {
                    const rowId = `tech:${idx}`;
                    const isSelected = selectedId === rowId;
                    return (
                      <div
                        key={idx}
                        {...reviewProps(rowId)}
                        onClick={() => onSelectId(rowId)}
                        onMouseEnter={() => onHoverId(rowId)}
                        onMouseLeave={() => onHoverId(null)}
                        className={`group flex items-start transition-colors cursor-pointer ${
                          isSelected ? 'bg-amber-50/80' : 'bg-white hover:bg-slate-50/70'
                        }`}
                      >
                        <span className="w-9 shrink-0 px-2 py-1.5 text-[11px] font-mono tabular-nums text-slate-400 bg-slate-50/70 border-r border-slate-100 text-center">
                          {idx + 1}
                        </span>
                        <AutoTextArea
                          aria-label={`技术要求 ${idx + 1}`}
                          value={req}
                          onFocus={() => onSelectId(rowId)}
                          onChange={(e) => updateTechReq(idx, e.target.value)}
                          className="flex-1 min-w-0 px-2.5 py-1.5 text-xs text-slate-800 bg-transparent focus:bg-white focus:outline-none leading-relaxed"
                        />
                        <div className="w-7 shrink-0 flex items-center justify-center py-1.5">
                          {isSelected && (
                            <Crosshair className="w-3 h-3 text-amber-700 group-hover:hidden" />
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              deleteTechReq(idx);
                            }}
                            className="hidden group-hover:inline-flex p-0.5 text-slate-400 hover:text-red-600 cursor-pointer"
                            title="删除"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 3.2 独立说明 */}
            <section
              ref={(el) => {
                sectionRefs.current.standalone = el;
              }}
              className={sectionClass('standalone')}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {sectionHeading('standalone', '独立说明')}
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">
                    {extraction.standalone_texts.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={addStandaloneText}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded transition-colors cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>新增</span>
                </button>
              </div>

              {extraction.standalone_texts.length > 0 && (
                <div className="mt-2 border border-slate-200 rounded-md divide-y divide-slate-100 overflow-hidden">
                  {extraction.standalone_texts.map((txt) => {
                    const isSelected = selectedId === txt.id;
                    return (
                      <div
                        key={txt.id}
                        {...reviewProps(txt.id)}
                        onClick={() => onSelectId(txt.id)}
                        onMouseEnter={() => onHoverId(txt.id)}
                        onMouseLeave={() => onHoverId(null)}
                        className={`group flex items-center text-xs transition-colors cursor-pointer ${
                          isSelected ? 'bg-blue-50/75' : 'bg-white hover:bg-slate-50/70'
                        }`}
                      >
                        <input
                          value={txt.type}
                          onFocus={() => onSelectId(txt.id)}
                          onChange={(e) => updateStandaloneText(txt.id, 'type', e.target.value)}
                          className="w-24 shrink-0 px-2.5 py-1.5 text-slate-500 bg-slate-50/70 border-r border-slate-100 focus:bg-white focus:outline-none"
                          placeholder="类型"
                        />
                        <AutoTextArea
                          aria-label="独立说明内容"
                          value={txt.text}
                          onFocus={() => onSelectId(txt.id)}
                          onChange={(e) => updateStandaloneText(txt.id, 'text', e.target.value)}
                          className="flex-1 min-w-0 px-2.5 py-1.5 text-slate-800 bg-transparent focus:bg-white focus:outline-none"
                          placeholder="内容"
                        />
                        <div className="w-7 shrink-0 flex items-center justify-center">
                          {isSelected && (
                            <Crosshair className="w-3 h-3 text-slate-600 group-hover:hidden" />
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              deleteStandaloneText(txt.id);
                            }}
                            className="hidden group-hover:inline-flex p-0.5 text-slate-400 hover:text-red-600 cursor-pointer"
                            title="删除"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 3.3 分类与摘要（AI 归纳属性，非原图定位元素） */}
            <section
              ref={(el) => {
                sectionRefs.current.flags = el;
              }}
              onClick={() => onSelectId(null)}
              className="px-3.5 py-3"
            >
              <h3 className="text-[11px] font-semibold text-slate-500 mb-2">分类与摘要</h3>
              <div className="border border-slate-200 rounded-md divide-y divide-slate-100 overflow-hidden">
                {(
                  [
                    { group: 'drawing_category' as const, label: '图纸分类' },
                    { group: 'material_tags' as const, label: '材料规格' },
                    { group: 'process_and_precision_flags' as const, label: '工艺精度' },
                  ] as const
                ).map(({ group, label }) => (
                  <div key={group} className="flex items-start text-xs bg-white">
                    <span className="w-24 shrink-0 px-2.5 py-2 text-slate-500 bg-slate-50/70 border-r border-slate-100 select-none">
                      {label}
                    </span>
                    <div className="flex-1 min-w-0 px-2 py-1.5 flex flex-wrap items-center gap-1">
                      {extraction.flags[group].map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 text-slate-800 text-[11px]"
                        >
                          <span>{tag}</span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeFlag(group, tag);
                            }}
                            className="text-slate-400 hover:text-red-600 cursor-pointer"
                            aria-label={`移除 ${tag}`}
                          >
                            <X className="w-2.5 h-2.5" />
                          </button>
                        </span>
                      ))}
                      <input
                        value={newTagInputs[group]}
                        onChange={(e) =>
                          setNewTagInputs((prev) => ({ ...prev, [group]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addFlag(group);
                          }
                        }}
                        placeholder="+ 添加"
                        className="w-20 min-w-[60px] flex-1 px-1.5 py-0.5 text-[11px] text-slate-700 bg-transparent focus:bg-slate-50 rounded focus:outline-none"
                      />
                    </div>
                  </div>
                ))}

                <div className="flex items-start text-xs bg-white">
                  <span className="w-24 shrink-0 px-2.5 py-2 text-slate-500 bg-slate-50/70 border-r border-slate-100 select-none">
                    摘要
                  </span>
                  <AutoTextArea
                    aria-label="摘要"
                    value={extraction.flags.summary}
                    onChange={(e) =>
                      onChange({
                        ...extraction,
                        flags: { ...extraction.flags, summary: e.target.value },
                      })
                    }
                    placeholder="-"
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-xs text-slate-800 bg-transparent focus:bg-blue-50/20 focus:outline-none leading-relaxed"
                  />
                </div>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
};

import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle, CheckCircle2, Download, FileScan, FileSpreadsheet, FolderOpen,
  ListChecks, MessageSquare, PanelLeftOpen, RefreshCw, Save, X,
} from 'lucide-react';
import type {
  DrawingExtractionResult, DrawingRecord, HighlightTarget, LayoutRegionType,
} from '../types/drawing';
import { hasResult } from '../lib/drawingLibrary';
import { findEnclosingRegion } from '../lib/alignDrawing';
import { isLogoField, isLogoRegion } from '../lib/titleFields';
import { validBox as isValidBox } from '../lib/pageGeometry';
import { useDrawingPage } from '../lib/useDrawingPage';
import { auditRowId, auditTableTarget } from '../lib/auditTarget';
import type { ParsingSession } from '../lib/useParsing';
import { TraceButton, PreparingDrawing } from './ParseProgress';
import { ParsingChat } from './ParsingChat';
import type { ChatSettings } from './AiChatPanel';
import type { Evidence } from '../types/search';
import { exportDrawingJson, exportSingleBomCsv } from '../lib/exportUtils';
import { DrawingCanvas } from './DrawingCanvas';
import { ParseTaskList, QueueProgress } from './ParseTaskList';
import { ExtractionEditor, TITLE_FIELDS, type InspectorSectionId } from './ExtractionEditor';

const auditLabels = { title: '标题栏', bom: '明细栏', tables: '附表', tech: '技术要求', standalone: '独立说明', audit: '核验异常' };

interface Props extends ChatSettings {
  evidence?: Evidence;
  drawings: DrawingRecord[];
  session: ParsingSession;
  onManage: () => void;
}

function regionTypeToSection(regionType?: LayoutRegionType): InspectorSectionId {
  switch (regionType) {
    case '标题栏':
    case '企业徽标':
      return 'title';
    case '工程附表':
      return 'tables';
    case '明细栏':
      return 'bom';
    case '技术要求区':
      return 'tech';
    case '独立说明区':
      return 'standalone';
    case '视图区':
    default:
      return 'dimensions';
  }
}

// Resolve any item id (dimension, text, table, layout, title:field, bom:id, tech:idx) into a dual-level HighlightTarget
function resolveHighlightById(
  id: string | null,
  record?: DrawingRecord
): HighlightTarget | null {
  if (!id || !record) return null;
  const ex = record.extraction;
  const regions = ex.layout_regions || [];

  // 1. Prefer the printed field value, falling back to the full title region.
  if (id.startsWith('title:')) {
    const fieldKey = id.slice('title:'.length) as keyof DrawingExtractionResult['title_block'];
    const fieldMeta = TITLE_FIELDS.find((f) => f.key === fieldKey);
    const logo = isLogoField(fieldKey) && regions.find(r => isLogoRegion(r) && isValidBox(r.box_2d));
    const titleRegion = logo || regions.find((r) => r.region_type === '标题栏' && isValidBox(r.box_2d));
    const fieldBox = ex.title_field_boxes?.[fieldKey];
    const box = isValidBox(fieldBox) ? fieldBox : titleRegion?.box_2d;
    if (!box) return null;
    return {
      kind: box === fieldBox ? 'text' : 'title_field',
      id,
      label: fieldMeta ? `标题栏 · ${fieldMeta.label}` : '标题栏',
      value: ex.title_block[fieldKey] || '-',
      box_2d: box,
      regionType: titleRegion?.region_type ?? '标题栏',
      parentRegion: titleRegion,
    };
  }

  // 2. BOM row -> locate 明细栏 region
  if (id.startsWith('bom:')) {
    const bomId = id.slice('bom:'.length);
    const item = ex.bom_items.find((b) => b.id === bomId);
    const bomRegion = regions.find((r) => r.region_type === '明细栏' && isValidBox(r.box_2d));
    if (!item || !bomRegion) return null;
    return {
      kind: 'bom_row',
      id,
      label: `明细栏 #${item.seq}`,
      value: [item.part_number, item.name].filter(Boolean).join(' '),
      box_2d: bomRegion.box_2d,
      regionType: '明细栏',
      parentRegion: bomRegion,
    };
  }

  // 3. Technical Requirement row -> locate 技术要求区 region
  if (id.startsWith('tech:')) {
    const idx = Number(id.slice('tech:'.length));
    const reqText = ex.technical_requirements[idx];
    const techRegion = regions.find((r) => r.region_type === '技术要求区' && isValidBox(r.box_2d));
    if (reqText === undefined || !techRegion) return null;
    const preview = reqText.length > 26 ? `${reqText.slice(0, 26)}…` : reqText;
    return {
      kind: 'tech_req',
      id,
      label: `技术要求 #${idx + 1}`,
      value: preview,
      box_2d: techRegion.box_2d,
      regionType: '技术要求区',
      parentRegion: techRegion,
    };
  }

  // 4. View-region semantic dimension -> show BOTH enclosing 视图区 + exact box_2d
  const dim = ex.semantic_dimensions.find((d) => d.id === id);
  if (dim) {
    const parentRegion = findEnclosingRegion(dim.box_2d, regions, ['视图区']);
    if (!isValidBox(dim.box_2d)) return null;
    return {
      kind: 'dimension',
      id: dim.id,
      label: dim.semantic_key || dim.category,
      value: dim.value,
      box_2d: dim.box_2d,
      confidence: dim.confidence,
      category: dim.category,
      parentRegion,
    };
  }

  // 5. Standalone text -> show BOTH enclosing 独立说明区/region + exact box_2d
  const txt = ex.standalone_texts.find((t) => t.id === id);
  if (txt) {
    const parentRegion = findEnclosingRegion(txt.box_2d, regions, ['独立说明区', '技术要求区']);
    if (!isValidBox(txt.box_2d)) return null;
    return {
      kind: 'text',
      id: txt.id,
      label: txt.type || '独立说明',
      value: txt.text,
      box_2d: txt.box_2d,
      parentRegion,
    };
  }

  // 6. Other engineering table -> show matching 工程附表 region + exact table box_2d
  const tbl = ex.other_tables.find((t) => t.id === id);
  if (tbl) {
    const sharedBom = /管口.*明细/.test(tbl.table_name)
      ? regions.filter(r => r.region_type === '明细栏' && isValidBox(r.box_2d)) : [];
    const parentRegion =
      (isValidBox(tbl.box_2d) && findEnclosingRegion(tbl.box_2d, regions, ['工程附表'])) ||
      regions.find(
        (r) =>
          r.region_type === '工程附表' &&
          r.label && (r.label.includes(tbl.table_name) || tbl.table_name.includes(r.label) ||
            (tbl.table_name === '设计数据表' && r.label === '技术特性表'))
      ) || (sharedBom.length === 1 ? sharedBom[0] : undefined);
    const targetBox = isValidBox(tbl.box_2d) ? tbl.box_2d : parentRegion?.box_2d;
    if (!targetBox) return null;
    return {
      kind: 'table',
      id: tbl.id,
      label: tbl.table_type,
      value: tbl.table_name,
      box_2d: targetBox,
      regionType: '工程附表',
      parentRegion,
    };
  }

  // 7. Macro layout region directly
  const reg = regions.find((r) => r.id === id);
  if (reg && isValidBox(reg.box_2d)) {
    return {
      kind: 'layout',
      id: reg.id,
      label: reg.region_type,
      value: reg.label,
      box_2d: reg.box_2d,
      regionType: reg.region_type,
      parentRegion: reg,
    };
  }

  return null;
}

export function DrawingParsingView({ drawings, session, onManage, settings, onOpenSettings, evidence }: Props) {
  const { record: activeRecord, liveLayout, running: isAnalyzing, progress, queued } = session;
  const workspaceRowRef = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState<'editor' | 'chat' | 'trace'>('editor');
  const page = useDrawingPage(activeRecord);
  const lastTrace = page.otherPage ? undefined : activeRecord?.parseTrace;
  const canEdit = !!activeRecord && hasResult(activeRecord) && !page.otherPage && !isAnalyzing && !queued;
  const audit = canEdit && activeRecord.resultStatus === 'parsed' ? activeRecord.extraction.audit : undefined;
  const showChat = !canEdit || !!progress || pane !== 'editor';
  const blocked = session.busy || session.saving || page.loading;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(true);
  const source = showSource && canEdit && activeRecord?.id===evidence?.drawing && activeRecord?.version===evidence?.version &&
    (activeRecord?.activePage||1)===evidence?.page ? evidence : undefined;
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [canvasHoverTarget, setCanvasHoverTarget] = useState<HighlightTarget | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{
    section: InspectorSectionId;
    table?: ReturnType<typeof auditTableTarget>;
    rowId?: string;
    nonce: number;
  } | null>(null);

  // Draggable 3-pane widths
  const [treeOpen, setTreeOpen] = useState(true);
  const [mobileTasks, setMobileTasks] = useState(false);
  const [treeWidth, setTreeWidth] = useState(248);
  const [inspectorWidth, setInspectorWidth] = useState(430);
  const [draggingHandle, setDraggingHandle] = useState<'tree' | 'inspector' | null>(null);

  useEffect(() => {
    if (!draggingHandle) return;

    const handleMouseMove = (e: MouseEvent) => {
      const container = workspaceRowRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();

      if (draggingHandle === 'tree') {
        const nextTree = Math.max(200, Math.min(360, e.clientX - rect.left));
        setTreeWidth(nextTree);
      } else if (draggingHandle === 'inspector') {
        const minCanvasWidth = 260;
        const leftUsed = treeOpen ? treeWidth + 10 : 0;
        const maxInspector = Math.max(300, rect.width - leftUsed - minCanvasWidth);
        const nextInspector = Math.max(280, Math.min(maxInspector, rect.right - e.clientX));
        setInspectorWidth(nextInspector);
      }
    };

    const handleMouseUp = () => {
      setDraggingHandle(null);
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [draggingHandle, treeOpen, treeWidth]);

  useEffect(() => {
    setSelectedId(source?.target || (source ? source.id : null));
    setHoveredId(null);
    setCanvasHoverTarget(null);
    setScrollRequest(null);
  }, [activeRecord?.id, isAnalyzing, page.displayed?.activePage]);

  useEffect(() => {
    setPane('editor');
  }, [activeRecord?.id]);

  // Stay in the same conversation when the live trace becomes the saved result.
  useEffect(() => {
    if (isAnalyzing || queued) setPane('chat');
  }, [activeRecord?.id, isAnalyzing, queued?.id]);

  function openResult() {
    session.closeProgress();
    setPane('editor');
  }

  const requestScrollTo = (section: InspectorSectionId) => {
    setScrollRequest({ section, nonce: Date.now() });
  };

  const handleSelectBoxFromCanvas = (
    kind: 'dimension' | 'text' | 'table' | 'layout',
    id: string,
    regionType?: LayoutRegionType
  ) => {
    if (canEdit && showChat) openResult();
    setSelectedId(id);
    if (kind === 'dimension') {
      requestScrollTo('dimensions');
    } else if (kind === 'text') {
      requestScrollTo(id.startsWith('title:') ? 'title' : 'standalone');
    } else if (kind === 'table') {
      requestScrollTo('tables');
    } else if (kind === 'layout') {
      requestScrollTo(regionTypeToSection(regionType));
    }
  };

  const handleDeleteLayoutRegion = (regionId: string) => {
    if (!activeRecord) return;
    session.edit({
      ...activeRecord,
      extraction: {
        ...activeRecord.extraction,
        layout_regions: activeRecord.extraction.layout_regions.filter((r) => r.id !== regionId),
      },
    });
    if (selectedId === regionId) setSelectedId(null);
  };

  // Enrich canvas hover target with enclosing parentRegion as well
  const resolvedCanvasHover: HighlightTarget | null = (() => {
    if (!canvasHoverTarget || !activeRecord) return null;
    if (canvasHoverTarget.parentRegion || canvasHoverTarget.kind === 'layout') {
      return canvasHoverTarget;
    }
    if (canvasHoverTarget.id.startsWith('title:')) return resolveHighlightById(canvasHoverTarget.id, activeRecord);
    const preferred: LayoutRegionType[] | undefined =
      canvasHoverTarget.kind === 'dimension'
        ? ['视图区']
        : canvasHoverTarget.kind === 'table'
          ? ['工程附表']
          : canvasHoverTarget.kind === 'text'
            ? ['独立说明区', '技术要求区']
            : undefined;
    const parentRegion = findEnclosingRegion(
      canvasHoverTarget.box_2d,
      activeRecord.extraction.layout_regions,
      preferred
    );
    return { ...canvasHoverTarget, parentRegion };
  })();

  // Priority: Inspector hover > Canvas hover > Selected item
  const resolvedHighlight: HighlightTarget | null =
    (hoveredId ? resolveHighlightById(hoveredId, activeRecord) : null) ||
    resolvedCanvasHover ||
    resolveHighlightById(selectedId, activeRecord) ||
    (source?.box && selectedId===source.id ?
      {kind:'text', id:source.id, label:source.label, value:source.raw, box_2d:source.box} : null);

  const start = async () => {
    if (page.displayed && await session.start(page.displayed)) setPane('chat');
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          {!treeOpen && (
            <button className="icon-action hidden lg:flex" onClick={() => setTreeOpen(true)} title="展开任务列表">
              <PanelLeftOpen className="size-4" />
            </button>
          )}
          <h1 className="shrink-0 text-base font-semibold">图纸解析</h1>
          {activeRecord && (
            <span className="hidden max-w-[25vw] truncate text-xs text-slate-500 lg:block" title={activeRecord.fileName}>
              /　{activeRecord.fileName}
            </span>
          )}
          {session.dirty && <span className="text-xs text-amber-700">未保存</span>}
        </div>
        <button className="action-secondary lg:hidden" aria-expanded={mobileTasks} onClick={() => setMobileTasks(!mobileTasks)}>
          <PanelLeftOpen className="size-4" />任务列表
        </button>
        {activeRecord && !isAnalyzing && !queued && (
          <div className="flex flex-wrap items-center gap-1.5">
            {!progress && (
              <button disabled={blocked} className={canEdit ? 'action-secondary' : 'action-primary'} onClick={start}>
                {canEdit ? <RefreshCw className="size-3.5" /> : <FileScan className="size-3.5" />}
                {page.otherPage ? '解析当前页' : canEdit ? '重新解析' : '开始解析'}
              </button>
            )}
            {canEdit && (
              <>
                <button className="action-secondary" onClick={() => exportDrawingJson(
                  activeRecord.extraction, activeRecord.extraction.title_block.part_number || activeRecord.fileName
                )}><Download className="size-3.5" />JSON</button>
                <button className="action-secondary" onClick={() => exportSingleBomCsv(
                  activeRecord.extraction.bom_items, activeRecord.extraction.title_block.part_number,
                  activeRecord.extraction.title_block.part_name
                )}><FileSpreadsheet className="size-3.5" />BOM</button>
                {!showChat && <button className="action-primary" disabled={blocked} onClick={() => void session.review()}>
                  <Save className="size-3.5" />保存校对
                </button>}
              </>
            )}
          </div>
        )}
      </header>
      <QueueProgress session={session} />
      {mobileTasks && (
        <div className="h-[42dvh] shrink-0 p-2 lg:hidden">
          <ParseTaskList drawings={drawings} session={session} onCollapse={() => setMobileTasks(false)} />
        </div>
      )}

      {(session.error || session.message || page.error) && (
        <div className="mx-3 mt-2 flex shrink-0 items-center gap-2 rounded-md border bg-white px-3 py-2 text-xs border-slate-200">
          {session.error || page.error ? (
            <span role="alert" className="flex items-center gap-2 text-red-700">
              <AlertCircle className="size-4" />{session.error || page.error}
            </span>
          ) : (
            <span role="status" className="flex items-center gap-2 text-emerald-700">
              <CheckCircle2 className="size-4" />{session.message}
            </span>
          )}
          {!page.error && <button className="ml-auto" aria-label="关闭提示" onClick={session.dismiss}><X className="size-4" /></button>}
        </div>
      )}
      {/* 3-Pane Draggable Workstation */}
      <div
        ref={workspaceRowRef}
        className="flex-1 min-h-0 p-3 flex flex-col lg:flex-row gap-3 lg:gap-0 overflow-y-auto lg:overflow-hidden"
      >
        {/* PANE 1: Parse task list */}
        {treeOpen && (
          <>
            <div
              style={{ width: `${treeWidth}px` }}
              className="hidden lg:flex flex-col shrink-0 h-full min-h-0"
            >
              <ParseTaskList
                drawings={drawings}
                session={session}
                onCollapse={() => setTreeOpen(false)}
              />
            </div>

            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整任务列表宽度"
              onMouseDown={(e) => {
                e.preventDefault();
                setDraggingHandle('tree');
              }}
              className="hidden lg:flex w-2.5 shrink-0 cursor-col-resize items-center justify-center group"
            >
              <div
                className={`w-0.5 h-12 rounded-full transition-colors ${
                  draggingHandle === 'tree'
                    ? 'bg-blue-600 h-full'
                    : 'bg-slate-200 group-hover:bg-blue-500 group-hover:h-24'
                }`}
              />
            </div>
          </>
        )}

        {!activeRecord ? (
          <div className="cad-viewport-grid flex flex-1 flex-col items-center justify-center gap-3 rounded-lg p-8 text-sm">
            <FileScan className="size-10 text-slate-400" />
            <p>从图纸库选择待解析的图纸</p>
            <button className="action-primary" onClick={onManage}><FolderOpen className="size-4" />前往图纸管理</button>
          </div>
        ) : (
          <>
            <div className="h-[70dvh] min-h-[380px] min-w-0 shrink-0 lg:h-full lg:min-h-0 lg:flex-1">
              {page.displayed?.imageDataUrl ? (
                <DrawingCanvas
                  {...page.canvas}
                  imageDataUrl={page.displayed.imageDataUrl}
                  fileName={activeRecord.fileName}
                  dxfTextCount={activeRecord.dxfTextCount}
                  parsing={blocked || !!progress}
                  layoutRegions={canEdit ? activeRecord.extraction.layout_regions : liveLayout}
                  otherTables={canEdit ? activeRecord.extraction.other_tables : []}
                  dimensions={canEdit ? activeRecord.extraction.semantic_dimensions : []}
                  standaloneTexts={canEdit ? [
                    ...activeRecord.extraction.standalone_texts,
                    ...TITLE_FIELDS.flatMap(({ key, label }) => {
                      const text = activeRecord.extraction.title_block[key];
                      const box_2d = activeRecord.extraction.title_field_boxes?.[key];
                      return text && isValidBox(box_2d) ? [{ id: 'title:' + key, type: label, text, box_2d }] : [];
                    }),
                  ] : []}
                  activeHighlight={canEdit ? resolvedHighlight : null}
                  selectedId={canEdit ? selectedId : null}
                  onSelectBox={handleSelectBoxFromCanvas}
                  onHoverBox={setCanvasHoverTarget}
                  onDeleteLayoutRegion={canEdit && !blocked ? handleDeleteLayoutRegion : undefined}
                />
              ) : progress ? (
                <PreparingDrawing trace={progress} />
              ) : (
                <div className="cad-viewport-grid flex h-full flex-col items-center justify-center gap-3 rounded-lg border border-slate-200 p-4 text-center">
                  <FileScan className="size-12 text-blue-600" strokeWidth={1.3} />
                  <strong className="max-w-full truncate text-sm">{activeRecord.fileName}</strong>
                  <p className="text-xs text-slate-500">{queued ? '已加入队列，轮到此图纸时将自动开始。' : '原文件已保存，开始解析后生成图纸预览。'}</p>
                </div>
              )}
            </div>

            {/* Draggable Splitter 2: View Canvas <-> Property Inspector */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整属性栏宽度"
              onMouseDown={(e) => {
                e.preventDefault();
                setDraggingHandle('inspector');
              }}
              className="hidden lg:flex w-2.5 shrink-0 cursor-col-resize items-center justify-center group"
            >
              <div
                className={`w-0.5 h-12 rounded-full transition-colors ${
                  draggingHandle === 'inspector'
                    ? 'bg-blue-600 h-full'
                    : 'bg-slate-200 group-hover:bg-blue-500 group-hover:h-24'
                }`}
              />
            </div>

            <div style={{ '--inspector-w': inspectorWidth + 'px' } as React.CSSProperties}
              className={'relative flex h-[70dvh] min-h-[380px] w-full shrink-0 flex-col lg:h-full lg:min-h-0 lg:w-[min(var(--inspector-w),45%)] ' +
                (showChat ? 'max-lg:order-first' : '')}>
              {canEdit && <div className="mb-2 flex shrink-0 gap-1 rounded-lg border border-slate-200 bg-white p-1 text-xs font-medium">
                <button className="flex flex-1 items-center justify-center gap-1.5 rounded-md py-2 text-slate-600 hover:bg-slate-50 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                  aria-pressed={!showChat} onClick={openResult}>
                  <ListChecks className="size-3.5" />校对结果
                </button>
                <button className="flex flex-1 items-center justify-center gap-1.5 rounded-md py-2 text-slate-600 hover:bg-slate-50 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                  aria-pressed={showChat} onClick={() => setPane('chat')}>
                  <MessageSquare className="size-3.5" />AI 问答
                </button>
              </div>}
              {audit?.status === 'needs_review' && (
                <div className="mb-2 max-h-36 shrink-0 overflow-auto rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                  <strong>待人工复核 · {audit.issues.length} 条提示</strong>
                  {audit.issues.map(({section, message}, i) => (
                    <button key={i} className="mt-1 block w-full break-words text-left leading-5 hover:underline"
                      onClick={() => {
                        openResult();
                        if (section === 'tables' && activeRecord) {
                          const table = auditTableTarget(activeRecord.extraction.other_tables, message);
                          setSelectedId(table?.id ?? null);
                          setScrollRequest({ section, table, nonce: Date.now() });
                        } else if (section !== 'audit' && activeRecord) {
                          const rowId = auditRowId(activeRecord.extraction, section, message);
                          setSelectedId(rowId ?? null);
                          setScrollRequest({ section, rowId, nonce: Date.now() });
                        }
                      }}>
                      <span className="font-medium text-amber-800">{auditLabels[section]} · </span>{message}
                    </button>
                  ))}
                </div>
              )}
              {audit?.status === 'passed' && !session.dirty &&
                <p className="mb-2 rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-800">自动通过 · 标题栏、表格和文字已核验</p>}
              <div hidden={!showChat} className="min-h-0 flex-1">
                <ParsingChat session={session} record={page.displayed ?? activeRecord} otherPage={page.otherPage}
                  settings={settings} onOpenSettings={onOpenSettings}
                  trace={page.otherPage || queued ? undefined : progress ?? lastTrace}
                  expanded={pane === 'trace'} onExpand={() => setPane('trace')} onClose={openResult} />
              </div>
              {canEdit && <div hidden={showChat} className="flex min-h-0 flex-1 flex-col">
                {source && <div className="mb-2 flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
                  <div className="min-w-0 flex-1"><strong>检索依据 · 第 {source.page} 页 · {source.label}</strong>
                    <div className="mt-1 max-h-24 overflow-auto break-words">{source.raw}</div></div>
                  <button aria-label="关闭检索依据" onClick={()=>{setShowSource(false);setSelectedId(null);}}><X className="size-4"/></button>
                </div>}
                {activeRecord.lastAttempt && (
                  <button onClick={session.showAttempt} className="mb-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-left text-xs text-amber-800">
                    上次解析{activeRecord.lastAttempt.status === 'error' ? '失败' : '已停止'}，已保留原结果。点击查看过程
                  </button>
                )}
                {lastTrace && <TraceButton trace={lastTrace} onOpen={() => setPane('trace')} />}
                <div className="min-h-0 flex-1" inert={blocked}>
                  <ExtractionEditor
                    key={activeRecord.id}
                    extraction={activeRecord.extraction}
                    reviewIssues={audit?.status === 'needs_review' ? audit.issues : undefined}
                    onChange={(extraction) => session.edit({ ...activeRecord, extraction })}
                    selectedId={selectedId}
                    onSelectId={setSelectedId}
                    onHoverId={setHoveredId}
                    scrollRequest={scrollRequest}
                  />
                </div>
              </div>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

import React, { useEffect, useRef, useState } from 'react';
import {
  Upload,
  FileText,
  Sparkles,
  Save,
  Download,
  FileSpreadsheet,
  RefreshCw,
  FolderOpen,
  AlertCircle,
  Loader2,
  CheckCircle2,
  Settings,
  Layers,
  PanelLeftOpen,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type {
  AppSettings,
  Box2D,
  DrawingExtractionResult,
  DrawingRecord,
  HighlightTarget,
  LayoutRegion,
  LayoutRegionType,
  SourceFileFormat,
} from '../types/drawing';
import { createEmptyExtraction } from '../types/drawing';
import {
  base64ToUint8Array,
  createThumbnailFromDataUrl,
  decodeImageFileToDataUrl,
  loadPdfFromBlob,
  loadPdfFromBytes,
  renderPdfPageToDataUrl,
  triggerPdfDownload,
  uint8ArrayToBase64,
} from '../lib/pdfPipeline';
import { convertDxfToPdf } from '../lib/dxfToPdf';
import { DEMO_SPECS, buildDemoDrawingRecord } from '../lib/demoDrawings';
import { exportDrawingJson, exportSingleBomCsv } from '../lib/exportUtils';
import { DrawingCanvas } from './DrawingCanvas';
import { DrawingTreePanel } from './DrawingTreePanel';
import {
  ExtractionEditor,
  TITLE_FIELDS,
  type InspectorSectionId,
} from './ExtractionEditor';

interface WorkspaceViewProps {
  drawings: DrawingRecord[];
  activeRecord: DrawingRecord | null;
  onActiveRecordChange: (record: DrawingRecord | null) => void;
  onSaveToKnowledgeBase: (record: DrawingRecord) => Promise<void>;
  settings: AppSettings;
  onOpenSettings: () => void;
}

function regionTypeToSection(regionType?: LayoutRegionType): InspectorSectionId {
  switch (regionType) {
    case '标题栏':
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

function isValidBox(box?: Box2D): box is Box2D {
  return Boolean(box && box[2] > box[0] && box[3] > box[1]);
}

// Find enclosing macro LayoutRegion for any exact box_2d (prefers matching region types)
function findEnclosingRegion(
  box: Box2D | undefined,
  regions: LayoutRegion[],
  preferredTypes?: LayoutRegionType[]
): LayoutRegion | undefined {
  if (!isValidBox(box) || regions.length === 0) return undefined;
  const cx = (box[1] + box[3]) / 2;
  const cy = (box[0] + box[2]) / 2;

  const candidates =
    preferredTypes && preferredTypes.length > 0
      ? regions.filter((r) => preferredTypes.includes(r.region_type) && isValidBox(r.box_2d))
      : regions.filter((r) => isValidBox(r.box_2d));

  const searchList = candidates.length > 0 ? candidates : regions.filter((r) => isValidBox(r.box_2d));

  // 1. Direct center containment (pick smallest enclosing region)
  let bestContain: LayoutRegion | undefined;
  let bestContainArea = Infinity;
  for (const r of searchList) {
    const [ry1, rx1, ry2, rx2] = r.box_2d;
    if (cx >= rx1 - 12 && cx <= rx2 + 12 && cy >= ry1 - 12 && cy <= ry2 + 12) {
      const area = (rx2 - rx1) * (ry2 - ry1);
      if (area < bestContainArea) {
        bestContainArea = area;
        bestContain = r;
      }
    }
  }
  if (bestContain) return bestContain;

  // 2. Fallback: maximum intersection area
  let bestOverlap: LayoutRegion | undefined;
  let maxOverlap = 0;
  for (const r of searchList) {
    const [ry1, rx1, ry2, rx2] = r.box_2d;
    const iw = Math.max(0, Math.min(box[3], rx2) - Math.max(box[1], rx1));
    const ih = Math.max(0, Math.min(box[2], ry2) - Math.max(box[0], ry1));
    const overlap = iw * ih;
    if (overlap > maxOverlap) {
      maxOverlap = overlap;
      bestOverlap = r;
    }
  }
  if (bestOverlap) return bestOverlap;

  // 3. Nearest preferred region by center distance
  if (preferredTypes && candidates.length > 0) {
    let nearest = candidates[0];
    let minDist = Infinity;
    for (const r of candidates) {
      const rcx = (r.box_2d[1] + r.box_2d[3]) / 2;
      const rcy = (r.box_2d[0] + r.box_2d[2]) / 2;
      const d = Math.hypot(cx - rcx, cy - rcy);
      if (d < minDist) {
        minDist = d;
        nearest = r;
      }
    }
    return nearest;
  }

  return undefined;
}

// Resolve any item id (dimension, text, table, layout, title:field, bom:id, tech:idx) into a dual-level HighlightTarget
function resolveHighlightById(
  id: string | null,
  record: DrawingRecord | null
): HighlightTarget | null {
  if (!id || !record) return null;
  const ex = record.extraction;
  const regions = ex.layout_regions || [];

  // 1. Title Block field -> locate 标题栏 region
  if (id.startsWith('title:')) {
    const fieldKey = id.slice('title:'.length) as keyof DrawingExtractionResult['title_block'];
    const fieldMeta = TITLE_FIELDS.find((f) => f.key === fieldKey);
    const titleRegion = regions.find((r) => r.region_type === '标题栏' && isValidBox(r.box_2d));
    if (!titleRegion) return null;
    return {
      kind: 'title_field',
      id,
      label: fieldMeta ? `标题栏 · ${fieldMeta.label}` : '标题栏',
      value: ex.title_block[fieldKey] || '-',
      box_2d: titleRegion.box_2d,
      regionType: '标题栏',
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
    if (!isValidBox(dim.box_2d) && !parentRegion) return null;
    return {
      kind: 'dimension',
      id: dim.id,
      label: dim.semantic_key || dim.category,
      value: dim.value,
      box_2d: isValidBox(dim.box_2d) ? dim.box_2d : parentRegion!.box_2d,
      confidence: dim.confidence,
      category: dim.category,
      parentRegion,
    };
  }

  // 5. Standalone text -> show BOTH enclosing 独立说明区/region + exact box_2d
  const txt = ex.standalone_texts.find((t) => t.id === id);
  if (txt) {
    const parentRegion = findEnclosingRegion(txt.box_2d, regions, ['独立说明区', '技术要求区']);
    if (!isValidBox(txt.box_2d) && !parentRegion) return null;
    return {
      kind: 'text',
      id: txt.id,
      label: txt.type || '独立说明',
      value: txt.text,
      box_2d: isValidBox(txt.box_2d) ? txt.box_2d : parentRegion!.box_2d,
      parentRegion,
    };
  }

  // 6. Other engineering table -> show matching 工程附表 region + exact table box_2d
  const tbl = ex.other_tables.find((t) => t.id === id);
  if (tbl) {
    const parentRegion =
      findEnclosingRegion(tbl.box_2d, regions, ['工程附表']) ||
      regions.find(
        (r) =>
          r.region_type === '工程附表' &&
          (r.label.includes(tbl.table_name) || tbl.table_name.includes(r.label))
      );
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

export const WorkspaceView: React.FC<WorkspaceViewProps> = ({
  drawings,
  activeRecord,
  onActiveRecordChange,
  onSaveToKnowledgeBase,
  settings,
  onOpenSettings,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const workspaceRowRef = useRef<HTMLDivElement>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const pdfBytesRef = useRef<Uint8Array | null>(null);

  const [isDragOver, setIsDragOver] = useState(false);
  const [pipelineMessage, setPipelineMessage] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [saveToast, setSaveToast] = useState<string | null>(null);

  const [currentPage, setCurrentPage] = useState(1);
  const [pageCount, setPageCount] = useState(1);
  const [dxfTextCount, setDxfTextCount] = useState<number>(0);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [canvasHoverTarget, setCanvasHoverTarget] = useState<HighlightTarget | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{
    section: InspectorSectionId;
    nonce: number;
  } | null>(null);

  // Draggable 3-pane widths
  const [treeOpen, setTreeOpen] = useState(true);
  const [treeWidth, setTreeWidth] = useState(220);
  const [inspectorWidth, setInspectorWidth] = useState(430);
  const [draggingHandle, setDraggingHandle] = useState<'tree' | 'inspector' | null>(null);

  const [dwgFallbackModal, setDwgFallbackModal] = useState<{
    fileName: string;
    reason: string;
  } | null>(null);

  useEffect(() => {
    if (!draggingHandle) return;

    const handleMouseMove = (e: MouseEvent) => {
      const container = workspaceRowRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();

      if (draggingHandle === 'tree') {
        const nextTree = Math.max(168, Math.min(360, e.clientX - rect.left));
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
    let cancelled = false;
    setCurrentPage(1);
    setPageCount(activeRecord?.pageCount || 1);
    setSelectedId(null);
    setHoveredId(null);
    setCanvasHoverTarget(null);
    setErrorMessage(null);

    if (activeRecord?.pdfBase64) {
      const bytes = base64ToUint8Array(activeRecord.pdfBase64);
      pdfBytesRef.current = bytes;
      loadPdfFromBytes(bytes)
        .then((handle) => {
          if (cancelled) return;
          pdfDocRef.current = handle.pdfDoc;
          setPageCount(handle.pageCount);
        })
        .catch(() => {
          pdfDocRef.current = null;
        });
    } else {
      pdfDocRef.current = null;
      pdfBytesRef.current = null;
    }

    return () => {
      cancelled = true;
    };
  }, [activeRecord?.id]);

  const showToast = (msg: string) => {
    setSaveToast(msg);
    setTimeout(() => setSaveToast(null), 2600);
  };

  const requestScrollTo = (section: InspectorSectionId) => {
    setScrollRequest({ section, nonce: Date.now() });
  };

  const runAiExtraction = async (record: DrawingRecord, pageNum = 1): Promise<void> => {
    setIsAnalyzing(true);
    setErrorMessage(null);

    try {
      const res = await fetch('/api/ai/analyze-drawing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: record.imageDataUrl,
          mimeType: 'image/png',
          dxfTextContext: record.dxfTextContext || '',
          fileName: record.fileName,
          pageNumber: pageNum,
          llmConfig: settings.llm,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `AI 解析失败 (HTTP ${res.status})`);
      }

      const updated: DrawingRecord = {
        ...record,
        updatedAt: new Date().toISOString(),
        extraction: data.extraction as DrawingExtractionResult,
      };
      onActiveRecordChange(updated);
      showToast('AI 解析完成');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsAnalyzing(false);
    }
  };

  const openPdfIntoWorkspace = async (
    pdfBlob: Blob,
    fileName: string,
    sourceFormat: SourceFileFormat,
    dxfTextContext?: string,
    autoAnalyze = true
  ) => {
    setPipelineMessage('正在渲染 PDF...');
    const handle = await loadPdfFromBlob(pdfBlob);
    pdfDocRef.current = handle.pdfDoc;
    pdfBytesRef.current = handle.pdfBytes;
    setPageCount(handle.pageCount);
    setCurrentPage(1);

    const rendered = await renderPdfPageToDataUrl(handle.pdfDoc, 1, 1800);
    const thumbnailDataUrl = await createThumbnailFromDataUrl(rendered.imageDataUrl, 480);
    const pdfBase64 = uint8ArrayToBase64(handle.pdfBytes);
    const now = new Date().toISOString();

    const draft: DrawingRecord = {
      id: `drw-${Date.now()}`,
      fileName,
      sourceFormat,
      createdAt: now,
      updatedAt: now,
      thumbnailDataUrl,
      imageDataUrl: rendered.imageDataUrl,
      pdfBase64,
      pageCount: handle.pageCount,
      dxfTextContext,
      extraction: createEmptyExtraction(),
    };

    onActiveRecordChange(draft);
    setPipelineMessage(null);

    if (autoAnalyze) {
      await runAiExtraction(draft, 1);
    }
  };

  const handleFileUpload = async (file: File) => {
    setErrorMessage(null);
    setDxfTextCount(0);
    const lower = file.name.toLowerCase();

    try {
      if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
        await openPdfIntoWorkspace(file, file.name, 'pdf');
        return;
      }

      if (lower.endsWith('.dxf')) {
        setPipelineMessage('正在转换 DXF 为 PDF...');
        const result = await convertDxfToPdf(file);
        setDxfTextCount(result.textEntityCount);
        await openPdfIntoWorkspace(result.pdfBlob, file.name, 'dxf', result.dxfTextContext);
        return;
      }

      if (lower.endsWith('.dwg')) {
        setPipelineMessage('正在转换 DWG 为 PDF...');
        const apiUrl = settings.dwgConvertApiUrl.trim();
        const endpoint = apiUrl || '/api/convert/dwg-to-pdf';

        try {
          const formData = new FormData();
          formData.append('file', file, file.name);
          const resp = await fetch(endpoint, {
            method: 'POST',
            body: formData,
          });

          if (!resp.ok) {
            const errJson = await resp.json().catch(() => null);
            const reason =
              errJson?.message ||
              errJson?.error ||
              (resp.status === 501
                ? '尚未配置外部 DWG 转 PDF 服务地址。'
                : `转换服务返回错误 (${resp.status})。`);
            setPipelineMessage(null);
            setDwgFallbackModal({ fileName: file.name, reason });
            return;
          }

          const contentType = resp.headers.get('content-type') || '';
          if (!contentType.includes('pdf') && !contentType.includes('octet-stream')) {
            setPipelineMessage(null);
            setDwgFallbackModal({
              fileName: file.name,
              reason: '转换接口未返回标准 PDF 流。',
            });
            return;
          }

          const pdfBlob = await resp.blob();
          await openPdfIntoWorkspace(pdfBlob, file.name, 'dwg');
        } catch {
          setPipelineMessage(null);
          setDwgFallbackModal({
            fileName: file.name,
            reason: apiUrl ? `无法连接到 ${apiUrl}` : '尚未配置外部 DWG 转 PDF 服务。',
          });
        }
        return;
      }

      if (
        lower.endsWith('.png') ||
        lower.endsWith('.jpg') ||
        lower.endsWith('.jpeg') ||
        lower.endsWith('.webp') ||
        lower.endsWith('.tif') ||
        lower.endsWith('.tiff') ||
        file.type.startsWith('image/')
      ) {
        setPipelineMessage('正在载入图像...');
        const imageDataUrl = await decodeImageFileToDataUrl(file);
        const thumbnailDataUrl = await createThumbnailFromDataUrl(imageDataUrl, 480);
        pdfDocRef.current = null;
        pdfBytesRef.current = null;
        setPageCount(1);
        setCurrentPage(1);

        const now = new Date().toISOString();
        const draft: DrawingRecord = {
          id: `drw-${Date.now()}`,
          fileName: file.name,
          sourceFormat: 'image',
          createdAt: now,
          updatedAt: now,
          thumbnailDataUrl,
          imageDataUrl,
          pageCount: 1,
          extraction: createEmptyExtraction(),
        };
        onActiveRecordChange(draft);
        setPipelineMessage(null);
        await runAiExtraction(draft, 1);
        return;
      }

      setErrorMessage('不支持的文件格式，请上传 DWG / DXF / PDF / 图片。');
    } catch (err) {
      setPipelineMessage(null);
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSimulateDwgResult = async () => {
    const fileName = dwgFallbackModal?.fileName || 'Simulated_Drawing.dwg';
    setDwgFallbackModal(null);
    setPipelineMessage('正在生成示例 PDF...');
    try {
      const demo = await buildDemoDrawingRecord(DEMO_SPECS[0]);
      const pdfBytes = base64ToUint8Array(demo.pdfBase64!);
      const pdfBlob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
      const handle = await loadPdfFromBlob(pdfBlob);
      pdfDocRef.current = handle.pdfDoc;
      pdfBytesRef.current = handle.pdfBytes;
      setPageCount(handle.pageCount);
      setCurrentPage(1);

      const rendered = await renderPdfPageToDataUrl(handle.pdfDoc, 1, 1800);
      const record: DrawingRecord = {
        ...demo,
        id: `dwg-sim-${Date.now()}`,
        fileName: `${fileName.replace(/\.dwg$/i, '')}.pdf`,
        sourceFormat: 'dwg',
        imageDataUrl: rendered.imageDataUrl,
      };
      onActiveRecordChange(record);
      showToast('已载入模拟转换结果');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setPipelineMessage(null);
    }
  };

  const handleLoadDemo = async (specId: string) => {
    const spec = DEMO_SPECS.find((s) => s.id === specId) || DEMO_SPECS[0];
    setPipelineMessage(`正在载入 ${spec.extraction.title_block.part_number}...`);
    setErrorMessage(null);
    try {
      const rec = await buildDemoDrawingRecord(spec);
      onActiveRecordChange(rec);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setPipelineMessage(null);
    }
  };

  const handlePageChange = async (nextPage: number) => {
    if (!activeRecord || !pdfDocRef.current) return;
    setCurrentPage(nextPage);
    try {
      const rendered = await renderPdfPageToDataUrl(pdfDocRef.current, nextPage, 1800);
      onActiveRecordChange({
        ...activeRecord,
        imageDataUrl: rendered.imageDataUrl,
      });
    } catch (err) {
      setErrorMessage(`切换第 ${nextPage} 页失败：${err instanceof Error ? err.message : ''}`);
    }
  };

  const handleSave = async () => {
    if (!activeRecord) return;
    const toSave: DrawingRecord = {
      ...activeRecord,
      updatedAt: new Date().toISOString(),
    };
    await onSaveToKnowledgeBase(toSave);
    onActiveRecordChange(toSave);
    showToast(`已保存 ${toSave.extraction.title_block.part_number || toSave.fileName}`);
  };

  const handleSelectBoxFromCanvas = (
    kind: 'dimension' | 'text' | 'table' | 'layout',
    id: string,
    regionType?: LayoutRegionType
  ) => {
    setSelectedId(id);
    if (kind === 'dimension') {
      requestScrollTo('dimensions');
    } else if (kind === 'text') {
      requestScrollTo('standalone');
    } else if (kind === 'table') {
      requestScrollTo('tables');
    } else if (kind === 'layout') {
      requestScrollTo(regionTypeToSection(regionType));
    }
  };

  const handleDeleteLayoutRegion = (regionId: string) => {
    if (!activeRecord) return;
    onActiveRecordChange({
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
    resolveHighlightById(selectedId, activeRecord);

  const onDropFile = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleFileUpload(file);
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      <input
        ref={fileInputRef}
        type="file"
        accept=".dwg,.dxf,.pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleFileUpload(f);
          e.target.value = '';
        }}
      />

      {/* Contextual Top Bar */}
      <header className="flex items-center justify-between gap-4 px-4 py-2.5 bg-white border-b border-slate-200 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {!treeOpen && (
            <button
              type="button"
              onClick={() => setTreeOpen(true)}
              className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded transition-colors cursor-pointer"
              title="展开图纸树"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          )}
          <h1 className="text-sm font-semibold text-slate-900 whitespace-nowrap shrink-0">
            图纸解析工作台
          </h1>
          {activeRecord && (
            <div className="hidden md:flex items-center gap-2 text-xs text-slate-500 truncate">
              <span aria-hidden="true">/</span>
              <span className="font-mono font-medium text-slate-800">
                {activeRecord.extraction.title_block.part_number || '未命名图号'}
              </span>
              {activeRecord.extraction.title_block.part_name && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{activeRecord.extraction.title_block.part_name}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="uppercase font-mono text-[11px]">{activeRecord.sourceFormat}</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {activeRecord ? (
            <>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>上传图纸</span>
              </button>

              <button
                type="button"
                onClick={() => void runAiExtraction(activeRecord, currentPage)}
                disabled={isAnalyzing}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isAnalyzing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                <span>{isAnalyzing ? '解析中...' : '重新解析'}</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  exportDrawingJson(
                    activeRecord.extraction,
                    activeRecord.extraction.title_block.part_number || activeRecord.fileName
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>JSON</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  exportSingleBomCsv(
                    activeRecord.extraction.bom_items,
                    activeRecord.extraction.title_block.part_number,
                    activeRecord.extraction.title_block.part_name
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>BOM</span>
              </button>

              <button
                type="button"
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>保存</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleLoadDemo(DEMO_SPECS[0].id)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>加载示例图纸</span>
            </button>
          )}
        </div>
      </header>

      {/* Inline Status Banner */}
      {(pipelineMessage || errorMessage || saveToast) && (
        <div className="px-4 pt-2.5 shrink-0 space-y-2">
          {pipelineMessage && (
            <div className="flex items-center gap-2 px-3.5 py-2 rounded-md bg-blue-50 border border-blue-200 text-xs font-medium text-blue-800">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
              <span>{pipelineMessage}</span>
            </div>
          )}
          {errorMessage && (
            <div className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-md bg-red-50 border border-red-200 text-xs text-red-800">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                <span>{errorMessage}</span>
              </div>
              <button
                type="button"
                onClick={() => setErrorMessage(null)}
                className="text-red-600 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                关闭
              </button>
            </div>
          )}
          {saveToast && (
            <div className="flex items-center gap-2 px-3.5 py-2 rounded-md bg-emerald-50 border border-emerald-200 text-xs font-medium text-emerald-800">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>{saveToast}</span>
            </div>
          )}
        </div>
      )}

      {/* 3-Pane Draggable Workstation */}
      <div
        ref={workspaceRowRef}
        className="flex-1 min-h-0 p-3 flex flex-col lg:flex-row gap-3 lg:gap-0 overflow-hidden"
      >
        {/* PANE 1: Left Clean CAD Drawing Tree */}
        {treeOpen && (
          <>
            <div
              style={{ width: `${treeWidth}px` }}
              className="hidden lg:flex flex-col shrink-0 h-full min-h-0"
            >
              <DrawingTreePanel
                drawings={drawings}
                activeRecord={activeRecord}
                onSelectDrawing={(rec) => onActiveRecordChange(rec)}
                onUploadClick={() => fileInputRef.current?.click()}
                onNewWorkspace={() => onActiveRecordChange(null)}
                onCollapse={() => setTreeOpen(false)}
              />
            </div>

            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整图纸树宽度"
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

        {/* PANE 2 & 3 */}
        {!activeRecord ? (
          <div className="flex-1 min-w-0 overflow-y-auto px-2">
            <div className="max-w-4xl mx-auto space-y-5 py-4">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragOver(true);
                }}
                onDragLeave={() => setIsDragOver(false)}
                onDrop={onDropFile}
                className={`border-2 border-dashed rounded-lg p-10 text-center transition-colors bg-white ${
                  isDragOver
                    ? 'border-blue-600 bg-blue-50/40'
                    : 'border-slate-300 hover:border-slate-400'
                }`}
              >
                <div className="w-11 h-11 rounded-lg bg-slate-100 text-blue-600 flex items-center justify-center mx-auto mb-3.5">
                  <Upload className="w-5 h-5" />
                </div>
                <h2 className="text-base font-semibold text-slate-900">拖拽或选择上传工程图纸</h2>
                <p className="text-xs font-mono text-slate-500 mt-1.5">
                  DWG · DXF · PDF · PNG · JPG · WEBP · TIFF
                </p>

                <div className="flex flex-wrap items-center justify-center gap-2.5 mt-5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 transition-colors cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>选择文件</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLoadDemo(DEMO_SPECS[0].id)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                    <span>加载示例图纸</span>
                  </button>
                </div>
              </div>

              <section className="bg-white border border-slate-200 rounded-lg p-4">
                <h3 className="text-xs font-semibold text-slate-900 mb-3">示例工程图纸</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {DEMO_SPECS.map((spec) => {
                    const tb = spec.extraction.title_block;
                    return (
                      <button
                        key={spec.id}
                        type="button"
                        onClick={() => void handleLoadDemo(spec.id)}
                        className="text-left p-3 rounded-md border border-slate-200 hover:border-blue-600 hover:bg-blue-50/30 transition-colors group cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="font-mono text-xs font-semibold text-blue-700">
                            {tb.part_number}
                          </span>
                          <span className="text-[11px] font-mono text-slate-400">
                            {tb.sheet_size} · {tb.scale}
                          </span>
                        </div>
                        <div className="text-sm font-medium text-slate-900 group-hover:text-blue-700 transition-colors truncate">
                          {tb.part_name}
                        </div>
                        <div className="mt-1 text-[11px] text-slate-500 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span>{tb.material}</span>
                          <span aria-hidden="true">·</span>
                          <span>{spec.extraction.semantic_dimensions.length} 标注</span>
                          {spec.extraction.other_tables.length > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-violet-700">
                                {spec.extraction.other_tables.length} 附表
                              </span>
                            </>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          </div>
        ) : (
          <>
            {/* PANE 2: Center Interactive Drawing View Canvas */}
            <div className="flex-1 min-w-0 min-h-[380px] h-full flex flex-col">
              <DrawingCanvas
                imageDataUrl={activeRecord.imageDataUrl}
                fileName={activeRecord.fileName}
                pageCount={pageCount}
                currentPage={currentPage}
                onPageChange={(p) => void handlePageChange(p)}
                hasPdfDownload={Boolean(pdfBytesRef.current || activeRecord.pdfBase64)}
                onDownloadPdf={() => {
                  const bytes =
                    pdfBytesRef.current ||
                    (activeRecord.pdfBase64 ? base64ToUint8Array(activeRecord.pdfBase64) : null);
                  if (bytes) {
                    triggerPdfDownload(
                      bytes,
                      activeRecord.fileName.replace(/\.[^/.]+$/, '') + '.pdf'
                    );
                  }
                }}
                dxfTextCount={dxfTextCount}
                layoutRegions={activeRecord.extraction.layout_regions}
                otherTables={activeRecord.extraction.other_tables}
                dimensions={activeRecord.extraction.semantic_dimensions}
                standaloneTexts={activeRecord.extraction.standalone_texts}
                activeHighlight={resolvedHighlight}
                selectedId={selectedId}
                onSelectBox={handleSelectBoxFromCanvas}
                onHoverBox={setCanvasHoverTarget}
                onDeleteLayoutRegion={handleDeleteLayoutRegion}
              />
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

            {/* PANE 3: Right 3-Category Single-Page Property Inspector */}
            <div
              style={{ '--inspector-w': `${inspectorWidth}px` } as React.CSSProperties}
              className="w-full lg:w-[var(--inspector-w)] shrink-0 min-h-[380px] h-full relative flex flex-col"
            >
              <ExtractionEditor
                extraction={activeRecord.extraction}
                onChange={(nextExtraction) =>
                  onActiveRecordChange({
                    ...activeRecord,
                    extraction: nextExtraction,
                  })
                }
                selectedId={selectedId}
                onSelectId={setSelectedId}
                onHoverId={setHoveredId}
                scrollRequest={scrollRequest}
              />

              {isAnalyzing && (
                <div className="absolute inset-0 bg-white/88 backdrop-blur-[2px] rounded-lg flex flex-col items-center justify-center p-6 text-center z-30 border border-blue-200">
                  <div className="w-10 h-10 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center mb-3">
                    <Loader2 className="w-5 h-5 animate-spin" />
                  </div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    {settings.llm.provider === 'openai_compatible'
                      ? `${settings.llm.modelName || '自定义模型'} 解析中...`
                      : 'AI 全要素解析中...'}
                  </h3>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* DWG Fallback Modal */}
      {dwgFallbackModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-5 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
                <Layers className="w-4.5 h-4.5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-900">DWG 转换服务未配置</h3>
                <p className="text-xs text-slate-500 mt-0.5 font-mono truncate">
                  {dwgFallbackModal.fileName}
                </p>
              </div>
            </div>

            <p className="text-xs text-slate-600 mt-3 leading-relaxed">
              {dwgFallbackModal.reason}
            </p>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2 mt-5">
              <button
                type="button"
                onClick={() => setDwgFallbackModal(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  setDwgFallbackModal(null);
                  onOpenSettings();
                }}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5" />
                <span>配置 API</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSimulateDwgResult()}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5" />
                <span>使用示例 PDF 模拟</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

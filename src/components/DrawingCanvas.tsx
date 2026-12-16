import React, { useEffect, useRef, useState } from 'react';
import { validBox as isValidBox } from '../lib/pageGeometry';
import {
  ZoomIn,
  ZoomOut,
  RotateCcw,
  LayoutGrid,
  Ruler,
  ChevronLeft,
  ChevronRight,
  Download,
  FileCode2,
  Trash2,
} from 'lucide-react';
import type {
  Box2D,
  HighlightTarget,
  LayoutRegion,
  LayoutRegionType,
  OtherTable,
  SemanticDimension,
  StandaloneText,
} from '../types/drawing';

interface DrawingCanvasProps {
  previewOnly?: boolean;
  imageDataUrl: string;
  fileName: string;
  pageCount: number;
  parsing?: boolean;
  currentPage: number;
  onPageChange: (page: number) => void;
  hasPdfDownload: boolean;
  onDownloadPdf: () => void;
  dxfTextCount?: number;
  layoutRegions: LayoutRegion[];
  otherTables: OtherTable[];
  dimensions: SemanticDimension[];
  standaloneTexts: StandaloneText[];
  activeHighlight: HighlightTarget | null;
  selectedId: string | null;
  onSelectBox: (
    kind: 'dimension' | 'text' | 'table' | 'layout',
    id: string,
    regionType?: LayoutRegionType
  ) => void;
  onHoverBox: (target: HighlightTarget | null) => void;
  onDeleteLayoutRegion?: (regionId: string) => void;
}

const LAYOUT_STYLES: Record<
  LayoutRegionType,
  { stroke: string; fill: string; strongFill: string; badgeBg: string; dot: string }
> = {
  视图区: {
    stroke: '#0d9488',
    fill: 'rgba(13, 148, 136, 0.06)',
    strongFill: 'rgba(13, 148, 136, 0.14)',
    badgeBg: 'bg-teal-700',
    dot: 'bg-teal-600',
  },
  工程附表: {
    stroke: '#7c3aed',
    fill: 'rgba(124, 58, 237, 0.07)',
    strongFill: 'rgba(124, 58, 237, 0.15)',
    badgeBg: 'bg-violet-700',
    dot: 'bg-violet-600',
  },
  明细栏: {
    stroke: '#0284c7',
    fill: 'rgba(2, 132, 199, 0.07)',
    strongFill: 'rgba(2, 132, 199, 0.15)',
    badgeBg: 'bg-sky-700',
    dot: 'bg-sky-600',
  },
  标题栏: {
    stroke: '#475569',
    fill: 'rgba(71, 85, 105, 0.08)',
    strongFill: 'rgba(71, 85, 105, 0.16)',
    badgeBg: 'bg-slate-700',
    dot: 'bg-slate-600',
  },
  企业徽标: {
    stroke: '#475569',
    fill: 'rgba(71, 85, 105, 0.05)',
    strongFill: 'rgba(71, 85, 105, 0.12)',
    badgeBg: 'bg-slate-700',
    dot: 'bg-slate-600',
  },
  技术要求区: {
    stroke: '#b45309',
    fill: 'rgba(180, 83, 9, 0.06)',
    strongFill: 'rgba(180, 83, 9, 0.15)',
    badgeBg: 'bg-amber-700',
    dot: 'bg-amber-600',
  },
  独立说明区: {
    stroke: '#64748b',
    fill: 'rgba(100, 116, 139, 0.06)',
    strongFill: 'rgba(100, 116, 139, 0.15)',
    badgeBg: 'bg-slate-600',
    dot: 'bg-slate-400',
  },
};

function boxesNearlyEqual(a?: Box2D, b?: Box2D): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a[0] - b[0]) < 8 &&
    Math.abs(a[1] - b[1]) < 8 &&
    Math.abs(a[2] - b[2]) < 8 &&
    Math.abs(a[3] - b[3]) < 8
  );
}

// Keep the label out of the drawing, particularly on narrow views where a
// single badge can completely cover the dimension printed at the top.
function labelPosition([top, left, bottom, right]: Box2D): React.CSSProperties {
  return {
    ...(left > 650 ? { right: (1000 - right) / 10 + '%' } : { left: left / 10 + '%' }),
    ...(top >= 40 ? { top: top / 10 + '%', transform: 'translateY(-100%)' }
      : { top: Math.min(bottom, 960) / 10 + '%' }),
    maxWidth: Math.min(48, Math.max(12, (right - left) / 10)) + '%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  };
}

function regionCaption({ box_2d, region_type, label }: LayoutRegion) {
  if (box_2d[3] - box_2d[1] < 180) return label.split(/[（(]/)[0].trim() || label;
  return region_type === label ? label : region_type + ' · ' + label;
}

export const DrawingCanvas: React.FC<DrawingCanvasProps> = ({
  previewOnly,
  imageDataUrl,
  fileName,
  pageCount,
  parsing,
  currentPage,
  onPageChange,
  hasPdfDownload,
  onDownloadPdf,
  dxfTextCount,
  layoutRegions,
  otherTables,
  dimensions,
  standaloneTexts,
  activeHighlight,
  selectedId,
  onSelectBox,
  onHoverBox,
  onDeleteLayoutRegion,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragOrigin, setDragOrigin] = useState({ x: 0, y: 0 });

  const [showLayoutLayer, setShowLayoutLayer] = useState(true);
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const [showAnnotationLayer, setShowAnnotationLayer] = useState(true);
  const previewing = !!parsing && layoutRegions.length > 0;
  useEffect(() => {
    setShowLayoutLayer(true);
    setShowAnnotationLayer(true);
  }, [imageDataUrl, parsing]);

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [imageDataUrl]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.14 : 0.88;
    setScale((prev) => Math.max(0.35, Math.min(6, Number((prev * factor).toFixed(3)))));
  };

  const handleMouseDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    setIsDragging(true);
    setDragOrigin({ x: e.clientX - offset.x, y: e.clientY - offset.y });
  };

  const handleMouseMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    setOffset({
      x: e.clientX - dragOrigin.x,
      y: e.clientY - dragOrigin.y,
    });
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  const handleReset = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const isLayoutOverlayVisible = showLayoutLayer || layoutMenuOpen;

  // Deduplicate macro layout boxes if otherTables already represented in layoutRegions
  const extraTableBoxes = otherTables.filter(
    (tbl) =>
      isValidBox(tbl.box_2d) &&
      !layoutRegions.some(
        (r) =>
          r.region_type === '工程附表' &&
          Math.abs(r.box_2d[0] - tbl.box_2d![0]) < 25 &&
          Math.abs(r.box_2d[1] - tbl.box_2d![1]) < 25
      )
  );

  // Determine whether activeHighlight represents a region-level highlight vs exact inner position
  const isRegionOnlyHighlight =
    activeHighlight &&
    (activeHighlight.kind === 'layout' ||
      activeHighlight.kind === 'title_field' ||
      activeHighlight.kind === 'bom_row' ||
      activeHighlight.kind === 'tech_req');

  const enclosingParent =
    activeHighlight?.parentRegion &&
    isValidBox(activeHighlight.parentRegion.box_2d) &&
    !boxesNearlyEqual(activeHighlight.parentRegion.box_2d, activeHighlight.box_2d)
      ? activeHighlight.parentRegion
      : null;

  const highlightColor = (() => {
    if (!activeHighlight) {
      return { stroke: '#dc2626', fill: 'rgba(220, 38, 38, 0.16)', badge: 'bg-red-600' };
    }
    if (isRegionOnlyHighlight) {
      const style = activeHighlight.regionType
        ? LAYOUT_STYLES[activeHighlight.regionType]
        : LAYOUT_STYLES['视图区'];
      return { stroke: style.stroke, fill: style.strongFill, badge: style.badgeBg };
    }
    if (activeHighlight.kind === 'table') {
      return { stroke: '#7c3aed', fill: 'rgba(124, 58, 237, 0.16)', badge: 'bg-violet-700' };
    }
    if (
      activeHighlight.kind === 'dimension' &&
      (activeHighlight.category === '视图标识' || activeHighlight.category === '引线注释')
    ) {
      return { stroke: '#0284c7', fill: 'rgba(2, 132, 199, 0.18)', badge: 'bg-sky-700' };
    }
    if (activeHighlight.kind === 'text') {
      return { stroke: '#475569', fill: 'rgba(71, 85, 105, 0.16)', badge: 'bg-slate-700' };
    }
    return { stroke: '#dc2626', fill: 'rgba(220, 38, 38, 0.18)', badge: 'bg-red-600' };
  })();

  return (
    <div className="flex flex-col h-full bg-white border border-slate-200 rounded-lg relative">
      {/* Canvas Control Bar */}
      <div className="relative z-30 flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 bg-slate-50/80 rounded-t-lg shrink-0">
        <div className="flex flex-auto items-center gap-2 min-w-0">
          <span
            className="text-xs font-medium text-slate-700 truncate max-w-[165px]"
            title={fileName}
          >
            {fileName}
          </span>
          {typeof dxfTextCount === 'number' && dxfTextCount > 0 && (
            <span className="inline-flex items-center gap-1 text-xs text-slate-500 whitespace-nowrap shrink-0">
              <span aria-hidden="true">·</span>
              <FileCode2 className="w-3.5 h-3.5 text-blue-600" />
              <span>{dxfTextCount}</span>
            </span>
          )}
          {hasPdfDownload && (
            <button
              type="button"
              onClick={onDownloadPdf}
              className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-medium bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              title="下载 PDF"
            >
              <Download className="w-3.5 h-3.5" />
              <span>PDF</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1 min-w-0">
          {pageCount > 1 && (
            <div className="flex items-center gap-1 mr-1 pr-2 border-r border-slate-200">
              <button
                type="button"
                onClick={() => onPageChange(Math.max(1, currentPage - 1))}
                disabled={parsing || currentPage <= 1}
                className="p-1.5 rounded text-slate-600 hover:bg-slate-200/70 disabled:opacity-40 transition-colors cursor-pointer"
                title="上一页"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono tabular-nums text-slate-700 px-1 whitespace-nowrap">
                {currentPage} / {pageCount}
              </span>
              <button
                type="button"
                onClick={() => onPageChange(Math.min(pageCount, currentPage + 1))}
                disabled={parsing || currentPage >= pageCount}
                className="p-1.5 rounded text-slate-600 hover:bg-slate-200/70 disabled:opacity-40 transition-colors cursor-pointer"
                title="下一页"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Zoom Controls */}
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.35, Number((s / 1.2).toFixed(2))))}
            className="p-1.5 rounded text-slate-600 hover:bg-slate-200/70 transition-colors cursor-pointer"
            title="缩小"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="text-xs font-mono tabular-nums text-slate-700 w-10 text-center select-none">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(6, Number((s * 1.2).toFixed(2))))}
            className="p-1.5 rounded text-slate-600 hover:bg-slate-200/70 transition-colors cursor-pointer"
            title="放大"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleReset}
            className="p-1.5 rounded text-slate-600 hover:bg-slate-200/70 transition-colors cursor-pointer"
            title="重置"
          >
            <RotateCcw className="w-4 h-4" />
          </button>

          {/* Dual Layer Controls: Hovering "版面解析" reveals region partition list & boxes */}
          {!previewOnly && <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md">
            <div
              className="relative"
              onMouseEnter={() => setLayoutMenuOpen(true)}
              onMouseLeave={() => {
                setLayoutMenuOpen(false);
                onHoverBox(null);
              }}
            >
              <button
                type="button"
                onClick={() => setShowLayoutLayer((v) => !v)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isLayoutOverlayVisible
                    ? 'bg-teal-700 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <LayoutGrid className="w-3.5 h-3.5" />
                <span>版面解析</span>
                <span className="font-mono text-[10px] opacity-80">{layoutRegions.length}</span>
              </button>

              {/* Hover Popover showing Layout Region Partitions */}
              {layoutMenuOpen && (
                <div className="absolute right-0 top-full pt-1.5 z-40 w-64">
                  <div className="bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 bg-slate-50 border-b border-slate-200">
                      <span className="text-xs font-semibold text-slate-900">版面区域</span>
                      <button
                        type="button"
                        onClick={() => setShowLayoutLayer((v) => !v)}
                        className="text-[11px] font-medium text-teal-700 hover:text-teal-900 cursor-pointer"
                      >
                        {showLayoutLayer ? '取消常驻' : '常驻显示'}
                      </button>
                    </div>

                    {layoutRegions.length === 0 ? (
                      <div className="px-3 py-4 text-center text-xs text-slate-400">暂无分区</div>
                    ) : (
                      <div className="max-h-64 overflow-y-auto py-1">
                        {layoutRegions.map((reg) => {
                          const style = LAYOUT_STYLES[reg.region_type] || LAYOUT_STYLES['视图区'];
                          const isSelected = selectedId === reg.id;
                          return (
                            <div
                              key={reg.id}
                              onClick={() => {
                                onSelectBox('layout', reg.id, reg.region_type);
                                setLayoutMenuOpen(false);
                              }}
                              onMouseEnter={() =>
                                onHoverBox({
                                  kind: 'layout',
                                  id: reg.id,
                                  label: reg.region_type,
                                  value: reg.label,
                                  box_2d: reg.box_2d,
                                  regionType: reg.region_type,
                                })
                              }
                              onMouseLeave={() => onHoverBox(null)}
                              className={`group flex items-center gap-2 px-3 py-1.5 text-xs transition-colors cursor-pointer ${
                                isSelected
                                  ? 'bg-teal-50 text-teal-900 font-medium'
                                  : 'text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <span className={`w-2 h-2 rounded-full shrink-0 ${style.dot}`} />
                              <span className="truncate flex-1" title={reg.label}>
                                {reg.label}
                              </span>
                              <span className="text-[10px] text-slate-400 shrink-0 group-hover:hidden">
                                {reg.region_type}
                              </span>
                              {onDeleteLayoutRegion && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onDeleteLayoutRegion(reg.id);
                                  }}
                                  className="hidden group-hover:inline-flex p-0.5 text-slate-400 hover:text-red-600 rounded cursor-pointer shrink-0"
                                  title="删除"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setShowAnnotationLayer((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showAnnotationLayer
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Ruler className="w-3.5 h-3.5" />
              <span>尺寸标注</span>
              <span className="font-mono text-[10px] opacity-80">{dimensions.length}</span>
            </button>
          </div>}

        </div>
      </div>

      {/* Interactive Pan/Zoom Viewport */}
      <div
        ref={containerRef}
        onWheel={handleWheel}
        onPointerDown={handleMouseDown}
        onPointerMove={handleMouseMove}
        onPointerUp={handleMouseUp}
        onPointerCancel={handleMouseUp}
        onPointerLeave={handleMouseUp}
        className={`relative flex-1 overflow-hidden rounded-b-lg cad-viewport-grid touch-none select-none ${
          isDragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        <div className="w-full h-full flex items-center justify-center p-4 [container-type:size]">
          <div
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
              transformOrigin: 'center center',
            }}
            className="relative inline-block shadow-md bg-white transition-transform duration-75 ease-out max-w-full max-h-full"
          >
            <img
              src={imageDataUrl}
              alt={fileName}
              draggable={false}
              referrerPolicy="no-referrer"
              className="block max-w-[100cqw] max-h-[100cqh] w-auto h-auto object-contain pointer-events-none select-none"
            />

            {/* Layer 1 & 2 SVG Overlays */}
            <svg
              viewBox="0 0 1000 1000"
              preserveAspectRatio="none"
              className="absolute inset-0 w-full h-full pointer-events-none"
            >
              {/* LAYER 1: Macro Layout Segmentation Regions (visible on hover or pinned) */}
              {isLayoutOverlayVisible &&
                layoutRegions.map((reg) => {
                  if (!isValidBox(reg.box_2d)) return null;
                  const [ymin, xmin, ymax, xmax] = reg.box_2d;
                  const style = LAYOUT_STYLES[reg.region_type] || LAYOUT_STYLES['视图区'];
                  const isActive = activeHighlight?.id === reg.id || selectedId === reg.id;
                  return (
                    <rect
                      key={reg.id}
                      x={xmin}
                      y={ymin}
                      width={xmax - xmin}
                      height={ymax - ymin}
                      rx={3}
                      className="pointer-events-auto cursor-pointer"
                      fill={isActive ? style.strongFill : style.fill}
                      stroke={style.stroke}
                      strokeWidth={isActive ? 3.2 : 1.8}
                      strokeDasharray={isActive ? undefined : '8 4'}
                      vectorEffect="non-scaling-stroke"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectBox('layout', reg.id, reg.region_type);
                      }}
                      onMouseEnter={() =>
                        onHoverBox({
                          kind: 'layout',
                          id: reg.id,
                          label: reg.region_type,
                          value: reg.label,
                          box_2d: reg.box_2d,
                          regionType: reg.region_type,
                        })
                      }
                      onMouseLeave={() => onHoverBox(null)}
                    />
                  );
                })}

              {/* Extra table macro boxes */}
              {isLayoutOverlayVisible &&
                extraTableBoxes.map((tbl) => {
                  if (!isValidBox(tbl.box_2d)) return null;
                  const [ymin, xmin, ymax, xmax] = tbl.box_2d;
                  const isActive = activeHighlight?.id === tbl.id || selectedId === tbl.id;
                  return (
                    <rect
                      key={tbl.id}
                      x={xmin}
                      y={ymin}
                      width={xmax - xmin}
                      height={ymax - ymin}
                      rx={3}
                      className="pointer-events-auto cursor-pointer"
                      fill="rgba(124, 58, 237, 0.08)"
                      stroke="#7c3aed"
                      strokeWidth={isActive ? 3.2 : 1.8}
                      strokeDasharray="8 4"
                      vectorEffect="non-scaling-stroke"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectBox('table', tbl.id);
                      }}
                      onMouseEnter={() =>
                        onHoverBox({
                          kind: 'table',
                          id: tbl.id,
                          label: tbl.table_type,
                          value: tbl.table_name,
                          box_2d: tbl.box_2d!,
                        })
                      }
                      onMouseLeave={() => onHoverBox(null)}
                    />
                  );
                })}

              {/* LAYER 2: Micro View-Region Semantic Annotations */}
              {showAnnotationLayer &&
                dimensions.map((dim) => {
                  if (!isValidBox(dim.box_2d)) return null;
                  const [ymin, xmin, ymax, xmax] = dim.box_2d;
                  const isActive = activeHighlight?.id === dim.id || selectedId === dim.id;
                  const isLowConf = dim.confidence < 0.75;
                  const isViewText = dim.category === '视图标识' || dim.category === '引线注释';
                  return (
                    <rect
                      key={dim.id}
                      x={xmin}
                      y={ymin}
                      width={xmax - xmin}
                      height={ymax - ymin}
                      rx={2}
                      className="pointer-events-auto cursor-pointer transition-opacity"
                      fill={
                        isActive
                          ? isViewText
                            ? 'rgba(2, 132, 199, 0.2)'
                            : 'rgba(220, 38, 38, 0.18)'
                          : isLowConf
                          ? 'rgba(217, 119, 6, 0.14)'
                          : isViewText
                          ? 'rgba(2, 132, 199, 0.09)'
                          : 'rgba(37, 99, 235, 0.09)'
                      }
                      stroke={
                        isActive
                          ? isViewText
                            ? '#0284c7'
                            : '#dc2626'
                          : isLowConf
                          ? '#d97706'
                          : isViewText
                          ? '#0284c7'
                          : '#2563eb'
                      }
                      strokeWidth={isActive ? 3.2 : 1.5}
                      strokeDasharray={isLowConf && !isActive ? '4 2.5' : undefined}
                      vectorEffect="non-scaling-stroke"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectBox('dimension', dim.id);
                      }}
                      onMouseEnter={() =>
                        onHoverBox({
                          kind: 'dimension',
                          id: dim.id,
                          label: dim.semantic_key,
                          value: dim.value,
                          box_2d: dim.box_2d,
                          confidence: dim.confidence,
                          category: dim.category,
                        })
                      }
                      onMouseLeave={() => onHoverBox(null)}
                    />
                  );
                })}

              {/* Standalone global texts */}
              {showAnnotationLayer &&
                standaloneTexts.map((txt) => {
                  if (!isValidBox(txt.box_2d)) return null;
                  const [ymin, xmin, ymax, xmax] = txt.box_2d;
                  // An old result can represent all four frame scales with a
                  // page-sized rectangle. It must not intercept dimension clicks.
                  if (ymax - ymin > 850 && xmax - xmin > 850) return null;
                  const isActive = activeHighlight?.id === txt.id || selectedId === txt.id;
                  return (
                    <rect
                      key={txt.id}
                      x={xmin}
                      y={ymin}
                      width={xmax - xmin}
                      height={ymax - ymin}
                      rx={2}
                      className="pointer-events-auto cursor-pointer"
                      fill={isActive ? 'rgba(71, 85, 105, 0.18)' : 'rgba(100, 116, 139, 0.06)'}
                      stroke={isActive ? '#334155' : '#64748b'}
                      strokeWidth={isActive ? 3 : 1.3}
                      strokeDasharray="3 3"
                      vectorEffect="non-scaling-stroke"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectBox('text', txt.id);
                      }}
                      onMouseEnter={() =>
                        onHoverBox({
                          kind: 'text',
                          id: txt.id,
                          label: txt.type,
                          value: txt.text,
                          box_2d: txt.box_2d,
                        })
                      }
                      onMouseLeave={() => onHoverBox(null)}
                    />
                  );
                })}

              {/* ACTIVE DUAL-LEVEL HIGHLIGHT:
                  1) Enclosing Macro Layout Region (所属区域) */}
              {enclosingParent && (
                <rect
                  x={enclosingParent.box_2d[1]}
                  y={enclosingParent.box_2d[0]}
                  width={enclosingParent.box_2d[3] - enclosingParent.box_2d[1]}
                  height={enclosingParent.box_2d[2] - enclosingParent.box_2d[0]}
                  rx={4}
                  fill={(LAYOUT_STYLES[enclosingParent.region_type] || LAYOUT_STYLES['视图区']).fill}
                  stroke={(LAYOUT_STYLES[enclosingParent.region_type] || LAYOUT_STYLES['视图区']).stroke}
                  strokeWidth={2.4}
                  strokeDasharray="8 4"
                  vectorEffect="non-scaling-stroke"
                />
              )}

              {/* 2) Exact Target Position Box (具体位置 or Region-Level Box) */}
              {activeHighlight && isValidBox(activeHighlight.box_2d) && (
                <rect
                  x={activeHighlight.box_2d[1]}
                  y={activeHighlight.box_2d[0]}
                  width={activeHighlight.box_2d[3] - activeHighlight.box_2d[1]}
                  height={activeHighlight.box_2d[2] - activeHighlight.box_2d[0]}
                  rx={isRegionOnlyHighlight ? 4 : 2}
                  fill={highlightColor.fill}
                  stroke={highlightColor.stroke}
                  strokeWidth={3.5}
                  strokeDasharray={isRegionOnlyHighlight ? '8 4' : undefined}
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>

            {/* Macro Layout Region Corner Labels when Layout Layer is ON */}
            {isLayoutOverlayVisible && !previewing &&
              layoutRegions.map((reg) => {
                if (!isValidBox(reg.box_2d)) return null;
                const style = LAYOUT_STYLES[reg.region_type] || LAYOUT_STYLES['视图区'];
                return (
                  <div
                    key={`lbl-${reg.id}`}
                    style={labelPosition(reg.box_2d)}
                    className={`absolute pointer-events-none px-1.5 py-0.5 rounded-br text-[10px] font-medium text-white/95 leading-none whitespace-nowrap ${style.badgeBg} opacity-85`}
                  >
                    {regionCaption(reg)}
                  </div>
                );
              })}

            {/* Enclosing Parent Region Badge (shown whenever a specific raw-drawing item is clicked/hovered) */}
            {enclosingParent && !isLayoutOverlayVisible && (
              <div
                style={labelPosition(enclosingParent.box_2d)}
                className={`absolute z-10 pointer-events-none px-1.5 py-0.5 rounded-br text-[10px] font-medium text-white leading-none whitespace-nowrap shadow-xs ${
                  (LAYOUT_STYLES[enclosingParent.region_type] || LAYOUT_STYLES['视图区']).badgeBg
                }`}
              >
                {regionCaption(enclosingParent)}
              </div>
            )}

            {/* Region Corner Badge for Region-only highlights (title_field / bom_row / tech_req) */}
            {isRegionOnlyHighlight &&
              activeHighlight?.parentRegion &&
              !isLayoutOverlayVisible &&
              isValidBox(activeHighlight.box_2d) && (
                <div
                  style={labelPosition(activeHighlight.box_2d)}
                  className={`absolute z-10 pointer-events-none px-1.5 py-0.5 rounded-br text-[10px] font-medium text-white leading-none whitespace-nowrap shadow-xs ${
                    (
                      LAYOUT_STYLES[activeHighlight.parentRegion.region_type] ||
                      LAYOUT_STYLES['视图区']
                    ).badgeBg
                  }`}
                >
                  {regionCaption(activeHighlight.parentRegion)}
                </div>
              )}

            {/* Active Exact Position Callout */}
            {activeHighlight && isValidBox(activeHighlight.box_2d) && (
              <div
                style={{
                  ...(activeHighlight.box_2d[1] > 500
                    ? { right: `${100 - activeHighlight.box_2d[3] / 10}%` }
                    : { left: `${activeHighlight.box_2d[1] / 10}%` }),
                  top: `${Math.max(2.8, activeHighlight.box_2d[0] / 10 - 0.8)}%`,
                  transform: 'translateY(-100%)',
                }}
                className={`absolute z-20 pointer-events-none px-2.5 py-1 rounded shadow-md text-xs max-w-[86%] flex items-center gap-1.5 text-white ${highlightColor.badge}`}
              >
                <span className="font-medium truncate">{activeHighlight.label}</span>
                {activeHighlight.value && (
                  <>
                    <span aria-hidden="true" className="opacity-65">
                      :
                    </span>
                    <span className="font-mono font-semibold truncate shrink-0 max-w-[60%]">{activeHighlight.value}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

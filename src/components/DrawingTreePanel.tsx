import React, { useMemo, useState } from 'react';
import {
  ChevronRight,
  ChevronDown,
  FileText,
  Folder,
  FolderOpen,
  Upload,
  Search,
  PanelLeftClose,
  Plus,
} from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';

interface DrawingTreePanelProps {
  drawings: DrawingRecord[];
  activeRecord: DrawingRecord | null;
  onSelectDrawing: (record: DrawingRecord) => void;
  onUploadClick: () => void;
  onNewWorkspace: () => void;
  onCollapse: () => void;
}

interface DrawingTreeNode {
  record: DrawingRecord;
  children: DrawingTreeNode[];
  isDraft?: boolean;
}

export const DrawingTreePanel: React.FC<DrawingTreePanelProps> = ({
  drawings,
  activeRecord,
  onSelectDrawing,
  onUploadClick,
  onNewWorkspace,
  onCollapse,
}) => {
  const [search, setSearch] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});

  // Build authentic CAD drawing hierarchy: assemblies expand to their linked child drawings
  const { draftNode, assemblyRoots, standaloneRoots } = useMemo(() => {
    const merged: DrawingRecord[] = [];
    let unsavedDraft: DrawingRecord | null = null;

    if (activeRecord && !drawings.some((d) => d.id === activeRecord.id)) {
      unsavedDraft = activeRecord;
    }

    for (const d of drawings) {
      merged.push(activeRecord && d.id === activeRecord.id ? activeRecord : d);
    }

    const q = search.trim().toLowerCase();
    const matchesQuery = (rec: DrawingRecord) => {
      if (!q) return true;
      const tb = rec.extraction.title_block;
      return `${tb.part_number} ${tb.part_name} ${rec.fileName}`.toLowerCase().includes(q);
    };

    const byPartNo = new Map<string, DrawingRecord>();
    for (const d of merged) {
      const pn = d.extraction.title_block.part_number.trim().toUpperCase();
      if (pn) byPartNo.set(pn, d);
    }

    const referencedChildPartNos = new Set<string>();
    for (const d of merged) {
      for (const item of d.extraction.bom_items) {
        const pn = item.part_number.trim().toUpperCase();
        if (pn && byPartNo.has(pn)) {
          referencedChildPartNos.add(pn);
        }
      }
    }

    const buildNode = (rec: DrawingRecord, ancestors: Set<string>): DrawingTreeNode => {
      const children: DrawingTreeNode[] = [];
      const seenChildIds = new Set<string>();

      for (const item of rec.extraction.bom_items) {
        const pn = item.part_number.trim().toUpperCase();
        if (!pn || ancestors.has(pn)) continue;
        const childRec = byPartNo.get(pn);
        if (childRec && childRec.id !== rec.id && !seenChildIds.has(childRec.id)) {
          seenChildIds.add(childRec.id);
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(pn);
          children.push(buildNode(childRec, nextAncestors));
        }
      }

      return { record: rec, children };
    };

    const filterTree = (node: DrawingTreeNode): DrawingTreeNode | null => {
      const filteredChildren = node.children
        .map(filterTree)
        .filter((c): c is DrawingTreeNode => c !== null);
      if (matchesQuery(node.record) || filteredChildren.length > 0) {
        return { ...node, children: filteredChildren };
      }
      return null;
    };

    const assemblies: DrawingTreeNode[] = [];
    const standalones: DrawingTreeNode[] = [];

    for (const d of merged) {
      const pn = d.extraction.title_block.part_number.trim().toUpperCase();
      const hasBom = d.extraction.bom_items.length > 0;
      // Skip leaf parts that already appear nested under a parent assembly
      if (pn && referencedChildPartNos.has(pn) && !hasBom) {
        continue;
      }

      const ancestors = new Set<string>();
      if (pn) ancestors.add(pn);
      const node = filterTree(buildNode(d, ancestors));
      if (!node) continue;

      if (hasBom || node.children.length > 0) {
        assemblies.push(node);
      } else {
        standalones.push(node);
      }
    }

    const filteredDraft =
      unsavedDraft && matchesQuery(unsavedDraft)
        ? ({ record: unsavedDraft, children: [], isDraft: true } as DrawingTreeNode)
        : null;

    return {
      draftNode: filteredDraft,
      assemblyRoots: assemblies,
      standaloneRoots: standalones,
    };
  }, [drawings, activeRecord, search]);

  const toggleNode = (id: string) => {
    setCollapsedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const renderDrawingNode = (node: DrawingTreeNode, depth = 0) => {
    const rec = node.record;
    const isActive = activeRecord?.id === rec.id;
    const hasChildren = node.children.length > 0;
    const isExpanded = !collapsedIds[rec.id];
    const partNo = rec.extraction.title_block.part_number;
    const partName = rec.extraction.title_block.part_name || rec.fileName;

    return (
      <div key={`${rec.id}-${depth}`}>
        <div
          style={{ paddingLeft: `${depth * 14 + 6}px` }}
          onClick={() => onSelectDrawing(rec)}
          className={`flex items-center gap-1.5 pr-2 py-1.5 rounded-md text-xs transition-colors cursor-pointer ${
            isActive
              ? 'bg-blue-50 text-blue-800 font-medium'
              : 'text-slate-700 hover:bg-slate-100/80'
          }`}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleNode(rec.id);
              }}
              className="p-0.5 text-slate-400 hover:text-slate-700 rounded shrink-0 cursor-pointer"
              aria-label="展开子图"
            >
              {isExpanded ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </button>
          ) : (
            <span className="w-4 shrink-0" />
          )}

          {hasChildren ? (
            isExpanded ? (
              <FolderOpen
                className={`w-3.5 h-3.5 shrink-0 ${
                  isActive ? 'text-blue-600' : 'text-amber-600/80'
                }`}
              />
            ) : (
              <Folder
                className={`w-3.5 h-3.5 shrink-0 ${
                  isActive ? 'text-blue-600' : 'text-amber-600/80'
                }`}
              />
            )
          ) : (
            <FileText
              className={`w-3.5 h-3.5 shrink-0 ${
                isActive ? 'text-blue-600' : 'text-slate-400'
              }`}
            />
          )}

          <div className="min-w-0 flex-1">
            <div className="truncate leading-tight" title={partName}>
              {partName}
            </div>
            {partNo && (
              <div
                className={`text-[10px] font-mono truncate leading-tight mt-0.5 ${
                  isActive ? 'text-blue-600/80' : 'text-slate-400'
                }`}
              >
                {partNo}
              </div>
            )}
          </div>

          {node.isDraft && (
            <span className="text-[10px] text-amber-700 bg-amber-50 px-1 py-0.5 rounded shrink-0">
              未保存
            </span>
          )}
        </div>

        {hasChildren && isExpanded && (
          <div className="space-y-0.5 mt-0.5">
            {node.children.map((child) => renderDrawingNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const totalCount =
    drawings.length + (activeRecord && !drawings.some((d) => d.id === activeRecord.id) ? 1 : 0);

  return (
    <aside className="flex flex-col h-full bg-white border border-slate-200 rounded-lg overflow-hidden select-none">
      {/* Header */}
      <div className="flex items-center justify-between gap-1 px-3 py-2 border-b border-slate-200 bg-slate-50/80 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs font-semibold text-slate-900 whitespace-nowrap">图纸树</span>
          <span className="text-[11px] font-mono tabular-nums text-slate-400">{totalCount}</span>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={onUploadClick}
            className="p-1 text-slate-500 hover:text-blue-700 hover:bg-blue-50 rounded transition-colors cursor-pointer"
            title="上传图纸"
          >
            <Upload className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onNewWorkspace}
            className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-200/60 rounded transition-colors cursor-pointer"
            title="新建"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onCollapse}
            className="p-1 text-slate-400 hover:text-slate-800 hover:bg-slate-200/60 rounded transition-colors cursor-pointer"
            title="收起"
          >
            <PanelLeftClose className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Filter Input */}
      <div className="p-2 border-b border-slate-100 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索图号 / 名称"
            className="w-full pl-7 pr-2 py-1 text-xs bg-slate-50 border border-slate-200 rounded focus:bg-white focus:outline-none focus:border-blue-600"
          />
        </div>
      </div>

      {/* Clean Drawing-Only Tree */}
      <div className="flex-1 overflow-y-auto p-1.5 space-y-2">
        {draftNode && (
          <div className="space-y-0.5">
            <div className="px-2 pt-1 text-[10px] font-semibold text-slate-400">当前草稿</div>
            {renderDrawingNode(draftNode, 0)}
          </div>
        )}

        {assemblyRoots.length > 0 && (
          <div className="space-y-0.5">
            <div className="px-2 pt-1 text-[10px] font-semibold text-slate-400">总图与装配体</div>
            {assemblyRoots.map((node) => renderDrawingNode(node, 0))}
          </div>
        )}

        {standaloneRoots.length > 0 && (
          <div className="space-y-0.5">
            <div className="px-2 pt-1 text-[10px] font-semibold text-slate-400">零件图</div>
            {standaloneRoots.map((node) => renderDrawingNode(node, 0))}
          </div>
        )}

        {!draftNode && assemblyRoots.length === 0 && standaloneRoots.length === 0 && (
          <div className="px-2 py-8 text-center text-xs text-slate-400">暂无图纸</div>
        )}
      </div>
    </aside>
  );
};

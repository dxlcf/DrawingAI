import React, { useMemo, useState } from 'react';
import {
  ChevronRight,
  ChevronDown,
  Search,
  FileSpreadsheet,
  FileJson,
  ExternalLink,
  FolderTree,
  List,
  Link2,
} from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import {
  exportAggregatedBomCsv,
  exportBomTreeJson,
  type FlatBomExportRow,
} from '../lib/exportUtils';

interface BomExplorerViewProps {
  drawings: DrawingRecord[];
  onOpenDrawing: (record: DrawingRecord) => void;
}

interface BomTreeNode {
  key: string;
  level: number;
  seq: string;
  partNumber: string;
  name: string;
  material: string;
  quantity: number;
  totalQuantity: number;
  unitWeight: string;
  notes: string;
  parentPartNumber: string;
  linkedRecord?: DrawingRecord;
  children: BomTreeNode[];
}

export const BomExplorerView: React.FC<BomExplorerViewProps> = ({
  drawings,
  onOpenDrawing,
}) => {
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<'tree' | 'flat'>('tree');
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(new Set());

  // Build lookup map by normalized part number -> DrawingRecord
  const { treeRoots, flatRows, stats } = useMemo(() => {
    const byPartNo = new Map<string, DrawingRecord>();
    for (const d of drawings) {
      const pn = d.extraction.title_block.part_number.trim();
      if (pn) {
        byPartNo.set(pn.toUpperCase(), d);
      }
    }

    // Track which part numbers appear as children in any BOM so root assemblies bubble to top
    const childPartNumbers = new Set<string>();
    for (const d of drawings) {
      for (const item of d.extraction.bom_items) {
        const pn = item.part_number.trim().toUpperCase();
        if (pn) childPartNumbers.add(pn);
      }
    }

    const buildChildren = (
      record: DrawingRecord,
      level: number,
      parentMultiplier: number,
      ancestors: Set<string>,
      pathPrefix: string
    ): BomTreeNode[] => {
      const parentPn = record.extraction.title_block.part_number.trim() || record.fileName;
      return record.extraction.bom_items.map((item, idx) => {
        const pn = item.part_number.trim();
        const pnKey = pn.toUpperCase();
        const linked = pnKey ? byPartNo.get(pnKey) : undefined;
        const totalQty = (Number(item.quantity) || 1) * parentMultiplier;
        const nodeKey = `${pathPrefix}/${idx}-${pn || item.name}`;

        let children: BomTreeNode[] = [];
        if (linked && !ancestors.has(pnKey) && level < 8) {
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(pnKey);
          children = buildChildren(linked, level + 1, totalQty, nextAncestors, nodeKey);
        }

        return {
          key: nodeKey,
          level,
          seq: item.seq || String(idx + 1),
          partNumber: pn || '未编号',
          name: item.name || linked?.extraction.title_block.part_name || '未命名',
          material: item.material || linked?.extraction.title_block.material || '-',
          quantity: Number(item.quantity) || 1,
          totalQuantity: totalQty,
          unitWeight: item.unit_weight || '-',
          notes: item.notes || '',
          parentPartNumber: parentPn,
          linkedRecord: linked,
          children,
        };
      });
    };

    // Root drawings: drawings with BOM items OR standalone drawings not referenced as child
    const sortedDrawings = [...drawings].sort((a, b) => {
      const aHasBom = a.extraction.bom_items.length > 0 ? 1 : 0;
      const bHasBom = b.extraction.bom_items.length > 0 ? 1 : 0;
      if (aHasBom !== bHasBom) return bHasBom - aHasBom;
      return a.extraction.title_block.part_number.localeCompare(
        b.extraction.title_block.part_number
      );
    });

    const roots: BomTreeNode[] = [];
    for (const d of sortedDrawings) {
      const pn = d.extraction.title_block.part_number.trim();
      const pnKey = pn.toUpperCase();
      // Skip drawings that are purely leaf children of an assembly in tree root list,
      // unless they also have their own BOM items
      if (pnKey && childPartNumbers.has(pnKey) && d.extraction.bom_items.length === 0) {
        continue;
      }

      const ancestors = new Set<string>();
      if (pnKey) ancestors.add(pnKey);
      const rootKey = `root-${d.id}`;

      roots.push({
        key: rootKey,
        level: 0,
        seq: '-',
        partNumber: pn || d.fileName,
        name: d.extraction.title_block.part_name || d.fileName,
        material: d.extraction.title_block.material || '-',
        quantity: 1,
        totalQuantity: 1,
        unitWeight: '-',
        notes:
          d.extraction.bom_items.length > 0
            ? `装配图 · 含 ${d.extraction.bom_items.length} 项直属子件`
            : '独立零件图',
        parentPartNumber: 'ROOT',
        linkedRecord: d,
        children: buildChildren(d, 1, 1, ancestors, rootKey),
      });
    }

    // Flatten for export and flat view
    const flat: FlatBomExportRow[] = [];
    const walk = (nodes: BomTreeNode[]) => {
      for (const n of nodes) {
        flat.push({
          level: n.level,
          parentPartNumber: n.parentPartNumber,
          seq: n.seq,
          partNumber: n.partNumber,
          name: n.name,
          material: n.material,
          quantity: n.quantity,
          totalQuantity: n.totalQuantity,
          unitWeight: n.unitWeight,
          notes: n.notes,
          linkedInKb: Boolean(n.linkedRecord),
        });
        walk(n.children);
      }
    };
    walk(roots);

    const assemblyCount = drawings.filter((d) => d.extraction.bom_items.length > 0).length;
    const totalBomEntries = drawings.reduce((acc, d) => acc + d.extraction.bom_items.length, 0);
    const linkedChildrenCount = flat.filter((r) => r.level > 0 && r.linkedInKb).length;

    return {
      treeRoots: roots,
      flatRows: flat,
      stats: {
        drawingCount: drawings.length,
        assemblyCount,
        totalBomEntries,
        linkedChildrenCount,
      },
    };
  }, [drawings]);

  const toggleCollapse = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Recursive search filter preserving matching branches
  const filteredRoots = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return treeRoots;

    const filterNode = (node: BomTreeNode): BomTreeNode | null => {
      const selfMatch =
        node.partNumber.toLowerCase().includes(q) ||
        node.name.toLowerCase().includes(q) ||
        node.material.toLowerCase().includes(q) ||
        node.notes.toLowerCase().includes(q);
      const matchedChildren = node.children
        .map(filterNode)
        .filter((c): c is BomTreeNode => c !== null);

      if (selfMatch || matchedChildren.length > 0) {
        return { ...node, children: matchedChildren };
      }
      return null;
    };

    return treeRoots.map(filterNode).filter((n): n is BomTreeNode => n !== null);
  }, [treeRoots, search]);

  const visibleTreeRows = useMemo(() => {
    const rows: BomTreeNode[] = [];
    const visit = (nodes: BomTreeNode[]) => {
      for (const n of nodes) {
        rows.push(n);
        if (n.children.length > 0 && !collapsedKeys.has(n.key)) {
          visit(n.children);
        }
      }
    };
    visit(filteredRoots);
    return rows;
  }, [filteredRoots, collapsedKeys]);

  const filteredFlatRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return flatRows;
    return flatRows.filter(
      (r) =>
        r.partNumber.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.material.toLowerCase().includes(q) ||
        r.parentPartNumber.toLowerCase().includes(q) ||
        r.notes.toLowerCase().includes(q)
    );
  }, [flatRows, search]);

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Header */}
      <header className="flex items-center justify-between gap-4 px-6 py-3 bg-white border-b border-slate-200 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-base font-semibold text-slate-900 whitespace-nowrap shrink-0">
            BOM 物料清单库
          </h1>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => exportBomTreeJson(treeRoots)}
            disabled={drawings.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileJson className="w-3.5 h-3.5" />
            <span>导出 JSON</span>
          </button>
          <button
            type="button"
            onClick={() => exportAggregatedBomCsv(flatRows)}
            disabled={drawings.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>导出多级 BOM (CSV)</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-6 space-y-5">
        {/* Clean Summary Metric Strip (Single-Elevation, Tabular Numerals) */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            { label: '已入库图纸总数', value: stats.drawingCount, unit: '份' },
            { label: '装配体总成图纸', value: stats.assemblyCount, unit: '份' },
            { label: 'BOM 明细子件条目', value: stats.totalBomEntries, unit: '项' },
            { label: '按图号自动关联子图', value: stats.linkedChildrenCount, unit: '项' },
          ].map((m) => (
            <div
              key={m.label}
              className="bg-white border border-slate-200 rounded-lg px-4 py-3.5"
            >
              <div className="text-xs text-slate-500">{m.label}</div>
              <div className="mt-1 flex items-baseline gap-1.5">
                <span className="text-2xl font-semibold font-mono tabular-nums text-slate-900">
                  {m.value}
                </span>
                <span className="text-xs text-slate-400">{m.unit}</span>
              </div>
            </div>
          ))}
        </div>

        {/* Filter & View Mode Toolbar */}
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-200 bg-slate-50/70">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="按图号、零件名称、材料或备注检索 BOM..."
                className="w-full pl-9 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <div className="flex items-center gap-2">
              {viewMode === 'tree' && (
                <div className="flex items-center gap-1 mr-1">
                  <button
                    type="button"
                    onClick={() => setCollapsedKeys(new Set())}
                    className="px-2.5 py-1.5 text-xs text-slate-600 hover:text-slate-900 hover:bg-slate-200/60 rounded transition-colors cursor-pointer"
                  >
                    全部展开
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedKeys(new Set(treeRoots.map((r) => r.key)))
                    }
                    className="px-2.5 py-1.5 text-xs text-slate-600 hover:text-slate-900 hover:bg-slate-200/60 rounded transition-colors cursor-pointer"
                  >
                    全部折叠
                  </button>
                </div>
              )}

              <div className="flex items-center p-0.5 bg-slate-200/70 rounded-md">
                <button
                  type="button"
                  onClick={() => setViewMode('tree')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
                    viewMode === 'tree'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <FolderTree className="w-3.5 h-3.5" />
                  <span>多层 BOM 树</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('flat')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
                    viewMode === 'flat'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <List className="w-3.5 h-3.5" />
                  <span>扁平明细表</span>
                </button>
              </div>
            </div>
          </div>

          {drawings.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-500">
              知识库中暂无图纸数据，请先在“图纸解析工作台”上传或加载示例图纸并保存入库。
            </div>
          ) : viewMode === 'tree' ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2.5 px-4 text-left font-medium w-20">层级</th>
                    <th className="py-2.5 px-3 text-left font-medium min-w-[230px]">
                      图号 / 代号
                    </th>
                    <th className="py-2.5 px-3 text-left font-medium min-w-[160px]">名称</th>
                    <th className="py-2.5 px-3 text-left font-medium min-w-[100px]">材料</th>
                    <th className="py-2.5 px-3 text-right font-medium w-20">单套数</th>
                    <th className="py-2.5 px-3 text-right font-medium w-20">累计量</th>
                    <th className="py-2.5 px-3 text-left font-medium w-24">单重</th>
                    <th className="py-2.5 px-3 text-left font-medium min-w-[140px]">备注</th>
                    <th className="py-2.5 px-4 text-right font-medium w-28">图纸关联</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleTreeRows.map((node) => {
                    const hasChildren = node.children.length > 0;
                    const isCollapsed = collapsedKeys.has(node.key);
                    return (
                      <tr
                        key={node.key}
                        className={`hover:bg-blue-50/35 transition-colors ${
                          node.level === 0 ? 'bg-slate-50/50 font-medium' : ''
                        }`}
                      >
                        <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500">
                          L{node.level}
                          {node.seq !== '-' ? ` · #${node.seq}` : ''}
                        </td>
                        <td className="py-2.5 px-3">
                          <div
                            style={{ paddingLeft: `${node.level * 22}px` }}
                            className="flex items-center gap-1.5"
                          >
                            {hasChildren ? (
                              <button
                                type="button"
                                onClick={() => toggleCollapse(node.key)}
                                className="p-0.5 rounded hover:bg-slate-200 text-slate-600 cursor-pointer"
                              >
                                {isCollapsed ? (
                                  <ChevronRight className="w-3.5 h-3.5" />
                                ) : (
                                  <ChevronDown className="w-3.5 h-3.5" />
                                )}
                              </button>
                            ) : (
                              <span className="w-4 inline-block text-center text-slate-300">
                                └
                              </span>
                            )}
                            <span className="font-mono font-semibold text-slate-900">
                              {node.partNumber}
                            </span>
                            {node.level > 0 && node.linkedRecord && (
                              <span
                                title="已自动关联到知识库中的子件零件图"
                                className="inline-flex items-center gap-0.5 text-[11px] text-blue-700"
                              >
                                <Link2 className="w-3 h-3" />
                                <span>已关联图纸</span>
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-slate-800">{node.name}</td>
                        <td className="py-2.5 px-3 text-slate-600">{node.material}</td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                          {node.quantity}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {node.totalQuantity}
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-600">
                          {node.unitWeight}
                        </td>
                        <td className="py-2.5 px-3 text-slate-500">{node.notes}</td>
                        <td className="py-2.5 px-4 text-right">
                          {node.linkedRecord ? (
                            <button
                              type="button"
                              onClick={() => onOpenDrawing(node.linkedRecord!)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-800 cursor-pointer whitespace-nowrap"
                            >
                              <span>打开图纸</span>
                              <ExternalLink className="w-3 h-3" />
                            </button>
                          ) : (
                            <span className="text-slate-400">外购/未入库</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2.5 px-4 text-left font-medium">层级</th>
                    <th className="py-2.5 px-3 text-left font-medium">父级图号</th>
                    <th className="py-2.5 px-3 text-left font-medium">图号/代号</th>
                    <th className="py-2.5 px-3 text-left font-medium">名称</th>
                    <th className="py-2.5 px-3 text-left font-medium">材料</th>
                    <th className="py-2.5 px-3 text-right font-medium">单套数量</th>
                    <th className="py-2.5 px-3 text-right font-medium">累计数量</th>
                    <th className="py-2.5 px-3 text-left font-medium">单重</th>
                    <th className="py-2.5 px-4 text-left font-medium">备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredFlatRows.map((row, idx) => (
                    <tr key={`${row.partNumber}-${idx}`} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500">
                        L{row.level}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-600">
                        {row.parentPartNumber}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-semibold text-slate-900">
                        {row.partNumber}
                      </td>
                      <td className="py-2.5 px-3 text-slate-800">{row.name}</td>
                      <td className="py-2.5 px-3 text-slate-600">{row.material}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        {row.quantity}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold">
                        {row.totalQuantity}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-600">
                        {row.unitWeight}
                      </td>
                      <td className="py-2.5 px-4 text-slate-500">{row.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

import { ChevronDown, ChevronRight, ExternalLink, FolderTree, Box, Pin, Sparkles } from 'lucide-react';
import type { BomRow } from '../lib/bom';
import { needsReview } from '../lib/bom';
import { relationLabels, type BomLink, type BomSheet } from '../types/bom';

interface Actions {
  sheets: Map<string,BomSheet>;
  inspect: (edge: BomLink) => void;
  preview: (id: string) => void;
}

function StateButton({ edge, inspect }: { edge: BomLink; inspect: Actions['inspect'] }) {
  const tone = edge.child ? 'bg-emerald-50 text-emerald-800 hover:bg-emerald-100' :
    ['cycle','conflict','stale'].includes(edge.status) ? 'bg-red-50 text-red-700 hover:bg-red-100' :
    needsReview(edge) ? 'bg-amber-50 text-amber-800 hover:bg-amber-100' : 'bg-slate-100 text-slate-600 hover:bg-slate-200';
  return (
    <button className={'inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap ' + tone}
      title={edge.reason + ' 点击校对'} onClick={() => inspect(edge)}>
      {edge.locked && <Pin className="size-3" />}
      {edge.candidates.some(c => c.ai) && <Sparkles className="size-3" />}
      {relationLabels[edge.status]}<ChevronRight className="size-3" />
    </button>
  );
}

interface TableProps extends Actions {
  rows: BomRow[];
  mode: 'tree' | 'flat' | 'summary';
  collapsed: Set<string>;
  toggle: (path: string) => void;
}

export function BomTable({ rows, mode, sheets, collapsed, toggle, inspect, preview }: TableProps) {
  const tree = mode === 'tree', summary = mode === 'summary';
  return (
    <table className="bom-table bom-tree-table sm:min-w-[810px]">
      <thead><tr>
        {!summary && <th>{tree ? '序号' : '层级'}</th>}
        {!tree && !summary && <th>父级图号</th>}
        <th className="w-[28%]">{tree ? '装配结构 / 名称' : '物料名称'}</th>
        <th>图号 / 版本</th>
        <th>材料</th>
        {!summary && <th className="text-right">单套</th>}
        <th className="text-right">累计</th>
        <th>单重</th>
        <th>规格及备注</th>
        <th className="text-right">{summary ? '来源' : '关联与校对'}</th>
      </tr></thead>
      <tbody>
        {rows.map(row => {
          const sheet = row.sheetId && sheets.get(row.sheetId);
          const assembly = sheet && !!sheet.items.length;
          const root = !row.level;
          const folded = collapsed.has(row.path);
          const Icon = assembly ? FolderTree : Box;
          return (
            <tr key={row.path} className={root ? 'bg-slate-50/75 font-medium' : ''}>
              {!summary && <td className="font-mono text-slate-500">{tree ? row.seq || '—' : 'L' + row.level}</td>}
              {!tree && !summary && <td>{row.parentPartNumber || '—'}</td>}
              <td className="bom-title">
                <div className="flex items-center gap-1.5 sm:whitespace-nowrap" style={{ paddingLeft: tree ? 'min(' + Math.min(row.level, 12) * 16 + 'px, 14vw)' : 0 }}>
                  {tree && (assembly
                    ? <button className="rounded p-0.5 text-slate-600 hover:bg-blue-100"
                        aria-label={(folded ? '展开 ' : '收起 ') + row.name} aria-expanded={!folded} onClick={() => toggle(row.path)}>
                        {folded ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}
                      </button>
                    : <span className="mr-1.5 ml-2 h-2 w-1.5 -translate-y-1 border-b border-l border-slate-300" />)}
                  <Icon className={'size-4 shrink-0 ' + (assembly ? 'text-blue-600' : 'text-slate-400')} />
                  <div className="min-w-0">
                  {sheet ? (
                    <button className="inline-flex max-w-full items-center gap-1 text-left font-medium break-all text-blue-800 hover:underline"
                      title={'预览 ' + sheet.file} onClick={() => preview(sheet.id)}>
                      {row.name || sheet.file}<ExternalLink className="size-3 text-blue-500" />
                    </button>
                  ) : !summary && row.link ? (
                    <button className="font-medium hover:text-blue-700" onClick={() => inspect(row.link!)}>{row.name || '未命名物料'}</button>
                  ) : row.name || '未命名物料'}
                  <div className="mt-0.5 text-[11px] font-normal break-all whitespace-normal text-slate-500 sm:hidden">
                    {[mode === 'flat' && row.parentPartNumber && '上级 ' + row.parentPartNumber, row.partNumber,
                      row.version && '版 ' + row.version, row.material, row.unitWeight, row.notes].filter(Boolean).join(' · ')}
                  </div>
                  </div>
                </div>
              </td>
              <td className="font-mono text-slate-700">{row.partNumber || '—'}
                {row.version && <span className="ml-1.5 rounded border border-slate-200 bg-white px-1 text-[10px]">{row.version}</span>}
              </td>
              <td>{row.material || '—'}</td>
              {!summary && <td className="text-right font-mono text-slate-500">{row.quantity}</td>}
              <td className="text-right font-mono font-semibold">{row.totalQuantity}</td>
              <td>{row.unitWeight || '—'}</td>
              <td className="max-w-32 truncate text-slate-500 @min-[960px]:max-w-48" title={row.notes}>{row.notes || '—'}</td>
              <td className="bom-actions text-right">
                <div className="mb-1 font-mono text-[11px] text-slate-600 sm:hidden">
                  {!summary && !root && '单套 ' + row.quantity + ' · '}累计 {row.totalQuantity}
                </div>
                {row.link && !summary
                  ? <StateButton edge={row.link} inspect={inspect} />
                  : <span className="text-[11px] text-slate-600">{summary && sheet ? '已关联图纸' : row.status}</span>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function ReviewTable({ links, sheets, inspect, preview }: Actions & { links: BomLink[] }) {
  return (
    <table className="bom-table bom-pending-table sm:min-w-[700px]">
      <thead><tr><th>父图 / 序号</th><th>物料 / 代号</th><th>待核对原因</th><th>推荐子图</th><th className="text-right">校对</th></tr></thead>
      <tbody>
        {links.map(edge => {
          const parent = sheets.get(edge.parent)!;
          const item = parent.items[edge.index];
          const best = edge.candidates.find(c => c.ai) ?? edge.candidates[0];
          const doc = best && sheets.get(best.id);
          return (
            <tr key={edge.key}>
              <td>
                <button className="text-blue-700 hover:underline" onClick={() => preview(parent.id)}>{parent.name || parent.file}</button>
                <span className="ml-2 font-mono text-slate-500">#{item.seq}</span>
              </td>
              <td><strong className="font-medium">{item.name || '未命名'}</strong>
                <div className="mt-1 font-mono text-slate-500">{item.part_number || '—'} {item.version}</div>
              </td>
              <td className="max-w-72 !whitespace-normal text-slate-600">{edge.reason}</td>
              <td>{doc ? <button className="text-left hover:underline" onClick={() => inspect(edge)}>
                {doc.name || doc.file} {doc.version}
                <span className="mt-1 block text-[11px] text-teal-700">
                  {best.ai ? 'AI 置信度 ' + Math.round(best.ai.confidence * 100) + '%' : edge.candidates.length + ' 张候选'}
                </span>
              </button> : '—'}</td>
              <td className="text-right"><StateButton edge={edge} inspect={inspect} /></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

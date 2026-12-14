import { relationLabels, type BomGraph, type BomLink, type BomSheet } from '../types/bom.ts';
import type { FlatBomExportRow } from './exportUtils.ts';

export function normalized(value = '') {
  const code = value.normalize('NFKC').toUpperCase().replace(/\s+/g, '').replace(/[‐‑‒–—−]/g, '-');
  return /^(?:[-/]+|无|未编号|N\/A)$/.test(code) ? '' : code;
}

export function sheetName(sheet: BomSheet) {
  return [sheet.number, sheet.name || sheet.file, sheet.version && '版 ' + sheet.version].filter(Boolean).join(' · ');
}

export function needsReview(link: BomLink) {
  return ['review', 'missing', 'conflict', 'stale', 'cycle'].includes(link.status);
}

export function bomIssues(graph: BomGraph) {
  const issues: { label: string; details: string; parent: string; link?: BomLink }[] = [];
  const groups = new Map<string, BomSheet[]>();
  for (const sheet of graph.sheets) {
    const key = normalized(sheet.number);
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push(sheet);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const multi = new Set(list.map(s => normalized(s.version))).size > 1;
    issues.push({
      label: multi ? '同图号多版本' : '重复图号', parent: list[0].id,
      details: list[0].number + ' · ' + list.map(s => s.file + (s.version ? '（' + s.version + '）' : '')).join('、'),
    });
  }
  for (const link of graph.links) {
    if (needsReview(link) && link.status !== 'review')
      issues.push({ label: relationLabels[link.status], details: link.reason, parent: link.parent, link });
  }
  return issues;
}

export interface BomRow extends FlatBomExportRow {
  path: string;
  version: string;
  sheetId?: string;
  link?: BomLink;
  status: string;
}

export function exportTree(rows: BomRow[]) {
  type Node = Omit<BomRow, 'link'> & { children: Node[] };
  const roots: Node[] = [];
  const levels: Node[][] = [roots];
  for (const { link: _, ...row } of rows) {
    const node = { ...row, children: [] };
    levels[row.level].push(node);
    levels[row.level + 1] = node.children;
  }
  return roots;
}

export function visibleRows(rows: BomRow[], query: string, collapsed: Set<string>, tree: boolean) {
  const q = normalized(query);
  if (q) {
    const match = new Set<string>();
    const path: string[] = [];
    for (const row of rows) {
      path[row.level] = row.path;
      if (![row.name,row.material,row.partNumber,row.notes,row.version,row.status].some(s => normalized(s).includes(q))) continue;
      match.add(row.path);
      if (tree) for (let i = 0; i < row.level; i++) match.add(path[i]);
    }
    return rows.filter(r => match.has(r.path));
  }
  if (!tree || !collapsed.size) return rows;
  let hiddenBelow = Infinity;
  return rows.filter(r => {
    if (r.level > hiddenBelow) return false;
    hiddenBelow = collapsed.has(r.path) ? r.level : Infinity;
    return true;
  });
}

// Only accepted edges contribute to the tree. Shared parts are counted once per path.
export function expandBom(graph: BomGraph, rootId?: string) {
  const byId = new Map(graph.sheets.map(d => [d.id, d]));
  const children = new Set<string>();
  const byParent = new Map<string, BomLink[]>();
  for (const edge of graph.links) {
    if (edge.child) children.add(edge.child);
    const list = byParent.get(edge.parent) ?? [];
    list.push(edge);
    byParent.set(edge.parent, list);
  }
  const roots = graph.sheets.filter(s => rootId ? s.id === rootId : !children.has(s.id))
    .sort((a,b) => Number(!!b.items.length) - Number(!!a.items.length) || sheetName(a).localeCompare(sheetName(b)));
  const rows: BomRow[] = [];
  const totals = new Map<string, BomRow>();
  const stack: BomRow[] = roots.map(s => ({
    path: s.id, level: 0, seq: '', parentPartNumber: '', partNumber: s.number,
    version: s.version, name: s.name || s.file, material: s.material, quantity: 1, totalQuantity: 1,
    unitWeight: '', notes: s.file, linkedInKb: true, sheetId: s.id,
    status: s.items.length ? '装配图' : s.category || '独立图纸',
  })).reverse();
  // A DAG can have exponentially many paths. Never present partial totals as complete.
  const maxRows = 30000;
  while (stack.length) {
    if (rows.length >= maxRows) return { rows: [], summary: [], overflow: true };
    const row = stack.pop()!;
    rows.push(row);
    const links = row.sheetId ? byParent.get(row.sheetId) : undefined;
    if (!links?.length) {
      if (!row.level || row.link?.status === 'cycle') continue;
      const sheet = row.sheetId ? byId.get(row.sheetId) : undefined;
      const identity = sheet?.id || (normalized(row.partNumber) || normalized(row.name) ? '' : row.link!.key);
      const key = JSON.stringify([identity, ...[sheet?.number || row.partNumber, row.version, sheet?.name || row.name,
        row.material, row.notes, row.unitWeight, sheet ? '' : row.status].map(normalized)]);
      const old = totals.get(key);
      if (old) old.totalQuantity += row.totalQuantity;
      else totals.set(key, { ...row, name: sheet?.name || row.name, partNumber: sheet?.number || row.partNumber });
      continue;
    }
    const parent = byId.get(row.sheetId!)!;
    for (let i = links.length - 1; i >= 0; i--) {
      const link = links[i];
      const item = parent.items[link.index];
      const child = link.child ? byId.get(link.child) : undefined;
      stack.push({
        path: row.path + '/' + link.key, level: row.level + 1,
        seq: item.seq, parentPartNumber: parent.number || parent.file, partNumber: item.part_number || child?.number || '',
        version: child?.version || item.version || '', name: item.name || child?.name || '',
        material: item.material || child?.material || '', notes: item.notes, unitWeight: item.unit_weight,
        quantity: item.quantity, totalQuantity: row.totalQuantity * item.quantity,
        linkedInKb: !!child, sheetId: child?.id, status: relationLabels[link.status], link,
      });
    }
  }
  return { rows, summary: [...totals.values()], overflow: false };
}

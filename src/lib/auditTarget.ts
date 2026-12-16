import type { OtherTable } from '../types/drawing.ts';

export function auditTableTarget(tables: OtherTable[], message: string) {
  const compact = (s: string) => s.normalize('NFKC').replace(/\s/g, '').replace(/技术特性表/g, '设计数据表');
  const text = compact(message);
  const matches = tables.filter(t => {
    const name = compact(t.table_name);
    return name && text.includes(name);
  });
  const table = matches.length === 1 ? matches[0] : tables.length === 1 ? tables[0] : undefined;
  if (!table) return;
  const match = text.match(/第?(\d+)行|行(\d+)/);
  const row = Number(match?.[1] ?? match?.[2]);
  return { id: table.id, row: row > 0 && row <= table.rows.length ? row : undefined };
}

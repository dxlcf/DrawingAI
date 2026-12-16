import type { DrawingExtractionResult as Data, LayoutRegion } from '../src/types/drawing.ts';
import { portSchedule, type CadPage } from './dwg.ts';
import { designRows, numberedBlock, noteKind } from './cadEvidence.ts';
import { cellKey, measurementKey } from './auditNumbers.ts';

const exact = (s: string) => s.normalize('NFKC').replace(/\s+/g, '');
const equal = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => exact(v) === exact(b[i]));

// Only reclassify a region if an actual usage block occupies the box and
// no other text in that box could be an omitted clause.
export function usageRegion(region: LayoutRegion, cad: CadPage, data: Data) {
  const [top, left, bottom, right] = region.box_2d;
  let found = false;
  for (const { text, x, y, box_2d: box } of cad.texts) {
    const cx = box ? (box[1] + box[3]) / 2 : x,
      cy = box ? (box[0] + box[2]) / 2 : y;
    if (cx < left || cx > right || cy < top || cy > bottom) continue;
    if (!box || noteKind(text) !== '用途' || !data.standalone_texts.some((t) => t.text === text)) return false;
    const area = (box[2] - box[0]) * (box[3] - box[1]);
    const overlap =
      Math.max(0, Math.min(bottom, box[2]) - Math.max(top, box[0])) *
      Math.max(0, Math.min(right, box[3]) - Math.max(left, box[1]));
    if (!area || overlap < 0.7 * area || overlap < 0.6 * (bottom - top) * (right - left)) return false;
    found = true;
  }
  return found;
}

export function cadTables(cad: CadPage) {
  const design = designRows(cad.texts),
    schedule = portSchedule(cad.texts);
  return [
    ...(design
      ? [
          {
            name: /^(设计数据表|技术特性表)$/,
            label: '设计数据表',
            headers: ['项目', '数值', '单位'],
            rows: design.rows,
          },
        ]
      : []),
    ...(schedule ? [{ name: /^管口表$/, label: '管口表', headers: schedule.headers, rows: schedule.rows }] : []),
    ...(cad.ports.length
      ? [
          {
            name: /管口.*明细/,
            label: '管口明细',
            headers: ['管口符号', '图号或标准', '名称', '数量', '材料', '单件', '总计', '备注'],
            rows: cad.ports,
          },
        ]
      : []),
  ];
}

export function tableMatches(source: ReturnType<typeof cadTables>[number], table: Data['other_tables'][number]) {
  return (
    source.name.test(table.table_name) &&
    equal(source.headers, table.headers) &&
    source.rows.length === table.rows.length &&
    source.rows.every((row, i) => row.length === table.rows[i].length &&
      row.every((v, j) => cellKey(v, source.headers[j]) === cellKey(table.rows[i][j], source.headers[j])))
  );
}

// A compact inventory is safe only after local checks. Each native text
// occurrence can back one candidate, even when the same phrase appears twice.
export function inventory(data: Data, cad: CadPage) {
  const tables = cadTables(cad);
  if (
    data.bom_items.length !== cad.bom.length ||
    tables.length !== data.other_tables.length ||
    !data.other_tables.every((t) => tables.some((source) => tableMatches(source, t)))
  )
    return;
  const groups = numberedBlock(cad.texts) ?? [];
  const grouped = new Set(groups.flat());
  const pool = [
    ...groups.map((g) => ({ ...g[0], text: g.map((m) => m.text).join(''), kind: '技术要求' })),
    ...cad.texts.filter((m) => !grouped.has(m)).map((m) => ({ ...m, kind: noteKind(m.text) })),
  ];
  const locate = (s: string, tech: boolean) => {
    const key = measurementKey(s);
    const i = pool.findIndex((m) => measurementKey(m.text) === key && (!m.kind || (m.kind === '技术要求') === tech));
    if (i < 0) return;
    const [m] = pool.splice(i, 1);
    return [m.y, m.x, m.text, m.text.split('\n').length];
  };
  const tech = data.technical_requirements.map((t) => locate(t, true));
  const standalone = data.standalone_texts.map((t) => locate(t.text, false));
  if ([...tech, ...standalone].some((t) => !t) || pool.some((m) => m.kind)) return;
  if (JSON.stringify([tech, standalone]).length > 16000) return;
  const remaining = pool.filter((m) => /[\u4e00-\u9fffA-Za-z]/.test(m.text) && m.text.length > 2);
  if (remaining.length > 100 || remaining.some((m) => m.text.length > 200)) return;
  return {
    title: data.title_block,
    cadTitle: cad.title,
    sheet: cad.sheet,
    bom: cad.bom.map(([seq, , name]) => [seq, name]),
    tables: data.other_tables.map((t) => [t.table_name, t.rows.length]),
    tech,
    standalone,
    // Unassigned prose helps the model spot omissions or misclassification.
    remaining: remaining.map((m) => [m.y, m.x, m.text]),
  };
}

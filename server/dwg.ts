import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Dwg_File_Type,
  LibreDwg,
  type DwgDatabase,
  type DwgAttribEntity,
  type DwgAttdefEntity,
  type DwgInsertEntity,
  type DwgMTextEntity,
  type DwgTextEntity,
  type DwgDimensionEntityCommon,
  type DwgLWPolylineEntity,
  type DwgPolyline2dEntity,
} from '@mlightcad/libredwg-web';
import type { Box2D } from '../src/types/drawing.ts';
import { pad, union, validBox } from '../src/lib/pageGeometry.ts';

type Point = { x: number; y: number };
export type Mark = Point & { text: string; tag?: string; block?: string; left?: boolean; dimensionType?: number; box_2d?: Box2D };
export type PartsRow = [string, string, string, string, string, string, string, string];
export interface CadPage {
  sheet: string;
  title: Record<string, string>;
  bom: PartsRow[];
  ports: string[][];
  texts: Mark[];
  dimensions: Mark[];
}

let library: ReturnType<typeof LibreDwg.create> | undefined;
export function loadLibreDwg() {
  const location = fileURLToPath(new URL('../wasm/', import.meta.resolve('@mlightcad/libredwg-web')));
  return library ??= LibreDwg.create(location.replaceAll(path.sep, '/'));
}

async function decodeDwg(data: Uint8Array) {
  if (!/^AC10\d{2}$/.test(Buffer.from(data.subarray(0, 6)).toString('latin1')))
    throw new Error('无效的 DWG 文件头');
  const lib = await loadLibreDwg();
  const handle = lib.dwg_read_data(Uint8Array.from(data).buffer, Dwg_File_Type.DWG);
  if (!handle) throw new Error('无法解码 DWG');
  try {
    return lib.convert(handle);
  } finally {
    lib.dwg_free(handle);
  }
}

export async function readDwg(data: Uint8Array) {
  return pageFromDatabase(await decodeDwg(data));
}

export async function plotData(data: Uint8Array) {
  const bounds = frame(await decodeDwg(data));
  const lib = await loadLibreDwg();
  const dxf = lib.dwg_write_dxf(Uint8Array.from(data).buffer);
  if (!dxf?.length || dxf.length > 128 * 1024 * 1024) throw new Error('无法生成有效的 DXF');
  return { bounds, dxf };
}

export function cadText(raw: string) {
  return raw
    .replace(/\\U\+([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/%%c|∅/gi, 'Φ')
    .replace(/%%p/gi, '±')
    .replace(/%%d/gi, '°')
    .replace(/\\P/g, '\n')
    .replace(/\\[fFHWCQATp][^;\\]*;/g, '')
    .replace(/\\S([^;]+);/g, ' $1')
    .replace(/\\[LOlo~]|[{}]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

const sizes: Record<string, number[]> = {
  A0: [1189, 841],
  A1: [841, 594],
  A2: [594, 420],
  A3: [420, 297],
  A4: [210, 297],
};

// An exploded sheet can have an open outer polyline and an inset border.
// Require both rectangles: the aspect ratio alone also matches arbitrary parts.
export function borderFrame(polylines: Point[][]) {
  const rectangles = polylines.flatMap((points) => {
    if (points.length !== 4) return [];
    const xs = new Set(points.map(p => p.x)), ys = new Set(points.map(p => p.y));
    if (xs.size !== 2 || ys.size !== 2 || new Set(points.map(p => p.x + ',' + p.y)).size !== 4) return [];
    const x = Math.min(...xs), y = Math.min(...ys);
    return [{ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }];
  });
  rectangles.sort((a, b) => b.w * b.h - a.w * a.h);
  for (const outer of rectangles.slice(0, 16)) {
    for (const [sheet, [width, height]] of Object.entries(sizes)) {
      const scale = outer.w / width;
      const margin = width > 420 ? 10 : 5;
      const near = (v: number, mm: number) => Math.abs(v / scale - mm) < 0.1;
      if (!near(outer.h, height)) continue;
      if (rectangles.some(r => near(r.x - outer.x, 25) && near(r.y - outer.y, margin)
        && near(outer.w - r.w, 25 + margin) && near(outer.h - r.h, 2 * margin))) {
        return { sheet, origin: { x: outer.x, y: outer.y }, w: outer.w, h: outer.h };
      }
    }
  }
}

function frame(db: DwgDatabase) {
  // Model space may contain construction geometry or several sheets. Prefer the largest sheet.
  const hidden = new Set(db.tables.LAYER.entries.filter(l => l.off || l.frozen).map(l => l.name));
  const sheets = db.entities.flatMap((e) => {
    if (e.type !== 'INSERT' || e.isVisible === false || hidden.has(e.layer)) return [];
    const i = e as DwgInsertEntity;
    const sheet = i.name.toUpperCase().match(/(?:^|[-_ ])(A[0-4])$/)?.[1];
    if (!sheet || i.rotation || i.xScale <= 0 || i.yScale <= 0) return [];
    const [w, h] = sizes[sheet];
    return [{ sheet, origin: i.insertionPoint, w: w * i.xScale, h: h * i.yScale }];
  });
  const best = sheets.sort((a, b) => b.w * b.h - a.w * a.h)[0];
  if (best) return best;
  const border = borderFrame(db.entities.flatMap(e => {
    if (e.isVisible === false || hidden.has(e.layer)) return [];
    if (e.type !== 'LWPOLYLINE' && e.type !== 'POLYLINE2D') return [];
    return [(e as DwgLWPolylineEntity | DwgPolyline2dEntity).vertices];
  }));
  if (border) return border;
  const origin = db.header.EXTMIN,
    end = db.header.EXTMAX;
  if (!origin || !end || end.x <= origin.x || end.y <= origin.y) throw new Error('DWG 图幅不可用');
  return { sheet: '', origin, w: end.x - origin.x, h: end.y - origin.y };
}

// The dimension definition point can sit on the line. The displayed MTEXT
// carries its own attachment point, direction and measured extents in WCS.
export function mtextBox(
  t: Pick<DwgMTextEntity, 'insertionPoint' | 'direction' | 'attachmentPoint' | 'extentsWidth' | 'extentsHeight' | 'rotation'>,
  { origin, w, h }: { origin: Point; w: number; h: number }
) {
  const { extentsWidth: width, extentsHeight: height, insertionPoint: p, attachmentPoint: anchor } = t;
  if (!(p && width > 0 && height > 0 && anchor >= 1 && anchor <= 9)) return;
  const angle = t.direction?.x || t.direction?.y ? Math.atan2(t.direction.y, t.direction.x) : t.rotation || 0;
  const u = Math.cos(angle), v = Math.sin(angle);
  const dx = (1 - (anchor - 1) % 3) * width / 2;
  const dy = (Math.floor((anchor - 1) / 3) - 1) * height / 2;
  const cx = p.x + u * dx - v * dy - origin.x;
  const cy = h - (p.y + v * dx + u * dy - origin.y);
  const halfX = (Math.abs(u) * width + Math.abs(v) * height) / 2;
  const halfY = (Math.abs(v) * width + Math.abs(u) * height) / 2;
  const box = pad([Math.floor((cy - halfY) * 1000 / h), Math.floor((cx - halfX) * 1000 / w),
    Math.ceil((cy + halfY) * 1000 / h), Math.ceil((cx + halfX) * 1000 / w)], 2);
  if (validBox(box)) return box;
}

function pageFromDatabase(db: DwgDatabase): CadPage {
  const { origin, w, h, sheet } = frame(db);
  const hidden = new Set(db.tables.LAYER.entries.filter((l) => l.off || l.frozen).map((l) => l.name));
  const blocks = new Map(db.tables.BLOCK_RECORD.entries.map((b) => [b.name, b]));
  const insertNames = new Map(
    db.entities.filter((e) => e.type === 'INSERT').map((e) => [e.handle, (e as DwgInsertEntity).name])
  );
  const texts: Mark[] = [],
    dimensions: Mark[] = [],
    title: Record<string, string> = {};
  const groups = new Map<string, Mark[]>();
  const seen = new Set<string>();
  function mark(p: Point, raw: string, target: Mark[], tag?: string, block?: string, left?: boolean) {
    const x = Math.round((1000 * (p.x - origin.x)) / w);
    const y = Math.round(1000 * (1 - (p.y - origin.y) / h));
    const text = cadText(raw || '');
    const key = JSON.stringify([x, y, text, tag]);
    if (!(x >= 0 && x <= 1000 && y >= 0 && y <= 1000) || !text || seen.has(key)) return;
    seen.add(key);
    const entry: Mark = { x, y, text, tag, block, left };
    target.push(entry);
    return entry;
  }
  for (const e of db.entities) {
    if (e.isVisible === false || hidden.has(e.layer)) continue;
    if (e.type === 'TEXT') {
      const t = e as DwgTextEntity;
      mark(((t.halign || t.valign) && t.endPoint) || t.startPoint, t.text, texts);
    } else if (e.type === 'MTEXT') {
      const t = e as DwgMTextEntity;
      const entry = mark(t.insertionPoint, t.text, texts, undefined, undefined, t.attachmentPoint % 3 === 1);
      if (entry) entry.box_2d = mtextBox(t, { origin, w, h });
    } else if (e.type === 'ATTRIB' || e.type === 'ATTDEF') {
      const a = e as DwgAttribEntity | DwgAttdefEntity;
      if (a.flags & 1) continue; // invisible attributes can contain obsolete component data
      const t = a.text;
      const tag = a.type === 'ATTDEF' ? a.prompt : a.tag.split('{')[0];
      const value = a.type === 'ATTDEF' ? a.tag : t.text;
      const arr = groups.get(e.ownerBlockRecordSoftId) || [];
      groups.set(e.ownerBlockRecordSoftId, arr);
      mark(((t.halign || t.valign) && t.endPoint) || t.startPoint, value, arr, tag, e.ownerBlockRecordSoftId);
    } else if (e.type === 'DIMENSION') {
      const d = e as DwgDimensionEntityCommon;
      const runs = blocks.get(d.name)?.entities.filter(
        (v): v is DwgMTextEntity | DwgTextEntity => v.type === 'MTEXT' || v.type === 'TEXT'
      ) ?? [];
      const display = runs.map(v => v.text).join(' ');
      // Use the formatted label, including any explicit overrides and tolerances.
      const value = display || d.text;
      if (value && !value.includes('<>')) {
        const label = mark(d.textPoint, value, dimensions);
        if (!label) continue;
        if (Number.isInteger(d.dimensionType)) label.dimensionType = d.dimensionType & 15;
        const boxes = runs.map(v => v.type === 'MTEXT' ? mtextBox(v, { origin, w, h }) : undefined);
        if (boxes.length && boxes.every(validBox)) {
          const box = boxes.reduce(union);
          // Ignore block-local coordinates that were not placed on the sheet.
          if (Math.abs(box[0] + box[2] - 2 * label.y) < 100 && Math.abs(box[1] + box[3] - 2 * label.x) < 100)
            label.box_2d = box;
        }
      }
    }
  }
  const bom: PartsRow[] = [],
    ports: string[][] = [],
    portCells: Mark[][] = [];
  const titleTags: Record<string, string> = {
    'GEN-TITLE-DES1': '图名',
    'GEN-TITLE-NR': '图号栏',
    'GEN-TITLE-MAT1': '材料栏',
    'GEN-TITLE-SCA': '比例',
    'GEN-TITLE-DAT': '日期',
    'GEN-TITLE-NUMBER': '数量',
    名称: '图名',
    '材料/部件': '材料栏',
  };
  for (const entries of [...groups.values()].filter((g) => g.length).sort((a, b) => a[0].y - b[0].y)) {
    const cells = new Map(entries.map((t) => [t.tag, t.text]));
    const read = (key: string) => cells.get(key) || '';
    if (read('1GENST') && read('7GENST') && read('2GENST')) {
      // AutoCAD Mechanical parts list attributes, grouped by the owning INSERT.
      bom.push([1, 5, 7, 9, 2, 10, 8, 24].map((n) => read(n + 'GENST')) as PartsRow);
    } else if (
      read('名称') &&
      read('数量') &&
      read('材料') &&
      entries.some((m) => m.tag === '管口符号' || /管口/.test(insertNames.get(m.block!) || ''))
    ) {
      portCells.push(entries);
      ports.push(['管口符号', '代号', '名称', '数量', '材料', '单件', '总计', '备注'].map(read));
    } else {
      for (const t of entries) {
        const key = titleTags[t.tag!];
        if (key) title[key] = t.text;
        else if (!t.tag?.includes('GEN-TITLE-')) texts.push(t);
      }
    }
  }
  if (ports.length) {
    const rectangles = db.entities
      .filter((e) => e.type === 'LWPOLYLINE' && !hidden.has(e.layer) && e.isVisible !== false)
      .map((e) => (e as DwgLWPolylineEntity).vertices)
      .filter((v) => v.length === 4)
      .map((v) =>
        v.map((p) => ({
          x: Math.round(((p.x - origin.x) * 1000) / w),
          y: Math.round(1000 - ((p.y - origin.y) * 1000) / h),
        }))
      );
    alignMergedCells(ports, portCells, rectangles);
  }
  const loose = looseParts(texts);
  bom.push(...loose.rows);
  const order = (a: Mark, b: Mark) => a.y - b.y || a.x - b.x;
  return {
    sheet,
    title,
    bom,
    ports,
    texts: texts.filter((t) => !loose.used.has(t)).sort(order),
    dimensions: dimensions.sort(order),
  };
}

// Printed columns are often individual TEXT entities with no link to a row block.
// Only accept a geometric reconstruction when the header and first and last columns agree.
export function portSchedule(texts: Mark[]) {
  const anchor = texts.find((t) => t.text === '符号');
  if (!anchor) return;
  const headers = texts
    .filter((t) => Math.abs(t.y - anchor.y) <= 4 && t.x >= anchor.x && !t.tag)
    .sort((a, b) => a.x - b.x);
  if (
    headers.length < 3 ||
    !headers.some((t) => /公称/.test(t.text)) ||
    !/用途|名称/.test(headers.at(-1)!.text)
  )
    return;
  const step = Math.min(...headers.slice(1).map((t, i) => t.x - headers[i].x));
  if (step <= 0) return;
  const right = headers.at(-1)!.x;
  const cells = texts.filter(
    (t) => t.y > anchor.y + 4 && t.x >= anchor.x - step / 2 && t.x <= right + step / 2
  );
  const starts = cells.filter((t) => Math.abs(t.x - anchor.x) < step / 2);
  const rows: string[][] = [];
  let prev = anchor.y,
    pitch = 0;
  for (const start of starts) {
    const gap = start.y - prev;
    if (gap < 6 || (pitch && gap > pitch * 1.7)) break;
    const row = headers.map(
      (t) => cells.find((c) => Math.abs(c.y - start.y) <= 4 && Math.abs(c.x - t.x) < step / 2)?.text || ''
    );
    if (!row.at(-1)) break;
    rows.push(row);
    pitch = gap;
    prev = start.y;
  }
  if (!rows.length) return;
  return {
    table_name: '管口表',
    table_type: '管口表',
    headers: headers.map((h) => h.text),
    rows,
    box_2d: [anchor.y - pitch / 2, anchor.x - step / 2, prev + pitch / 2, right + step / 2],
  };
}

// A symbol drawn in the centre of a merged cell belongs to the first row it spans.
export function alignMergedCells(rows: string[][], cells: Mark[][], rectangles: Point[][]) {
  const centres = cells.map((g) => g.find((m) => m.tag === '名称')!.y);
  cells.forEach((g, i) => {
    const symbol = g.find((m) => m.tag === '管口符号');
    if (!symbol) return;
    for (const rect of rectangles) {
      const xs = rect.map((p) => p.x),
        ys = rect.map((p) => p.y);
      if (new Set(xs).size !== 2 || new Set(ys).size !== 2) continue;
      const top = Math.min(...ys),
        bottom = Math.max(...ys);
      if (
        Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - symbol.x) > 2 ||
        symbol.y <= top ||
        symbol.y >= bottom ||
        Math.max(...xs) - Math.min(...xs) > 80
      )
        continue;
      const first = centres.findIndex((y) => y > top && y < bottom);
      if (first >= 0 && first < i && !rows[first][0]) {
        rows[first][0] = rows[i][0];
        rows[i][0] = '';
      }
      break;
    }
  });
}

// Exploded tables have no block attributes. Locate the column labels before assigning cells.
export function looseParts(texts: Mark[]) {
  const used = new Set<Mark>();
  const rows: PartsRow[] = [];
  const keys = ['序号', '代号', '名称', '材料', '数量', '单重', '规格', '备注'];
  for (const seq of texts.filter((t) => t.text === '序号')) {
    const heads = texts
      .filter((t) => Math.abs(t.y - seq.y) <= 3 && keys.concat('总重').includes(t.text))
      .sort((a, b) => a.x - b.x);
    const qty = heads.find((t) => t.text === '数量');
    if (!qty || !heads.some((t) => t.text === '名称')) continue;
    const end = heads.at(-1)!.x;
    const anchors = texts.filter((t) => Math.abs(t.x - seq.x) <= 4 && /^\d+$/.test(t.text));
    for (const a of anchors) {
      const row = texts.filter(
        (t) => Math.abs(t.y - a.y) <= 3 && t.x >= seq.x - 4 && t.x <= end + 8 && !t.tag
      );
      const values = new Map<string, string>();
      for (const m of row) {
        // MTEXT cells are frequently left aligned while their headers are centred.
        const head = m.left
          ? heads.find((h) => h.x >= m.x - 2)
          : heads.reduce((best, h) => (Math.abs(h.x - m.x) < Math.abs(best.x - m.x) ? h : best));
        if (head) values.set(head.text, m.text);
      }
      if (!values.get('名称') || !values.get('数量') || !values.get('序号')) continue;
      const total = values.get('总重');
      if (total) values.set('备注', [values.get('备注'), '总重：' + total].filter(Boolean).join(' '));
      rows.push(keys.map((k) => values.get(k) || '') as PartsRow);
      for (const m of [...row, ...heads]) used.add(m);
    }
  }
  return { rows, used };
}

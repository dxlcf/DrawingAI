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
} from '@mlightcad/libredwg-web';
import { drawingSheets, frameKey, type SheetChoice, type SheetFrame } from '../src/lib/drawingSheet.ts';
export { borderFrame } from '../src/lib/drawingSheet.ts';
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

export async function readDwg(data: Uint8Array, key?: string) {
  const db = await decodeDwg(data);
  return pageFromDatabase(db, frame(db, key));
}

const partColumns = ['序号', '代号', '名称', '材料', '数量', '单重', '规格', '备注'];
const titleTags: Record<string, string> = {
  'GEN-TITLE-DES1': '图名',
  'GEN-TITLE-DES3': '图纸类别',
  'GEN-TITLE-SJJD': '设计阶段',
  'GEN-TITLE-NR': '图号栏',
  'GEN-TITLE-MAT1': '材料栏',
  'GEN-TITLE-SCA': '比例',
  'GEN-TITLE-DAT': '日期',
  'GEN-TITLE-NUMBER': '数量',
  名称: '图名',
  '材料/部件': '材料栏',
};

export async function listDwgSheets(data: Uint8Array): Promise<SheetChoice[]> {
  const db = await decodeDwg(data);
  // Only title attributes are needed here. Avoid rebuilding dimensions, tables
  // and block lookups for every candidate during bulk uploads.
  const hidden = new Set(db.tables.LAYER.entries.filter(l => l.off || l.frozen).map(l => l.name));
  const rows = new Set(db.entities.flatMap(e =>
    e.type === 'ATTRIB' && /^(序号|管口符号|1GENST)$/.test((e as DwgAttribEntity).tag.split('{')[0])
      ? [e.ownerBlockRecordSoftId] : []));
  const labels = db.entities.flatMap(e => {
    if (e.type !== 'ATTRIB' || e.isVisible === false || hidden.has(e.layer)) return [];
    const a = e as DwgAttribEntity;
    const tag = a.tag.split('{')[0];
    if (tag === '名称' && rows.has(e.ownerBlockRecordSoftId)) return [];
    const field = titleTags[tag];
    if (a.flags & 1 || (field !== '图名' && field !== '图号栏')) return [];
    const t = a.text;
    const point = ((t.halign || t.valign) && t.endPoint) || t.startPoint;
    return [{ point, field, tag, text: cadText(t.text || '') }];
  });
  return drawingSheets(db).map(f => {
    const title: Record<string, string> = {};
    for (const label of labels) {
      if (label.text && inside(label.point, f) && (label.tag !== '名称' || !title[label.field]))
        title[label.field] = label.text;
    }
    return { ...f, key: frameKey(f), number: title['图号栏'] || '', name: title['图名'] || '' };
  });
}

// Render model-space entities directly, independently of DXF export and the PDF renderer.
export async function dwgView(data: Uint8Array) {
  const db = await decodeDwg(data);
  const { origin, w, h } = frame(db);
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  // The SVG writer ignores TEXT rotation/width and MTEXT bounds. Use a
  // placeholder so its block transforms and layer colours still apply.
  const labels: string[] = [];
  const hidden = new Set(db.tables.LAYER.entries.filter(l => l.off || l.frozen).map(l => l.name));
  const visible = (e: DwgDatabase['entities'][number]) => e.isVisible !== false && !hidden.has(e.layer);
  const model = db.tables.BLOCK_RECORD.entries.find(b => b.name.toUpperCase() === '*MODEL_SPACE');
  if (model) {
    // INSERT attributes have world coordinates and are absent from the block geometry.
    const owners = new Set(model.entities.filter(e => e.type === 'INSERT' && visible(e)).map(e => e.handle));
    for (const e of db.entities) {
      if (e.type !== 'ATTRIB' || !owners.has(e.ownerBlockRecordSoftId)) continue;
      const a = e as DwgAttribEntity;
      if (!(a.flags & 1)) model.entities.push({ ...a, ...a.text, type: 'TEXT' } as DwgTextEntity);
    }
  }
  for (const block of db.tables.BLOCK_RECORD.entries) {
    block.entities = block.entities.filter(visible);
    block.name = escape(block.name);
    for (const entity of block.entities) {
      if ('name' in entity && typeof entity.name === 'string') entity.name = escape(entity.name);
      if (entity.type !== 'TEXT' && entity.type !== 'MTEXT') continue;
      const t = entity as DwgTextEntity | DwgMTextEntity;
      const lines = cadText(t.text).split('\n');
      const multi = 'insertionPoint' in t;
      const point = multi ? t.insertionPoint : (t.halign || t.valign) && t.endPoint ? t.endPoint : t.startPoint;
      const col = multi ? (t.attachmentPoint - 1) % 3 : t.halign;
      const anchor = col === 1 || col === 4 ? 'middle' : col === 2 ? 'end' : 'start';
      const size = multi && t.extentsHeight > 0
        ? Math.min(t.textHeight, t.extentsHeight / (1 + (lines.length - 1) * 1.5)) : t.textHeight;
      const row = multi ? Math.floor((t.attachmentPoint - 1) / 3) : 0;
      const dy = multi ? 1 - row * (1 + (lines.length - 1) * 1.5) / 2 : (t.valign === 3 ? 1 : t.valign === 2 || col === 4 ? 0.5 : 0);
      const rotation = multi && t.direction ? Math.atan2(t.direction.y, t.direction.x) : t.rotation || 0;
      const transform = `translate(${point.x} ${point.y}) rotate(${rotation * 180 / Math.PI}) scale(1 -1)`;
      const text = lines.map((line, i) => {
        const units = (line.length + line.replace(/[\x20-\x7e]/g, '').length) / 2;
        const span = units * size * (multi ? 1 : t.xScale || 1);
        const width = multi && t.extentsWidth > 0 ? Math.min(span, t.extentsWidth) : span;
        return `<text y="${(dy + i * 1.5) * size}" textLength="${width}" lengthAdjust="spacingAndGlyphs">${escape(line)}</text>`;
      }).join('');
      t.text = 'DwgLabel' + labels.length;
      labels.push(`<g transform="${transform}" text-anchor="${anchor}" font-size="${size}" stroke="none">${text}</g>`);
    }
  }
  const lib = await loadLibreDwg();
  const svg = lib.dwg_to_svg(db);
  if (!svg || svg.length > 32 * 1024 * 1024) throw new Error('DWG 视图不可用');
  return svg.replace(/viewBox="[^"]+"/, `viewBox="${origin.x} ${-origin.y - h} ${w} ${h}"`)
    .replace('width="100%" height="100%"', `width="2400" height="${2400 * h / w}" style="background:#101827"`)
    .replace('<defs>', '<style>path,line,polyline,circle,ellipse,polygon{vector-effect:non-scaling-stroke;stroke-width:0.8px}</style><defs>')
    .replace(/<text [^>]+>DwgLabel(\d+)<\/text>/g, (_, index) => labels[Number(index)]);
}

export async function plotData(data: Uint8Array, key?: string) {
  const db = await decodeDwg(data);
  const bounds = frame(db, key);
  // LibreDWG omits the measured MTEXT extents (DXF 42/43) on export.
  const extents: Record<string, number[]> = {};
  for (const entity of db.entities) {
    if (entity.type !== 'MTEXT') continue;
    const t = entity as DwgMTextEntity;
    if (t.handle && t.extentsWidth > 0 && t.extentsHeight > 0)
      extents[t.handle.toUpperCase()] = [t.extentsWidth, t.extentsHeight];
  }
  const lib = await loadLibreDwg();
  const dxf = lib.dwg_write_dxf(Uint8Array.from(data).buffer);
  if (!dxf?.length || dxf.length > 128 * 1024 * 1024) throw new Error('无法生成有效的 DXF');
  return { bounds, dxf, extents };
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

function frame(db: DwgDatabase, key?: string) {
  const frames = drawingSheets(db);
  const sheet = key === undefined ? frames[0] : frames.find(f => frameKey(f) === key);
  if (key !== undefined && !sheet) throw new Error('未找到对应图框');
  if (sheet) return sheet;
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

function inside(p: Point, { origin, w, h }: SheetFrame) {
  return p.x >= origin.x && p.x <= origin.x + w && p.y >= origin.y && p.y <= origin.y + h;
}

export function pageFromDatabase(db: DwgDatabase, bounds: SheetFrame): CadPage {
  const { origin, w, h, sheet } = bounds;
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
    if (!inside(p, bounds)) return;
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
    } else if (read('序号') && read('名称') && read('数量') && (cells.has('代号') || cells.has('材料'))) {
      bom.push(partColumns.map(read) as PartsRow);
    } else {
      for (const t of entries) {
        const key = titleTags[t.tag!];
        if (key && (t.tag !== '名称' || !title[key])) title[key] = t.text;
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
    !(/用途|名称/.test(headers.at(-1)!.text) ||
      (/^(接管)?伸出长度/.test(headers.at(-1)!.text) && /用途|名称/.test(headers.at(-2)!.text)))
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
  const keys = partColumns;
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

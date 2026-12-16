import { containsCenter, validBox, type PageGeometry, type TextAnchor } from '../src/lib/pageGeometry.ts';
import type { Box2D, LayoutRegion } from '../src/types/drawing.ts';
import type { Mark } from './dwg.ts';

const x = ({ box }: TextAnchor) => (box[1] + box[3]) / 2;
const y = ({ box }: TextAnchor) => (box[0] + box[2]) / 2;
const compact = (value: unknown) => String(value ?? '').replace(/\s/g, '');
export type PdfBomRows = Map<string, { part: string; name: string; quantity: number }>;

// 管件表旁的主明细可能被框进图签。底部表头可拆成单字，按横坐标拼接再核对连续序号。
export function separatePartsList(regions: LayoutRegion[], geometry: PageGeometry, texts: Mark[]) {
  if (!texts.some(t => compact(t.text) === '管件号')) return;
  const titles = regions.filter(r => r.region_type === '标题栏');
  for (const title of titles) {
    const [top, left, bottom, right] = title.box_2d;
    const inside = geometry.texts.filter(t => containsCenter([top - 100, left, bottom, right], t.box));
    const starts = inside.filter(t => /^序号?$/.test(compact(t.text)));
    if (starts.length !== 1) continue;
    const start = starts[0], height = start.box[2] - start.box[0];
    const band = inside.filter(t => Math.abs(y(t) - y(start)) < height / 2).sort((a, b) => x(a) - x(b));
    if (!/^序号代号名称数量材料/.test(band.map(t => compact(t.text)).join(''))) continue;
    const header = start.box[2];
    if (header >= bottom || regions.some(r => r.region_type === '明细栏' && containsCenter(r.box_2d, start.box))) continue;
    const numbers = texts.filter(t => Math.abs(t.x - x(start)) < height * 0.7 &&
      t.y >= top - 100 && t.y < start.box[0] && /^[1-9]\d*$/.test(t.text)).sort((a, b) => b.y - a.y);
    if (numbers.length < 2 || numbers.some((t, i) => Number(t.text) !== i + 1 ||
        (i ? numbers[i - 1].y : y(start)) - t.y > height * 2)) continue;
    regions.push({ id: 'lay-main-parts', label: '零件明细表', region_type: '明细栏',
      box_2d: [Math.max(0, numbers.at(-1)!.y - height / 2), left, header, right] });
    title.box_2d = [Math.max(top, header), left, bottom, right];
    return;
  }
}

// A bottom header separates the parts list from the title in a shared grid.
// The grid's left edge may belong to the logo, well outside the parts list.
export function pdfBomEvidence(regions: LayoutRegion[], geometry: PageGeometry) {
  const lists = regions.filter(r => r.region_type === '明细栏');
  const titles = regions.filter(r => r.region_type === '标题栏');
  if (lists.length !== 1 || titles.length !== 1) return;
  const [list] = lists, title = titles[0].box_2d;
  const { texts, blocks } = geometry;
  const starts = texts.filter(t => compact(t.text) === '序号' && containsCenter(list.box_2d, t.box));
  if (starts.length !== 1) return;
  const [start] = starts;
  const height = start.box[2] - start.box[0];
  if (height <= 0 || title[0] < y(start) || title[0] - y(start) > height * 2) return;
  const grids = blocks.filter(b => containsCenter(b, start.box) && containsCenter(b, title) &&
    Math.abs(b[0] - list.box_2d[0]) <= height * 2 && Math.abs(b[3] - title[3]) <= height);
  if (grids.length !== 1) return;
  const [grid] = grids;
  const header = texts.filter(t => containsCenter(grid, t.box) && Math.abs(y(t) - y(start)) < height / 2)
    .sort((a, b) => x(a) - x(b));
  const labels = [/^序号$/, /^(图号或标准号|图号|代号)$/, /^(版次|版本)$/, /^名称(及规格)?$/, /^数量$/];
  if (header.length !== labels.length || !labels.every((re, i) => re.test(compact(header[i].text)))) return;
  const spacing = Math.min(...header.slice(1).map((t, i) => x(t) - x(header[i])));
  if (spacing < height || grid[3] - x(header[4]) > spacing) return;
  const left = Math.max(grid[1], Math.floor(x(start) - (x(header[1]) - x(start)) / 2));
  const bottom = Math.min(title[0], Math.ceil(start.box[2] + height / 3));
  const box: Box2D = [grid[0], left, bottom, grid[3]];
  if (!validBox(box)) return;

  const body = texts.filter(t => containsCenter(box, t.box) && y(t) < y(start) - height / 2);
  return { list, box, rows: readRows(body, header, spacing, height) };
}

// Header evidence suffices for the crop. Require unambiguous cells for writeback.
function readRows(body: TextAnchor[], header: TextAnchor[], spacing: number, height: number) {
  const [start] = header;
  const rows: PdfBomRows = new Map();
  const serials = body.filter(t => Math.abs(x(t) - x(start)) < spacing / 4);
  if (serials.length < 2 || serials.length > 500) return;
  const remaining = new Set(body);
  for (const serial of serials) {
    const seq = compact(serial.text);
    if (!/^\d+$/.test(seq) || rows.has(seq)) return;
    const line = body.filter(t => Math.abs(y(t) - y(serial)) < height / 2);
    if (line.some(t => !remaining.delete(t))) return;
    const cells = header.map(h => line.filter(t => Math.abs(x(t) - x(h)) < spacing / 4));
    // Fail closed on split strings, extra columns or overlapping rows.
    if (cells.flat().length !== line.length || cells.some((c, i) => c.length !== 1 && !(i === 2 && !c.length))) return;
    const qty = cells[4][0].text.trim();
    if (!/^[1-9]\d*$/.test(qty) || !Number.isSafeInteger(Number(qty))) return;
    rows.set(seq, { part: compact(cells[1][0].text), name: cells[3][0].text, quantity: Number(qty) });
  }
  if (!remaining.size) return rows;
}

export function applyPdfBom(items: Record<string, unknown>[], rows: PdfBomRows) {
  const keys = items.map(item => compact(item.seq));
  if (items.length !== rows.size || new Set(keys).size !== items.length) return;
  const matches = keys.map(key => rows.get(key));
  if (!matches.every((row, i) => row && row.part === compact(items[i].part_number))) return;
  items.forEach((item, i) => {
    const row = matches[i]!;
    if (!compact(item.name)) item.name = row.name;
    item.quantity = row.quantity;
  });
}

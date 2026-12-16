import { containsCenter, pad, union, validBox, type PageGeometry } from '../src/lib/pageGeometry.ts';
import type { Box2D, DrawingExtractionResult } from '../src/types/drawing.ts';
import { isLogoField, isLogoRegion, titleKeys, titleLabels } from '../src/lib/titleFields.ts';
import { numericField } from '../src/lib/engineeringNumbers.ts';
import type { TableRead } from './tableRecognition.ts';
import type { CadPage } from './dwg.ts';
import { drawingNumber } from './cadEvidence.ts';

// Keep extraction, full-page audit and local readback on the same counting rule.
export const declarationRules = '按原文位置判断归属。投影法（projection_method）、一般公差（general_tolerance）等图签字段、企业徽标文字（logo_text）和图案（logo_symbol）归标题栏。表格内文字、徽标及其符号不算独立说明，只有这些时独立说明为零项。图签外单独印出的标准声明、用途、订单和数量说明仍逐项核对，同文不同位置不能合并。';

const fields = [
  { key: 'projection_method', label: '投影法', heading: /^(投影法|投影方式)$/, value: /^第[一三13]角(?:画|投影)?法$/ },
  { key: 'general_tolerance', label: '一般公差', heading: /^(一般公差|未注公差)$/, value: /^(?:ISO2768|GB\/?T1804|DINISO2768)(?:-[fmcv](?:[HKL])?)?$/i },
] as const;
const norm = (s = '') => s.normalize('NFKC').replace(/\s/g, '');

// 铭牌图上的商标与右下角图签单位可同时出现。仅用明确的商标声明及相邻字标定位裁图。
export function refineTitleLayout(data: DrawingExtractionResult, geometry: PageGeometry) {
  const regions = data.layout_regions.filter(region => {
    if (region.region_type !== '明细栏') return true;
    const [top, left, bottom, right] = region.box_2d;
    const nested = data.layout_regions.some(t => t.region_type === '标题栏' && t.box_2d[0] <= top + 3 &&
      t.box_2d[1] <= left + 3 && t.box_2d[2] >= bottom - 3 && t.box_2d[3] >= right - 3);
    if (!nested) return true;
    // 更改记录和签字格属于外层图签，不重复裁成零件清单。
    const labels = geometry.texts.filter(t => containsCenter(region.box_2d, t.box)).map(t => norm(t.text));
    return !['标记', '处数', '更改文件号'].every(label => labels.includes(label)) ||
      labels.some(label => /序号|材料|数量|单重/.test(label));
  });
  data.layout_regions = regions;
  for (const region of regions) {
    const [top, left, bottom, right] = region.box_2d;
    if (region.region_type !== '明细栏' || left > 30 || right > 160 || bottom - top < 700) continue;
    const labels = geometry.texts.filter(t => containsCenter(region.box_2d, t.box)).map(t => norm(t.text));
    if (labels.includes('底图登记号') && labels.includes('软盘号') && !labels.some(s => /序号|材料|数量/.test(s))) {
      region.region_type = '标题栏';
      region.label = '会签栏';
    }
  }
  const marks = geometry.texts.filter(t => /^(?:中国)?(?:驰名|注册)商标$/.test(norm(t.text)));
  if (marks.length !== 1) return;
  const mark = marks[0].box;
  if (!regions.some(r => r.region_type === '视图区' && containsCenter(r.box_2d, mark)) ||
      regions.some(r => isLogoRegion(r) && containsCenter(r.box_2d, mark))) return;
  const brands = geometry.texts.filter(t => Math.abs(t.box[1] - mark[1]) < 10 && t.box[2] <= mark[0] &&
    mark[0] - t.box[2] < 18 && /^[\p{Script=Han}A-Za-z]{2,12}$/u.test(norm(t.text)));
  if (brands.length !== 1) return;
  const brand = brands[0].box;
  if (regions.some(r => isLogoRegion(r) && containsCenter(r.box_2d, brand))) return;
  const symbol = geometry.texts.find(t => /^[R®]$/.test(norm(t.text)) && t.box[1] >= brand[3] &&
    t.box[1] - brand[3] <= 60 && t.box[0] >= brand[0] && t.box[0] <= brand[2]);
  const box = union(brand, mark);
  regions.push({ id: 'lay-trademark', region_type: '企业徽标', label: '企业徽标',
    box_2d: pad(symbol ? union(box, symbol.box) : box, 9) });
}

// 用主图签内唯一的 CAD 图名锚定无栏名的单元格，排除会签栏、侧栏和视图中的同文。
export function locateCadTitle(data: DrawingExtractionResult, cad: CadPage, geometry?: PageGeometry) {
  const raw = cad.title;
  const title = data.title_block;
  if (title.part_number && norm(title.number_cell_text) === norm(title.part_number)) {
    delete title.number_cell_text;
    if (data.title_field_boxes) delete data.title_field_boxes.number_cell_text;
  }
  if (raw.设计阶段) title.design_stage = raw.设计阶段;
  if (!raw.图名 || !geometry) return;
  const candidates = data.layout_regions.filter(r => r.region_type === '标题栏' && validBox(r.box_2d) &&
    geometry.texts.some(t => norm(t.text) === norm(raw.图名) && containsCenter(r.box_2d, t.box)));
  if (candidates.length !== 1) return;
  const texts = geometry.texts.filter(t => validBox(t.box) && containsCenter(candidates[0].box_2d, t.box));
  const find = (value?: string) => {
    const matches = texts.filter(t => value && norm(t.text) === norm(value));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const name = find(raw.图名);
  if (!name) return;
  // 一个无键格不能同时充当图名和模型推断的图纸类别。
  if (!raw.图纸类别 && norm(title.drawing_type) === norm(raw.图名) &&
      data.title_field_boxes?.drawing_type && containsCenter(name.box, data.title_field_boxes.drawing_type)) {
    delete title.drawing_type;
    delete data.title_field_boxes.drawing_type;
  }
  const companies = texts.filter(t => t.box[2] <= name.box[0] && /(?:有限公司|股份公司)$/.test(norm(t.text)));
  if (companies.length === 1 && !title.unit) title.unit = companies[0].text;
  const cell = raw.图号栏;
  if (cell && drawingNumber(cell) === undefined && find(cell)) {
    title.number_cell_text = cell;
    if (norm(title.equipment_name) === norm(cell)) {
      delete title.equipment_name;
      if (data.title_field_boxes) delete data.title_field_boxes.equipment_name;
    }
  }
  for (const key of titleKeys) {
    if (isLogoField(key)) continue;
    const anchor = find(title[key]);
    if (anchor) (data.title_field_boxes ??= {})[key] = anchor.box;
  }
}

function adjacent([t, l, b, r]: Box2D, [y, x, bottom, right]: Box2D) {
  // Value below the label in the same column, or immediately to its right.
  const gap = Math.min(16, b - t);
  return (y >= b - 4 && y <= b + gap && x < r && right > l) ||
    (x >= r - 4 && x <= r + gap && y < b && bottom > t);
}

export function titleDeclarations(data: DrawingExtractionResult, geometry?: PageGeometry) {
  const titles = data.layout_regions.filter(r => r.region_type === '标题栏' && validBox(r.box_2d));
  if (titles.length !== 1) return [];
  const title = titles[0].box_2d;
  const inside = (box: Box2D) => validBox(box) && containsCenter(title, box);
  const texts = geometry?.texts.filter(t => inside(t.box)) ?? [];
  return fields.map(({ key, label, heading, value }) => {
    const labels = texts.filter(t => heading.test(norm(t.text)));
    const values = texts.filter(t => value.test(norm(t.text)));
    const anchor = labels.length === 1 && values.length === 1 && adjacent(labels[0].box, values[0].box)
      ? values[0] : undefined;
    const atValue = (box: Box2D) => anchor && containsCenter(pad(anchor.box, 3), box);
    const notes = data.standalone_texts.filter(n => inside(n.box_2d) &&
      (atValue(n.box_2d) || value.test(norm(n.text))) &&
      !data.layout_regions.some(r => r.region_type === '独立说明区' && containsCenter(r.box_2d, n.box_2d)));
    const current = norm(data.title_block[key]);
    const conflict = !!anchor && !!current && norm(anchor.text) !== current;
    const note = notes.length === 1 ? notes[0] : undefined;
    // A matching location alone is not enough: an earlier correction may
    // have replaced the text without changing the original position.
    const raw = norm(note?.text);
    const noteValue = raw.startsWith(label) ? raw.slice(label.length).replace(/^:/, '') : raw;
    const canMove = note && !conflict && (anchor
      ? noteValue === norm(anchor.text) && atValue(note.box_2d)
      : !values.length && (!current || current === norm(note.text)));
    return { key, label, title, anchor, conflict, notes, move: canMove ? note : undefined };
  });
}

// Merge only new machine results. Without independent location evidence a move
// must go through local inspection and whole-page readback in repairLoop.
export function mergeTitleDeclarations(data: DrawingExtractionResult, geometry?: PageGeometry) {
  const titles = data.layout_regions.filter(r => r.region_type === '标题栏');
  const boxes = data.title_field_boxes;
  if (boxes) for (const { key } of fields) {
    const box = boxes[key];
    if (box && (titles.length !== 1 || !containsCenter(titles[0].box_2d, box))) delete boxes[key];
  }
  for (const { key, anchor, conflict, move } of titleDeclarations(data, geometry)) {
    if (!anchor || conflict) continue;
    data.title_block[key] = anchor.text;
    (data.title_field_boxes ??= {})[key] = anchor.box;
    if (move) data.standalone_texts = data.standalone_texts.filter(n => n !== move);
  }
  return data;
}

// Only a fresh, independent crop reading can corroborate an in-table copy
// without a PDF text layer. Keep unlocated text and conflicting readings for audit.
export function removeTableCopies(data: DrawingExtractionResult, read: TableRead, geometry?: PageGeometry, cad?: CadPage) {
  const titles = data.layout_regions.filter(r => r.region_type === '标题栏');
  const logos = data.layout_regions.filter(isLogoRegion);
  const boms = data.layout_regions.filter(r => r.region_type === '明细栏');
  const declarations = titleDeclarations(data, geometry);
  const conflicts = new Set<string>(declarations.filter(d => d.conflict).map(d => d.key));
  const confirmed = titleKeys.filter(key => read.title_block[key] &&
    norm(read.title_block[key]) === norm(data.title_block[key]) && !conflicts.has(key));
  // On scans the first pass may have located a value correctly but put it
  // in the wrong section. Retain that position if the crop returned only text.
  for (const { key, move } of declarations) {
    if (move && confirmed.includes(key)) (data.title_field_boxes ??= {})[key] ??= move.box_2d;
  }
  const cells = new Set(read.bom_items?.length ? data.bom_items.flatMap(row =>
    [row.seq, row.name, row.part_number, row.material, row.version, row.unit_weight, row.notes, String(row.quantity)].map(norm)) : []);
  function matches(text: string, box: Box2D) {
    if (!validBox(box) || !norm(text)) return false;
    const value = norm(text).replace(/^标题栏[-·]/, '').replace(/\(投影法(?:声明|标志|标识)?\)$/, '');
    if (boms.some(r => containsCenter(r.box_2d, box)) && cells.has(value)) return true;
    return confirmed.some(key => {
      const regions = isLogoField(key) && logos.length ? logos : titles;
      if (regions.length !== 1 || !containsCenter(regions[0].box_2d, box)) return false;
      const label = titleLabels[key];
      const raw = value.startsWith(label) ? value.slice(label.length).replace(/^:/, '') : value;
      return value === norm(data.title_block[key]) || norm(data.title_block[key]) === (key === 'weight' ? numericField(raw) : raw);
    });
  }
  const copies = data.standalone_texts.filter(n => matches(n.text, n.box_2d));
  if (copies.length) {
    data.standalone_texts = data.standalone_texts.filter(n => !copies.includes(n));
    data.layout_regions = data.layout_regions.filter(r => r.region_type !== '独立说明区' ||
      !copies.some(n => containsCenter(r.box_2d, n.box_2d) && containsCenter(pad(n.box_2d, 5), r.box_2d)));
  }
  // Native CAD dimensions have their own measured positions and must survive.
  if (!cad) data.semantic_dimensions = data.semantic_dimensions.filter(d => !matches(d.value, d.box_2d));
}

import { containsCenter, pad, validBox, type PageGeometry } from '../src/lib/pageGeometry.ts';
import type { Box2D, DrawingExtractionResult, LayoutRegion } from '../src/types/drawing.ts';

// Keep extraction, full-page audit and local readback on the same counting rule.
export const declarationRules = '图签格内的投影法（projection_method）和一般公差（general_tolerance）归标题栏，只取字段值。图签固定信息、企业徽标及其文字不算独立说明，只有这些时独立说明为零项。图签外单独印出的标准声明、用途、订单和数量说明仍逐项核对，同文不同位置不能合并。';

export function isLogoRegion(r: LayoutRegion) {
  if (r.region_type !== '独立说明区') return false;
  const label = r.label.replace(/\s/g, '').replace(/区$/, '');
  return /^(徽标|商标|logo)$/i.test(label) ||
    /^(企业|公司|厂商|图签|独立|单位|品牌)(徽标|标识|标志|商标|logo)$/i.test(label);
}

const fields = [
  { key: 'projection_method', label: '投影法', heading: /^(投影法|投影方式)$/, value: /^第[一三13]角(?:画|投影)?法$/ },
  { key: 'general_tolerance', label: '一般公差', heading: /^(一般公差|未注公差)$/, value: /^(?:ISO2768|GB\/?T1804|DINISO2768)(?:-[fmcv](?:[HKL])?)?$/i },
] as const;
const norm = (s = '') => s.normalize('NFKC').replace(/\s/g, '');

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

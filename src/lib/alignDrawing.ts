import type { Box2D, DrawingExtractionResult, LayoutRegion, LayoutRegionType } from '../types/drawing';
import { containsCenter, pad, union, validBox, type PageGeometry, type TextAnchor } from './pageGeometry.ts';
import { measurementText } from './searchValues.ts';

const area = (a: Box2D) => (a[2] - a[0]) * (a[3] - a[1]);
const overlap = (a: Box2D, b: Box2D) =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const gap = (a: Box2D, b: Box2D) => Math.hypot(
  Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3])
);
const distance = (a: Box2D, b: Box2D) =>
  Math.hypot(a[0] + a[2] - b[0] - b[2], a[1] + a[3] - b[1] - b[3]) / 2;
const isTable = (r: LayoutRegion) => ['标题栏', '明细栏', '工程附表'].includes(r.region_type);
const isLogo = (s: string) => /徽标|标志|(?:公司|厂商|企业)标识|商标|logo/i.test(s);

// A disconnected mark should never light up an arbitrary distant view or a table.
export function findEnclosingRegion(box: Box2D | undefined, regions: LayoutRegion[], preferred?: LayoutRegionType[]) {
  if (!validBox(box)) return;
  return regions.filter(r => validBox(r.box_2d) && (!preferred || preferred.includes(r.region_type))
    && (containsCenter(r.box_2d, box) || overlap(r.box_2d, box) >= area(box) * 0.4))
    .sort((a, b) => overlap(b.box_2d, box) - overlap(a.box_2d, box) || area(a.box_2d) - area(b.box_2d))[0];
}

// Use the model for meaning and separation. Trust connected ink only when it
// corresponds to one region, never when a grid joins several adjacent tables.
export function alignLayout(regions: LayoutRegion[], geometry: PageGeometry) {
  const { blocks, texts } = geometry;
  const titleLabels = texts.filter(t => /^(图号|图名|比例|材料|图幅|设计|制图|审核|版次|DRAWING NO\.?|SCALE|MATERIAL)$/i.test(t.text));
  // A printed stamp may share the table border, but has no text runs. Only
  // associate it when both the title grid and a unique interior graphic exist.
  const grids = titleLabels.length < 3 ? [] : blocks.filter(b =>
    area(b) < 220000 && titleLabels.filter(t => containsCenter(b, t.box)).length >= 3);
  const grid = grids.length === 1 ? grids[0] : undefined;
  const logos = grid && regions.some(r => r.region_type === '独立说明区' && isLogo(r.label))
    ? blocks.filter(b => b !== grid && overlap(b, grid) === area(b) && area(b) > area(grid) * 0.035 &&
      !texts.some(t => containsCenter(b, t.box))) : [];
  const logo = logos.length === 1 ? logos[0] : undefined;
  return regions.map(region => {
    const box = region.box_2d;
    if (!validBox(box)) return region;
    const view = region.region_type === '视图区';
    if (logo && region.region_type === '独立说明区' && isLogo(region.label) &&
        area(logo) > area(box) * 0.35 && area(logo) < area(box) * 2) return { ...region, box_2d: pad(logo, 2) };
    let best: Box2D | undefined, score = 0;
    for (const block of blocks) {
      const common = overlap(box, block);
      const iou = common / (area(box) + area(block) - common);
      const title = region.region_type === '标题栏' && block === grid && gap(box, block) < 70 && area(block) < area(box) * 2;
      if (!title && iou < (view ? 0.18 : 0.58)) continue;
      if (view && Math.max(block[2] - block[0], block[3] - block[1]) < 40) continue;
      const shared = regions.some(other => {
        if (other === region || !validBox(other.box_2d)) return false;
        const covered = overlap(other.box_2d, block), otherArea = area(other.box_2d);
        if (covered <= 0.55 * Math.min(area(block), otherArea)) return false;
        if (isTable(other)) return true;
        return other.region_type === region.region_type &&
          (area(block) >= otherArea || covered / otherArea >= common / area(box));
      });
      if (shared) continue;
      const rank = iou + (title ? 1 : 0);
      if (rank > score) {
        best = block;
        score = rank;
      }
    }
    if (!best) return region;
    // Keep detached captions, centre lines and separate parts of a view.
    let fitted = best;
    if (view) {
      for (const part of blocks) {
        if (containsCenter(box, part) && gap(best, part) < 45 && area(part) < area(best) * 0.45 &&
            overlap(part, box) >= area(part) * 0.55) fitted = union(fitted, part);
      }
      if (area(fitted) < area(box) * 0.42) return region;
    } else if (region.region_type === '标题栏' && best === grid && logo) {
      const firstLabel = Math.min(...texts.filter(t => containsCenter(grid, t.box)).map(t => t.box[1]));
      if (logo[3] < firstLabel && firstLabel - logo[3] < 35) {
        fitted = [best[0], Math.round((firstLabel + logo[3]) / 2), best[2], best[3]];
      }
    } else if (isTable(region)) {
      // A separately labelled stamp or logo often shares the title grid.
      if (regions.some(r => r.region_type === '独立说明区' && containsCenter(best!, r.box_2d) &&
          !containsCenter(box, r.box_2d))) {
        fitted = [best[0], Math.max(best[1], box[1]), best[2], best[3]];
      }
    }
    return { ...region, box_2d: pad(fitted, view ? 4 : 2) };
  });
}

function key(text: string) {
  return measurementText(text).replace(/[×*]/g, 'X').replace(/(\d)\.0+(?!\d)/g, '$1')
    .replace(/(\.\d*?[1-9])0+(?!\d)/g, '$1').replace(/MM$/, '');
}

// Some PDF writers emit a nominal value, both signs, then both deviations
// as separate runs. Join only adjacent runs when the entire value agrees.
function textIndex(texts: TextAnchor[]) {
  const index = new Map<string, { box: Box2D; start: number; end: number; prefix?: Box2D }[]>();
  const keys = texts.map(t => key(t.text));
  for (const [start, anchor] of texts.entries()) {
    let box = anchor.box;
    for (let end = start; end < Math.min(start + 6, texts.length); end++) {
      if (end > start) {
        if (gap(box, texts[end].box) > 12) break;
        box = union(box, texts[end].box);
      }
      const parts = keys.slice(start, end + 1);
      // Never invent "125" from unrelated neighbouring numbers "12" and "5".
      if (end > start && parts.every(s => /^\d+(\.\d+)?$/.test(s))) continue;
      if (parts.length === 3 && /-$/.test(parts[0]) && parts[1] === '0' && /^0\./.test(parts[2])) {
        // An unsigned upper zero followed by a minus printed on the nominal run.
        parts[0] = parts[0].slice(0, -1);
        parts[1] = '|0|-';
      } else if (parts.length >= 4 && /^[+-]$/.test(parts.at(-3)!) && /[+-]$/.test(parts.at(-4)!)) {
        [parts[parts.length - 3], parts[parts.length - 2]] = [parts.at(-2)!, parts.at(-3)!];
      }
      const label = parts.join('');
      if (!label) continue;
      const matches = index.get(label) ?? [];
      matches.push({ box, start, end, prefix: anchor.prefix });
      index.set(label, matches);
    }
  }
  return index;
}

function matchTexts(items: { value: string; box_2d: Box2D }[], index: ReturnType<typeof textIndex>,
  excluded: LayoutRegion[], refs: unknown[] = [], fixed?: ReadonlySet<number>) {
  const pairs = items.flatMap(({ value, box_2d }, i) => {
    const label = key(value.replace(/^([\d.,]+)\s+0(?:[.,]0+)?\s*[-−]\s*(0[.,]\d+)$/, '$1|0|-$2')
      .replace(/^([\d.,]+)\s*[-−]\s*(0[.,]\d+)\s+0(?:[.,]0+)?$/, '$1|0|-$2'))
      .replace(/([+-]\d+(?:\.\d+)?)[/^](?=[+-]?\d)/g, '$1');
    // A diameter glyph can be drawn as paths instead of a text character.
    const variants = [label];
    if (/^Φ\d/.test(label)) variants.push(label.slice(1));
    const matches = variants.flatMap((v, penalty) => (index.get(v) ?? []).flatMap(candidate => {
      if (excluded.some(r => containsCenter(r.box_2d, candidate.box))) return [];
      // Reserve the PDF run under a measured CAD label. A missing run must
      // not let this label consume another occurrence elsewhere on the page.
      const measured = fixed?.has(i);
      if (measured && !containsCenter(box_2d, candidate.box)) return [];
      const cited = refs[i] === candidate.start;
      const center = validBox(box_2d) ? distance(box_2d, candidate.box) : 0;
      const delta = validBox(box_2d) ? Math.min(center, gap(box_2d, candidate.box) + 0.5 * center) : 0;
      if (delta > (cited ? 325 : 230)) return [];
      const box = penalty && candidate.prefix ? union(candidate.prefix, candidate.box) : candidate.box;
      const score = (validBox(box_2d) || cited ? delta : 300) + penalty * 12 - (cited ? 45 : 0);
      return [{ ...candidate, box, i, score, cited, measured }];
    }));
    if (!validBox(box_2d) && matches.length > 1) return matches.filter(m => m.cited);
    return matches;
  });
  // One printed occurrence can support only one result. Give the most
  // confident local matches first choice, independently of JSON row order.
  const used = new Set<number>(), boxes = new Map<number, Box2D>();
  pairs.sort((a, b) => Number(!!b.measured) - Number(!!a.measured) || a.score - b.score);
  for (const { start, end, i, box } of pairs) {
    if (boxes.has(i)) continue;
    const ids = Array.from({ length: end - start + 1 }, (_, k) => start + k);
    if (ids.some(k => used.has(k))) continue;
    ids.forEach(k => used.add(k));
    boxes.set(i, box);
  }
  fixed?.forEach(i => boxes.set(i, items[i].box_2d));
  return boxes;
}

interface AlignmentOptions {
  pdfRefs?: unknown[];
  fixedDimensions?: ReadonlySet<number>;
  fixedNotes?: ReadonlySet<number>;
}

export function alignDrawing(data: DrawingExtractionResult, geometry: PageGeometry,
  { pdfRefs, fixedDimensions, fixedNotes }: AlignmentOptions = {}): DrawingExtractionResult {
  const regions = alignLayout(data.layout_regions, geometry);
  const tables = regions.filter(isTable);
  const views = regions.filter(r => r.region_type === '视图区' && validBox(r.box_2d));
  const index = textIndex(geometry.texts);
  const dims = matchTexts(data.semantic_dimensions, index, tables, pdfRefs, fixedDimensions);
  const notes = matchTexts(data.standalone_texts.map(t => ({ value: t.text, box_2d: t.box_2d })), index, [], [], fixedNotes);
  data.standalone_texts.forEach((note, i) => {
    if (notes.has(i)) return;
    const j = data.layout_regions.findIndex(r => r.region_type === '独立说明区' &&
      validBox(note.box_2d) && overlap(r.box_2d, note.box_2d) > area(note.box_2d) * 0.75 && isLogo(r.label));
    if (j >= 0 && regions[j] !== data.layout_regions[j]) notes.set(i, regions[j].box_2d);
  });
  const bounds = new Map<LayoutRegion, Box2D>();
  for (const box of dims.values()) {
    const nearest = views.map(view => ({ view, gap: gap(box, view.box_2d) })).sort((a, b) => a.gap - b.gap);
    const first = nearest[0];
    if (!first || first.gap > 45 || (nearest[1] && nearest[1].gap < first.gap + 8)) continue;
    bounds.set(first.view, union(bounds.get(first.view) ?? first.view.box_2d, pad(box, 3)));
  }
  const missed = data.semantic_dimensions.filter((_, i) => !dims.has(i));
  const warn = pdfRefs && missed.length && dims.size >= Math.max(2, missed.length * 2);
  return {
    ...data,
    positioningVersion: 1,
    ...(warn ? {
      review_notes: [...(data.review_notes ?? []), missed.length + ' 项标注未匹配到 PDF 原文，位置待核。' +
        missed.slice(0, 4).map(d => d.value.slice(0, 32)).join('、')],
    } : {}),
    layout_regions: regions.map(r => bounds.has(r) ? { ...r, box_2d: bounds.get(r)! } : r),
    semantic_dimensions: data.semantic_dimensions.map((d, i) => dims.has(i) ? { ...d, box_2d: dims.get(i)! } : d),
    standalone_texts: data.standalone_texts.map((t, i) => notes.has(i) ? { ...t, box_2d: notes.get(i)! } : t),
    other_tables: data.other_tables.map(t => {
      const matches = tables.filter(r => r.region_type === '工程附表' && r.label === t.table_name);
      const region = matches.length === 1 ? matches[0] : findEnclosingRegion(t.box_2d, matches);
      return region ? { ...t, box_2d: region.box_2d } : t;
    }),
  };
}

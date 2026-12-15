import type { Box2D, DrawingExtractionResult, LayoutRegion, LayoutRegionType } from '../types/drawing';
import { containsCenter, pad, union, validBox, type PageGeometry, type TextAnchor } from './pageGeometry.ts';
import { measurementText } from './searchValues.ts';
import { isLogoRegion } from './titleFields.ts';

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
const isLogo = (s: string) => /徽标|标志|(?:公司|厂商|企业|独立|图签)标识|商标|logo/i.test(s);

// A disconnected mark should never light up an arbitrary distant view or a table.
export function findEnclosingRegion(box: Box2D | undefined, regions: LayoutRegion[], preferred?: LayoutRegionType[]) {
  if (!validBox(box)) return;
  return regions.filter(r => validBox(r.box_2d) && (!preferred || preferred.includes(r.region_type))
    && (containsCenter(r.box_2d, box) || overlap(r.box_2d, box) >= area(box) * 0.4))
    .sort((a, b) => overlap(b.box_2d, box) - overlap(a.box_2d, box) || area(a.box_2d) - area(b.box_2d))[0];
}

export const positioningVersion = 3;

function titleGeometry(geometry: PageGeometry, regions: LayoutRegion[]) {
  const { blocks, texts } = geometry;
  const titleLabels = texts.filter(t => /^(图号|图名|比例|材料|图幅|设计|制图|审核|版次|DRAWING NO\.?|SCALE|MATERIAL)$/i.test(t.text));
  // A printed stamp may share the table border, but has no text runs. Only
  // associate it when both the title grid and a unique interior graphic exist.
  const grids = titleLabels.length < 3 ? [] : blocks.filter(b =>
    area(b) < 220000 && titleLabels.filter(t => containsCenter(b, t.box)).length >= 3);
  const grid = grids.length === 1 ? grids[0] : undefined;
  // A BOM can share the outer grid. Restrict evidence to the title rows in that case.
  const titles = regions.filter(r => r.region_type === '标题栏' && validBox(r.box_2d));
  const box = titles.length === 1 ? titles[0].box_2d : undefined;
  const bounds = box && (!grid || regions.some(r => r.region_type === '明细栏' && containsCenter(grid, r.box_2d)))
    ? box : grid;
  const logos = bounds && titleLabels.filter(t => containsCenter(bounds, t.box)).length >= 3
    ? blocks.filter(b => b !== grid && overlap(b, bounds) === area(b) && area(b) > area(bounds) * 0.035 &&
      !texts.some(t => containsCenter(b, t.box))) : [];
  return { grid, bounds, graphic: logos.length === 1 ? logos[0] : undefined };
}

function separateLogo(regions: LayoutRegion[], texts: TextAnchor[], { bounds, graphic }: ReturnType<typeof titleGeometry>) {
  if (!bounds || !graphic) return regions;
  const titles = regions.filter(r => r.region_type === '标题栏' && overlap(r.box_2d, pad(graphic, 2)) > 0);
  if (titles.length !== 1) return regions;
  const title = titles[0], [top, left, bottom, right] = title.box_2d;
  const fields = texts.filter(t => containsCenter(bounds, t.box));
  const first = Math.min(...fields.map(t => t.box[1]));
  // Only split a substantial, isolated left column. Never cut through printed text.
  if (graphic[0] < top || graphic[2] > bottom || graphic[2] - graphic[0] < (bottom - top) * 0.4 ||
      graphic[1] - left > 35 || graphic[3] - left > (right - left) * 0.4 ||
      first - graphic[3] < 8 || first - graphic[3] > 35) return regions;
  const edge = Math.round((first + graphic[3]) / 2) - 2;
  const result = regions.map(r => r === title ? { ...r, box_2d: [top, edge, bottom, right] as Box2D } : r);
  if (!regions.some(r => isLogoRegion(r) || (r.region_type === '独立说明区' && containsCenter(r.box_2d, graphic)))) {
    result.push({ id: title.id + '-logo', region_type: '企业徽标', label: '企业徽标', box_2d: pad(graphic, 2) });
  }
  return result;
}

// Thin projections can miss the predicted box entirely along their short axis.
// Require agreement along the long axis and unique ownership in both directions.
function recoverThinViews(regions: LayoutRegion[], blocks: Box2D[], dimensions: Box2D[] = []) {
  const owners = new Map<Box2D, LayoutRegion | undefined>();
  for (const region of regions) {
    const box = region.box_2d;
    if (region.region_type !== '视图区' || !validBox(box)) continue;
    const axis = box[2] - box[0] >= box[3] - box[1] ? 0 : 1;
    const length = box[axis + 2] - box[axis], width = area(box) / length;
    if (length < 100 || width * 4 > length) continue;
    const nearby = blocks.filter(b => {
      const span = b[axis + 2] - b[axis];
      const common = Math.min(b[axis + 2], box[axis + 2]) - Math.max(b[axis], box[axis]);
      return common >= 0.7 * Math.max(span, length) && gap(b, box) <= 65 &&
        area(b) / span >= Math.max(6, width * 0.2) && area(b) / span <= width * 1.6;
    });
    if (nearby.length !== 1) continue;
    const [block] = nearby;
    if (overlap(box, block) >= area(box) * 0.42 ||
        blocks.some(b => b !== block && overlap(box, b) > area(box) * 0.05) ||
        regions.some(r => r !== region && validBox(r.box_2d) && overlap(r.box_2d, block))) continue;
    owners.set(block, owners.has(block) ? undefined : region);
  }
  const fitted = new Map<LayoutRegion, Box2D>();
  for (const [block, owner] of owners) {
    if (!owner) continue;
    let box = pad(block, 4);
    for (const dim of dimensions) {
      if (validBox(dim) && overlap(block, dim) && !regions.some(r => r !== owner && containsCenter(r.box_2d, dim)))
        box = union(box, pad(dim, 3));
    }
    fitted.set(owner, box);
  }
  return regions.map(r => fitted.has(r) ? { ...r, box_2d: fitted.get(r)! } : r);
}

export function alignLayout(regions: LayoutRegion[], geometry: PageGeometry, title = titleGeometry(geometry, regions)) {
  const { blocks, texts } = geometry;
  const { grid } = title;
  const logo = regions.some(isLogoRegion) ? title.graphic : undefined;
  regions = recoverThinViews(regions, blocks);
  const aligned = regions.map(region => {
    const box = region.box_2d;
    if (!validBox(box)) return region;
    const view = region.region_type === '视图区';
    if (logo && isLogoRegion(region) &&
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
    } else if (isTable(region)) {
      // A separately labelled stamp or logo often shares the title grid.
      if (regions.some(r => (r.region_type === '独立说明区' || isLogoRegion(r)) && containsCenter(best!, r.box_2d) &&
          !containsCenter(box, r.box_2d))) {
        fitted = [best[0], Math.max(best[1], box[1]), best[2], best[3]];
      }
    }
    return { ...region, box_2d: pad(fitted, view ? 4 : 2) };
  });
  return separateLogo(aligned, texts, title);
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
  excluded: LayoutRegion[], refs: unknown[] = [], fixed?: ReadonlySet<number>, boundaries: LayoutRegion[] = []) {
  const pairs = items.flatMap(({ value, box_2d }, i) => {
    const label = key(value.replace(/^([\d.,]+)\s+0(?:[.,]0+)?\s*[-−]\s*(0[.,]\d+)$/, '$1|0|-$2')
      .replace(/^([\d.,]+)\s*[-−]\s*(0[.,]\d+)\s+0(?:[.,]0+)?$/, '$1|0|-$2'))
      .replace(/([+-]\d+(?:\.\d+)?)[/^](?=[+-]?\d)/g, '$1');
    // A diameter glyph can be drawn as paths instead of a text character.
    const variants = [label];
    if (/^Φ\d/.test(label)) variants.push(label.slice(1));
    const matches = variants.flatMap((v, penalty) => (index.get(v) ?? []).flatMap(candidate => {
      if (excluded.some(r => containsCenter(r.box_2d, candidate.box))) return [];
      // A text layer may contain only one of two identical printed notes.
      // Do not pull a separate note into the title or vice versa.
      if (validBox(box_2d) && boundaries.some(r =>
        containsCenter(r.box_2d, box_2d) !== containsCenter(r.box_2d, candidate.box))) return [];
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

// Model descriptions may include the column heading or a parenthetical explanation.
// Match only a complete value inside the title, never a substring in another view.
function titleValue(text: string, fields: TextAnchor[]) {
  const value = measurementText(text).replace(/\((?:投影法|投影方式)(?:声明|标志|标识)?\)$/, '');
  const match = /^(投影法|一般公差|设备名称|图纸类别|发布日期|重量):?(.+)$/.exec(value);
  const label = match?.[1], content = match?.[2] ?? value;
  if (!label && !/^第[一三]角(?:画)?法$/.test(content)) return;
  const weight = label === '重量' && /^(\d+(?:\.\d+)?)KG$/.exec(content);
  const hits = fields.filter(t => measurementText(t.text) === (weight ? weight[1] : content));
  if (hits.length !== 1) return;
  const box = hits[0].box;
  if (label && !fields.some(t => measurementText(t.text) === label && gap(t.box, box) <= (weight ? 65 : 15))) return;
  if (weight) {
    const units = fields.filter(t => measurementText(t.text) === 'KG' && t.box[1] >= box[3] &&
      t.box[1] - box[3] <= 65 && Math.abs(t.box[0] - box[0]) < 8);
    if (units.length !== 1) return;
    return union(box, units[0].box);
  }
  return box;
}

export function alignDrawing(data: DrawingExtractionResult, geometry: PageGeometry,
  { pdfRefs, fixedDimensions, fixedNotes }: AlignmentOptions = {}): DrawingExtractionResult {
  const title = titleGeometry(geometry, data.layout_regions);
  const upgrading = !!data.positioningVersion;
  const previous = data.positioningVersion === 1
    ? recoverThinViews(data.layout_regions, geometry.blocks, data.semantic_dimensions.map(d => d.box_2d))
    : data.layout_regions;
  const regions = upgrading ? separateLogo(previous, geometry.texts, title)
    : alignLayout(data.layout_regions, geometry, title);
  const tables = regions.filter(isTable);
  const views = regions.filter(r => r.region_type === '视图区' && validBox(r.box_2d));
  const index = textIndex(geometry.texts);
  const printed = matchTexts(data.standalone_texts.map(t => ({ value: t.text, box_2d: t.box_2d })),
    index, [], [], fixedNotes, regions.filter(r => isTable(r) || isLogoRegion(r)));
  // Older results may contain measured CAD positions. Do not rematch their dimensions.
  const notes = new Map<number, Box2D>(upgrading ? [] : printed);
  const types = new Map<number, string>();
  const titles = tables.filter(r => r.region_type === '标题栏');
  if (titles.length === 1) {
    const box = titles[0].box_2d;
    const fields = geometry.texts.filter(t => containsCenter(box, t.box));
    data.standalone_texts.forEach((note, i) => {
      if (printed.has(i) || !validBox(note.box_2d) || !overlap(box, note.box_2d)) return;
      const value = titleValue(note.text, fields);
      if (!value || gap(note.box_2d, value) >= 70 ||
          [...printed.values(), ...notes.values()].some(b => containsCenter(b, value))) return;
      notes.set(i, value);
      if (/第[一三]角(?:画)?法/.test(note.text)) types.set(i, '标准声明');
    });
  }
  // A logo caption may have no separate layout region or searchable text run.
  const graphic = title.graphic;
  if (graphic && regions.some(r => (r.region_type === '标题栏' || isLogo(r.label)) && containsCenter(r.box_2d, graphic))) {
    const captions = data.standalone_texts.flatMap(({ type, text, box_2d }, i) =>
      !printed.has(i) && (type === '图签说明' || type === '图框标注') && (isLogo(text) || /^[A-Z]+(?: +[A-Z]+)+$/.test(text)) &&
      validBox(box_2d) && overlap(box_2d, graphic) > area(graphic) * 0.15 &&
      area(box_2d) < area(graphic) * 3 ? [i] : []);
    if (captions.length === 1) notes.set(captions[0], pad(graphic, 2));
  }
  const logos = regions.filter(isLogoRegion);
  const alignedNotes = () => data.standalone_texts.map((t, i) => {
    const box = notes.get(i) ?? t.box_2d;
    const logo = !fixedNotes?.has(i) && validBox(box) && ['图签说明', '图框标注'].includes(t.type) &&
      logos.some(r => overlap(r.box_2d, box) >= Math.max(area(box), area(r.box_2d)) * 0.8);
    return logo || notes.has(i) ? { ...t, type: logo ? '独立标识' : types.get(i) ?? t.type, box_2d: box } : t;
  });
  if (upgrading) {
    return {
      ...data, positioningVersion, layout_regions: regions,
      standalone_texts: alignedNotes(),
    };
  }
  const dims = matchTexts(data.semantic_dimensions, index, tables, pdfRefs, fixedDimensions);
  data.standalone_texts.forEach((note, i) => {
    if (notes.has(i)) return;
    const j = data.layout_regions.findIndex(r => isLogoRegion(r) &&
      validBox(note.box_2d) && overlap(r.box_2d, note.box_2d) > area(note.box_2d) * 0.75);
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
    positioningVersion,
    ...(warn ? {
      review_notes: [...(data.review_notes ?? []), missed.length + ' 项标注未匹配到 PDF 原文，位置待核。' +
        missed.slice(0, 4).map(d => d.value.slice(0, 32)).join('、')],
    } : {}),
    layout_regions: regions.map(r => bounds.has(r) ? { ...r, box_2d: bounds.get(r)! } : r),
    semantic_dimensions: data.semantic_dimensions.map((d, i) => dims.has(i) ? { ...d, box_2d: dims.get(i)! } : d),
    standalone_texts: alignedNotes(),
    other_tables: data.other_tables.map(t => {
      const matches = tables.filter(r => r.region_type === '工程附表' && r.label === t.table_name);
      const region = matches.length === 1 ? matches[0] : findEnclosingRegion(t.box_2d, matches);
      return region ? { ...t, box_2d: region.box_2d } : t;
    }),
  };
}

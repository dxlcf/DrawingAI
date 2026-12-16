import type {
  Box2D,
  DrawingExtractionResult,
  LayoutRegion,
  OtherTable,
  TitleBlock,
} from '../src/types/drawing.ts';

export interface Label {
  id: string;
  knownTitle: (keyof TitleBlock)[];
  expected: DrawingExtractionResult;
  status: string;
}

export function norm(s: unknown) {
  return String(s ?? '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s\u200b]/g, '')
    .replace(/[Ø∅]/g, 'Φ')
    .replace(/[×＊]/g, '*')
    .replace(/[–－]/g, '-');
}
export type Counts = { hit: number; predicted: number; expected: number };
export function compare(gold: string[], predicted: string[]): Counts {
  const pool = new Map<string, number>();
  for (const v of gold) pool.set(v, (pool.get(v) || 0) + 1);
  let hit = 0;
  for (const p of predicted) {
    const n = pool.get(p) || 0;
    if (n > 0) {
      hit++;
      pool.set(p, n - 1);
    }
  }
  return { hit, predicted: predicted.length, expected: gold.length };
}

export function iou(a: Box2D, b: Box2D) {
  const area = (r: Box2D) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);
  const overlap = area([
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ]);
  return overlap / (area(a) + area(b) - overlap || 1);
}
export function kind(r: LayoutRegion) {
  return r.region_type === '视图区'
    ? 'view'
    : ['标题栏', '明细栏', '工程附表'].includes(r.region_type)
      ? 'table'
      : 'note';
}
// Maximum one-to-one matching at a fixed IoU threshold.
export function layout(gold: LayoutRegion[], pred: LayoutRegion[], threshold = 0.5): Counts {
  const adj = gold.map((g) =>
    pred.flatMap((p, j) => (kind(g) === kind(p) && iou(g.box_2d, p.box_2d) >= threshold ? [j] : []))
  );
  const matched = new Map<number, number>();
  function assign(i: number, used: Set<number>): boolean {
    for (const j of adj[i]) {
      if (used.has(j)) continue;
      used.add(j);
      if (!matched.has(j) || assign(matched.get(j)!, used)) {
        matched.set(j, i);
        return true;
      }
    }
    return false;
  }
  gold.forEach((_, i) => assign(i, new Set()));
  return { hit: matched.size, predicted: pred.length, expected: gold.length };
}
function bom(result: DrawingExtractionResult, core: boolean) {
  return result.bom_items.map((b) =>
    JSON.stringify(
      (core
        ? [b.seq, b.name, b.material, b.quantity]
        : [b.seq, b.name, b.material, b.quantity, b.part_number, b.unit_weight, b.notes]
      ).map(norm)
    )
  );
}
function tableType(t: OtherTable) {
  const name = norm(t.table_type + t.table_name);
  if (
    /管口.*明细|管口.*材料/.test(name) ||
    (t.headers.some((h) => norm(h) === '管口符号') && t.headers.some((h) => norm(h) === '数量'))
  )
    return '管口明细栏';
  if (/管口|接口/.test(name)) return '管口表';
  if (/设计|技术特性|参数|性能/.test(name)) return '设计数据表';
  return norm(t.table_name);
}
function tableRows(tables: OtherTable[]) {
  // Compare complete nonblank rows, including column positions. Keep repeated rows.
  return tables.flatMap((t) =>
    t.rows
      .filter((r) => r.some(norm))
      .map((r) => {
        const values = r.map(norm);
        while (values.at(-1) === '') values.pop();
        return JSON.stringify([tableType(t), ...values]);
      })
  );
}
function grams(texts: string[]) {
  // Pool adjacent character pairs to give partial credit for OCR and line grouping.
  return texts.flatMap((s) => {
    const value = Array.from(norm(s));
    return value.length < 2 ? value : value.slice(1).map((ch, i) => value[i] + ch);
  });
}
export function measure(label: Label, result: DrawingExtractionResult) {
  const gold = label.expected;
  const titleHit = label.knownTitle.filter(
    (k) => norm(gold.title_block[k]) === norm(result.title_block[k])
  ).length;
  const global = (r: DrawingExtractionResult) => r.standalone_texts.map((t) => t.text);
  const captions = (r: DrawingExtractionResult) =>
    r.semantic_dimensions.filter((d) => d.category === '视图标识').map((d) => norm(d.value));
  return {
    title: { hit: titleHit, expected: label.knownTitle.length, predicted: label.knownTitle.length },
    bomCore: compare(bom(gold, true), bom(result, true)),
    bomFull: compare(bom(gold, false), bom(result, false)),
    tables: compare(tableRows(gold.other_tables), tableRows(result.other_tables)),
    technical: compare(grams(gold.technical_requirements), grams(result.technical_requirements)),
    technicalExact: compare(gold.technical_requirements.map(norm), result.technical_requirements.map(norm)),
    standalone: compare(grams(global(gold)), grams(global(result))),
    caption: compare(captions(gold), captions(result)),
    layout: layout(gold.layout_regions, result.layout_regions),
  };
}
export type Metrics = ReturnType<typeof measure>;
export function aggregate(rows: Metrics[]) {
  return Object.fromEntries(
    (Object.keys(rows[0]) as (keyof Metrics)[]).map((key) => {
      const count = rows.reduce(
        (sum, m) => ({
          hit: sum.hit + m[key].hit,
          predicted: sum.predicted + m[key].predicted,
          expected: sum.expected + m[key].expected,
        }),
        { hit: 0, predicted: 0, expected: 0 }
      );
      const { hit, predicted, expected } = count;
      const ratio = (a: number, b: number) => (b ? Number(((100 * a) / b).toFixed(2)) : null);
      const score = ['title', 'caption'].includes(key)
        ? ratio(hit, expected)
        : ratio(2 * hit, predicted + expected);
      return [key, { ...count, score }];
    })
  );
}

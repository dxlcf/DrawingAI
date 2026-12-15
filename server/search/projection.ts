import { createHash } from 'node:crypto';
import type { Box2D, DrawingRecord } from '../../src/types/drawing.ts';
import { canonical, dimensionParts } from '../../src/lib/searchValues.ts';
export { canonical, dimensionParts, materialParts } from '../../src/lib/searchValues.ts';
import type { Evidence } from '../../src/types/search.ts';
import type { Mark } from '../dwg.ts';

export function digest(input: string) {
  return createHash('sha256').update(input).digest('hex');
}
export function uuid(input: string) {
  const h = digest(input);
  return [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-');
}

// Keep full identifiers in addition to words. Encode punctuation into an FTS-safe token.
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
export function tokens(value: string) {
  const words: string[] = [];
  const input = value
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/[Ø∅⌀]/g, 'Φ');
  for (const s of input.match(
    /(?:GB\s*\/\s*T\s*|[ΦA-Z0-9]+)[A-Z0-9Φ./-]*\d[A-Z0-9./-]*|[A-ZΦ0-9]+|[\p{Script=Han}]+/gu
  ) || []) {
    if (/^\p{Script=Han}/u.test(s)) {
      for (const { segment } of segmenter.segment(s)) if (segment.length > 1) words.push(segment);
      for (let i = 1; i < s.length; i++) words.push(s.slice(i - 1, i + 1));
      if (s.length === 1) words.push(s);
    } else {
      const key = canonical(s);
      words.push(...(key.match(/[A-ZΦ0-9]+/g) || []));
      if (/[^A-ZΦ0-9]/.test(key)) words.push('id' + Buffer.from(key).toString('hex'));
    }
  }
  return words.filter((w) => w.length <= 160);
}

export function validBox(box?: Box2D): box is Box2D {
  return (
    !!box &&
    box.length === 4 &&
    box.every((x) => Number.isFinite(x) && x >= 0 && x <= 1000) &&
    box[0] < box[2] &&
    box[1] < box[3]
  );
}
export type IndexEvidence = Omit<Evidence, 'drawing' | 'version' | 'page'>;
export interface Chunk {
  key: string;
  kind: string;
  region: string;
  body: string;
  refs: string[];
  embed: boolean;
}
export function projectContent(r: DrawingRecord, pageId: string, cad: Mark[]) {
  const e = r.extraction,
    t = e.title_block;
  const evidence: IndexEvidence[] = [],
    chunks: Chunk[] = [];
  const name = t.part_name || t.part_number || '';
  function item(source: string, target: string, label: string, raw: string, box?: Box2D) {
    const id = digest(pageId + '|' + source).slice(0, 24);
    evidence.push({ id, source, target, label, raw, box: validBox(box) ? box : undefined });
    return id;
  }
  function chunk(kind: string, key: string, region: string, values: string[], refs: string[], embed = true) {
    const body = values.filter(Boolean).join('｜');
    if (body.trim()) chunks.push({ key, kind, region, body, refs, embed });
  }
  const regions = e.layout_regions || [];
  const regionBox = (type: string) => regions.find((x) => x.region_type === type && validBox(x.box_2d))?.box_2d;
  const labels: Record<string, string> = {
    part_number: '图号',
    part_name: '图名',
    material: '材料',
    version: '版次',
    scale: '比例',
    sheet_size: '图幅',
    designer: '设计人',
    projection_method: '投影法',
    general_tolerance: '一般公差',
  };
  const titles = Object.entries(t)
    .filter(([k, v]) => labels[k] && v)
    .map(([key, v]) => {
      const box = e.title_field_boxes?.[key as keyof typeof t];
      return item('title_block.' + key, 'title:' + key, labels[key], String(v), validBox(box) ? box : regionBox('标题栏'));
    });
  const flags = e.flags;
  const tags = [
    ...(flags?.drawing_category || []),
    ...(flags?.material_tags || []),
    ...(flags?.process_and_precision_flags || []),
  ];
  const summary = item(
    'flags.summary',
    '',
    '图纸概览',
    [...tags, flags?.summary].filter(Boolean).join(' · ') || name || r.fileName
  );
  chunk(
    'overview',
    'summary',
    '标题栏',
    [name, t.part_number, t.version, t.material,
      t.projection_method ? '投影法 ' + t.projection_method : '',
      t.general_tolerance ? '一般公差 ' + t.general_tolerance : '',
      ...tags, ...regions.map((x) => x.label), flags?.summary],
    [...titles, summary]
  );
  chunk(
    'metadata',
    'file',
    '标题栏',
    [r.relativePath || r.fileName, t.designer, t.scale, t.sheet_size],
    titles,
    false
  );
  const views = regions.filter((x) => x.region_type === '视图区' && validBox(x.box_2d));
  regions.forEach((reg, i) => {
    const ref = item('layout_regions[' + i + ']', reg.id, reg.region_type, reg.label, reg.box_2d);
    chunk('layout', 'region:' + i, reg.region_type, [reg.region_type, reg.label], [ref], false);
  });
  (e.technical_requirements || []).forEach((raw, i) => {
    const ref = item(
      'technical_requirements[' + i + ']',
      'tech:' + i,
      '技术要求 ' + (i + 1),
      raw,
      regionBox('技术要求区')
    );
    chunk('requirement', 'req:' + i, '技术要求区', [name, '技术要求', raw], [ref]);
  });
  (e.standalone_texts || []).forEach((x, i) => {
    const ref = item('standalone_texts[' + i + ']', x.id, x.type, x.text, x.box_2d);
    chunk('note', 'note:' + i, '独立说明区', [name, x.type, x.text], [ref], !x.type?.includes('订单号'));
  });
  const bom = (e.bom_items || []).map((x, i) => {
    const raw = [x.seq, x.part_number, x.version, x.name, x.material, '×' + x.quantity, x.unit_weight, x.notes]
      .filter(Boolean)
      .join(' ');
    const ref = item('bom_items[' + i + ']', 'bom:' + x.id, '明细栏 #' + x.seq, raw, regionBox('明细栏'));
    chunk('bom', 'bom:' + i, '明细栏', [name, '物料', raw], [ref]);
    return { ref, x };
  });
  const cells: { ref: string; table: number; row: number; column: number; header: string; value: string }[] = [];
  (e.other_tables || []).forEach((table, i) => {
    table.rows.forEach((row, j) => {
      const raw = row
        .map((v, k) => v && (table.headers[k] ? table.headers[k] + ' ' : '') + v)
        .filter(Boolean)
        .join(' · ');
      const ref = item(
        'other_tables[' + i + '].rows[' + j + ']',
        table.id,
        table.table_name + ' 第 ' + (j + 1) + ' 行',
        raw,
        table.box_2d
      );
      chunk('table', 'table:' + i + ':' + j, '工程附表', [name, table.table_name, table.table_type, raw], [ref]);
      row.forEach((v, k) =>
        cells.push({ ref, table: i, row: j, column: k, header: table.headers[k] || '', value: v })
      );
    });
  });
  const groups = new Map<string, { label: string; values: string[]; refs: string[] }>();
  const dims = (e.semantic_dimensions || []).map((d, i) => {
    const box = d.box_2d;
    const matches = validBox(box)
      ? views.filter(
          ({ box_2d: [y, x, b, a] }) =>
            y * 2 <= box[0] + box[2] &&
            b * 2 >= box[0] + box[2] &&
            x * 2 <= box[1] + box[3] &&
            a * 2 >= box[1] + box[3]
        )
      : [];
    const view = matches.length === 1 ? matches[0] : undefined;
    const ref = item('semantic_dimensions[' + i + ']', d.id, d.semantic_key || d.category, d.value, box);
    const parts = dimensionParts(d);
    const key = (view?.id || 'page') + '/' + (parts.feature === '安装孔' ? '安装孔' : d.category);
    const group = groups.get(key) || { label: view?.label || '页内标注', values: [], refs: [] };
    group.refs.push(ref);
    group.values.push(
      [
        d.semantic_key,
        d.value,
        parts.quantity ? '数量 ' + parts.quantity : '',
        parts.measure,
        parts.value,
        parts.unit,
      ]
        .filter((x) => x != null && x !== '')
        .join(' ')
    );
    groups.set(key, group);
    return { ref, d, parts };
  });
  for (const group of groups.values()) {
    for (let i = 0; i < group.refs.length; i += 12)
      chunk(
        'dimension',
        'dim:' + group.refs[i],
        group.label,
        [name, group.label, ...group.values.slice(i, i + 12)],
        group.refs.slice(i, i + 12)
      );
  }
  const covered = canonical(evidence.map((x) => x.raw).join('|'));
  const seen = new Set<string>();
  const marks: Mark[] = [
    ...cad,
    ...(r.dxfTextContext || '')
      .split('\n')
      .map((text) => ({ x: NaN, y: NaN, text: text.replace(/^\[[^\]]+\]\[[^\]]+\]\s*/, '') })),
  ];
  const residual: string[] = [],
    residualIds: string[] = [];
  marks.forEach(({ text, x, y, box_2d }, i) => {
    const v = canonical(text);
    if (!v || seen.has(v)) return;
    seen.add(v);
    const ref = item('cad[' + i + ']', '', 'CAD 原文', text, box_2d ?? [
      Math.max(0, y - 8),
      Math.max(0, x - 24),
      Math.min(1000, y + 8),
      Math.min(1000, x + 24),
    ]);
    if (!covered.includes(v) && v.length >= 4 && /[\p{Script=Han}a-z]/iu.test(v)) {
      residual.push(text);
      residualIds.push(ref);
    } else chunk('cad', 'raw:' + i, 'CAD', [text], [ref], false);
  });
  for (let i = 0; i < residual.length; i += 8)
    chunk('cad', 'cad:' + i, 'CAD', [name, ...residual.slice(i, i + 8)], residualIds.slice(i, i + 8));
  return { tags, evidence, chunks, dims, bom, cells };
}

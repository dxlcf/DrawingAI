import { canonical } from '../../src/lib/searchValues.ts';
import { compareSpecs } from '../../src/lib/bomSpecs.ts';
import type { BomGraph, BomSheet } from '../../src/types/bom.ts';
import type { Evidence, SearchFilters, SearchTrace } from '../../src/types/search.ts';
import type { SearchEngine } from './engine.ts';
import { findPages, infer } from './filters.ts';

export function mentionedNumbers(question: string, sheets: BomSheet[]) {
  const known = new Set(sheets.map((s) => canonical(s.number)).filter(Boolean));
  const ids = new Set<string>();
  const text = question.normalize('NFKC').replace(/[‐‑‒–—−]/g, '-');
  for (const match of text.matchAll(/[a-z0-9]+(?:[._/-][a-z0-9]+)*/gi)) {
    const key = canonical(match[0]);
    const before = text.slice(0, match.index);
    if (
      /图号\s*(?:为|是|=|[:：])?\s*$/.test(before) ||
      known.has(key) ||
      (ids.size &&
        /(?:与|和|、|以及|,)\s*$/.test(before) &&
        !/^(?:M|DN|RA|R)\d+(?:\.\d+)?$/.test(key) &&
        /^(?=.*[A-Z])(?=.*\d)[A-Z0-9._/-]+$/.test(key))
    )
      ids.add(key);
  }
  return [...ids];
}

// Resolve simple comparisons directly from the same versioned fields used by retrieval.
// More complex questions (e.g. multiple criteria, processes) go to the tool loop.
export function directLookup(
  engine: SearchEngine,
  project: string,
  graph: BomGraph,
  question: string,
  numbers: string[],
  ui: SearchFilters,
  steps: SearchTrace[],
  ref: (e: Evidence) => string
) {
  const compareLength =
    numbers.length === 2 && /明细|父图|子图/.test(question) && /总长|长度|全长/.test(question);
  const titleOnly =
    /图名|名称|标题栏|材质|材料/.test(question) &&
    !/工艺|尺寸|公差|技术|焊|明细|子图|父图|数量|几张|多少|装配|用量|厚度|规格|相似|要求|BOM/i.test(question);
  const lengthOnly =
    numbers.length === 1 &&
    /总长|全长/.test(question) &&
    !/明细|父图|子图|公差|对比|比较|直径|材料|要求|焊|规格/.test(question);
  const automatic =
    numbers.length === 1 &&
    /自动关联/.test(question) &&
    /子图/.test(question) &&
    !/多级|间接|手动|人工|总量|为什么|原因/.test(question);
  if (!compareLength && !titleOnly && !lengthOnly && !automatic) return;
  const constraints = infer(question);
  delete constraints.number;
  const pages = findPages(engine.db, project, [ui, constraints]);
  const allowed = new Map(pages.map((p) => [p.drawing, p.id]));
  const groups = numbers.map((num) =>
    graph.sheets.filter((s) => allowed.has(s.id) && canonical(s.number) === num)
  );
  const select = engine.db.prepare('SELECT id FROM search_evidence WHERE page_id=? AND source=?');
  function field(s: BomSheet, source: string) {
    const id = select.get(allowed.get(s.id)!, source)?.id;
    if (id) return engine.evidence(project, [String(id)])[0];
  }
  const lines: string[] = [];
  if (automatic) {
    if (groups[0].length !== 1) return;
    const parent = groups[0][0];
    const links = graph.links.filter((l) => l.parent === parent.id && l.status === 'auto' && l.child);
    const count = new Set(links.map((l) => l.child)).size;
    lines.push(parent.number + ' 有 ' + count + ' 张自动关联子图，共 ' + links.length + ' 行。');
    for (const link of links) {
      const item = parent.items[link.index];
      const ev = field(parent, 'bom_items[' + link.index + ']');
      lines.push(
        '序号 ' +
          item.seq +
          ' · ' +
          item.part_number +
          ' ' +
          item.name +
          ' ×' +
          item.quantity +
          (ev ? ' ' + ref(ev) : '')
      );
    }
    steps.push({ tool: 'query_bom', detail: '按自动关联状态统计直属明细' });
  } else if (compareLength) {
    if (groups.some((g) => g.length !== 1)) return;
    const [a, b] = groups.map((g) => g[0]);
    const seq = question.match(/(?:序号|件号)\s*(\d+)/)?.[1];
    for (const [p, c] of [
      [a, b],
      [b, a],
    ]) {
      for (const [index, item] of p.items.entries()) {
        if (canonical(item.part_number) !== canonical(c.number) || (seq && seq !== item.seq)) continue;
        const check = compareSpecs(item, c.measures).find((x) => x.kind === '总长');
        if (!check) continue;
        const row = field(p, 'bom_items[' + index + ']');
        const dim = field(c, 'semantic_dimensions[' + check.child.index + ']');
        if (!row || !dim || dim.raw !== check.child.raw) continue;
        const diff = Math.abs(check.parent.value - check.child.value);
        lines.push(
          p.number +
            ' 明细序号 ' +
            item.seq +
            ' ' +
            item.name +
            ' 为 ' +
            check.parent.raw +
            ' ' +
            ref(row) +
            '，' +
            c.number +
            ' 的' +
            dim.label +
            '为 ' +
            dim.raw +
            ' ' +
            ref(dim) +
            '。' +
            (check.conflict
              ? '两处标注不一致，相差 ' + Number(diff.toFixed(6)) + ' mm，请核对尺寸口径和版本。'
              : '两处标注一致。')
        );
      }
    }
    if (!lines.length) return;
  } else {
    for (const [i, group] of groups.entries()) {
      if (!group.length) lines.push('当前筛选范围内未找到图号 ' + numbers[i] + '。');
      for (const sheet of group) {
        const heading =
          sheet.number + (group.length > 1 || /目录|路径/.test(question) ? '（' + sheet.file + '）' : '');
        if (lengthOnly) {
          const dims = (sheet.measures ?? []).filter((m) => m.kind === '总长');
          const refs = dims.flatMap((m) => {
            const ev = field(sheet, 'semantic_dimensions[' + m.index + ']');
            return ev && ev.raw === m.raw
              ? [ev.label + ' ' + ev.raw + (/mm$/i.test(ev.raw) ? ' ' : ' mm ') + ref(ev)]
              : [];
          });
          if (!refs.length) return;
          lines.push(heading + ' · ' + refs.join('、'));
        } else {
          const fields = ['part_name', 'material', ...(/版次|版本/.test(question) ? ['version'] : [])];
          const values = fields.map((key) => {
            const ev = field(sheet, 'title_block.' + key);
            return ev
              ? ev.label + ' ' + ev.raw + ' ' + ref(ev)
              : (key === 'part_name' ? '图名' : key === 'material' ? '标题栏材料' : '版次') + '未填写';
          });
          lines.push(heading + ' · ' + values.join(' · '));
        }
      }
    }
  }
  steps.push(
    { tool: 'search_structured', detail: '逐一核对 ' + numbers.length + ' 个图号' },
    { tool: 'get_evidence', detail: compareLength ? '核对明细与子图总长' : '按图纸读取对应字段' }
  );
  return lines.join('\n');
}

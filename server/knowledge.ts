import { bomKnowledge, drawingKnowledge } from '../src/lib/chat.ts';
import { expandBom } from '../src/lib/bom.ts';
import { canonical } from '../src/lib/searchValues.ts';
import { compareSpecs, itemMeasures, sheetMeasures } from '../src/lib/bomSpecs.ts';
import { relationLabels, type BomGraph, type BomSheet } from '../src/types/bom.ts';
import { mentionedNumbers } from './search/lookup.ts';

type ProjectData = ReturnType<typeof bomKnowledge>[number];
type Page = ReturnType<typeof drawingKnowledge>;

function cite(s: BomSheet, graph: BomGraph) {
  if (s.number && graph.sheets.filter((x) => canonical(x.number) === canonical(s.number)).length === 1)
    return '[图号:' + s.number + ']';
  return '[文件:' + s.file + ']';
}

export function bomFacts(q: string, graph: BomGraph, data: ProjectData) {
  const { project: p, latest_build: job } = data;
  const numbers = mentionedNumbers(q, graph.sheets);
  if (
    !numbers.length &&
    /项目|全库/.test(q) &&
    /多少|几张|几行|统计/.test(q) &&
    /已关联|需[要]?复核|待确认|明细行数|推荐数/.test(q) &&
    !/哪些|列出|分别列|清单|版本|材料|用量/.test(q)
  ) {
    const stats = Object.entries(p.statuses)
      .filter(([, n]) => n)
      .map(([label, n]) => label + ' ' + n + ' 行');
    const lines = [
      '本项目有 ' +
        p.assemblies +
        ' 张含明细的图纸，共 ' +
        p.rows +
        ' 行。已关联 ' +
        p.linked +
        ' 行，需要复核 ' +
        p.pending +
        ' 行。',
      stats.join('，') + '。',
      '当前有 ' +
        p.recommended +
        ' 行带 AI 推荐，均未确认。置信度至少 90% 的有 ' +
        p.recommended_at_least_90_percent +
        ' 行。',
    ];
    if (job)
      lines.push(
        (job.historical ? '上次构建（历史记录，不代表当前关系）' : '最近构建') + ' · ' + job.message
      );
    return lines.join('\n');
  }
  const scope = graph.sheets.filter(
    (s) =>
      s.items.length &&
      ((numbers.includes(canonical(s.number)) &&
        (numbers.length === 1 || s.items.some((item) => numbers.includes(canonical(item.part_number))))) ||
        (q.includes(s.file.split('/').at(-1)!) &&
          s.file
            .split('/')
            .slice(0, -1)
            .some((dir) => dir.length > 1 && q.includes(dir))))
  );
  if (scope.length !== 1) return;
  const root = scope[0];
  const label = cite(root, graph);
  const row = q.match(/第\s*(\d+)\s*行/)?.[1];
  const seq = q.match(/(?:序号|件号)\s*(\d+)/)?.[1];
  if ((row || seq) && /推荐|关联|匹配|规格|一致|长度|确认/.test(q)) {
    const choices = graph.links.filter(
      (l) =>
        l.parent === root.id &&
        (!row || l.index + 1 === Number(row)) &&
        (!seq || root.items[l.index].seq === seq)
    );
    if (choices.length !== 1) return;
    const link = choices[0],
      item = root.items[link.index];
    const lines = [
      `${label} 第 ${link.index + 1} 行（序号 ${item.seq}）${item.name} ${item.notes}，${relationLabels[link.status]}。`,
    ];
    if (!link.candidates.some((c) => c.conflict)) lines.push(link.reason);
    const docs = new Map(graph.sheets.map((s) => [s.id, s]));
    for (const id of new Set([...(link.child ? [link.child] : []), ...link.candidates.map((x) => x.id)])) {
      const c = link.candidates.find((x) => x.id === id);
      const doc = docs.get(id)!;
      const details = compareSpecs(item, doc.measures)
        .filter((check) => check.conflict || !c?.conflict)
        .map(
          (check) =>
            `${check.kind}明细 ${check.parent.raw}，图面 ${check.child.raw}，${check.conflict ? '不一致' : '一致'}`
        );
      const status =
        link.child === id
          ? '已关联'
          : c?.ai
            ? 'AI 推荐 ' + Math.round(c.ai.confidence * 100) + '%'
            : '规则候选';
      const evidence = c?.ai?.reason || (details.length ? details.join('。') : c?.reason);
      lines.push(status + ' ' + cite(doc, graph) + (evidence ? ' · ' + evidence : ''));
    }
    if (!link.child && ['review', 'missing', 'conflict', 'stale', 'cycle'].includes(link.status))
      lines.push(
        (link.candidates.some((c) => c.ai) ? '' : '没有有效 AI 推荐。') +
          '当前未关联，请先核对原图，不能直接确认。'
      );
    return lines.join('\n');
  }
  if (!/用量|多少件|需要多少|合计/.test(q) || !/多级|展开|逐层/.test(q)) return;
  const result = expandBom(graph, root.id);
  if (result.overflow) return '展开路径过多，请缩小到具体子装配后重试。';
  const key = (s: string) => canonical(s).replace(/[×X]/g, '*');
  const spec = key(q).match(/M\d+(?:\.\d+)?\*\d+(?:\.\d+)?/)?.[0];
  const names = new Set(
    result.rows.filter((r) => r.level && r.name && q.includes(r.name)).map((r) => r.name)
  );
  if (names.size !== 1 || numbers.length !== 1 || /材料|材质|对比|分别统计/.test(q)) return;
  const [name] = names;
  const sets = Number(q.match(/(\d+)\s*套/)?.[1] ?? 1);
  if (!Number.isSafeInteger(sets) || sets < 1) return;
  const path: string[] = [],
    lines: string[] = [];
  let total = 0;
  const leaves = new Set(graph.sheets.filter((s) => !s.items.length).map((s) => s.id));
  for (const r of result.rows) {
    path.length = r.level;
    path.push(r.level ? (r.partNumber || r.name) + ' ×' + r.quantity + '（' + r.status + '）' : label);
    if (!r.level || r.name !== name || r.link?.status === 'cycle' || (r.sheetId && !leaves.has(r.sheetId)))
      continue;
    if (
      spec &&
      !key(r.notes + ' ' + r.name)
        .match(/M\d+(?:\.\d+)?\*\d+(?:\.\d+)?/g)
        ?.includes(spec)
    )
      continue;
    total += r.totalQuantity * sets;
    lines.push(path.join(' → ') + ' · ' + r.notes + '，小计 ' + r.totalQuantity * sets + ' 件。');
  }
  if (lines.length && lines.length <= 100) {
    const review = graph.links.filter(
      (e) => e.parent === root.id && !e.child && e.candidates.some((c) => c.conflict)
    );
    return [
      '按当前关系展开 ' + sets + ' 套，' + (spec ?? '') + name + '合计 ' + total + ' 件。',
      ...lines,
      '待确认的明细保留直属用量，不继续展开候选子图。',
      ...review.map((l) => root.items[l.index].name + ' · ' + l.reason),
    ].join('\n');
  }
}

// Only answer from the selected page. Never consult a saved page behind unsaved edits.
export function pageFacts(q: string, page: Page) {
  const title = page.title_block;
  const cite = title.part_number ? '[图号:' + title.part_number + ']' : '[文件:' + page.file_name + ']';
  const heading =
    cite +
    ' ' +
    title.part_name +
    '，图号 ' +
    (title.part_number || '未填写') +
    '，标题栏材料 ' +
    (title.material || '未填写') +
    '。';
  // An assembly's overall height and a component's cut length are not interchangeable.
  // A matching pipe diameter says nothing about the requested length.
  if (/明细|备注|序号|件号/.test(q) && /长度|总长|全长/.test(q) && /图面|标注|对比|一致|相符|核对/.test(q)) {
    const seq = q.match(/(?:序号|件号)\s*(\d+)/)?.[1];
    const rows = page.bom_items.filter((r) => (seq ? r.seq === seq : r.name && q.includes(r.name)));
    if (rows.length !== 1) return;
    const item = rows[0];
    const lengths = itemMeasures(item).filter((m) => m.kind === '总长');
    const dims = sheetMeasures(page.semantic_dimensions);
    const total = dims.filter((m) => m.kind === '总长' || m.kind === '总高');
    const summary = [
      cite,
      '明细序号 ' + item.seq + ' ' + item.name + '，备注「' + (item.notes || '空白') + '」。',
      ...total.map((m) => '图面「' + m.label + ' ' + m.raw + '」。'),
    ];
    const named = total.filter((m) => m.kind === '总长' && item.name && m.label.includes(item.name));
    const check = compareSpecs(item, named).find((m) => m.kind === '总长');
    if (check) summary.push(check.conflict ? '两处长度不一致，请核对原图。' : '两处长度一致。');
    else if (!lengths.length) summary.push('未找到明确的明细长度，不能判断是否一致。');
    else summary.push('本页缺少能明确对应此件的总长标注，不能据此认定长度一致，请核对尺寸线和子图。');
    return summary.join('\n');
  }
  const marks = page.semantic_dimensions.filter(
    (d) => d.semantic_key.includes('待核') && q.match(/\d+(?:\.\d+)?/g)?.includes(d.value)
  );
  if (marks.length && /尺寸|标注|半径|壁厚/.test(q))
    return [
      heading,
      ...marks.map((d) => d.semantic_key + '，不能仅凭数值判断所标对象。'),
      ...(page.review_notes ?? []),
    ].join('\n');
  if (
    page.bom_items.length &&
    /标题栏|图签/.test(q) &&
    /明细/.test(q) &&
    /材料|用料|材质/.test(q) &&
    !/用量|合计|数量|重量/.test(q)
  ) {
    return [
      heading,
      ...(page.review_notes ?? []),
      ...page.bom_items.map(
        (item) =>
          '序号 ' +
          item.seq +
          ' · ' +
          item.name +
          ' · ' +
          (item.material || '材料未填写') +
          (item.notes ? ' · ' + item.notes : '')
      ),
    ].join('\n');
  }
  if (/序号/.test(q) && /规格/.test(q) && /数量/.test(q) && /异常|重复/.test(q) && page.bom_items.length) {
    return [
      heading,
      ...page.bom_items.map(
        (item, i) =>
          '第 ' +
          (i + 1) +
          ' 行 · 序号 ' +
          item.seq +
          ' · ' +
          item.name +
          ' · ' +
          item.notes +
          ' ×' +
          item.quantity
      ),
      ...(page.review_notes ?? []),
    ].join('\n');
  }
}

// Guard clickable references even when the model invents a plausible-looking path.
export function checkReferences(answer: string, sheets: { number: string; file: string }[]) {
  return answer.replace(/\[(图号|文件)[:：]([^\]\n]+)\]/g, (_, kind, key) => {
    const matched = sheets.filter((s) =>
      kind === '文件' ? s.file === key.trim() : canonical(s.number) === canonical(key)
    );
    if (matched.length === 1)
      return kind === '文件' ? '[文件:' + matched[0].file + ']' : '[图号:' + matched[0].number + ']';
    if (!matched.length) return '（引用未核实）';
    return '（存在重名，请核对目录）' + matched.map((s) => '[文件:' + s.file + ']').join('、');
  });
}

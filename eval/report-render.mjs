import { readFileSync, writeFileSync } from 'node:fs';
import { root, samples, resultFolder, verified, save } from './dataset.ts';
import { measure, aggregate, layout, kind, norm, compare } from './metrics.ts';
import { normalizeExtraction } from '../server/extraction.ts';
import { alignLayout } from '../src/lib/alignDrawing.ts';
import { imageGeometry } from '../server/prepare.ts';

const [name, split = 'all'] = process.argv.slice(2);
const dir = resultFolder(name);
const rows = [];
const models = new Set();
const fields = ['title', 'bomFull', 'tables', 'technicalExact', 'standaloneExact'];
const sum = (nums) => nums.reduce((a, b) => a + b, 0);
const text = (data) => data.standalone_texts.map((t) => norm(t.text));
function boxes(gold, pred) {
  const byKind = (k) =>
    layout(
      gold.filter((r) => kind(r) === k),
      pred.filter((r) => kind(r) === k),
    );
  return {
    layout: layout(gold, pred),
    strict: layout(gold, pred, 0.75),
    view: byKind('view'),
    table: byKind('table'),
    note: byKind('note'),
  };
}
for (const c of samples(split)) {
  const label = JSON.parse(verified(root + 'labels/' + c.id + '.json', c.labels).toString());
  const gold = label.expected;
  const row = { id: c.id, split: c.split };
  let size, colorRegions;
  for (const mode of ['pdf', 'color', 'mono']) {
    const base = dir + c.id + '-' + mode;
    const read = (suffix) => {
      const p = JSON.parse(readFileSync(base + suffix + '.json', 'utf8'));
      if (p.mode !== mode || p.id !== c.id || label.id !== c.id || p.dwg !== c.dwg) throw Error('不匹配 ' + base);
      models.add(p.model);
      return p;
    };
    const raw = read('-layout');
    const bytes = verified(base + '.png', raw.png);
    const dims = bytes.readUInt32BE(16) + 'x' + bytes.readUInt32BE(20);
    size ??= dims;
    if (size !== dims) throw Error('分辨率不一致 ' + base);
    const geom = await imageGeometry('data:image/png;base64,' + bytes.toString('base64'));
    if (!geom) throw Error('无法解码 ' + base);
    row[mode + 'Raw'] = { metrics: boxes(gold.layout_regions, raw.regions), blocks: geom.blocks.length };
    if (mode === 'color') colorRegions = normalizeExtraction({ layout_regions: raw.regions }).layout_regions;
    if (mode !== 'pdf') {
      const aligned = alignLayout(structuredClone(colorRegions), geom);
      row[mode + 'Aligned'] = { metrics: boxes(gold.layout_regions, aligned), blocks: geom.blocks.length };
    }
    if (mode === 'mono') continue;
    const p = read('');
    if (!p.extraction || p.png !== raw.png) throw Error('缺少匹配的解析结果 ' + base);
    const data = p.extraction;
    const metrics = {
      ...measure(label, data),
      standaloneExact: compare(text(gold), text(data)),
      ...boxes(gold.layout_regions, data.layout_regions),
    };
    const attempts = [...p.previous, p];
    const usage = attempts.flatMap((a) => a.usage);
    row[mode] = {
      metrics,
      exact: fields.every(
        (k) => metrics[k].hit === metrics[k].expected && metrics[k].hit === metrics[k].predicted,
      ),
      retries: p.previous.length,
      ms: sum(attempts.map((a) => a.ms)),
      renderMs: p.renderMs,
      calls: usage.length,
      tokens: sum(usage.map((u) => u.prompt + u.completion)),
    };
  }
  rows.push(row);
}
if (models.size !== 1) throw Error('混用了不同模型');
const summary = {};
for (const key of ['pdf', 'color', 'pdfRaw', 'colorRaw', 'monoRaw', 'colorAligned', 'monoAligned']) {
  const pages = rows.map((r) => r[key]);
  const metrics = aggregate(pages.map((p) => p.metrics));
  const total = (k) => sum(pages.map((p) => p[k]));
  const stats =
    'blocks' in pages[0]
      ? { withBlocks: pages.filter((p) => p.blocks > 0).length }
      : {
          exact: pages.filter((p) => p.exact).length,
          calls: total('calls'),
          tokens: total('tokens'),
          retries: total('retries'),
          meanMs: Math.round(total('ms') / pages.length),
          meanRender: Math.round(total('renderMs') / pages.length),
        };
  summary[key] = { ...stats, metrics };
  console.log(
    key,
    JSON.stringify(stats),
    Object.entries(metrics)
      .map(([k, v]) => k + '=' + v.score)
      .join(' '),
  );
}
// Resample entire drawings in pairs to preserve the correlation between variants.
function paired(a, b, k) {
  const f1 = (set, mode) => {
    const counts = set.map((r) => r[mode].metrics[k]);
    return (200 * sum(counts.map((c) => c.hit))) / (sum(counts.map((c) => c.predicted + c.expected)) || 1);
  };
  const diff = (set) => f1(set, b) - f1(set, a);
  let seed = 1216;
  const sample = () =>
    rows[Math.floor(((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32) * rows.length)];
  const draws = Array.from({ length: 10000 }, () => diff(rows.map(sample))).sort((a, b) => a - b);
  const deltas = rows.map((r) => diff([r]));
  return {
    a,
    b,
    k,
    delta: diff(rows),
    lo: draws[249],
    hi: draws[9749],
    wins: deltas.filter((n) => n > 0).length,
    losses: deltas.filter((n) => n < 0).length,
  };
}
const effects = [
  ['pdf', 'color'],
  ['pdfRaw', 'colorRaw'],
  ['monoRaw', 'colorRaw'],
  ['colorAligned', 'monoAligned'],
].flatMap(([a, b]) => ['layout', 'strict'].map((k) => paired(a, b, k)));
console.table(effects);
save(dir + 'scores-' + split + '.json', { model: [...models][0], summary, effects, rows });

const keys = ['pdf', 'color', 'pdfRaw', 'colorRaw', 'monoRaw', 'colorAligned', 'monoAligned'];
const csv = ['图纸,分组,方案,版面F1,严格版面F1,视图F1,表格F1,说明F1,已标内容全对,提取耗时毫秒,模型用量tokens'];
for (const row of rows) {
  for (const key of keys) {
    const result = row[key];
    const metrics = aggregate([result.metrics]);
    csv.push(
      [
        row.id,
        row.split,
        key,
        ...['layout', 'strict', 'view', 'table', 'note'].map((k) => metrics[k].score),
        result.exact,
        result.ms,
        result.tokens,
      ].join(','),
    );
  }
}
writeFileSync(dir + 'scores-' + split + '.csv', '\uFEFF' + csv.join('\r\n') + '\r\n');

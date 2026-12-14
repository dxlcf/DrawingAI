import { existsSync, readFileSync } from 'node:fs';
import { createEmptyExtraction } from '../src/types/drawing.ts';
import { root, samples, resultFolder, save, verified } from './dataset.ts';
import { aggregate, measure, type Label } from './metrics.ts';

const [name, split = 'dev'] = process.argv.slice(2);
const dir = resultFolder(name);
const rows = samples(split).map((c) => {
  const labels: Label = JSON.parse(verified(root + 'labels/' + c.id + '.json', c.labels).toString('utf8'));
  const file = dir + c.id + '.json';
  const pred = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (labels.id !== c.id || (pred && (pred.id !== c.id || pred.png !== c.png || pred.dwg !== c.dwg)))
    throw new Error('样本不匹配 ' + c.id);
  const extraction = pred?.extraction || createEmptyExtraction();
  const attempts = [...(pred?.previous || []), pred].filter(Boolean);
  return {
    id: c.id,
    ok: Boolean(pred?.extraction),
    model: pred?.model,
    mode: pred?.mode,
    attempts: attempts.length,
    ms: attempts.reduce((s, a) => s + a.ms, 0),
    tokens: attempts
      .flatMap((a) => a.usage || [])
      .reduce((s: number, u: { prompt: number; completion: number }) => s + u.prompt + u.completion, 0),
    dimensions: extraction.semantic_dimensions.length,
    metrics: measure(labels, extraction),
  };
});
const total = rows.length,
  successes = rows.filter((r) => r.ok).length;
const models = new Set(rows.filter((r) => r.model).map((r) => r.model));
const modes = new Set(rows.filter((r) => r.mode).map((r) => r.mode));
if (models.size > 1 || modes.size > 1) throw new Error('实验目录混有不同的模型或模式');
const summary = {
  name,
  split,
  model: [...models][0],
  mode: [...modes][0],
  successes,
  total,
  retries: rows.reduce((s, r) => s + Math.max(0, r.attempts - 1), 0),
  meanMs: Math.round(rows.reduce((s, r) => s + r.ms, 0) / total),
  tokens: rows.reduce((s, r) => s + r.tokens, 0),
  metrics: aggregate(rows.map((r) => r.metrics)),
};
console.log(name, split, successes + '/' + total, summary.meanMs, 'ms', summary.tokens, 'tokens');
console.table(summary.metrics);
save(dir + 'score-' + split + '.json', { ...summary, rows });
if (successes < total) {
  console.error(
    '缺失或失败，按空预测计入',
    rows
      .filter((r) => !r.ok)
      .map((r) => r.id)
      .join(',')
  );
  process.exitCode = 1;
}

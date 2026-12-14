import { readFileSync, writeFileSync } from 'node:fs';
import { resultFolder, root, samples, verified } from './dataset.ts';
import { aggregate, measure, type Label } from './metrics.ts';

const [oldName = 'baseline', newName = 'final'] = process.argv.slice(2);
const experiments = [resultFolder(oldName), resultFolder(newName)];
const cases = samples('all').map((c) => {
  const label: Label = JSON.parse(verified(root + 'labels/' + c.id + '.json', c.labels).toString('utf8'));
  const image =
    'data:image/png;base64,' + verified(root + 'inputs/' + c.id + '.png', c.png).toString('base64');
  const results = experiments.map((dir) => {
    const p = JSON.parse(readFileSync(dir + c.id + '.json', 'utf8'));
    if (p.dwg !== c.dwg || p.png !== c.png || !p.extraction) throw new Error('缺少匹配的预测 ' + c.id);
    const m = measure(label, p.extraction);
    return { model: p.model, metrics: aggregate([m]), data: p.extraction };
  });
  return { id: c.id, split: c.split, image, known: label.knownTitle, ref: label.expected, results };
});
const template = readFileSync(new URL('./review.html', import.meta.url), 'utf8');
// Keep model text inert, even if a drawing contains markup.
const json = JSON.stringify(cases).replaceAll('<', '\\u003c');
const file = experiments[1] + 'review.html';
writeFileSync(
  file,
  template.replace('/*DATA*/[]', () => json)
);
console.log(file);

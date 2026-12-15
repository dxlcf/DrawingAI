import { readFileSync } from 'node:fs';
import { readDwg } from '../server/dwg.ts';
import { evaluateAudit } from '../server/drawingAudit.ts';
import type { DrawingExtractionResult as Data, AuditSection } from '../src/types/drawing.ts';
import { root, samples, resultFolder, verified, save } from './dataset.ts';

// Simulate a reviewer that endorses even incorrect candidates, including
// their altered identity and counts. Only local evidence can reject them.
function optimistic(data: Data) {
  const yes = { ok: true, issues: [] };
  return {
    title: yes,
    bom: yes,
    tables: yes,
    tech: yes,
    standalone: yes,
    identity: data.title_block,
    counts: {
      bom: data.bom_items.length,
      tables: data.other_tables.map((t) => t.rows.length),
      tech: data.technical_requirements.length,
      standalone: data.standalone_texts.length,
    },
  };
}

const [name, split = 'all'] = process.argv.slice(2);
if (!name) throw Error('用法：node eval/check-audit.ts 实验名 all');
const dir = resultFolder(name);
const cases: { id: string; section: AuditSection; change: string; blocked: boolean }[] = [];
const alreadyFlagged: string[] = [];
for (const sample of samples(split)) {
  const { id } = sample;
  const run = JSON.parse(readFileSync(dir + id + '.json', 'utf8'));
  if (run.id !== id || run.png !== sample.png || run.dwg !== sample.dwg || !run.before) throw Error('样本不一致 ' + id);
  const cad = await readDwg(verified(root + 'inputs/' + id + '.dwg', sample.dwg));
  const original: Data = run.before;
  if (evaluateAudit(original, cad, optimistic(original)).status !== 'passed') {
    alreadyFlagged.push(id);
    continue;
  }
  function mutate(section: AuditSection, change: string, apply: (data: Data) => void) {
    const data = structuredClone(original);
    apply(data);
    const result = evaluateAudit(data, cad, optimistic(data));
    cases.push({ id, section, change, blocked: result.issues.some((i) => i.section === section) });
  }
  mutate('title', '图名多字', (d) => (d.title_block.part_name += '错'));
  if (original.bom_items.length) {
    mutate('bom', '首行数量加一', (d) => (d.bom_items[0].quantity += 1));
    mutate('bom', '删除尾行', (d) => d.bom_items.pop());
  }
  if (original.other_tables.length) {
    mutate('tables', '倒置首表表头', (d) => d.other_tables[0].headers.reverse());
    mutate('tables', '删除末表尾行', (d) => d.other_tables.at(-1)!.rows.pop());
    mutate('tables', '首表首行数值多字', (d) => (d.other_tables[0].rows[0][1] += '错'));
  }
  original.technical_requirements.forEach((_, i) =>
    mutate('tech', '删除第' + (i + 1) + '条', (d) => d.technical_requirements.splice(i, 1)),
  );
  original.standalone_texts.forEach((_, i) =>
    mutate('standalone', '删除第' + (i + 1) + '项', (d) => d.standalone_texts.splice(i, 1)),
  );
}
const missed = cases.filter((c) => !c.blocked);
const summary = { name, split, alreadyFlagged, total: cases.length, blocked: cases.length - missed.length, missed };
save(dir + 'local-audit-' + split + '.json', { summary, cases });
console.log(summary);
if (!cases.length || missed.length) process.exitCode = 1;

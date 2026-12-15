import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { samples, verified, resultFolder, root, save } from './dataset.ts';
import { aggregate, measure, norm, compare, type Label } from './metrics.ts';
import type { DrawingExtractionResult } from '../src/types/drawing.ts';
import type { Usage } from '../server/model.ts';

const [name, history = 'final', split = 'all'] = process.argv.slice(2);
const dir = resultFolder(name);
const pages = samples(split);
const focus = ['title', 'bomFull', 'tables', 'technicalExact', 'standaloneExact'] as const;
function score(label: Label, data: DrawingExtractionResult) {
  const texts = (x: DrawingExtractionResult) => x.standalone_texts.map((v) => norm(v.text));
  return { ...measure(label, data), standaloneExact: compare(texts(label.expected), texts(data)) };
}
type Scores = ReturnType<typeof score>;
function exact(s: Scores) {
  return focus.every((k) => s[k].hit === s[k].predicted && s[k].hit === s[k].expected);
}
function errors(s: Scores, k: (typeof focus)[number]) {
  return s[k].predicted + s[k].expected - 2 * s[k].hit;
}
const sum = (nums: number[]) => nums.reduce((a, b) => a + b, 0);
const ratio = (x: number, n: number) => (n ? +((100 * x) / n).toFixed(2) : null);
const median = (values: number[]) => {
  const v = [...values].sort((a, b) => a - b);
  return (v[Math.floor(v.length / 2)] + v[Math.floor((v.length - 1) / 2)]) / 2;
};
function cost(ms: number, usage: Usage[]) {
  const input = sum(usage.map((u) => u.prompt));
  const output = sum(usage.map((u) => u.completion));
  return { ms, input, output, tokens: input + output, calls: usage.length };
}
const rows = pages.map((c) => {
  const label: Label = JSON.parse(verified(root + 'labels/' + c.id + '.json', c.labels).toString());
  const read = (folder: string) => {
    const p = JSON.parse(readFileSync(folder + c.id + '.json', 'utf8'));
    if (p.id !== c.id || p.png !== c.png || p.dwg !== c.dwg || !p.extraction) throw Error('样本不匹配或未完成 ' + c.id);
    return p;
  };
  const old = read(resultFolder(history)),
    p = read(dir);
  if (old.model !== p.model || !p.initial || !p.before || !p.extraction.audit || label.id !== c.id)
    throw Error('模型或阶段缺失 ' + c.id);
  const timings = (r: typeof p, stage = r) => {
    const attempts = [...(r.previous ?? []), { ms: stage.ms, usage: r.usage.slice(0, stage.calls) }];
    return cost(
      sum(attempts.map((a) => a.ms)),
      attempts.flatMap((a) => a.usage),
    );
  };
  const after: DrawingExtractionResult = p.extraction;
  const { audit, ...fields } = after;
  const rounds = audit!.rounds ?? [];
  const before = score(label, p.before),
    final = score(label, after);
  const changed = !isDeepStrictEqual(p.before, fields);
  if (changed && audit!.status !== 'passed') throw Error('未通过却改写 ' + c.id);
  const improved = focus.filter((k) => errors(final, k) < errors(before, k));
  const worsened = focus.filter((k) => errors(final, k) > errors(before, k) || final[k].hit < before[k].hit);
  const issues: string[] = p.initial.audit.issues.map((i: { section: string }) => i.section);
  const titleProposals = rounds
    .flatMap((r) => r.edits)
    .filter((e) => e.path.startsWith('title.'))
    .map((e) => {
      const key = e.path.slice(6) as keyof Label['expected']['title_block'];
      if (!label.knownTitle.includes(key)) return 'unlabelled';
      const expected = norm(label.expected.title_block[key]);
      if (norm(e.after) === expected) return norm(e.before) === expected ? 'equivalent' : 'fix';
      return norm(e.before) === expected ? 'harm' : 'unresolved';
    });
  return {
    id: c.id,
    model: p.model,
    split: c.split,
    reference: label.status,
    history: score(label, old.extraction),
    historyStatus: old.extraction.audit?.status ?? null,
    replay: p.replay ?? null,
    replayCost:
      p.replay && !p.replay.reusedAudit ? cost(p.ms - p.extracted.ms, p.usage.slice(p.extracted.calls)) : cost(0, []),
    before,
    final,
    initialPass: p.initial.audit.status === 'passed',
    pass: audit!.status === 'passed',
    initialSections: [...new Set(issues)],
    cadNumberConflict: p.initial.audit.issues.some((i: { message: string }) => i.message.startsWith('图号栏与 CAD')),
    proposalCount: sum(rounds.map((r) => r.edits.length)),
    rounds: rounds.length,
    outcomes: rounds.map((r) => r.outcome),
    titleProposals,
    changed,
    improved,
    worsened,
    oldCost: timings(old),
    base: timings(p, p.extracted),
    pre: timings(p, p.initial),
    post: timings(p),
    firstAudit: cost(p.initial.ms - p.extracted.ms, p.usage.slice(p.extracted.calls, p.initial.calls)),
    failedAttempts: cost(
      sum(p.previous.map((a: { ms: number }) => a.ms)),
      p.previous.flatMap((a: { usage: Usage[] }) => a.usage),
    ),
    loop: cost(p.ms - p.initial.ms, p.usage.slice(p.initial.calls)),
    retries: p.previous.length,
  };
});
function times(key: 'oldCost' | 'base' | 'pre' | 'post' | 'loop' | 'firstAudit' | 'failedAttempts') {
  const r = rows.map((row) => row[key]);
  const ms = sum(r.map((s) => s.ms)),
    input = sum(r.map((s) => s.input)),
    output = sum(r.map((s) => s.output));
  return {
    ms,
    meanMs: Math.round(ms / r.length),
    medianMs: median(r.map((s) => s.ms)),
    input,
    output,
    tokens: input + output,
    meanTokens: Math.round((input + output) / r.length),
    reportedCalls: sum(r.map((s) => s.calls)),
  };
}
const ids = (test: (row: (typeof rows)[number]) => boolean) => rows.filter(test).map((v) => v.id);
const changed = ids((r) => r.changed),
  worse = ids((r) => r.changed && r.worsened.length > 0);
const summary = {
  name,
  history,
  split,
  replay: rows.some((r) => r.replay)
    ? {
        sharedExtraction: ids((r) => !!r.replay),
        sharedAudit: ids((r) => !!r.replay?.reusedAudit),
        additionalTokens: sum(rows.map((r) => r.replayCost.tokens)),
        additionalCalls: sum(rows.map((r) => r.replayCost.calls)),
      }
    : null,
  n: rows.length,
  model: rows[0].model,
  scores: Object.fromEntries(
    (['history', 'before', 'final'] as const).map((k) => [
      k,
      {
        ...aggregate(rows.map((r) => r[k])),
        exact: ids((r) => exact(r[k])).length,
        nonExact: ids((r) => !exact(r[k])),
      },
    ]),
  ),
  time: Object.fromEntries(
    (['oldCost', 'base', 'pre', 'post', 'loop', 'firstAudit', 'failedAttempts'] as const).map((k) => [k, times(k)]),
  ),
  faster: ids((r) => r.post.ms < r.oldCost.ms),
  fewerTokens: ids((r) => r.post.tokens < r.oldCost.tokens),
  retries: sum(rows.map((r) => r.retries)),
  initialPassed: ids((r) => r.initialPass),
  passed: ids((r) => r.pass),
  titleProposals: Object.fromEntries(
    ['fix', 'harm', 'equivalent', 'unresolved', 'unlabelled'].map((k) => [
      k,
      sum(rows.map((r) => r.titleProposals.filter((v) => v === k).length)),
    ]),
  ),
  loopPages: ids((r) => r.rounds > 0),
  secondRound: ids((r) => r.rounds > 1),
  withProposals: ids((r) => r.proposalCount > 0),
  proposals: sum(rows.map((r) => r.proposalCount)),
  changed,
  improved: ids((r) => r.improved.length > 0),
  worse,
  regressionPct: ratio(worse.length, changed.length),
  passWithDifferences: ids((r) => r.pass && !exact(r.final)),
  historyPassed: ids((r) => r.historyStatus === 'passed'),
  historyUnaudited: ids((r) => r.historyStatus === null),
  newlyPassed: ids((r) => r.historyStatus === 'needs_review' && r.pass),
  newlyFlagged: ids((r) => r.historyStatus === 'passed' && !r.pass),
  newlyMatched: ids((r) => !exact(r.history) && exact(r.final)),
  lostMatch: ids((r) => exact(r.history) && !exact(r.final)),
  flaggedDespiteMatch: ids((r) => !r.pass && exact(r.final)),
  cadNumberConflict: ids((r) => r.cadNumberConflict),
  initialSectionCounts: Object.fromEntries(
    ['title', 'bom', 'tables', 'tech', 'standalone', 'audit'].map((k) => [
      k,
      ids((r) => r.initialSections.includes(k)).length,
    ]),
  ),
};
save(dir + 'paired-' + split + '.json', { summary, rows });
const csv = [
  [
    '样本',
    '分组',
    '历史完全匹配',
    '纠错前完全匹配',
    '纠错后完全匹配',
    '初审通过',
    '最终通过',
    '取证轮数',
    '候选修改数',
    '实际修改',
    '有退步',
    '初审累计秒',
    '最终累计秒',
    '初审累计Token',
    '最终累计Token',
    '初审疑点组',
    '历史审核状态',
    '历史累计秒',
    '历史累计Token',
    '耗时变化秒',
    'Token变化',
    '历史不匹配组',
    '最终不匹配组',
    '初次提取复用来源',
    '复用审核',
    '补测新增Token',
  ],
  ...rows.map((r) => [
    r.id,
    r.split,
    +exact(r.history),
    +exact(r.before),
    +exact(r.final),
    +r.initialPass,
    +r.pass,
    r.rounds,
    r.proposalCount,
    +r.changed,
    +!!r.worsened.length,
    r.pre.ms / 1000,
    r.post.ms / 1000,
    r.pre.tokens,
    r.post.tokens,
    r.initialSections.join('|'),
    r.historyStatus ?? '',
    r.oldCost.ms / 1000,
    r.oldCost.tokens,
    (r.post.ms - r.oldCost.ms) / 1000,
    r.post.tokens - r.oldCost.tokens,
    focus.filter((k) => errors(r.history, k) > 0).join('|'),
    focus.filter((k) => errors(r.final, k) > 0).join('|'),
    r.replay?.source ?? '',
    r.replay ? +r.replay.reusedAudit : '',
    r.replay ? r.replayCost.tokens : '',
  ]),
];
writeFileSync(dir + 'paired-' + split + '.csv', '\uFEFF' + csv.map((r) => r.join(',')).join('\r\n') + '\r\n');
console.log(JSON.stringify(summary, null, 2));

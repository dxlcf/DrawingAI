import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { root, samples, save, verified, resultFolder } from './dataset.ts';
import { resolveOpenAiConfig, type Usage } from '../server/model.ts';
import { Progress } from '../server/progress.ts';
import { readDwg } from '../server/dwg.ts';
import { imageGeometry } from '../server/prepare.ts';
import { analyzeDwg } from '../server/agent.ts';
import { auditDrawing } from '../server/drawingAudit.ts';

const [name, split = 'all', jobs = '2'] = process.argv.slice(2);
if (!name || !/^[1-6]$/.test(jobs)) throw Error('用法：node eval/run-loop.ts 实验名 all 并发数');
const config = resolveOpenAiConfig({ provider: 'openai_compatible' });
if (!config.modelName || !config.apiKey || !config.baseUrl) throw Error('模型未配置');
const queue = samples(split);
const dir = resultFolder(name);
mkdirSync(dir, { recursive: true });
const start = Date.now();
let failures = 0,
  completed = 0;
async function worker() {
  for (let c; (c = queue.shift());) {
    const file = dir + c.id + '.json';
    const meta = { id: c.id, dwg: c.dwg, png: c.png, model: config.modelName, mode: 'loop' };
    const previous = [];
    if (existsSync(file)) {
      const last = JSON.parse(readFileSync(file, 'utf8'));
      if (Object.entries(meta).some(([k, v]) => last[k] !== v)) throw Error('输入或模型不匹配，请换实验名');
      if (last.extraction) continue;
      previous.push(...last.previous, { ms: last.ms, usage: last.usage, error: last.error });
    }
    const image = 'data:image/png;base64,' + verified(root + 'inputs/' + c.id + '.png', c.png).toString('base64');
    const dwg = verified(root + 'inputs/' + c.id + '.dwg', c.dwg);
    for (let attempt = 0; attempt < 3; attempt++) {
      const usage: Usage[] = [];
      const onUsage = (u: Usage) => usage.push(u);
      const t = Date.now();
      try {
        const cad = await readDwg(dwg);
        const geometry = await imageGeometry(image);
        const progress = new Progress();
        const extraction = await analyzeDwg(cad, image, config, onUsage, progress, geometry);
        const extracted = { ms: Date.now() - t, calls: usage.length };
        const before = structuredClone(extraction);
        let initial;
        extraction.audit = await auditDrawing(extraction, image, config, progress, cad, geometry, undefined, {
          onUsage,
          onInitial(audit) {
            initial = { ms: Date.now() - t, calls: usage.length, audit };
          },
        });
        const ms = Date.now() - t;
        save(file, { ...meta, previous, ms, usage, extracted, before, initial, extraction });
        console.log(c.id, 'done', ms, usage.length, extraction.audit.status, extraction.audit.rounds?.length ?? 0);
        completed++;
        break;
      } catch (e) {
        const ms = Date.now() - t;
        const error = e instanceof Error ? e.name : 'error';
        const status = (e as { status?: number }).status;
        console.log(c.id, 'error', error, status, ms, (e as any).cause?.code);
        if (attempt === 2 || (status && status < 500 && ![408, 425, 429].includes(status))) {
          save(file, { ...meta, previous, ms, usage, error, status });
          failures++;
          if (!completed && failures >= 2) queue.length = 0;
          break;
        }
        previous.push({ ms, usage, error, status });
        await wait(attempt ? 15000 : 5000);
      }
    }
  }
}
await Promise.all(Array.from({ length: Number(jobs) }, worker));
console.log({ completed, failures, elapsed: Date.now() - start });
if (failures) process.exitCode = 1;

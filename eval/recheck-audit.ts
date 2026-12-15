import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { root, samples, save, verified, resultFolder } from './dataset.ts';
import { resolveOpenAiConfig, type Usage } from '../server/model.ts';
import { Progress } from '../server/progress.ts';
import { readDwg } from '../server/dwg.ts';
import { imageGeometry } from '../server/prepare.ts';
import { auditDrawing, auditInventory } from '../server/drawingAudit.ts';

// Replay only the CAD inventory branch after changing its payload.
// The cost prefix is shared with the original run; never charge it twice.
const [source, name, split = 'all', jobs = '4'] = process.argv.slice(2);
if (!name || name === source || !/^[1-6]$/.test(jobs))
  throw Error('用法：node eval/recheck-audit.ts 基线名 新实验名 all 并发数');
const config = resolveOpenAiConfig({ provider: 'openai_compatible' });
if (!config.apiKey || !config.modelName || !config.baseUrl) throw Error('模型未配置');
const queue = samples(split);
const dir = resultFolder(name);
mkdirSync(dir, { recursive: true });
const start = Date.now();
async function worker() {
  for (let c; (c = queue.shift());) {
    const path = dir + c.id + '.json';
    if (existsSync(path)) {
      const done = JSON.parse(readFileSync(path, 'utf8'));
      if (
        done.replay?.source !== source ||
        done.model !== config.modelName ||
        done.png !== c.png ||
        done.dwg !== c.dwg ||
        !done.extraction
      )
        throw Error('输出不兼容');
      continue;
    }
    const p = JSON.parse(readFileSync(resultFolder(source) + c.id + '.json', 'utf8'));
    if (
      p.id !== c.id ||
      p.png !== c.png ||
      p.dwg !== c.dwg ||
      p.model !== config.modelName ||
      !p.before ||
      !p.extraction ||
      p.replay
    )
      throw Error('基线不匹配 ' + c.id);
    const cad = await readDwg(verified(root + 'inputs/' + c.id + '.dwg', c.dwg));
    const image = 'data:image/png;base64,' + verified(root + 'inputs/' + c.id + '.png', c.png).toString('base64');
    const geometry = await imageGeometry(image);
    const extraction = structuredClone(p.before);
    if (!auditInventory(extraction, cad, geometry)) {
      save(path, { ...p, replay: { source, reusedAudit: true } });
      console.log(c.id, 'unchanged');
      continue;
    }
    const usage: Usage[] = p.usage.slice(0, p.extracted.calls);
    const t = Date.now();
    const elapsed = () => p.extracted.ms + Date.now() - t;
    let initial;
    extraction.audit = await auditDrawing(extraction, image, config, new Progress(), cad, geometry, undefined, {
      onUsage(u) {
        usage.push(u);
      },
      onInitial(audit) {
        initial = { audit, ms: elapsed(), calls: usage.length };
      },
    });
    const ms = elapsed();
    save(path, { ...p, initial, extraction, usage, ms, replay: { source, reusedAudit: false } });
    console.log(c.id, extraction.audit.status, ms - p.extracted.ms, usage.length - p.extracted.calls);
  }
}
await Promise.all(Array.from({ length: Number(jobs) }, worker));
console.log('recheck elapsed', Date.now() - start);

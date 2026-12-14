import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolveOpenAiConfig, type Usage } from '../server/model.ts';
import { analyzeBaseline } from '../server/extraction.ts';
import { analyzeDwg } from '../server/agent.ts';
import { readDwg } from '../server/dwg.ts';
import { root, samples, save, verified, resultFolder } from './dataset.ts';

const [mode, split = 'dev', name = mode, jobs = '2'] = process.argv.slice(2);
if (!['baseline', 'agent'].includes(mode)) throw new Error('请输入 baseline 或 agent');
const cfg = resolveOpenAiConfig({ provider: 'openai_compatible' });
if (!cfg.baseUrl || !cfg.apiKey || !cfg.modelName) throw new Error('请检查 .env 的 OpenAI 兼容配置');
const dir = resultFolder(name);
const queue = samples(split);
if (!/^[1-6]$/.test(jobs)) throw new Error('并发数需在 1 到 6 之间');
mkdirSync(dir, { recursive: true });
console.log(mode, split, cfg.modelName, queue.length);
async function worker() {
  for (let c; (c = queue.shift()); ) {
    const path = dir + c.id + '.json';
    const meta = { id: c.id, mode, model: cfg.modelName, dwg: c.dwg, png: c.png };
    const previous: { ms: number; usage: Usage[]; error: string }[] = [];
    if (existsSync(path)) {
      const last = JSON.parse(readFileSync(path, 'utf8'));
      if (Object.entries(meta).some(([k, v]) => v !== last[k]))
        throw new Error('该目录已有其他模型、输入或模式的结果，请指定新实验名称');
      if (last.extraction) continue;
      previous.push(...(last.previous || []), { ms: last.ms, usage: last.usage, error: last.error });
    }
    const image = verified(root + 'inputs/' + c.id + '.png', c.png);
    const dwg = verified(root + 'inputs/' + c.id + '.dwg', c.dwg);
    const input = {
      fileName: 'original.dwg',
      pageNumber: 1,
      imageDataUrl: 'data:image/png;base64,' + image.toString('base64'),
    };
    const usage: Usage[] = [];
    const onUsage = (u: Usage) => usage.push(u);
    const start = Date.now();
    try {
      const extraction =
        mode === 'baseline'
          ? await analyzeBaseline(input, cfg, onUsage)
          : await analyzeDwg(await readDwg(dwg), input.imageDataUrl, cfg, onUsage);
      const ms = Date.now() - start;
      save(path, { ...meta, previous, ms, usage, extraction });
      console.log(
        c.id,
        ms,
        'ms',
        usage.map((u) => u.completion),
        'tokens'
      );
    } catch (error) {
      const message = String(error).replaceAll(cfg.apiKey, '***').slice(0, 240);
      save(path, { ...meta, previous, ms: Date.now() - start, usage, error: message });
      console.error(c.id, message);
      process.exitCode = 1;
    }
  }
}
await Promise.all(Array.from({ length: Number(jobs) }, worker));

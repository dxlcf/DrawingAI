import 'dotenv/config';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { root, samples, save, sha256, verified, resultFolder } from './dataset.ts';
import { resolveOpenAiConfig } from '../server/model.ts';
import { prepareDrawing, imageGeometry } from '../server/prepare.ts';
import { Progress } from '../server/progress.ts';
import { parseDwg, viewDwg } from '../server/cad.ts';
import { analyzeDwg } from '../server/agent.ts';

const [name, split = 'all', jobs = '4'] = process.argv.slice(2);
if (!name || !/^[1-6]$/.test(jobs)) throw Error('用法：node eval/compare-render.mjs 实验名 all 并发数');
const dir = resultFolder(name);
const cfg = resolveOpenAiConfig({ provider: 'openai_compatible' });
if (!cfg.baseUrl || !cfg.apiKey || !cfg.modelName) throw Error('模型未配置');
const queue = samples(split);
mkdirSync(dir, { recursive: true });
const { chromium } = createRequire(import.meta.url)('playwright-core');
const browser = await chromium.launch();
console.log(cfg.modelName, browser.version(), queue.length);
async function worker() {
  const tab = await browser.newPage({ offline: true });
  for (let c; (c = queue.shift()); ) {
    const path = root + 'inputs/' + c.id + '.dwg';
    const source = verified(path, c.dwg);
    const start = Date.now();
    const { analysis } = await prepareDrawing(
      {
        input: { format: 'dwg', fileName: 'original.dwg', paired: false, page: 1 },
        files: [],
        readSheet: () => source,
        settings: { llm: {} },
      },
      new Progress(),
    );
    const pdfMs = Date.now() - start;
    const pdf = analysis.imageBase64;
    const buffer = Buffer.from(pdf.split(',')[1], 'base64');
    const width = buffer.readUInt32BE(16),
      height = buffer.readUInt32BE(20);
    const begin = Date.now();
    const svg = await viewDwg(source, new AbortController().signal);
    const color = await tab.evaluate(
      async ({ svg, width, height }) => {
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        return canvas.toDataURL();
      },
      { svg, width, height },
    );
    const colorGeometry = await imageGeometry(color);
    const colorMs = Date.now() - begin;
    const page = await parseDwg(source, new AbortController().signal);
    for (const mode of Number(c.id.slice(1)) % 2 ? ['pdf', 'color'] : ['color', 'pdf']) {
      const base = dir + c.id + '-' + mode;
      const image = mode === 'pdf' ? pdf : color;
      const bytes = Buffer.from(image.split(',')[1], 'base64');
      const meta = { id: c.id, mode, model: cfg.modelName, dwg: c.dwg, png: sha256(bytes), width, height };
      const file = base + '.json';
      const last = existsSync(file) && JSON.parse(readFileSync(file, 'utf8'));
      if (last && Object.keys(meta).some((k) => meta[k] !== last[k])) throw Error('样本或模型不匹配 ' + base);
      if (last?.extraction) continue;
      writeFileSync(base + '.png', bytes);
      const previous = last ? [...last.previous, { ms: last.ms, usage: last.usage, error: last.error }] : [];
      const renderMs = mode === 'pdf' ? pdfMs : colorMs;
      for (let retry = 0; retry < 3; retry++) {
        const usage = [],
          t = Date.now();
        console.log(new Date().toISOString(), c.id, mode, 'start', width, height);
        try {
          const extraction = await analyzeDwg(
            structuredClone(page),
            image,
            cfg,
            (u) => usage.push(u),
            new Progress(),
            mode === 'pdf' ? analysis.geometry : colorGeometry,
            mode === 'pdf' ? analysis.renderCrops : undefined,
          );
          const ms = Date.now() - t;
          save(file, { ...meta, renderMs, previous, ms, usage, extraction });
          console.log(c.id, mode, 'done', ms, usage.length);
          break;
        } catch (err) {
          const error = String(err).replaceAll(cfg.apiKey, '***').slice(0, 200);
          const ms = Date.now() - t;
          save(file, { ...meta, renderMs, previous, ms, usage, error });
          console.log(c.id, mode, 'failed', error);
          previous.push({ error, ms, usage });
          if (retry === 2) process.exitCode = 1;
        }
      }
    }
  }
  await tab.close();
}
try {
  await Promise.all(Array.from({ length: Number(jobs) }, worker));
} finally {
  await browser.close();
}

import 'dotenv/config';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { root, samples, save, sha256, verified, resultFolder } from './dataset.ts';
import { resolveOpenAiConfig } from '../server/model.ts';
import { locate } from '../server/layout.ts';
import { viewDwg } from '../server/cad.ts';

const [name, split = 'all', jobs = '3'] = process.argv.slice(2);
if (!name || !/^[1-6]$/.test(jobs)) throw Error('用法：node eval/render-layout.mjs 实验名 all 并发数');
const dir = resultFolder(name);
const cfg = resolveOpenAiConfig({ provider: 'openai_compatible' });
if (!cfg.baseUrl || !cfg.apiKey || !cfg.modelName) throw Error('模型未配置');
const queue = samples(split);
const { chromium } = createRequire(import.meta.url)('playwright-core');
const browser = await chromium.launch();
async function worker() {
  const tab = await browser.newPage({ offline: true });
  for (let c; (c = queue.shift()); ) {
    const base = dir + c.id + '-';
    for (let i = 0; i < 300 && (!existsSync(base + 'pdf.json') || !existsSync(base + 'color.json')); i++)
      await delay(1000);
    const { width, height, model } = JSON.parse(readFileSync(base + 'pdf.json', 'utf8'));
    if (model !== cfg.modelName) throw Error('模型不匹配');
    const source = verified(root + 'inputs/' + c.id + '.dwg', c.dwg);
    const svg = await viewDwg(source, new AbortController().signal);
    const images = await tab.evaluate(
      async ({ svg, width, height }) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        const raster = async (data) => {
          const img = new Image();
          img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data);
          await img.decode();
          ctx.clearRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          return canvas.toDataURL().split(',')[1];
        };
        const mono = svg
          .replace('background:#101827', 'background:white')
          .replace(/(stroke|fill)="(?!none")[^"]*"/g, '$1="black"');
        return [await raster(svg), await raster(mono)];
      },
      { svg, width, height },
    );
    if (!Buffer.from(images[0], 'base64').equals(readFileSync(base + 'color.png')))
      throw Error('彩色渲染未复现 ' + c.id);
    writeFileSync(base + 'mono.png', Buffer.from(images[1], 'base64'));
    const modes = ['pdf', 'color', 'mono'];
    const offset = Number(c.id.slice(1)) % 3;
    for (const mode of [...modes.slice(offset), ...modes.slice(0, offset)]) {
      const path = base + mode + '-layout.json';
      const bytes = readFileSync(base + mode + '.png');
      const meta = { id: c.id, mode, model, dwg: c.dwg, png: sha256(bytes) };
      if (existsSync(path)) {
        const prev = JSON.parse(readFileSync(path, 'utf8'));
        if (Object.keys(meta).some((k) => prev[k] !== meta[k])) throw Error('输入不匹配 ' + path);
        if (prev.regions) continue;
      }
      const usage = [];
      for (let i = 0; i < 3; i++) {
        try {
          const raw = await locate('data:image/png;base64,' + bytes.toString('base64'), cfg, {
            onUsage: (u) => usage.push(u),
          });
          const regions = raw.map(([region_type, label, box_2d]) => ({ region_type, label, box_2d }));
          save(path, { ...meta, usage, regions });
          console.log(c.id, mode, regions.length);
          break;
        } catch (e) {
          console.log(c.id, mode, String(e).replaceAll(cfg.apiKey, '***').slice(0, 150));
          if (i === 2) process.exitCode = 1;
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

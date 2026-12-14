// Round-trip only the original drawings through the live local endpoints.
import { mkdirSync, writeFileSync } from 'node:fs';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { root, samples, verified, resultFolder } from './dataset.ts';
import type { CadPage } from '../server/dwg.ts';

const [split = 'all', port = process.env.PORT || '3000', save] = process.argv.slice(2);
if (!/^\d{1,5}$/.test(port)) throw new Error('请提供服务端口');
const base = 'http://127.0.0.1:' + port + '/api/convert/';
const health = await (await fetch(base + 'health')).json();
if (!health.ok || health.externalConverterConfigured) throw new Error('请先启动本地开源转换服务');
for (const action of ['dwg-to-json', 'dwg-to-pdf']) {
  const body = new FormData();
  body.append('file', new Blob(['invalid']), 'invalid.dwg');
  const res = await fetch(base + action, { method: 'POST', body, redirect: 'error' });
  if (res.status !== 400 || !(await res.json()).error) throw new Error(action + ' 未拒绝无效 DWG');
}
const dir = resultFolder('cad-check');
if (save === '--save') mkdirSync(dir, { recursive: true });

async function post(action: string, file: Blob) {
  const body = new FormData();
  body.append('file', file, 'drawing.dwg');
  const response = await fetch(base + action, { method: 'POST', body, redirect: 'error' });
  if (!response.ok) throw new Error(action + ' ' + response.status + ' ' + await response.text());
  return response;
}

const cases = samples(split);
const total = cases.length;
let passed = 0;
async function run() {
  for (let c; (c = cases.shift()); ) {
    const start = Date.now();
    try {
      const bytes = verified(root + 'inputs/' + c.id + '.dwg', c.dwg);
      const file = new Blob([new Uint8Array(bytes)]);
      const cad: CadPage = await (await post('dwg-to-json', file)).json();
      if (!cad.texts.length) throw new Error('未提取到 DWG 文字');
      const pdf = new Uint8Array(await (await post('dwg-to-pdf', file)).arrayBuffer());
      if (save === '--save') writeFileSync(dir + c.id + '.pdf', pdf);
      const task = getDocument({ data: pdf, verbosity: 0 });
      try {
        const document = await task.promise;
        if (document.numPages !== 1) throw new Error('预期输出单页主图');
        const page = await document.getPage(1);
        const { width, height } = page.getViewport({ scale: 1 });
        if (Math.abs(Math.max(width, height) / Math.min(width, height) - Math.SQRT2) > 0.01) {
          throw new Error('样本主图的纸张比例异常');
        }
        const text = (await page.getTextContent()).items.map(i => 'str' in i ? i.str : '').join('').replace(/\s/g, '');
        const operators = (await page.getOperatorList()).fnArray;
        if (!operators.includes(OPS.constructPath) || !/[\u4e00-\u9fff]/.test(text)) throw new Error('无矢量图形或中文文本');
        const name = cad.title['图名']?.replace(/\s/g, '');
        if (name && !text.includes(name)) throw new Error('PDF 中未检出 DWG 标题');
        console.log(c.id, cad.sheet, cad.bom.length, 'BOM', cad.dimensions.length, 'DIM', text.length, 'chars', Date.now() - start, 'ms');
        passed++;
      } finally {
        await task.destroy();
      }
    } catch (error) {
      console.error(c.id, (error as Error).message);
      process.exitCode = 1;
    }
  }
}

await Promise.all([run(), run()]);
console.log('本地解析和转换通过', passed, '/', total);

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const dataset = process.env.DRAWINGAI_EVAL_DATASET || 'dwg30';
if (dataset !== 'dwg30' && dataset !== 'dwg30-next') throw Error('未知的评测集，请使用 dwg30 或 dwg30-next');
export const root = fileURLToPath(new URL('./' + dataset + '/', import.meta.url));
// Both sets use P01–P30. Never resume an experiment from the other set.
export const runs = fileURLToPath(new URL(dataset === 'dwg30' ? './runs/' : './runs/dwg30-next/', import.meta.url));
export interface Sample {
  id: string;
  split: 'dev' | 'test';
  dwg: string;
  png: string;
  labels: string;
}
export function sha256(data: Buffer | string) {
  return createHash('sha256').update(data).digest('hex');
}
export function verified(path: string, hash: string) {
  const bytes = readFileSync(path);
  if (sha256(bytes) !== hash) throw new Error(`文件校验失败 ${path}`);
  return bytes;
}
export function save(path: string, value: unknown) {
  const data = JSON.stringify(value, null, 2) + '\n';
  writeFileSync(path, data);
  return sha256(data);
}

export function samples(split: string) {
  const manifest: Sample[] = JSON.parse(readFileSync(root + 'manifest.json', 'utf8'));
  const cases = manifest.filter(
    (c) => split === 'all' || c.split === split || split.split(',').includes(c.id)
  );
  if (
    !cases.length ||
    (!['dev', 'test', 'all'].includes(split) &&
      split.split(',').some((id) => !cases.some((c) => c.id === id)))
  ) {
    throw new Error('使用 dev、test、all 或 P01,P03 等编号选择图纸');
  }
  return cases;
}

export function resultFolder(name: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('请提供实验名称（字母、数字、下划线或短横线）');
  return runs + name + '/';
}

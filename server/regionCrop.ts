import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import { containsCenter, validBox, type PageGeometry } from '../src/lib/pageGeometry.ts';
import type { Box2D } from '../src/types/drawing.ts';
import type { CadPage } from './dwg.ts';

export type RenderCrops = (boxes: Box2D[], signal: AbortSignal) => Promise<string[]>;

export function normalizeBox2d(box: unknown): Box2D {
  if (!Array.isArray(box) || box.length < 4) {
    return [0, 0, 0, 0];
  }
  const raw = box.slice(0, 4);
  if (raw.some(v => (typeof v !== 'number' && typeof v !== 'string') || !String(v).trim() || !Number.isFinite(Number(v))))
    return [0, 0, 0, 0];
  const scale = raw.every(v => v >= 0 && v <= 1) && raw.some(v => !Number.isInteger(Number(v))) ? 1000 : 1;
  const nums = raw.map(v => Math.max(0, Math.min(1000, Math.round(Number(v) * scale))));
  const ymin = Math.min(nums[0], nums[2]);
  const ymax = Math.max(nums[0], nums[2]);
  const xmin = Math.min(nums[1], nums[3]);
  const xmax = Math.max(nums[1], nums[3]);
  return [ymin, xmin, ymax, xmax];
}

export function usableCrop(box: unknown): box is Box2D {
  return Array.isArray(box) && box.length === 4 &&
    box.every(x => Number.isFinite(x) && x >= 0 && x <= 1000) &&
    validBox(box as Box2D) && (box[2] - box[0]) * (box[3] - box[1]) <= 650000;
}

export function cropTexts(box: Box2D, cad?: CadPage | null, geometry?: PageGeometry) {
  const [t, l, b, r] = box;
  return [
    ...(cad?.texts ?? []).filter(m => m.x >= l && m.x <= r && m.y >= t && m.y <= b).map(m => m.text),
    ...(geometry?.texts ?? []).filter(m => containsCenter(box, m.box)).map(m => m.text),
  ];
}

export function decodePage(url: string) {
  if (!/^data:image\/(png|jpeg|webp);base64,/i.test(url)) throw new Error('无法读取裁图所需的页图');
  return loadImage(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
}

export function cropImage(image: Image, [t, l, b, r]: Box2D, edge = 1400, maxScale = 3) {
  const w = image.width * (r - l) / 1000, h = image.height * (b - t) / 1000;
  const scale = Math.min(maxScale, edge / Math.max(w, h));
  const canvas = createCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
  canvas.getContext('2d').drawImage(image, image.width * l / 1000, image.height * t / 1000, w, h,
    0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

export function pageBox([top, left, bottom, right]: Box2D, [t, l, b, r]: Box2D): Box2D {
  const y = (v: number) => Math.round(top + v * (bottom - top) / 1000);
  const x = (v: number) => Math.round(left + v * (right - left) / 1000);
  return [y(t), x(l), y(b), x(r)];
}

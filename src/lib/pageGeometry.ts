import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import type { Box2D } from '../types/drawing';

export interface TextAnchor {
  text: string;
  box: Box2D;
  prefix?: Box2D;
}

// Ephemeral evidence for exactly one rendered page, never part of the saved preview.
export interface PageGeometry {
  texts: TextAnchor[];
  blocks: Box2D[];
}

export function validBox(box?: Box2D): box is Box2D {
  return !!box && box[2] > box[0] && box[3] > box[1];
}
export function pad([t, l, b, r]: Box2D, amount: number): Box2D {
  return [Math.max(0, t - amount), Math.max(0, l - amount), Math.min(1000, b + amount), Math.min(1000, r + amount)];
}
export function union(a: Box2D, b: Box2D): Box2D {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}
export function containsCenter(outer: Box2D, inner: Box2D) {
  const y = (inner[0] + inner[2]) / 2, x = (inner[1] + inner[3]) / 2;
  return y >= outer[0] && y <= outer[2] && x >= outer[1] && x <= outer[3];
}

// Apply the very same crop, page rotation, user units and scale used for rendering.
// TextItem.transform locates the baseline, not the top left of the glyphs.
export function pdfAnchors(content: TextContent, transform: number[], width: number, height: number) {
  const [a, b, c, d, e, f] = transform;
  const scale = Math.hypot(a, b);
  const anchors: TextAnchor[] = [];
  const seen = new Set<string>();
  for (const item of content.items) {
    if (!('str' in item) || !item.str.trim() || item.str.length > 512) continue;
    const style = content.styles[item.fontName];
    const [u, v, p, q, x, y] = item.transform;
    const x0 = a * x + c * y + e, y0 = b * x + d * y + f;
    const angle = Math.atan2(b * u + d * v, a * u + c * v) + (style?.vertical ? Math.PI / 2 : 0);
    const length = scale * (style?.vertical ? item.height : item.width);
    const size = scale * Math.hypot(p, q);
    if (!(size > 0 && length > 0)) continue;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const ascent = Math.min(1.15, style?.ascent || 0.85) * size;
    const descent = Math.max(-0.35, style?.descent || -0.2) * size;
    // Project all four corners, including negative and oblique writing directions.
    function project(advance: number) {
      const xs = [x0, x0 + cos * advance].flatMap(x => [x + sin * ascent, x + sin * descent]);
      const ys = [y0, y0 + sin * advance].flatMap(y => [y - cos * ascent, y - cos * descent]);
      return pad([
        Math.floor(Math.min(...ys) * 1000 / height), Math.floor(Math.min(...xs) * 1000 / width),
        Math.ceil(Math.max(...ys) * 1000 / height), Math.ceil(Math.max(...xs) * 1000 / width),
      ], 1);
    }
    const box = project(length);
    const text = item.str.trim();
    const key = text + ':' + box.join();
    if (!validBox(box) || seen.has(key)) continue;
    seen.add(key);
    // CAD exporters often draw the leading diameter sign as a circle and slash.
    // Check this space for ink below, only use it for a matching diameter mark.
    anchors.push({ text, box, prefix: /^\d/.test(text) ? project(-size) : undefined });
    if (anchors.length >= 5000) break;
  }
  return anchors;
}

// Connect neighbouring tiles rather than every pixel so that a small gap in a
// dashed line, a leader or an arrowhead does not split an entire drawing view.
export function pageGeometry(
  { data, width, height }: { data: Uint8ClampedArray; width: number; height: number },
  texts: TextAnchor[] = []
): PageGeometry {
  const rows = new Uint32Array(height), cols = new Uint32Array(width);
  const ink = new Uint8Array(width * height);
  let total = 0;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const k = i * 4;
      if (data[k + 3] < 45 || data[k] + data[k + 1] + data[k + 2] > 690) continue;
      rows[y]++;
      cols[x]++;
      ink[i] = 1;
      total++;
    }
  }
  if (!total) return { texts: [], blocks: [] };
  if (total > ink.length * 0.28) return { texts, blocks: [] };

  // Discard only long straight frame rules near the sheet edge and the grid
  // numbers outside them. Do not assume an A-series sheet or a fixed margin.
  function margins(counts: Uint32Array, span: number) {
    let lo = 0, hi = counts.length;
    for (let i = 0; i < counts.length * 0.1; i++) {
      if ((!lo || i < lo) && counts[i] > span * 0.72) lo = i + 3;
      if ((hi === counts.length || counts.length - i > hi) && counts[counts.length - i - 1] > span * 0.72)
        hi = counts.length - i - 3;
    }
    return [lo, hi];
  }
  const [top, bottom] = margins(rows, width), [left, right] = margins(cols, height);
  const toBox = (y: number, x: number, Y: number, X: number): Box2D => [
    Math.floor(y * 1000 / height), Math.floor(x * 1000 / width),
    Math.ceil(Y * 1000 / height), Math.ceil(X * 1000 / width),
  ];
  const frame = toBox(top, left, bottom, right);
  const step = Math.max(2, Math.ceil(Math.max(width, height) / 480));
  const stride = Math.ceil(width / step) + 2;
  const tiles = new Uint8Array(stride * (Math.ceil(height / step) + 2));
  for (let y = top; y < bottom; y++) {
    const base = (Math.floor(y / step) + 1) * stride + 1;
    for (let x = left; x < right; x++) {
      if (ink[y * width + x]) tiles[base + Math.floor(x / step)] = 1;
    }
  }
  const blocks: Box2D[] = [];
  const stack: number[] = [];
  const offsets = [-stride - 1, -stride, -stride + 1, -1, 1, stride - 1, stride, stride + 1];
  for (let i = 0; i < tiles.length; i++) {
    if (!tiles[i]) continue;
    stack.push(i);
    tiles[i] = 0;
    let t = height, l = width, b = 0, r = 0;
    while (stack.length) {
      const j = stack.pop()!;
      const x = (j % stride - 1) * step, y = (Math.floor(j / stride) - 1) * step;
      t = Math.min(t, y); l = Math.min(l, x); b = Math.max(b, y + step); r = Math.max(r, x + step);
      for (const offset of offsets) {
        if (!tiles[j + offset]) continue;
        tiles[j + offset] = 0;
        stack.push(j + offset);
      }
    }
    const box = toBox(t, l, Math.min(b, height), Math.min(r, width));
    if (Math.max(box[2] - box[0], box[3] - box[1]) >= 10) blocks.push(box);
  }
  function hasInk([t, l, b, r]: Box2D, inset: number) {
    const dy = (b - t) * inset, dx = (r - l) * inset;
    const x1 = Math.floor((l + dx) * width / 1000), x2 = Math.ceil((r - dx) * width / 1000);
    const y1 = Math.floor((t + dy) * height / 1000), y2 = Math.ceil((b - dy) * height / 1000);
    for (let y = y1; y < y2; y++) {
      if (ink.subarray(y * width + x1, y * width + x2).includes(1)) return true;
    }
    return false;
  }
  const visible = texts.filter(t => containsCenter(frame, t.box) && hasInk(t.box, 0))
    .map(t => t.prefix && !hasInk(t.prefix, 0.25) ? { text: t.text, box: t.box } : t);
  return { texts: visible, blocks: blocks.length > 2000 ? [] : blocks };
}

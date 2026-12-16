import type { DwgTextBase } from '@mlightcad/libredwg-web';

// SHX labels often store both a baseline start and an alignment point.
// Preserve that span when the replacement font uses wider full-width glyphs.
export function fitChineseLabel(
  t: Pick<DwgTextBase, 'text' | 'textHeight' | 'xScale' | 'halign' | 'rotation' | 'startPoint' | 'endPoint'>,
  advance: (char: string) => number,
) {
  const anchor = t.halign === 2 ? 1 : t.halign === 1 || t.halign === 4 ? 0.5 : 0;
  if (!anchor || !t.endPoint || !/[\u3400-\u9fff]/.test(t.text)) return;
  const dx = t.endPoint.x - t.startPoint.x;
  const dy = t.endPoint.y - t.startPoint.y;
  const angle = t.rotation || 0;
  const span = Math.abs(dx * Math.cos(angle) + dy * Math.sin(angle)) / anchor;
  const plain = t.text.replace(/%%d/gi, '°').replace(/%%p/gi, '±').replace(/%%c/gi, 'Φ');
  let width = 0;
  for (const char of plain) width += advance(char);
  const factor = span / (width * t.textHeight);
  if (factor > 0.25 && factor < t.xScale) t.xScale = factor;
}

// Wrapping changes discretely as glyphs shrink. Re-measure before applying
// the full ratio so a newly unwrapped paragraph remains legible.
export async function fitMTextHeight(initial: number, limit: number, measure: (height: number) => Promise<number>) {
  let height = initial;
  for (let pass = 0; pass < 3; pass++) {
    const actual = await measure(height);
    if (!Number.isFinite(actual) || actual <= limit) break;
    const ratio = limit / actual;
    height *= pass === 2 ? ratio : Math.sqrt(ratio);
  }
  return height;
}

import type { BomItem, SemanticDimension } from '../types/drawing.ts';
import { canonical, materialParts, measurementText } from './searchValues.ts';

// A sheet may put δ in the material field while its parent puts δ in the notes.
export function compareMaterial(item: Pick<BomItem, 'material' | 'name' | 'notes'>, child: string) {
  if (!canonical(item.material) || !canonical(child)) return;
  const a = materialParts(item.material),
    b = materialParts(child);
  if (a.grade !== b.grade || a.surface !== b.surface) return '材料不同';
  const thickness = new Set(
    [...canonical(item.name + ' ' + item.notes).matchAll(/Δ(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]))
  );
  if (a.thickness != null) thickness.add(a.thickness);
  if (b.thickness != null && thickness.size === 1 && !thickness.has(b.thickness)) return '板厚冲突';
  if (canonical(item.material) === canonical(child)) return '材料一致';
  if (a.thickness == null && b.thickness == null) return '材料不同';
  return b.thickness != null && thickness.size === 1 && thickness.has(b.thickness)
    ? '材料牌号与板厚一致'
    : '材料牌号一致，板厚待核';
}

export interface BomMeasure {
  kind: '总长' | '总高' | '外径' | '壁厚';
  value: number;
  raw: string;
  label: string;
  index: number;
}

// Keep source indices for citation. Never compare a random number in the flattened specs.
export function sheetMeasures(dims: Omit<SemanticDimension, 'id' | 'box_2d'>[]) {
  const result: BomMeasure[] = [];
  for (const [index, d] of dims.entries()) {
    if (d.category !== '尺寸' || d.confidence < 0.7 || (d.unit && !/^mm$/i.test(d.unit))) continue;
    const raw = d.value,
      label = d.semantic_key;
    const text = measurementText(raw);
    const pipe = text.match(/^Φ(\d+(?:\.\d+)?)[*×X](\d+(?:\.\d+)?)$/);
    if (pipe) {
      result.push(
        { kind: '外径', value: Number(pipe[1]), raw, label, index },
        { kind: '壁厚', value: Number(pipe[2]), raw, label, index }
      );
      continue;
    }
    const diameter = /外径|外圆直径/.test(label) && text.startsWith('Φ');
    const kind = diameter
      ? '外径'
      : /(?:总长|全长)度?$/.test(label)
        ? '总长'
        : /(?:总高|全高)度?$/.test(label)
          ? '总高'
          : undefined;
    if (kind && /^(?:Φ)?\d+(?:\.\d+)?(?:MM)?$/.test(text))
      result.push({ kind, value: parseFloat(text.replace(/^Φ/, '')), raw, label, index });
  }
  return result;
}

export function itemMeasures(item: Pick<BomItem, 'name' | 'notes'>) {
  const result: Pick<BomMeasure, 'kind' | 'value' | 'raw'>[] = [];
  const text = (item.name + ' ' + item.notes).normalize('NFKC').toUpperCase();
  // Require named lengths with an unambiguous millimetre unit, excluding ranges and allowances.
  for (const m of text.matchAll(
    /(?:^|[^A-Z])([LH])\s*[:=]\s*(\d+(?:\.\d+)?)(?:\s*MM)?(?![\d.A-Z±~+/-]|\s*(?:CM|M\b|±|~|[-+]))/g
  )) {
    if (/展开\s*$/.test(text.slice(0, m.index! + 1))) continue;
    result.push({ kind: m[1] === 'L' ? '总长' : '总高', value: Number(m[2]), raw: m[1] + '=' + m[2] });
  }
  for (const m of text.matchAll(/[ΦØ∅⌀]\s*(\d+(?:\.\d+)?)(?:\s*[*×X]\s*(\d+(?:\.\d+)?))?/g)) {
    result.push({ kind: '外径', value: Number(m[1]), raw: m[0] });
    if (m[2]) result.push({ kind: '壁厚', value: Number(m[2]), raw: m[0] });
  }
  return result;
}

export function compareSpecs(item: Pick<BomItem, 'name' | 'notes'>, measures: BomMeasure[] = []) {
  const expected = itemMeasures(item);
  const checks = [];
  for (const kind of new Set(expected.map((m) => m.kind))) {
    const a = expected.filter((m) => m.kind === kind);
    const b = measures.filter((m) => m.kind === kind);
    if (new Set(a.map((m) => m.value)).size !== 1 || new Set(b.map((m) => m.value)).size !== 1) continue;
    checks.push({ kind, parent: a[0], child: b[0], conflict: a[0].value !== b[0].value });
  }
  return checks;
}

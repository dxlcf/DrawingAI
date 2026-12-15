import type { SemanticDimension } from '../types/drawing';

export function canonical(value = '') {
  return (value || '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/[Ø∅⌀]/g, 'Φ')
    .replace(/\s+/g, '');
}
export function materialParts(value: string) {
  const raw = canonical(value);
  const [, grade, surface, thickness] =
    raw.match(/^([A-Z]*\d{2,}[A-Z]*?)(?:-([0-9][A-Z]+))?(?:\/?[ΔT](\d+(?:\.\d+)?))?(?:组件|板材|钢板)?$/) || [];
  return { grade: grade || raw, surface: surface || '', thickness: thickness ? Number(thickness) : null };
}

export function dimensionUnit(value: string) {
  return (value || '')
    .trim()
    .replace(/^(?:u|µ|μ)m$/i, 'μm')
    .replace(/^mm$/i, 'mm');
}

export function dimensionParts(d: SemanticDimension) {
  const raw = canonical(d.value);
  const description = canonical(d.semantic_key);
  const quantity = raw.match(/^(\d+)[×X*‐-](?=Φ)/)?.[1];
  const main = raw.match(/(Φ|RA|R)(\d+(?:\.\d+)?)/);
  const tolerance = raw.match(/±(\d+(?:\.\d+)?)/)?.[1];
  const offsets = raw.match(/([+-]\d+(?:\.\d+)?)[/^]([+-]?\d+(?:\.\d+)?)/);
  const measure =
    main?.[1] === 'Φ'
      ? '直径'
      : main?.[1] === 'R'
        ? '半径'
        : main?.[1] === 'RA' || d.category === '粗糙度'
          ? '粗糙度'
          : raw.includes('°') || d.unit === '°'
            ? '角度'
            : description.includes('直径')
              ? '直径'
              : '';
  const unit =
    measure === '粗糙度'
      ? 'μm'
      : measure === '角度'
        ? '°'
        : dimensionUnit(d.unit || (raw.endsWith('MM') ? 'mm' : ''));
  const value = main
    ? Number(main[2])
    : /^\d+(?:\.\d+)?(?:±|[+-]|°|MM|$)/.test(raw)
      ? parseFloat(raw)
      : !/[×*X/]/.test(raw) && d.numeric_value != null
        ? d.numeric_value
        : null;
  return {
    feature: /安装孔|固定孔/.test(description) ? '安装孔' : description,
    quantity: quantity ? Number(quantity) : null,
    measure,
    unit,
    value,
    fit: raw.match(/Φ\d+(?:\.\d+)?([A-Z]\d{1,2})$/)?.[1] ? d.value.match(/[a-zA-Z]\d{1,2}\s*$/)?.[0] : null,
    upper: tolerance ? Number(tolerance) : offsets ? Number(offsets[1]) : null,
    lower: tolerance ? -Number(tolerance) : offsets ? Number(offsets[2]) : null,
  };
}

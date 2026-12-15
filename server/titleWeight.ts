import type { DrawingExtractionResult } from '../src/types/drawing.ts';

// 图签重量可能和日期、标准号等字段合并在同一条说明中。
export function normalizeTitleWeights(data: DrawingExtractionResult) {
  let changed = false;
  function convert(text: string) {
    const next = text.replace(/((?:重量|质量|净重|毛重)\s*[:：]?\s*\d+)[,，](?=\d+(?![\d,，.]))/g, '$1.');
    if (next !== text) changed = true;
    return next;
  }
  for (const note of data.standalone_texts ?? []) note.text = convert(note.text);
  const flags = data.flags?.process_and_precision_flags;
  if (flags) flags.forEach((text, i) => flags[i] = convert(text));
  if (data.flags?.summary) data.flags.summary = convert(data.flags.summary);
  return changed;
}

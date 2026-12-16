import { normalizeTitleWeights } from './titleWeight.ts';
import type { DrawingExtractionResult } from '../src/types/drawing.ts';
import { canonical } from '../src/lib/searchValues.ts';
import type { Mark } from './dwg.ts';
import { category, drawingNumber, sharedPortRow } from './cadEvidence.ts';

// Only for machine extractions. An explicit CAD number wins over a heuristic.
export function checkDrawing(data: DrawingExtractionResult, title?: Record<string, string>, marks?: Mark[], texts?: Mark[]) {
  const tb = data.title_block;
  const notes = new Set(data.review_notes);
  const number = canonical(tb.part_number);
  if (!drawingNumber(title?.图号栏) && number && number === canonical(tb.material)) {
    notes.add('图号与材料相同，未见独立图号依据，已留空待核。');
    tb.part_number = '';
  }
  if (category(tb.material)) {
    if (!category(title?.材料栏 ?? '')) notes.add('材料栏仅有图纸类别“' + tb.material + '”，材料牌号待核。');
    tb.material = '';
  }
  const seen = new Set<string>();
  for (const [i, row] of data.bom_items.entries()) {
    const seq = canonical(row.seq);
    if (seq && seen.has(seq) && !sharedPortRow(data.bom_items, i, texts))
      notes.add('明细序号 ' + row.seq + ' 重复，请按行核对原图引线。');
    seen.add(seq);
  }
  const dims = data.semantic_dimensions;
  const diameters = new Set(
    dims.flatMap((d) => {
      const m = canonical(d.value).match(/^Φ(\d+(?:\.\d+)?)(?:[×X*]\d+(?:\.\d+)?)?$/);
      return m ? [Number(m[1])] : [];
    })
  );
  const walls = new Set(
    dims.flatMap((d) => {
      const spec = canonical(d.value).match(/^Φ\d+(?:\.\d+)?[×X*](\d+(?:\.\d+)?)$/);
      return spec ? [Number(spec[1])] : [];
    })
  );
  // assemble appends CAD dimensions in the original order, after annotations.
  const start = dims.length - (marks?.length ?? 0);
  for (const [i, d] of dims.entries()) {
    if (d.category !== '尺寸' || !/^\d+(?:\.\d+)?$/.test(d.value)) continue;
    const mark = marks?.[i - start];
    const kind = mark?.text === d.value ? mark.dimensionType : undefined;
    const radius =
      /半径$/.test(d.semantic_key) &&
      kind !== 4 &&
      !diameters.has(Number(d.value) * 2) &&
      !/展开|折弯/.test(d.semantic_key);
    // Do not compare a vessel wall with the thickness of a separate nozzle.
    const wall =
      /^(?:剖面处?|剖视图|管道?|主管)?壁厚度?$/.test(d.semantic_key) &&
      walls.size === 1 &&
      !walls.has(Number(d.value));
    if (!radius && !wall) continue;
    const hint = kind === 0 || kind === 1 ? '线性尺寸' : '图面标注';
    d.semantic_key = hint + ' ' + d.value + '（对象待核）';
    d.confidence = Math.min(d.confidence, 0.5);
    notes.add(
      '标注 ' + d.value + (radius ? ' 缺少半径依据' : ' 与管材规格中的厚度不一致') + '，请按尺寸线核对。'
    );
  }
  if (notes.size) data.review_notes = [...notes];
  normalizeTitleWeights(data);
  return data;
}

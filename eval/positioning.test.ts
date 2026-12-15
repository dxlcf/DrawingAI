import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { normalizeExtraction } from '../server/extraction.ts';
import { assemble } from '../server/agent.ts';
import { mtextBox } from '../server/dwg.ts';
import { projectContent } from '../server/search/projection.ts';
import { alignDrawing, alignLayout, findEnclosingRegion } from '../src/lib/alignDrawing.ts';
import { pageGeometry, pdfAnchors, type PageGeometry } from '../src/lib/pageGeometry.ts';
import { dimensionNumber, dimensionParts } from '../src/lib/searchValues.ts';
import type { Box2D, DrawingRecord, LayoutRegion } from '../src/types/drawing.ts';

const view = (id: string, box_2d: Box2D): LayoutRegion => ({ id, label: id, region_type: '视图区', box_2d });

test('按预览的裁切和旋转矩阵投影文字四角，去掉重复文字层和页外文字', () => {
  const item = {
    str: 'R32', dir: 'ltr', fontName: 'f', width: 30, height: 10, hasEOL: false,
    transform: [10, 0, 0, 10, 40, 60],
  };
  const anchors = pdfAnchors({
    items: [item, item, { ...item, transform: [10, 0, 0, 10, 1000, 1000] }],
    styles: { f: { ascent: 0.8, descent: -0.2, vertical: false, fontFamily: 'sans-serif' } },
    lang: null,
  }, [0, 2, 2, 0, -20, -40], 400, 200);
  assert.equal(anchors.length, 1);
  assert.deepEqual(anchors[0].box, [199, 239, 501, 291]);
});

test('重复数值按位置一对一匹配，排除图签数字，错误引用不得替换原文', () => {
  const data = normalizeExtraction({
    layout_regions: [{ region_type: '标题栏', box_2d: [800, 430, 990, 990] }],
    semantic_dimensions: [
      { value: '20', box_2d: [650, 501, 811, 563] },
      { value: '20', box_2d: [160, 110, 200, 165] },
      { value: '21', box_2d: [130, 104, 152, 148] },
      { value: '20' },
    ],
  });
  const geometry: PageGeometry = { blocks: [], texts: [
    { text: '20', box: [145, 100, 168, 135] },
    { text: '20', box: [801, 510, 825, 524] },
    { text: '20', box: [607, 495, 630, 520] },
  ] };
  const out = alignDrawing(data, geometry, { pdfRefs: [1, 0, 2] });
  assert.deepEqual(out.semantic_dimensions.map(d => d.box_2d),
    [geometry.texts[2].box, geometry.texts[0].box, [130, 104, 152, 148], [0, 0, 0, 0]]);
  assert.deepEqual(out.semantic_dimensions.map(d => d.id), data.semantic_dimensions.map(d => d.id));
  assert.equal(out.semantic_dimensions[2].value, '21');
  const partial = alignDrawing({ ...data, semantic_dimensions: data.semantic_dimensions.slice(0, 3) }, geometry, { pdfRefs: [1, 0, 2] });
  assert.match(partial.review_notes?.join() ?? '', /位置待核/);
  assert.deepEqual(data.semantic_dimensions[0].box_2d, [650, 501, 811, 563]);
});

test('图面线条构成的直径符号和分行上下公差都落在原文框内，不将相邻数值拼成尺寸', () => {
  const data = normalizeExtraction({ semantic_dimensions: [
    { value: 'Ø45.6', numeric_value: 45 },
    { value: '14 +0.05/+0.02' },
    { value: '125', box_2d: [125, 540, 148, 583] },
  ] });
  const geometry: PageGeometry = { blocks: [], texts: [
    { text: '45,60', box: [200, 310, 222, 354], prefix: [200, 298, 222, 310] },
    { text: '14', box: [320, 310, 348, 334] },
    { text: '+', box: [306, 336, 326, 346] },
    { text: '+', box: [330, 336, 350, 346] },
    { text: '0,05', box: [306, 347, 326, 388] },
    { text: '0,02', box: [330, 347, 350, 388] },
    { text: '12', box: [128, 540, 150, 564] },
    { text: '5', box: [128, 569, 150, 581] },
  ] };
  const dims = alignDrawing(data, geometry).semantic_dimensions;
  assert.deepEqual(dims.map(d => d.box_2d), [[200, 298, 222, 354], [306, 310, 350, 388], [125, 540, 148, 583]]);
  assert.equal(dims[0].numeric_value, 45.6);
  assert.equal(dimensionParts({ ...dims[0], value: 'Φ45,60±0,02' }).upper, 0.02);
  assert.equal(dimensionNumber('4-Φ12,5'), 12.5);
  assert.equal(dimensionNumber('300 0.00 -0.01'), 300);
});

test('标题栏按字段和表格边界定位，错落在视图上的徽标框及文字一起移回图签', () => {
  const old = normalizeExtraction({
    layout_regions: [
      { region_type: '标题栏', box_2d: [615, 570, 788, 985] },
      { region_type: '独立说明区', label: '企业徽标', box_2d: [550, 440, 680, 560] },
    ],
    standalone_texts: [{ text: '图签徽标', box_2d: [550, 440, 680, 560] }],
  });
  const out = alignDrawing(old, {
    blocks: [[760, 440, 970, 980], [825, 460, 950, 558]],
    texts: ['图号', '名称', '比例', '材料'].map((text, i) => ({
      text, box: [780 + i * 40, 572, 800 + i * 40, 600],
    })),
  });
  assert.deepEqual(out.layout_regions[0].box_2d, [758, 563, 972, 982]);
  assert.deepEqual(out.layout_regions[1].box_2d, [823, 458, 952, 560]);
  assert.deepEqual(out.standalone_texts[0].box_2d, out.layout_regions[1].box_2d);
});

test('无文字层时按图面轮廓修正视图，排除图框，不越过空白吸附到其他视图', () => {
  const ctx = createCanvas(1000, 600).getContext('2d');
  ctx.strokeRect(30, 20, 940, 560);
  ctx.strokeRect(160, 110, 26, 350);
  ctx.strokeRect(430, 100, 360, 360);
  ctx.beginPath();
  ctx.moveTo(430, 280);
  ctx.lineTo(350, 280);
  ctx.stroke();
  const geometry = pageGeometry(ctx.getImageData(0, 0, 1000, 600));
  const regions = alignLayout([view('侧视图', [190, 154, 634, 196]), view('主视图', [122, 435, 762, 802])], geometry);
  assert.ok(regions[0].box_2d[2] >= 767 && regions[0].box_2d[3] < 210);
  assert.ok(regions[1].box_2d[1] <= 350 && regions[1].box_2d[1] > 330);
  assert.equal(findEnclosingRegion([395, 346, 448, 368], regions, ['视图区'])?.label, '主视图');
  assert.equal(findEnclosingRegion([900, 920, 950, 971], regions, ['视图区']), undefined);
  const joined = { blocks: [[130, 142, 785, 814] as Box2D], texts: [] };
  assert.deepEqual(alignLayout(regions, joined), regions);
});

test('DWG 用实际 MTEXT 插入点、方向和字高，标注内容仍以 CAD 为准', () => {
  const box = mtextBox({
    insertionPoint: { x: 260, y: 320, z: 0 }, direction: { x: 0, y: 1, z: 0 },
    extentsWidth: 80, extentsHeight: 14, attachmentPoint: 5, rotation: 0,
  }, { origin: { x: 100, y: 20 }, w: 1000, h: 500 });
  assert.deepEqual(box, [318, 151, 482, 169]);
  const data = assemble({
    sheet: 'A3', texts: [], ports: [], bom: [], title: {},
    dimensions: [{ x: 180, y: 400, text: '50,10', box_2d: box }],
  }, { layout: [['视图区', '主视图', [200, 120, 500, 450]]], title: {}, notes: [], dims: [] });
  assert.deepEqual(data.semantic_dimensions[0].box_2d, box);
  assert.equal(data.semantic_dimensions[0].numeric_value, 50.1);
  const record = { fileName: 'a.dwg', extraction: data } as DrawingRecord;
  const { evidence } = projectContent(record, 'page', [{ x: 180, y: 400, text: '50,10', box_2d: box }]);
  assert.deepEqual(evidence.find(e => e.target === data.semantic_dimensions[0].id)?.box, box);
  assert.deepEqual(evidence.find(e => e.source === 'cad[0]')?.box, box);
});

test('转换出的 PDF 仅保留一处同值标注时，优先保留 DWG 实测位置，其余位置才用 PDF 补齐', () => {
  const measured: Box2D = [300, 200, 330, 230], printed: Box2D = [340, 200, 370, 230];
  const data = assemble({
    sheet: 'A3', texts: [], ports: [], bom: [], title: {},
    dimensions: [
      { x: 215, y: 315, text: '25', box_2d: measured },
      { x: 225, y: 420, text: '25' },
    ],
  }, { layout: [['视图区', '主视图', [200, 120, 500, 450]]], title: {}, notes: [], dims: [] },
  { blocks: [], texts: [{ text: '25', box: printed }] });
  assert.deepEqual(data.semantic_dimensions.map(d => d.box_2d), [measured, printed]);
});

test('归一化小数框，丢弃无效分区且保留暂时无法定位的尺寸', () => {
  const result = normalizeExtraction({
    layout_regions: [{ box_2d: [0.56, 0.36, 0.32, 0.73] }, { box_2d: [null, '', 80, 10] }],
    semantic_dimensions: [{ value: 'R22,5' }],
  });
  assert.deepEqual(result.layout_regions.map(r => r.box_2d), [[320, 360, 560, 730]]);
  assert.deepEqual(result.semantic_dimensions[0].box_2d, [0, 0, 0, 0]);
});

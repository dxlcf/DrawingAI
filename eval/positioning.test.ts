import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { normalizeExtraction } from '../server/extraction.ts';
import { assemble } from '../server/agent.ts';
import { normalizeEngineeringNumbers } from '../src/lib/engineeringNumbers.ts';
import { looseParts, mtextBox } from '../server/dwg.ts';
import { projectContent } from '../server/search/projection.ts';
import { alignDrawing, alignLayout, findEnclosingRegion } from '../src/lib/alignDrawing.ts';
import { pageGeometry, pdfAnchors, type PageGeometry } from '../src/lib/pageGeometry.ts';
import { dimensionNumber, dimensionParts } from '../src/lib/searchValues.ts';
import type { Box2D, DrawingRecord, LayoutRegion } from '../src/types/drawing.ts';

const view = (id: string, box_2d: Box2D): LayoutRegion => ({ id, label: id, region_type: '视图区', box_2d });

test('细长侧视图可跨空白校准，带回厚度标注，旧版实测尺寸保持不变', () => {
  const original = normalizeExtraction({
    layout_regions: [view('侧视图', [300, 750, 600, 800])],
    semantic_dimensions: [{ value: '6', box_2d: [260, 680, 280, 695] }],
  });
  const geometry: PageGeometry = {
    blocks: [[270, 660, 540, 710]],
    texts: [{ text: '6', box: [260, 680, 280, 690] }],
  };
  const out = alignDrawing(original, geometry);
  assert.deepEqual(out.layout_regions[0].box_2d, [257, 656, 544, 714]);
  assert.equal(findEnclosingRegion(out.semantic_dimensions[0].box_2d, out.layout_regions)?.label, '侧视图');
  const upgraded = alignDrawing({ ...original, positioningVersion: 1 }, geometry);
  assert.equal(upgraded.positioningVersion, 3);
  assert.deepEqual(upgraded.semantic_dimensions, original.semantic_dimensions);
  assert.deepEqual(upgraded.layout_regions[0].box_2d, out.layout_regions[0].box_2d);
  assert.deepEqual(original.layout_regions[0].box_2d, [300, 750, 600, 800]);
});

test('横向薄板可收紧，多个候选、竞争视图、表格和远处轮廓均不吸附', () => {
  const a = view('薄板', [500, 150, 540, 450]);
  const thin: Box2D = [520, 165, 532, 440];
  assert.deepEqual(alignLayout([a], { blocks: [thin], texts: [] })[0].box_2d, [516, 161, 536, 444]);
  const near: Box2D = [560, 165, 590, 440];
  const b = view('另一投影', [620, 150, 660, 450]);
  const table: LayoutRegion = { ...view('表', [550, 100, 690, 490]), region_type: '工程附表' };
  for (const [regions, blocks] of [
    [[a], [near, [445, 165, 475, 440]]], [[a, b], [near]], [[a, table], [near]],
    [[a], [[700, 160, 730, 440]]],
  ] as [LayoutRegion[], Box2D[]][]) assert.deepEqual(alignLayout(regions, { blocks, texts: [] }), regions);
});

test('图签说明没有独立分区时仅匹配唯一的内嵌徽标', () => {
  const data = normalizeExtraction({
    layout_regions: [{ region_type: '标题栏', box_2d: [760, 440, 970, 980] }],
    standalone_texts: [{ type: '图签说明', text: 'EXAMPLE WORKS', box_2d: [780, 510, 900, 650] }],
  });
  const geometry: PageGeometry = {
    blocks: [[760, 440, 970, 980], [825, 460, 950, 558]],
    texts: ['图号', '比例', '材料'].map((text, i) => ({ text, box: [780 + i * 40, 572, 800 + i * 40, 600] })),
  };
  const out = alignDrawing(data, geometry);
  assert.deepEqual(out.standalone_texts[0].box_2d, [823, 458, 952, 560]);
  assert.equal(out.layout_regions[1].region_type, '企业徽标');
  assert.equal(out.standalone_texts[0].type, '独立标识');
  assert.ok(out.layout_regions[0].box_2d[1] > out.layout_regions[1].box_2d[3]);
  assert.deepEqual(alignDrawing(out, geometry).layout_regions, out.layout_regions);
  const partial = { ...data, positioningVersion: 2, layout_regions: [
    { ...out.layout_regions[0], box_2d: [760, 554, 970, 980] as Box2D }, out.layout_regions[1],
  ] };
  assert.deepEqual(alignDrawing(partial, geometry).layout_regions[0].box_2d, [760, 563, 970, 980]);
  geometry.blocks.push([800, 700, 900, 800]);
  assert.deepEqual(alignDrawing(data, geometry).standalone_texts, data.standalone_texts);
  assert.equal(alignDrawing(data, geometry).layout_regions.length, 1);
});

test('明细栏与图签共用外框时，旧结果仅分出徽标列，保留明细和实测尺寸', () => {
  const data = normalizeExtraction({
    layout_regions: [
      { region_type: '标题栏', box_2d: [810, 445, 970, 980] },
      { region_type: '明细栏', box_2d: [300, 630, 810, 980] },
    ],
    semantic_dimensions: [{ value: '42', box_2d: [200, 300, 230, 340] }],
  });
  const out = alignDrawing({ ...data, positioningVersion: 2 }, {
    blocks: [[300, 444, 970, 980], [826, 462, 959, 554]],
    texts: ['图号', '比例', '材料'].map((text, i) => ({ text, box: [820 + i * 40, 570, 839 + i * 40, 610] })),
  });
  assert.deepEqual(out.layout_regions[0].box_2d, [810, 560, 970, 980]);
  assert.deepEqual(out.layout_regions[1], data.layout_regions[1]);
  assert.deepEqual(out.layout_regions[2].box_2d, [824, 460, 961, 556]);
  assert.deepEqual(out.semantic_dimensions, data.semantic_dimensions);
});

test('投影法解释和公差栏名只定位图签内唯一的值，保留原文和 CAD 实测框', () => {
  const data = normalizeExtraction({
    layout_regions: [{ region_type: '标题栏', box_2d: [760, 565, 970, 980] }],
    standalone_texts: ['第一角法（投影法声明）', '一般公差：ISO 2768-c', '重量：0,56 kg'].map(text =>
      ({ text, box_2d: [800, 500, 935, 680] })),
  });
  const geometry: PageGeometry = { blocks: [], texts: [
    { text: '第一角法', box: [700, 490, 720, 550] },
    { text: '第一角法', box: [883, 574, 909, 631] },
    { text: '一般公差', box: [915, 571, 930, 610] },
    { text: 'ISO 2768-c', box: [932, 573, 963, 664] },
    { text: '重量', box: [764, 571, 783, 592] },
    { text: '0.56', box: [779, 630, 811, 669] },
    { text: 'kg', box: [779, 706, 811, 728] },
  ] };
  const out = alignDrawing(data, geometry);
  assert.deepEqual(out.standalone_texts.map(t => t.box_2d), [geometry.texts[1].box, geometry.texts[3].box, [779, 630, 811, 728]]);
  assert.equal(out.standalone_texts[0].text, data.standalone_texts[0].text);
  assert.equal(out.standalone_texts[0].type, '标准声明');
  assert.deepEqual(alignDrawing(data, geometry, { fixedNotes: new Set([0]) }).standalone_texts[0], data.standalone_texts[0]);
  geometry.texts.push({ text: '第一角法', box: [880, 700, 910, 755] });
  assert.deepEqual(alignDrawing(data, geometry).standalone_texts[0], data.standalone_texts[0]);
});

test('新图签字段使用原文框作为检索依据，没有定位时回退到标题栏', () => {
  const grid: Box2D = [715, 550, 965, 980];
  const method: Box2D = [810, 560, 830, 625];
  const data = assemble({
    sheet: 'A3', texts: [], ports: [], bom: [], title: {}, dimensions: [],
  }, {
    layout: [['标题栏', '图签', grid]], title: { general_tolerance: 'GB/T 1804-m' }, notes: [], dims: [],
  }, { blocks: [], texts: [
    { text: '投影法', box: [790, 560, 806, 615] },
    { text: '第一角法', box: method },
  ] });
  const { evidence, chunks } = projectContent({ fileName: 'b.dwg', extraction: data } as DrawingRecord, 'page', []);
  const projection = evidence.find(e => e.source === 'title_block.projection_method')!;
  assert.equal(projection.target, 'title:projection_method');
  assert.equal(projection.raw, '第一角法');
  assert.deepEqual(projection.box, method);
  assert.deepEqual(evidence.find(e => e.target === 'title:general_tolerance')?.box, grid);
  assert.ok(chunks.some(c => c.refs.includes(projection.id) && c.body.includes('投影法 第一角法')));
});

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

test('DWG 单重、总重和附表保留精度，数值与代号、列表分开处理', () => {
  const marks = [['序号', '名称', '数量', '单重', '总重', '备注'], ['1', '钢件', '2', '1,50', '3，00', '人工备注']]
    .flatMap((cells, j) => cells.map((text, i) => ({ text, x: i * 20, y: j * 10 })));
  const [, , , , , unit_weight, , notes] = looseParts(marks).rows[0];
  const data = normalizeExtraction({
    bom_items: [{ unit_weight, notes }, { quantity: '2,5', total_weight: '6,25 kg' }],
    other_tables: [{ headers: ['图号', '单重', '总重', '技术参数', '备注'],
      rows: [['A1,2', '0，050', '1,234.56', '-1,50 MPa', 'L=400,0-100℃']] }],
    technical_requirements: ['压力0,60 MPa，厚度1,50 mm；见1,2,3；图幅A3，1:5'],
  });
  assert.equal(data.bom_items[0].unit_weight, '1.50');
  assert.equal(data.bom_items[0].notes, '人工备注 总重：3.00');
  assert.equal(data.bom_items[1].quantity, 2.5);
  assert.equal(data.bom_items[1].notes, '总重：6.25 kg');
  assert.ok(normalizeEngineeringNumbers(data));
  assert.deepEqual(data.other_tables[0].rows[0], ['A1,2', '0.050', '1,234.56', '-1.50 MPa', 'L=400,0-100℃']);
  assert.equal(data.technical_requirements[0], '压力0.60 MPa，厚度1.50 mm；见1,2,3；图幅A3，1:5');
  assert.equal(normalizeEngineeringNumbers(data), false);
});

test('尺寸小数逗号转为点并保留精度和原图定位，说明文字不变', () => {
  const data = normalizeExtraction({ semantic_dimensions: [
    { value: '158,50', numeric_value: 15850 },
    { value: '495，00' },
    { value: 'Φ12,50±0,02', numeric_value: '12，50' },
    { value: '见图1，2', category: '引线注释' },
  ] });
  const box: Box2D = [200, 310, 222, 354];
  const dims = alignDrawing(data, { blocks: [], texts: [{ text: '158,50', box }] }).semantic_dimensions;
  assert.deepEqual(dims.map(d => [d.value, d.numeric_value]), [
    ['158.50', 158.5], ['495.00', 495], ['Φ12.50±0.02', 12.5], ['见图1，2', null],
  ]);
  assert.deepEqual(dims[0].box_2d, box);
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

test('DWG 同组引线按 CAD 位置排除表内文字，保留视图同文、技术要求和原生尺寸', () => {
  const table: Box2D = [20, 680, 590, 980];
  const data = assemble({
    sheet: 'A2', ports: [], bom: [], title: {},
    texts: [
      { x: 800, y: 300, text: 'NB/T47013.2-2015' },
      { x: 200, y: 300, text: 'NB/T47013.2-2015' },
      { x: 800, y: 700, text: '/', box_2d: [690, 790, 710, 810] },
      { x: 800, y: 900, text: '制图' },
      { x: 800, y: 500, text: '焊后清理。' },
      { x: 500, y: 900, text: '材料' },
    ],
    dimensions: [{ x: 800, y: 300, text: '25' }],
  }, {
    layout: [['视图区', '主视图', [50, 50, 500, 500]], ['工程附表', '设计数据表', table],
      ['标题栏', '标题栏', [800, 680, 980, 980]], ['明细栏', '明细栏', [800, 400, 980, 680]]],
    tables: [{ table_name: '管口表', rows: [['a']], box_2d: [600, 680, 780, 980] }],
    notes: [['引线注释', [0, 1, 2, 3, 5], table], ['技术要求', [4], table]], dims: [],
  });
  assert.deepEqual(data.semantic_dimensions.map(d => d.value), ['NB/T47013.2-2015', '25']);
  assert.deepEqual(data.technical_requirements, ['焊后清理。']);
  assert.equal(data.other_tables.length, 1);
});

test('DWG 通过明细和带伸出长度的管口表补齐视图标识，同文按位置保留', () => {
  const line = (y: number, cells: string[]) => cells.map((text, i) => ({ text, x: 700 + i * 60, y }));
  const data = assemble({
    sheet: 'A2', ports: [], title: {}, dimensions: [],
    bom: [['1', '', '支座', '', '1', '', '', '']],
    texts: [
      { x: 100, y: 100, text: '1' }, { x: 150, y: 100, text: '2' },
      { x: 200, y: 100, text: 'm' }, { x: 300, y: 100, text: 'm' },
      { x: 200, y: 200, text: 'n1' }, { x: 300, y: 200, text: 'n1~n2' },
      { x: 400, y: 200, text: 'm,n1' }, { x: 450, y: 200, text: 'n3' },
      { x: 450, y: 700, text: '1' }, { x: 550, y: 300, text: 'm' },
      ...line(300, ['符号', '公称尺寸', '用途或名称', '接管伸出长度']),
      ...line(320, ['m', '50', '出口', '150']), ...line(340, ['n1,n2', '80', '手孔', '/']),
    ],
  }, {
    layout: [['视图区', '主视图', [50, 50, 500, 600]], ['明细栏', '明细栏', [250, 500, 450, 600]]],
    notes: [['引线注释', [2, 3], [20, 40, 50, 60]]], dims: [],
  });
  assert.deepEqual(data.semantic_dimensions.map(d => d.value), ['1', 'm', 'm', 'n1', 'n1~n2', 'm,n1']);
  assert.deepEqual(data.semantic_dimensions.slice(1, 3).map(d => d.box_2d[1]), [192, 292]);
  assert.equal(data.other_tables[0].rows.length, 2);
});

test('归一化小数框，丢弃无效分区且保留暂时无法定位的尺寸', () => {
  const result = normalizeExtraction({
    layout_regions: [{ box_2d: [0.56, 0.36, 0.32, 0.73] }, { box_2d: [null, '', 80, 10] }],
    semantic_dimensions: [{ value: 'R22,5' }],
  });
  assert.deepEqual(result.layout_regions.map(r => r.box_2d), [[320, 360, 560, 730]]);
  assert.deepEqual(result.semantic_dimensions[0].box_2d, [0, 0, 0, 0]);
});

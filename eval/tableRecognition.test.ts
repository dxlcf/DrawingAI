import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsPDF } from 'jspdf';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { analyzeDwg } from '../server/agent.ts';
import { analyzeBaseline, normalizeExtraction } from '../server/extraction.ts';
import { auditDrawing, evaluateAudit } from '../server/drawingAudit.ts';
import { Progress } from '../server/progress.ts';
import { prepareDrawing } from '../server/prepare.ts';
import { projectContent } from '../server/search/projection.ts';
import type { Box2D, DrawingRecord, LayoutRegion } from '../src/types/drawing.ts';
import { applyPdfBom, pdfBomEvidence, separatePartsList } from '../server/pdfBom.ts';
import type { StepEvent } from '../src/lib/progress.ts';

const model = { modelName: 'test', baseUrl: 'https://192.0.2.1/v1', apiKey: 'test-only' };
const geometry = { blocks: [], texts: [] };
test('管件表旁的图签按底部表头与连续序号拆出零件表，缺行时不裁', () => {
  const regions: LayoutRegion[] = [
    { id: 'title', label: '图签', region_type: '标题栏', box_2d: [700, 700, 970, 980] },
  ];
  const pdf = { blocks: [], texts: ['序', '号', '代号', '名称', '数量', '材料'].map((text, i) =>
    ({ text, box: [755, 710 + 12 * i, 767, 720 + 12 * i] as Box2D })) };
  const marks = [{ x: 210, y: 710, text: '管件号' }, { x: 716, y: 740, text: '1' },
    { x: 716, y: 725, text: '3' }];
  separatePartsList(regions, pdf, marks);
  assert.equal(regions.length, 1);
  marks[2].text = '2';
  separatePartsList(regions, pdf, marks);
  assert.deepEqual(regions[0].box_2d, [767, 700, 970, 980]);
  assert.deepEqual(regions[1].box_2d, [719, 700, 767, 980]);
});

const page = createCanvas(1000, 600);
const ctx = page.getContext('2d');
ctx.fillStyle = 'white';
ctx.fillRect(0, 0, 1000, 600);
ctx.fillStyle = 'red';
ctx.fillRect(500, 450, 500, 150);
ctx.fillStyle = 'green';
ctx.fillRect(390, 480, 105, 114);
ctx.fillStyle = 'blue';
ctx.fillRect(500, 240, 500, 207);
const image = page.toDataURL('image/png');
const grid = { region_type: '标题栏', label: '图签', box_2d: [750, 500, 1000, 1000] };
const logo = { region_type: '独立说明区', label: '企业徽标', box_2d: [800, 390, 990, 495] };
const bom = { region_type: '明细栏', label: '明细栏', box_2d: [400, 500, 745, 1000] };
const title = {
  title_block: { part_name: '端盖', part_number: 'DG-1', projection_method: '第一角法', general_tolerance: 'ISO 2768-c',
    logo_text: 'EXAMPLE WORKS', logo_symbol: '圆环内有星形', weight: '0,065 kg' },
  title_field_boxes: {
    projection_method: [250, 100, 350, 300], general_tolerance: [500, 100, 600, 300],
    logo_symbol: [250, 200, 700, 800], part_name: [100, -1, 200, 500],
  },
  standalone_texts: [{ text: '裁图越权说明' }], semantic_dimensions: [{ value: '123' }],
};
const rows = { bom_items: [{ seq: '7', name: '螺栓', version: 'B', quantity: 3, unit_weight: '0,500 kg' }] };
const ok = { ok: true, issues: [] };
const report = {
  title: ok, bom: ok, tables: ok, tech: ok, standalone: ok,
  identity: { part_name: '端盖', part_number: 'DG-1' },
  counts: { bom: 1, tables: [], tech: 0, standalone: 1 },
};

function provider(t: TestContext, ...outputs: unknown[]) {
  const requests: { text: string; images: string[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body));
    const [part, ...images] = messages.at(-1).content;
    requests.push({ text: part.text, images: images.map((i: { image_url: { url: string } }) => i.image_url.url) });
    const next = outputs.shift();
    const content = JSON.stringify(typeof next === 'function' ? next() : next);
    return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 20, completion_tokens: 8 } });
  });
  return requests;
}

function sharedGrid() {
  const line = (top: number, values: string[]) => values.flatMap((text, i) => {
    const x = [650, 730, 790, 865, 950][i];
    return text ? [{ text, box: [top, x - 8, top + 16, x + 8] as Box2D }] : [];
  });
  return { blocks: [[670, 450, 970, 975] as Box2D], texts: [
    ...line(755, ['1', 'P-1', 'A', '垫片（1）', '25']),
    ...line(785, ['序号', '图号或标准号', '版次', '名称及规格', '数量']),
    ...line(680, ['2', 'DIN 1', '', '圆销', '2']),
    ...line(825, ['', '图名', '', '总装图']),
  ] };
}

const sharedTitle = { ...grid, box_2d: [810, 560, 970, 975] };
const partialList = { ...bom, box_2d: [670, 440, 970, 810] };
const partialRows = [
  { seq: '2', part_number: 'DIN 1', name: '', quantity: 1 },
  { seq: '1', part_number: 'P-1', name: '', quantity: 1 },
];

test('共框 PDF 明细裁图覆盖最右列、排除图签，按序号与代号恢复名称和数量', async t => {
  const requests = provider(t, { layout_regions: [partialList, sharedTitle] }, title, { bom_items: partialRows });
  const data = await analyzeBaseline({ imageDataUrl: image, geometry: sharedGrid() }, model);
  assert.deepEqual(data.layout_regions[0].box_2d, [670, 610, 807, 975]);
  assert.match(requests[2].text, /垫片（1）/);
  assert.match(requests[2].text, /25/);
  assert.doesNotMatch(requests[2].text, /总装图/);
  assert.deepEqual(data.bom_items.map(i => [i.seq, i.name, i.quantity]), [['2', '圆销', 2], ['1', '垫片（1）', 25]]);
});

test('表头明确时仍可扩框，重复序号、代号冲突、拆分单元格及多表不自动回填', () => {
  const regions = normalizeExtraction({ layout_regions: [partialList, sharedTitle] }).layout_regions;
  const g = sharedGrid();
  const evidence = pdfBomEvidence(regions, g)!;
  for (const change of [{ seq: '1' }, { part_number: 'P-2' }]) {
    const items = [{ ...partialRows[0], ...change }, { ...partialRows[1] }];
    applyPdfBom(items, evidence.rows!);
    assert.deepEqual(items.map(i => i.quantity), [1, 1]);
  }
  g.texts.push({ text: '附加', box: [755, 875, 771, 890] });
  assert.deepEqual(pdfBomEvidence(regions, g)!.box, evidence.box);
  assert.equal(pdfBomEvidence(regions, g)!.rows, undefined);
  assert.equal(pdfBomEvidence([...regions, regions[0]], g), undefined);
});

async function centerPixel(url: string) {
  assert.notEqual(url, image);
  const img = await loadImage(Buffer.from(url.split(',')[1], 'base64'));
  const ctx = createCanvas(img.width, img.height).getContext('2d');
  ctx.drawImage(img, 0, 0);
  return [...ctx.getImageData(Math.floor(img.width / 2), Math.floor(img.height / 2), 1, 1).data];
}

test('扫描图先识别版面和尺寸，再分别读取图签和明细。徽标另附特写，按裁图位置排除表内同文', async t => {
  const outside = { text: 'ISO 2768-c', box_2d: [110, 650, 135, 780] };
  const requests = provider(t, {
    layout_regions: [logo, grid, bom, { region_type: '视图区', label: '主视图', box_2d: [100, 100, 400, 480] }],
    standalone_texts: [
      { text: '第一角法', box_2d: [808, 545, 834, 646] },
      { text: 'ISO 2768-c', box_2d: [872, 545, 898, 646] },
      { text: 'EXAMPLE WORKS', box_2d: logo.box_2d },
      { text: '螺栓', box_2d: [540, 520, 550, 570] }, outside,
    ],
    semantic_dimensions: [
      { value: '3', box_2d: [220, 170, 260, 200] }, { value: '3', box_2d: [530, 900, 555, 930] },
    ],
  }, title, { ...rows, title_block: { part_number: '错列' } }, report);
  const steps: StepEvent[] = [];
  const progress = new Progress(undefined, undefined, e => {
    if (e.type === 'step' && e.status === 'done') steps.push(e);
  });
  let usage = 0;
  const data = await analyzeBaseline({ imageDataUrl: image, geometry }, model, () => usage++, progress);
  assert.deepEqual(steps.map(s => s.id), ['vision', 'tables', 'merge']);
  assert.equal(usage, 3);
  assert.deepEqual(steps[1].tokens, { input: 40, output: 16 });
  assert.deepEqual(requests.map(r => r.images.length), [1, 2, 1]);
  assert.deepEqual(await centerPixel(requests[1].images[0]), [255, 0, 0, 255]);
  assert.deepEqual(await centerPixel(requests[1].images[1]), [0, 128, 0, 255]);
  assert.deepEqual(await centerPixel(requests[2].images[0]), [0, 0, 255, 255]);
  assert.equal(data.layout_regions[0].region_type, '企业徽标');
  assert.equal(data.title_block.logo_text, 'EXAMPLE WORKS');
  assert.equal(data.title_block.weight, '0.065 kg');
  assert.equal(data.title_block.part_number, 'DG-1');
  assert.deepEqual(data.title_field_boxes, {
    projection_method: [808, 545, 834, 646], general_tolerance: [872, 545, 898, 646], logo_symbol: [845, 407, 935, 478],
  });
  assert.deepEqual(data.standalone_texts.map(n => n.box_2d), [outside.box_2d]);
  assert.deepEqual(data.semantic_dimensions.map(d => d.box_2d), [[220, 170, 260, 200]]);
  assert.equal(data.bom_items[0].version, 'B');
  assert.equal(data.bom_items[0].unit_weight, '0.500 kg');
  assert.equal((await auditDrawing(data, image, model, progress, null, geometry)).status, 'passed');
  assert.deepEqual(JSON.parse(requests[3].text).candidate.standalone, [outside.text]);
  const { evidence } = projectContent({ extraction: data, fileName: 'test.png' } as DrawingRecord, 'page', []);
  assert.deepEqual(evidence.find(e => e.target === 'title:logo_text')?.box, logo.box_2d);
  assert.deepEqual(evidence.find(e => e.target === 'title:logo_symbol')?.box, data.title_field_boxes.logo_symbol);
});

test('DWG 在分区与尺寸都完成后裁图，明细、图签和实测尺寸保留原生值，框外文字不进入裁图请求', async t => {
  const requests = provider(t, { regions: [
    { region_type: '标题栏', label: '图签', bbox_2d: [500, 750, 1000, 1000] },
    { region_type: '明细栏', label: '零件清单', bbox_2d: [500, 400, 1000, 745] },
  ] }, { notes: [], dims: [[0, '外径', '尺寸']] },
  { title_block: { part_number: '错号', material: '错料', projection_method: '第三角法' },
    title_field_boxes: { part_number: [100, 100, 200, 500] } }, rows);
  const order: string[] = [];
  const progress = new Progress(undefined, undefined, e => {
    if (e.type === 'step' && e.status === 'done') order.push(e.id);
  });
  const data = await analyzeDwg({
    title: { 图号栏: 'DG-1', 材料栏: '钢' }, sheet: 'A4', ports: [],
    bom: [['1', '', '垫片', '', '2', '', '', '']],
    texts: [{ x: 60, y: 200, text: '框外' }, { x: 810, y: 910, text: '图签原文' }, { x: 600, y: 510, text: '明细原文' }],
    dimensions: [{ x: 80, y: 90, text: 'Φ80', box_2d: [80, 65, 100, 95] }],
  }, image, model, undefined, progress, geometry);
  assert.deepEqual(new Set(order.slice(0, 2)), new Set(['semantic', 'layout']));
  assert.deepEqual(order.slice(2), ['tables', 'merge']);
  assert.match(requests[2].text, /图签原文/);
  assert.doesNotMatch(requests[2].text, /框外|明细原文/);
  assert.match(requests[3].text, /明细原文/);
  assert.doesNotMatch(requests[3].text, /框外|图签原文/);
  assert.equal(data.title_block.part_number, 'DG-1');
  assert.equal(data.title_field_boxes?.part_number, undefined);
  assert.equal(data.title_block.material, '钢');
  assert.equal(data.title_block.projection_method, '第三角法');
  assert.equal(data.bom_items[0].name, '垫片');
  assert.deepEqual(data.semantic_dimensions[0].box_2d, [80, 65, 100, 95]);
});

test('PDF 选定页旋转 90 度后按预览的千分坐标重新渲染局部，渲染器只留在任务中', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawingai-crops-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pdf = new jsPDF({ unit: 'pt', format: [200, 400] });
  pdf.internal.events.subscribe('putPage', () => {
    (pdf.internal as typeof pdf.internal & { write(s: string): void }).write('/Rotate 90');
  });
  pdf.addPage();
  pdf.setFillColor(255, 0, 0).rect(140, 20, 40, 80, 'F');
  const file = join(dir, 'test.pdf');
  await writeFile(file, new Uint8Array(pdf.output('arraybuffer')));
  const { data, analysis } = await prepareDrawing({
    input: { drawingId: 'sample', format: 'pdf', fileName: 'test.pdf', page: 2, paired: false },
    files: [file], settings: { llm: { provider: 'openai_compatible', ...model } },
  }, new Progress());
  assert.ok(!('renderCrops' in data));
  assert.ok(analysis.renderCrops);
  const [red, white] = await analysis.renderCrops([[750, 800, 880, 930], [20, 20, 90, 90]], new AbortController().signal);
  assert.deepEqual(await centerPixel(red), [255, 0, 0, 255]);
  assert.deepEqual(await centerPixel(white), [255, 255, 255, 255]);
  const crop = await loadImage(Buffer.from(red.split(',')[1], 'base64'));
  assert.equal(crop.width, 910);
  assert.equal(crop.height, 455);
});

test('无有效表格框不调用裁图模型，徽标读不清只提示标题栏，不伪造独立说明', async t => {
  const requests = provider(t, { layout_regions: [{ ...grid, box_2d: [0, 0, 1000, 1000] }] },
    { layout_regions: [logo] }, { title_block: { part_name: '徽标图中虚构的图名' } });
  await analyzeBaseline({ imageDataUrl: image, geometry }, model);
  assert.equal(requests.length, 1);
  const data = await analyzeBaseline({ imageDataUrl: image, geometry }, model);
  assert.equal(data.title_block.part_name, '');
  const audit = evaluateAudit(data, null, { ...report, counts: { ...report.counts, bom: 0, standalone: 0 } });
  assert.ok(audit.issues.some(i => i.section === 'title' && /徽标/.test(i.message)));
  assert.ok(!audit.issues.some(i => i.section === 'standalone'));
});

test('图签裁图只返回文字时，复用整页读出的唯一字段位置，排除无定位同文', async t => {
  const method = { text: '第一角法', box_2d: [805, 514, 830, 600] };
  const tolerance = { text: 'ISO 2768-c', box_2d: [855, 514, 890, 620] };
  provider(t, { layout_regions: [grid], standalone_texts: [method, tolerance, { text: tolerance.text }] },
    { title_block: { projection_method: method.text, general_tolerance: tolerance.text } });
  const data = await analyzeBaseline({ imageDataUrl: image, geometry }, model);
  assert.deepEqual(data.title_field_boxes, { projection_method: method.box_2d, general_tolerance: tolerance.box_2d });
  assert.deepEqual(data.standalone_texts.map(n => n.box_2d), [[0, 0, 0, 0]]);
});

test('占据大部分图面的明细栏仍单独读取，重复版面框只发送一份裁图', async t => {
  const large = { ...bom, box_2d: [25, 60, 820, 970] };
  const requests = provider(t, { layout_regions: [large, large] }, rows);
  const data = await analyzeBaseline({ imageDataUrl: image, geometry }, model);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].images.length, 1);
  assert.equal(data.bom_items.length, 1);
});

test('局部文字层只有表内原文，不能吸附表外同文。裁图值与栏内原文冲突时不能静默丢弃说明', async t => {
  const outside = { text: 'ISO 2768-c', box_2d: [704, 532, 721, 635] };
  const inside = { text: 'ISO 2768-c', box_2d: [800, 532, 818, 635] };
  const first = { layout_regions: [grid], standalone_texts: [outside] };
  const evidence = { blocks: [], texts: [
    { text: '一般公差', box: [780, 532, 795, 613] as [number, number, number, number] },
    { text: inside.text, box: inside.box_2d as [number, number, number, number] },
  ] };
  provider(t, first, title, { ...first, standalone_texts: [{ ...inside, text: 'ISO 2768-m' }] },
    { title_block: { general_tolerance: 'ISO 2768-m' } });
  const data = await analyzeBaseline({ imageDataUrl: image, geometry: evidence }, model);
  assert.deepEqual(data.standalone_texts.map(n => n.box_2d), [outside.box_2d]);
  assert.deepEqual(data.title_field_boxes?.general_tolerance, inside.box_2d);
  const conflict = await analyzeBaseline({ imageDataUrl: image, geometry: evidence }, model);
  assert.equal(conflict.standalone_texts[0].text, 'ISO 2768-m');
  assert.ok(evaluateAudit(conflict, null, report, evidence).issues.some(i =>
    i.section === 'title' && i.message.includes('ISO 2768-c')));
});

test('裁图中止或返回错误结构时，不继续读明细或提交合并', async t => {
  const cancelled = new Progress(), failed = new Progress();
  const first = { layout_regions: [grid, bom] };
  const requests = provider(t, first, () => { cancelled.cancel(); return title; }, first, { title_block: [] });
  const run = (p: Progress) => analyzeBaseline({ imageDataUrl: image, geometry }, model, undefined, p);
  await assert.rejects(run(cancelled), { name: 'AbortError' });
  await assert.rejects(run(failed), /标题栏裁图/);
  assert.equal(failed.failedStep, 'tables');
  assert.equal(requests.length, 4);
});

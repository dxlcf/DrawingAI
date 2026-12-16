import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { auditDrawing, evaluateAudit } from '../server/drawingAudit.ts';
import { measurementKey } from '../server/auditNumbers.ts';
import { auditTableTarget } from '../src/lib/auditTarget.ts';
import { analyzeBaseline } from '../server/extraction.ts';
import { mergeTitleDeclarations } from '../server/titleDeclarations.ts';
import type { PageGeometry } from '../src/lib/pageGeometry.ts';
import { assemble } from '../server/agent.ts';
import { drawingNumber, numberedBlock, designRows } from '../server/cadEvidence.ts';
import type { CadPage } from '../server/dwg.ts';
import { Progress } from '../server/progress.ts';
import { createEmptyExtraction, type DrawingRecord, type LayoutRegion } from '../src/types/drawing.ts';
import { drawingStatus } from '../src/lib/drawingLibrary.ts';
import { mergeOutput } from '../src/lib/parseQueue.ts';
import { finishTrace, newTrace } from '../src/lib/progress.ts';

function sample() {
  const data = createEmptyExtraction();
  data.title_block.part_name = '端盖';
  data.title_block.part_number = 'DG-1';
  return data;
}
const ok = { ok: true, issues: [] };
test('合并的编号条款按内容计数，漏号、重复和实质差异仍复核', () => {
  const data = sample();
  const lines = Array.from({ length: 7 }, (_, i) => (i + 1) + '.焊丝直径Φ1.6-2.0mm。');
  const good = { ...report, counts: { ...report.counts, tech: 7 } };
  for (const separator of ['', '\n']) {
    data.technical_requirements = ['技术要求及说明：' + lines.join(separator)];
    assert.equal(evaluateAudit(data, null, good).status, 'passed');
    assert.equal(data.technical_requirements.length, 1);
    const bad = evaluateAudit(data, null, { ...good, tech: { ok: false, issues: ['第2条焊丝直径不一致'] } });
    assert.deepEqual(bad.issues.map(i => i.message), ['第2条焊丝直径不一致']);
  }
  for (const replacement of ['', lines[2]]) {
    data.technical_requirements = [lines.join('').replace(lines[1], replacement)];
    assert.equal(evaluateAudit(data, null, good).status, 'needs_review');
  }
});

test('工程量精确比较范围及公差，标识、单位和有效数位不放宽', () => {
  for (const [a, b] of [
    ['Φ1.6-2mm', 'Φ1.60-2.0mm'], ['10±0.1mm', '10.00±0.100mm'],
    ['压力0,20 MPa', '压力0.2MPa'], ['L=1500', 'L=1500.00'],
  ]) assert.equal(measurementKey(a), measurementKey(b));
  for (const [a, b] of [
    ['Φ1.6-2mm', 'Φ1.6-2.0000000000000001mm'], ['2mm', '2cm'], ['-2mm', '2mm'],
    ['10±0.1mm', '10±0.01mm'], ['DG-1.0', 'DG-1'], ['版本2.0', '版本2'],
  ]) assert.notEqual(measurementKey(a), measurementKey(b));
});

test('合并条款中的等值读数同时通过原文和模型核验，不过滤同组其他差异', () => {
  const data = sample();
  data.technical_requirements = ['1.去毛刺。2.焊丝直径Φ1.6-2mm。'];
  const geometry = { blocks: [], texts: [{ text: '2.焊丝直径Φ1.60-2.0mm。', box: [1, 2, 3, 4] as [number, number, number, number] }] };
  const issues = ['第2条焊丝直径Φ1.6-2mm，原图为Φ1.6-2.0mm'];
  const result = { ...report, counts: { ...report.counts, tech: 2 }, tech: { ok: false, issues } };
  assert.equal(evaluateAudit(data, null, result, geometry).status, 'passed');
  assert.equal(data.technical_requirements[0], '1.去毛刺。2.焊丝直径Φ1.6-2mm。');
  issues.push('第2条焊丝直径Φ1.6-2mm，原图为Φ1.6-2.1mm', '第2条遗漏焊接条件');
  assert.deepEqual(evaluateAudit(data, null, result, geometry).issues.map(i => i.message), issues.slice(1));
  geometry.texts[0].text = '2.焊丝直径Φ1.60-2.1mm。';
  assert.equal(evaluateAudit(data, null, { ...result, tech: ok }, geometry).status, 'needs_review');
});

test('附表提示按表名和数据行定位，歧义或越界时回退', () => {
  const tables = ['管口明细栏', '设计数据表'].map(name => ({
    id: name, table_name: name, table_type: name, headers: ['值'], rows: Array(10).fill(['']),
  }));
  assert.deepEqual(auditTableTarget(tables, '设计数据表行5数值空，原图为常压'), { id: '设计数据表', row: 5 });
  assert.deepEqual(auditTableTarget(tables, '管口明细栏行10备注空'), { id: '管口明细栏', row: 10 });
  assert.deepEqual(auditTableTarget(tables, '技术特性表第 11 行'), { id: '设计数据表', row: undefined });
  assert.equal(auditTableTarget(tables, '附表数量不符'), undefined);
  assert.equal(auditTableTarget([...tables, tables[1]], '设计数据表行1'), undefined);
});
const report = {
  title: ok,
  bom: ok,
  tables: ok,
  tech: ok,
  standalone: ok,
  identity: { part_name: '端盖', part_number: 'DG-1' },
  counts: { bom: 0, tables: [], tech: 0, standalone: 0 },
};
const model = { baseUrl: 'https://192.0.2.1/v1', apiKey: 'test-only', modelName: 'test' };

const cadPage: CadPage = {
  title: { 图名: '端盖', 图号栏: '客户A，项目B', 材料栏: '总图' },
  sheet: 'A3',
  texts: [],
  dimensions: [],
  bom: [],
  ports: [],
};
const plan = { layout: [['标题栏', '图签', [810, 800, 970, 950]]], title: {}, notes: [], dims: [] };
const noNumber = { ...report, identity: { part_name: '端盖', part_number: '' } };
test('客户项目与图纸类别不作图号和材料，未分类和相互矛盾的编号仍需复核', () => {
  const data = assemble(cadPage, plan);
  assert.equal(evaluateAudit(data, cadPage, noNumber).status, 'passed');
  assert.equal(evaluateAudit(data, cadPage, report).status, 'needs_review');
  assert.equal(drawingNumber('客户A；图号：DG-1'), 'DG-1');
  assert.equal(drawingNumber('图号：A，图号：B'), undefined);
  assert.equal(drawingNumber('客户A，项目B 图号：C'), undefined);
  assert.equal(drawingNumber('客户A，项目2024XZ环保'), '');
  assert.equal(drawingNumber('客户A，项目2024XZ图号'), undefined);
  assert.equal(evaluateAudit(data, { ...cadPage, title: { 图号栏: '不明确' } }, noNumber).status, 'needs_review');
});

test('用途覆盖误分的技术区，明细标签对应原生 BOM，漏字、漏行和额外附表仍拦截', async (t) => {
  const cad: CadPage = {
    ...cadPage,
    bom: [['1', '', '螺栓', '钢', '4', '', 'M8', '镀锌']],
    texts: [{ x: 120, y: 110, text: '设备用，1套/台，共2台', box_2d: [100, 100, 180, 400] }],
  };
  const data = assemble(cad, {
    ...plan,
    layout: [
      ...plan.layout,
      ['工程附表', '明细栏', [500, 550, 800, 950]],
      ['技术要求区', '技术要求', [100, 100, 180, 400]],
    ],
  });
  const good = { ...noNumber, counts: { ...report.counts, bom: 1, standalone: 1 } };
  const requests = replies(t, good);
  assert.equal((await auditDrawing(data, image, model, new Progress(), cad)).status, 'passed');
  assert.doesNotMatch(requests[0].text, /镀锌/);
  assert.equal(requests[0].url, image);
  const broken = structuredClone(data);
  broken.bom_items[0].quantity = 5;
  broken.standalone_texts[0].text = '设备用，1套/台，共3台';
  broken.layout_regions[1].label = '参数表';
  const sections = new Set(evaluateAudit(broken, cad, good).issues.map((i) => i.section));
  assert.deepEqual(sections, new Set(['bom', 'standalone', 'tech', 'tables']));
  broken.bom_items = [];
  assert.equal(evaluateAudit(broken, cad, noNumber).status, 'needs_review');
  cad.texts.push({ text: '表面需打磨', x: 200, y: 130 });
  assert.ok(evaluateAudit(data, cad, good).issues.some((i) => i.section === 'tech'));
});

test('已有用量不能掩盖遗漏的项目用途', () => {
  const cad = {
    ...cadPage,
    texts: [
      { x: 300, y: 300, text: '新建工程项目专用' },
      { x: 300, y: 350, text: '共4台' },
    ],
  };
  const data = assemble(cad, plan);
  assert.equal(data.standalone_texts.length, 1);
  const audit = evaluateAudit(data, cad, { ...noNumber, counts: { ...report.counts, standalone: 1 } });
  assert.equal(audit.issues[0].section, 'standalone');
});

test('整页清单保留长订单号末尾和整段多行说明', async (t) => {
  const order = '订单号：20261215000123';
  const usage = '甲设备用，1套/台，共2台\n乙设备用，2套/台，共3台';
  const cad = { ...cadPage, texts: [order, usage].map((text, i) => ({ x: 100 + i * 200, y: 200, text })) };
  const data = assemble(cad, plan);
  const requests = replies(t, { ...noNumber, counts: { ...report.counts, standalone: 2 } });
  assert.equal((await auditDrawing(data, image, model, new Progress(), cad)).status, 'passed');
  assert.deepEqual(JSON.parse(requests[0].text).standalone, [
    [200, 100, order, 1],
    [200, 300, usage, 2],
  ]);
});

test('两个位置的同文均须提取，重复添加或遗漏任一条不能放行', () => {
  const cad = { ...cadPage, texts: [100, 600].map((x) => ({ x, y: 100, text: '理论展开尺寸以示例表为准' })) };
  const data = assemble(cad, plan);
  for (const count of [2, 1, 3]) {
    data.technical_requirements = Array(count).fill(cad.texts[0].text);
    const verdict = evaluateAudit(data, cad, { ...noNumber, counts: { ...report.counts, tech: count } });
    assert.equal(verdict.status, count === 2 ? 'passed' : 'needs_review');
  }
});

test('CAD 表头、数值、单位和数量独立校验，不能用模型通过覆盖差异', () => {
  const cad = {
    ...cadPage,
    texts: [
      { x: 150, y: 30, text: '技术特性表' },
      { x: 100, y: 50, text: '设计压力MPa' },
      { x: 200, y: 50, text: '0.2' },
      { x: 100, y: 70, text: '介质' },
      { x: 200, y: 70, text: '水' },
    ],
  };
  const data = assemble(cad, {
    ...plan,
    tables: [
      {
        table_name: '设计数据表',
        headers: ['项目', '数值', '单位'],
        rows: [
          ['设计压力', '0.2', 'MPa'],
          ['介质', '水', ''],
        ],
      },
    ],
  });
  const good = { ...noNumber, counts: { ...report.counts, tables: [2] } };
  data.other_tables[0].rows[0][1] = '0.200';
  assert.equal(evaluateAudit(data, cad, good).status, 'passed');
  for (const [index, value] of [
    [1, '0.3'],
    [2, 'mPa'],
  ] as const) {
    const broken = structuredClone(data);
    broken.other_tables[0].rows[0][index] = value;
    assert.equal(evaluateAudit(broken, cad, good).status, 'needs_review');
  }
  data.other_tables[0].headers.reverse();
  assert.equal(evaluateAudit(data, cad, good).status, 'needs_review');
});

test('按编号与同栏续行恢复技术要求，隔离串入的数字，数量说明不可漏', () => {
  const texts = ['技术要求', '1.表面不得有', '5', '裂纹。', '2.清洁。', '共3台'].map((text, i) => ({
    text,
    x: i === 2 ? 100 : 600,
    y: 20 + i * 12,
  }));
  const cad = { ...cadPage, texts };
  const data = assemble(cad, { ...plan, notes: [['技术要求', [1, 2, 3]]] });
  assert.deepEqual(data.technical_requirements, ['1.表面不得有裂纹。', '2.清洁。']);
  assert.equal(data.standalone_texts[0].text, '共3台');
  const good = { ...noNumber, counts: { ...report.counts, tech: 2, standalone: 1 } };
  assert.equal(evaluateAudit(data, cad, good).status, 'passed');
  data.technical_requirements[0] = '1.表面不得有';
  assert.equal(evaluateAudit(data, cad, good).status, 'needs_review');
  assert.equal(numberedBlock(texts.map((m) => (m.text === '2.清洁。' ? { ...m, text: '3.清洁。' } : m))), undefined);
});

test('设计数据按同一行恢复单位和错列值，多值列拒绝猜测', () => {
  const texts = [
    { x: 150, y: 30, text: '技术特性表' },
    { x: 100, y: 50, text: '设计压力MPa' },
    { x: 200, y: 50, text: '0.2' },
    { x: 100, y: 70, text: '介质' },
    { x: 200, y: 70, text: '水' },
  ];
  const data = assemble(
    { ...cadPage, texts },
    {
      ...plan,
      tables: [
        {
          table_name: '设计数据表',
          headers: ['项目', '数值', '单位'],
          rows: [
            ['设计压力', '', 'MPa', '0.2'],
            ['介质', '', '', '水'],
          ],
        },
      ],
    },
  );
  assert.deepEqual(data.other_tables[0].rows, [
    ['设计压力', '0.2', 'MPa'],
    ['介质', '水', ''],
  ]);
  assert.equal(designRows([...texts, { x: 240, y: 50, text: '0.3' }]), undefined);
});

const page = createCanvas(1000, 600);
const ctx = page.getContext('2d');
ctx.fillStyle = 'white';
ctx.fillRect(0, 0, 1000, 600);
ctx.fillStyle = 'black';
ctx.fillText('DG-2', 810, 525);
const image = page.toDataURL('image/png');
const suspected = { ok: false, issues: ['请核对图号'] };
const flag = { ...report, title: suspected, regions: { title: [800, 780, 920, 920] } };
const fix = { path: 'title.part_number', before: 'DG-1', after: 'DG-2', quote: 'DG-2' };
const correction = { actions: [{ section: 'title', action: 'correct', edits: [fix] }] };
const verified = { ...report, identity: { ...report.identity, part_number: 'DG-2' }, readback: ['DG-2'] };
function replies(t: TestContext, ...outputs: unknown[]) {
  const requests: { text: string; url: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const content = JSON.parse(String(init.body)).messages[1].content;
    requests.push({ text: content[0].text, url: content[1].image_url.url });
    const output = outputs.shift();
    if (typeof output === 'function') output();
    return Response.json({
      choices: [{ message: { content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    });
  });
  return requests;
}

const logo: LayoutRegion = { id: 'logo', region_type: '独立说明区', label: '企业徽标', box_2d: [810, 400, 940, 510] };
const titleGrid: LayoutRegion = { id: 'grid', region_type: '标题栏', label: '标题栏', box_2d: [750, 520, 980, 985] };
const fields: PageGeometry = { blocks: [], texts: [
  { text: '投影法', box: [790, 530, 810, 570] },
  { text: '第三角法', box: [812, 530, 840, 595] },
  { text: '一般公差', box: [850, 530, 870, 585] },
  { text: 'ISO 2768-m', box: [872, 530, 900, 640] },
] };
function withDeclarations() {
  const data = sample();
  data.layout_regions = [logo, titleGrid];
  data.standalone_texts = [1, 3].map(i => ({
    id: 'n' + i, type: '标准声明', text: fields.texts[i].text, box_2d: fields.texts[i].box,
  }));
  return data;
}

test('仅徽标无需文字，真实说明区、数量原文、模型疑点和不明计数仍须审核', () => {
  const data = sample();
  data.layout_regions = [logo, { ...logo, label: '独立标识' }];
  assert.equal(evaluateAudit(data, null, report).status, 'passed');
  assert.equal(evaluateAudit(data, null, { ...report, standalone: suspected }).status, 'needs_review');
  assert.equal(evaluateAudit(data, null, { ...report, counts: { ...report.counts, standalone: null } }).status, 'needs_review');
  const missing = evaluateAudit(data, null, report, { blocks: [], texts: [{ text: '共2套', box: [12, 20, 40, 60] }] });
  assert.match(missing.issues[0].message, /共2套/);
  data.layout_regions.push({ ...logo, label: '企业标识及用途说明' });
  assert.match(evaluateAudit(data, null, report).issues[0].message, /没有提取到文字/);
});

test('整页提取时按图签栏名和唯一原文归位或补齐，初审使用修正后的计数，保留图签外同文', async t => {
  const original = withDeclarations();
  const outside = { ...original.standalone_texts[1], id: 'outside', box_2d: [20, 30, 50, 160] as const };
  const geometry: PageGeometry = { blocks: [], texts: [...fields.texts, { text: outside.text, box: [...outside.box_2d] }] };
  const crop = { title_block: { logo_text: 'SAMPLE' } };
  const requests = replies(t, { ...original, standalone_texts: [...original.standalone_texts, outside] }, crop,
    { ...report, counts: { ...report.counts, standalone: 1 } }, { ...original, standalone_texts: [] }, crop, report);
  for (const count of [1, 0]) {
    const data = await analyzeBaseline({ imageDataUrl: image, geometry }, model);
    assert.equal(data.title_block.projection_method, '第三角法');
    assert.equal(data.title_block.general_tolerance, 'ISO 2768-m');
    assert.deepEqual(data.title_field_boxes, { projection_method: fields.texts[1].box, general_tolerance: fields.texts[3].box });
    assert.equal(data.standalone_texts.length, count);
    if (count) assert.deepEqual(data.standalone_texts[0].box_2d, outside.box_2d);
    assert.equal((await auditDrawing(data, image, model, new Progress(), null, geometry)).status, 'passed');
  }
  assert.equal(requests.length, 6);
  assert.deepEqual(JSON.parse(requests[2].text).candidate.standalone, ['ISO 2768-m']);
  assert.deepEqual(JSON.parse(requests[5].text).candidate.standalone, []);
  assert.equal(JSON.parse(requests[5].text).candidate.title.projection_method, '第三角法');
});

test('图签冲突、原文位置不唯一或框内文字被换成徽标时，保留疑点和原说明', () => {
  const data = withDeclarations();
  data.title_block.projection_method = '第一角法';
  data.standalone_texts[1].text = 'SAMPLE LOGO';
  mergeTitleDeclarations(data, fields);
  assert.equal(data.title_block.projection_method, '第一角法');
  assert.equal(data.standalone_texts.length, 2);
  const verdict = evaluateAudit(data, null, { ...report, counts: { ...report.counts, standalone: 2 } }, fields);
  assert.ok(verdict.issues.some(i => i.section === 'title' && i.message.includes('第三角法')));
  assert.ok(verdict.issues.some(i => i.section === 'standalone' && i.message.includes('SAMPLE LOGO')));
  const duplicate = withDeclarations();
  mergeTitleDeclarations(duplicate, { blocks: [], texts: [...fields.texts, { text: '第三角法', box: [815, 700, 840, 760] }] });
  assert.equal(duplicate.title_block.projection_method, '');
  assert.equal(duplicate.standalone_texts[0].text, '第三角法');
});

test('扫描图允许有证据的图签归类，整页复读或摘录不符则原子回滚，不移动其他文字', async t => {
  const extra = { id: 'order', type: '订单号', text: '订单号 A', box_2d: [50, 100, 80, 300] as [number, number, number, number] };
  const first = { ...report, counts: { ...report.counts, standalone: 1 }, standalone: suspected };
  const action = { actions: [{ section: 'standalone', action: 'reclassify', quote: '投影法 第三角法 一般公差 ISO 2768-m' }] };
  const final = { ...first, standalone: ok, readback: ['第三角法', 'ISO 2768-m'] };
  const requests = replies(t, first, action, final, first, action, { ...final, readback: ['第一角法', 'ISO 2768-m'] },
    { actions: [{ section: 'title', action: 'uncertain' }] },
    first, { actions: [{ ...action.actions[0], quote: '投影法 第三角法' }] });
  for (const expected of ['passed', 'needs_review', 'needs_review']) {
    const data = withDeclarations();
    data.standalone_texts.splice(1, 0, extra);
    const before = structuredClone(data);
    const audit = await auditDrawing(data, image, model, new Progress(), null);
    assert.equal(audit.status, expected);
    if (expected === 'passed') {
      assert.deepEqual(data.standalone_texts, [extra]);
      assert.equal(data.title_block.projection_method, '第三角法');
      assert.equal(data.title_block.general_tolerance, 'ISO 2768-m');
      assert.deepEqual(data.title_field_boxes?.projection_method, fields.texts[1].box);
      assert.equal(audit.rounds?.[0].edits.length, 2);
    } else assert.deepEqual(data, before);
  }
  assert.deepEqual(JSON.parse(requests[1].text).regions[0].moves.map((m: { index: number }) => m.index), [0, 2]);
  assert.deepEqual(JSON.parse(requests[2].text).targets, [{ path: 'title.projection_method' }, { path: 'title.general_tolerance' }]);
  assert.equal(requests.length, 9);
});

test('不得用徽标或其他区域的文字替换框外原文，即使模型提出了替换', async t => {
  const data = sample();
  data.layout_regions = [logo];
  data.standalone_texts = [{ id: 'order', type: '订单号', text: '订单号 A', box_2d: [50, 100, 80, 300] }];
  const before = structuredClone(data);
  const action = { actions: [{ section: 'standalone', action: 'correct',
    edits: [{ path: 'standalone.0', before: '订单号 A', after: 'SAMPLE', quote: 'SAMPLE' }] }] };
  const initial = { ...report, standalone: suspected };
  const requests = replies(t, initial, { standalone: logo.box_2d }, action,
    { ...initial, regions: { standalone: [300, 400, 450, 550] } }, action);
  for (const reason of [/徽标/, /取证范围/]) {
    const audit = await auditDrawing(data, image, model, new Progress(), null);
    assert.equal(audit.status, 'needs_review');
    assert.match(audit.rounds![0].outcome, reason);
    assert.deepEqual(data, before);
  }
  assert.equal(requests.length, 5);
});

test('图号疑点只裁局部、过滤框外文字，复验后写回并累计三次调用用量', async (t) => {
  const requests = replies(t, flag, correction, verified);
  const data = sample();
  const tokens: number[] = [];
  const progress = new Progress(undefined, undefined, (event) => {
    if (event.type === 'step' && event.status === 'done') tokens.push(event.tokens!.input);
  });
  const audit = await auditDrawing(data, image, model, progress, null, {
    blocks: [],
    texts: [
      { text: 'DG-2', box: [800, 800, 900, 900] },
      { text: '框外文字', box: [20, 20, 50, 60] },
    ],
  });
  assert.equal(audit.status, 'passed');
  assert.equal(data.title_block.part_number, 'DG-2');
  assert.equal(audit.rounds?.[0].regions[0].anchors, 1);
  assert.equal(audit.rounds?.[0].edits[0].before, 'DG-1');
  assert.equal(requests.length, 3);
  assert.notEqual(requests[1].url, image);
  const crop = await loadImage(Buffer.from(requests[1].url.split(',')[1], 'base64'));
  assert.equal(crop.width, 492);
  assert.equal(crop.height, 259);
  assert.match(requests[1].text, /DG-2/);
  assert.doesNotMatch(requests[1].text, /框外文字/);
  assert.equal(requests[2].url, image);
  assert.equal(JSON.parse(requests[2].text).candidate.title.part_number, 'DG-2');
  assert.deepEqual(tokens, [30]);
});

test('缺少区域时先定位，模型要求换框后复读并补录独立说明', async (t) => {
  const data = sample();
  const requests = replies(
    t,
    { ...report, standalone: suspected },
    { standalone: [200, 200, 300, 300] },
    { actions: [{ section: 'standalone', action: 'inspect', box: [160, 160, 350, 370] }] },
    {
      actions: [
        {
          section: 'standalone',
          action: 'correct',
          edits: [{ path: 'standalone.add', before: null, after: '共4台', quote: '共4台' }],
        },
      ],
    },
    { ...report, counts: { ...report.counts, standalone: 1 }, readback: ['共4台'] },
  );
  const audit = await auditDrawing(data, image, model, new Progress(), null);
  assert.equal(audit.status, 'passed');
  assert.equal(requests.length, 5);
  assert.notEqual(requests[2].url, requests[3].url);
  assert.equal(audit.rounds?.length, 2);
  assert.equal(data.standalone_texts[0].text, '共4台');
  assert.deepEqual(data.standalone_texts[0].box_2d, [148, 148, 362, 382]);
});

test('复验读数冲突反馈到第二轮，未验证的改动全部回滚', async (t) => {
  const requests = replies(
    t,
    flag,
    correction,
    { ...verified, regions: flag.regions, readback: ['DG-3'] },
    {
      actions: [
        { section: 'title', action: 'correct', edits: [{ ...fix, before: 'DG-2', after: 'DG-3', quote: 'DG-3' }] },
      ],
    },
    { ...verified, readback: ['DG-3'] },
  );
  const data = sample();
  const audit = await auditDrawing(data, image, model, new Progress(), null);
  assert.equal(requests.length, 5);
  assert.match(requests[3].text, /整页复验未能一致/);
  assert.equal(audit.status, 'needs_review');
  assert.deepEqual(data, sample());
});

test('越权路径、过期原值、没有原文和重复区域均不得触发写回', async (t) => {
  const requests = replies(
    t,
    ...[
      { ...fix, path: 'semantic_dimensions.0.value' },
      { ...fix, before: '错误' },
      { ...fix, quote: '错误' },
    ].flatMap((edit) => [flag, { actions: [{ section: 'title', action: 'correct', edits: [edit] }] }]),
    flag,
    { actions: [{ section: 'title', action: 'inspect', box: flag.regions.title }] },
  );
  for (let i = 0; i < 4; i++) {
    const data = sample();
    assert.equal((await auditDrawing(data, image, model, new Progress(), null)).status, 'needs_review');
    assert.deepEqual(data, sample());
  }
  assert.equal(requests.length, 8);
});

test('CAD 实体优先于模型一致意见，不能覆盖有依据的图号', async (t) => {
  const requests = replies(
    t,
    flag,
    correction,
    { ...verified, regions: flag.regions },
    { actions: [{ section: 'title', action: 'uncertain' }] },
  );
  const data = sample();
  const audit = await auditDrawing(data, image, model, new Progress(), {
    title: { 图号栏: 'DG-1' },
    bom: [],
    ports: [],
    texts: [],
    dimensions: [],
    sheet: 'A4',
  });
  assert.equal(requests.length, 2);
  assert.equal(audit.status, 'needs_review');
  assert.deepEqual(data, sample());
});

test('复验过程中取消，修正不得污染输入', async (t) => {
  const progress = new Progress();
  replies(t, flag, correction, () => progress.cancel());
  const data = sample();
  await assert.rejects(auditDrawing(data, image, model, progress, null), { name: 'AbortError' });
  assert.deepEqual(data, sample());
});

test('明细与附表修正暂存，技术要求扩大取证后统一复验，保持行 ID 和原尺寸', async (t) => {
  const data = sample();
  data.bom_items = [
    { id: 'b1', seq: '1', name: '垫片', part_number: 'B', quantity: 1, unit_weight: '', material: '', notes: '' },
  ];
  data.other_tables = [
    { id: 't1', table_name: '参数表', table_type: '附表', headers: ['项目', '值'], rows: [['压力', '1.2']] },
  ];
  data.semantic_dimensions = [
    {
      id: 'd1',
      value: '10',
      numeric_value: 10,
      category: '尺寸',
      unit: 'mm',
      confidence: 0.2,
      semantic_key: '未命名',
      box_2d: [35, 35, 80, 80],
    },
  ];
  const dims = structuredClone(data.semantic_dimensions);
  const counts = { bom: 1, tables: [1], tech: 1, standalone: 0 };
  const requests = replies(
    t,
    {
      ...report,
      counts,
      bom: suspected,
      tables: suspected,
      tech: suspected,
      regions: { bom: [600, 700, 750, 900], tables: [400, 100, 600, 300], tech: [500, 500, 600, 600] },
    },
    {
      actions: [
        {
          section: 'tables',
          action: 'correct',
          edits: [{ path: 'tables.0.rows.0.1', before: '1.2', after: '1.6', quote: '压力 1.6' }],
        },
        {
          section: 'bom',
          action: 'correct',
          edits: [{ path: 'bom.0.quantity', before: 1, after: 3, quote: '垫片 3' }],
        },
        { section: 'tech', action: 'uncertain' },
      ],
    },
    {
      actions: [
        {
          section: 'tech',
          action: 'correct',
          edits: [{ path: 'tech.add', before: null, after: '去毛刺', quote: '1. 去毛刺' }],
        },
      ],
    },
    { ...report, counts, readback: ['3.0', '1.60', '去毛刺'] },
  );
  const audit = await auditDrawing(data, image, model, new Progress(), null);
  assert.equal(audit.status, 'passed');
  assert.equal(requests.length, 4);
  assert.equal(JSON.parse(requests[2].text).regions.length, 1);
  assert.equal(data.bom_items[0].quantity, 3);
  assert.equal(data.bom_items[0].id, 'b1');
  assert.equal(data.other_tables[0].rows[0][1], '1.6');
  assert.deepEqual(data.technical_requirements, ['去毛刺']);
  assert.deepEqual(data.semantic_dimensions, dims);
});

test('局部确认误报也须整页复验，缺少复读证据不能放行', async (t) => {
  const action = { actions: [{ section: 'title', action: 'confirm', quote: 'DG-1' }] };
  const requests = replies(t, flag, action, { ...report, readback: ['DG-1'] }, flag, action, {
    ...report,
    regions: flag.regions,
  });
  assert.equal((await auditDrawing(sample(), image, model, new Progress(), null)).status, 'passed');
  assert.equal((await auditDrawing(sample(), image, model, new Progress(), null)).status, 'needs_review');
  assert.equal(requests.length, 6);
});

test('五项均通过，尺寸命名疑点不影响审核，也不传递尺寸语义给核验模型', async (t) => {
  const data = sample();
  data.review_notes = ['标注 25 缺少半径依据，请按尺寸线核对。'];
  data.semantic_dimensions.push({
    id: 'd',
    category: '尺寸',
    semantic_key: '命名未核实',
    value: '25',
    numeric_value: 25,
    unit: 'mm',
    confidence: 0.1,
    box_2d: [1, 2, 3, 4],
  });
  const mock = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    assert.doesNotMatch(String(init.body), /命名未核实/);
    return Response.json({ choices: [{ message: { content: JSON.stringify(report) } }] });
  });
  assert.equal((await auditDrawing(data, 'data:image/png;base64,AA==', model, new Progress(), null)).status, 'passed');
  assert.equal(mock.mock.callCount(), 1);
});

test('缺项、错误数量、未读出图号或矛盾的通过结论均不得放行', () => {
  for (const bad of [
    undefined,
    {},
    { ...report, tech: undefined },
    { ...report, identity: {} },
    { ...report, counts: { ...report.counts, tables: [4] } },
    { ...report, bom: { ok: true, issues: ['漏行'] } },
    { ...report, standalone: { ok: false, issues: [] } },
  ])
    assert.equal(evaluateAudit(sample(), null, bad).status, 'needs_review');
});

test('原图核验即使声称通过也不能掩盖 CAD 冲突、空表、漏字和重复序号', () => {
  const data = sample();
  const item = {
    id: '1',
    seq: '1',
    part_number: '',
    name: '螺钉',
    material: '',
    quantity: 1,
    unit_weight: '',
    notes: '',
  };
  data.bom_items = [item, { ...item, id: '2' }];
  data.other_tables = [{ id: 'a', table_name: '参数', table_type: '参数表', headers: ['项', '值'], rows: [['温度']] }];
  const result = evaluateAudit(
    data,
    {
      sheet: '',
      title: { 图号栏: 'DG-2' },
      bom: [],
      ports: [],
      dimensions: [],
      texts: ['共4台', '1.所有锐边均需去毛刺'].map((text) => ({ x: 1, y: 1, text })),
    },
    { ...report, counts: { ...report.counts, tables: [1], bom: 2 } },
  );
  assert.deepEqual(
    new Set(result.issues.map((i) => i.section)),
    new Set(['title', 'bom', 'tables', 'tech', 'standalone']),
  );
});

test('核验响应异常保留结果，主动取消不转成审核成功', async (t) => {
  const provider = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: 'invalid' } }] }),
  );
  const data = sample();
  const progress = new Progress();
  const result = await auditDrawing(data, 'image', model, progress, null);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.issues[0].section, 'audit');
  assert.equal(provider.mock.callCount(), 2);
  assert.deepEqual(data, sample());
  progress.cancel();
  await assert.rejects(auditDrawing(data, 'image', model, progress, null), { name: 'AbortError' });
});

test('旧图、自动审核、人工校对分开显示，重跑失败保留原审核结果', () => {
  const record = { id: 'a', resultStatus: 'parsed', extraction: sample() } as DrawingRecord;
  assert.equal(drawingStatus(record), 'parsed');
  record.extraction.audit = evaluateAudit(record.extraction, null, report);
  assert.equal(drawingStatus(record), 'passed');
  assert.equal(drawingStatus({ ...record, resultStatus: 'reviewed' }), 'reviewed');
  const failed = mergeOutput(record, 'job', { trace: finishTrace(newTrace('a', 1, []), 'error') });
  assert.equal(drawingStatus(failed), 'error');
  assert.equal(failed.extraction.audit?.status, 'passed');
});

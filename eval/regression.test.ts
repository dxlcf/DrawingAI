import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createEmptyExtraction, type LayoutRegion } from '../src/types/drawing.ts';
import { clauses, assemble } from '../server/agent.ts';
import { pageFromDatabase, alignMergedCells, borderFrame, cadText, looseParts, portSchedule, type CadPage } from '../server/dwg.ts';
import { resolveOpenAiConfig } from '../server/model.ts';
import { compare, iou, layout, measure, norm, type Label } from './metrics.ts';
import { root, samples, verified } from './dataset.ts';
import { drawingSheets, frameKey, preferredSheets, sheetPdfOptions } from '../src/lib/drawingSheet.ts';
import { fitChineseLabel, fitMTextHeight } from '../src/lib/cadTextFit.ts';

test('DWG 分图按实际纸张规格取小图幅，保留原序号、不同图名及无法确定的分区', () => {
  const frame = (key: string, sheet: string, number = 'DEMO-001', name = '示例总图') =>
    ({ key, sheet, number, name, origin: { x: 0, y: 0 }, w: 100, h: 100 });
  const sheets = [
    frame('1', 'A1'), frame('2', 'A2', 'B'), frame('3', 'A3'), frame('4', 'A1'),
    frame('5', 'A4', 'DEMO-001', '支座'), frame('6', 'A1', ''), frame('7', 'A3', ''),
    frame('8', 'A2', 'B'),
  ];
  assert.deepEqual(preferredSheets(sheets).map(s => s.key), ['2', '3', '5', '6', '7', '8']);
  assert.deepEqual(preferredSheets([sheets[2], sheets[0]]), [sheets[2]]);
});

test('DWG 同号多图框按位置独立识别，混合图框去重且排除隐藏图层', () => {
  const insert = (x: number, layer = '0') => ({
    type: 'INSERT', name: 'PRT-GB-A4', insertionPoint: { x, y: 0 }, xScale: 1, yScale: 1, layer,
  });
  const rect = (x: number, y: number, w: number, h: number) => ({
    type: 'LWPOLYLINE', vertices: [{ x, y }, { x: x+w, y }, { x: x+w, y: y+h }, { x, y: y+h }],
  });
  const attr = (x: number, tag: string, text: string) => ({
    type: 'ATTRIB', ownerBlockRecordSoftId: (tag.startsWith('GEN-') ? 'title' : 'bom') + x, tag, text: { text, startPoint: { x, y: 20 } },
  });
  const db = {
    tables: { LAYER: { entries: [{ name: 'hidden', off: true }] }, BLOCK_RECORD: { entries: [] } },
    entities: [
      insert(0), insert(220), insert(440, 'hidden'), rect(0, 0, 210, 297), rect(25, 5, 180, 287),
      rect(700, 0, 420, 297), rect(725, 5, 390, 287),
      ...[100, 320].flatMap((x, i) => [
        attr(x, 'GEN-TITLE-NR', 'SAME'), attr(x, 'GEN-TITLE-DES1', '图' + i),
        attr(x, '1GENST', '1'), attr(x, '7GENST', '零件' + i), attr(x, '2GENST', '1'),
        ...['序号', '代号', '名称', '数量', '材料'].map((tag, n) =>
          attr(x+10, tag, ['2', 'B', '法兰' + i, '4', '钢'][n])),
        { type: 'TEXT', startPoint: { x, y: 100 }, text: '标注' + i },
      ]),
      { type: 'TEXT', startPoint: { x: 210.01, y: 100 }, text: '框外' },
    ],
  } as unknown as Parameters<typeof drawingSheets>[0];
  const sheets = drawingSheets(db);
  assert.deepEqual(sheets.map(f => f.sheet), ['A4', 'A4', 'A3']);
  assert.equal(new Set(sheets.map(frameKey)).size, 3);
  for (const i of [0, 1]) {
    const page = pageFromDatabase(db, sheets[i]);
    assert.equal(page.title['图名'], '图' + i);
    assert.equal(page.title['图号栏'], 'SAME');
    assert.deepEqual(page.bom.map(row => row[2]), ['零件' + i, '法兰' + i]);
    assert.deepEqual(page.bom[1], ['2', 'B', '法兰' + i, '钢', '4', '', '', '']);
    assert.deepEqual(page.texts.map(t => [t.text, t.x, t.y]), [['标注' + i, 476, 663]]);
  }
});

test('MLightCAD 主图使用原图幅，并补偿 PDF 导出器的固定留白', () => {
  const { paper, fitBox } = sheetPdfOptions({ sheet: 'A2', origin: { x: 300, y: -50 }, w: 14850, h: 10500 });
  assert.deepEqual(paper, { widthMm: 594, heightMm: 420 });
  assert.deepEqual(fitBox, { min: { x: 597, y: 160 }, max: { x: 14853, y: 10240 } });
});

test('DWG 表头按文字旋转后的原始对齐跨度缩窄，不拉伸短标签', () => {
  const label = { text: '公称尺寸', textHeight: 60, xScale: 1, halign: 1, rotation: Math.PI / 2,
    startPoint: { x: 100, y: 20 }, endPoint: { x: 70, y: 110 } };
  fitChineseLabel(label, () => 1.25);
  assert.equal(label.xScale, 0.6);
  label.text = '尺寸';
  fitChineseLabel(label, () => 1.25);
  assert.equal(label.xScale, 0.6);
});

test('DWG 多行文字按替代字体实际换行高度收缩，保留能放下的原字号', async () => {
  const measure = async (h: number) => h * (h > 55 ? 23 : 18);
  const fitted = await fitMTextHeight(70, 922, measure);
  assert.ok(fitted > 45 && await measure(fitted) <= 922);
  assert.equal(await fitMTextHeight(50, 922, measure), 50);
});

const cadPython = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
test('DWG 填充边界的冗余节点可无损修复，无法修复时只跳过该填充', {
  skip: !existsSync(cadPython) && '需先运行 bun run cad:setup',
}, () => {
  execFileSync(cadPython, ['-c', String.raw`
import io
import ezdxf
from server.cad_pdf import render

def pdf(extra=None, pattern=True):
    doc = ezdxf.new()
    model = doc.modelspace()
    model.add_line((1, 1), (9, 1))
    if extra is not None:
        hatch = model.add_hatch()
        if pattern:
            hatch.set_pattern_fill("ANSI31", scale=0.1)
        path = hatch.paths.add_edge_path()
        path.add_spline(control_points=[(2, 2), (2, 8), (8, 8), (8, 2)],
                        knot_values=[0]*4 + [5]*4 + extra, degree=3)
        path.add_line((8, 2), (2, 2))
    stream = io.StringIO()
    doc.write(stream)
    return render(stream.getvalue().encode(), {
        "origin": {"x": 0, "y": 0}, "w": 10, "h": 10, "sheet": None, "extents": {}
    })

line_only = pdf()
for pattern in (True, False):
    reference = pdf([], pattern)
    assert reference != line_only
    assert pdf([1]*4, pattern) == reference
    assert pdf([2, 3], pattern) == line_only
`]);
});

test('DWG 多行文字按嵌套字高、首行缩进和实测范围排版，不压到下方表格', {
  skip: !existsSync(cadPython) && '需先运行 bun run cad:setup',
}, () => {
  execFileSync(cadPython, ['-c', String.raw`
import ezdxf
from server.cad_pdf import Drawing, load_font, FONT, pdfmetrics
load_font()
doc = ezdxf.new()
entity = doc.modelspace().add_mtext(
    r"\pi15;{\H0.7x;标题\P\pi0;\H0.71427x;技术要求及说明测试换行\P末行}",
    dxfattribs={"char_height": 10, "width": 50, "insert": (0, 100)}
)
class Capture:
    frame = {"extents": {entity.dxf.handle: (40, 30)}}
    labels = []
    def label(self, text, point, angle, height, factor, align, dy):
        assert point.x + pdfmetrics.stringWidth(text, FONT, height * 1.12) * factor <= 40.001
        assert point.y + dy >= 69.999
        self.labels.append((text, point.x, height))
view = Capture()
Drawing.draw_mtext_entity(view, entity, None)
assert ''.join(t[0] for t in view.labels) == entity.plain_text().replace('\n', '')
assert len(view.labels) >= 4 and view.labels[0][1] == 15
assert 0.71 < view.labels[1][2] / view.labels[0][2] < 0.72
`], { env: { ...process.env, PYTHONUTF8: '1' } });
});

test('归一化保留工程数值、正负号、单位和小数', () => {
  assert.equal(norm('Ø 50 × 2.5'), norm('φ50*2.5'));
  assert.notEqual(norm('2.5'), norm('25'));
  assert.notEqual(norm('5±0.1'), norm('5+0.1'));
  assert.notEqual(norm('10mm'), norm('10cm'));
  assert.equal(cadText('{\\W0.8;%%C42*2}\\P90%%d %%p\\U+0031'), 'Φ42*2\n90° ±1');
});
test('空预测无命中，重复行只命中一次', () => {
  assert.deepEqual(compare(['a', 'b'], []), { hit: 0, predicted: 0, expected: 2 });
  assert.deepEqual(compare(['a', 'b'], ['b', 'b']), { hit: 1, predicted: 2, expected: 2 });
});
test('只评价明确标注的标题字段，表格换行不扣分，换列扣分', () => {
  const expected = createEmptyExtraction();
  expected.title_block.part_name = '阀座';
  expected.other_tables.push({
    id: 't',
    table_name: '管口表',
    table_type: '管口表',
    headers: ['标识', '数值'],
    rows: [
      ['a', '12'],
      ['b', '13'],
    ],
  });
  const label: Label = { id: 'x', knownTitle: ['part_name'], expected, status: 'unreviewed' };
  const pred = structuredClone(expected);
  pred.title_block.version = 'A';
  pred.other_tables[0].rows.reverse();
  assert.equal(measure(label, pred).title.hit, 1);
  assert.equal(measure(label, pred).tables.hit, 2);
  pred.other_tables[0].rows[0].reverse();
  assert.equal(measure(label, pred).tables.hit, 1);
  assert.equal(measure(label, createEmptyExtraction()).title.hit, 0);
});
test('版面按大类一对一匹配，边界框不能重复使用', () => {
  const a: LayoutRegion = { id: '1', label: '1', region_type: '标题栏', box_2d: [0, 0, 100, 100] };
  const b: LayoutRegion = { ...a, region_type: '明细栏', box_2d: [0, 0, 50, 100] };
  assert.equal(iou(a.box_2d, b.box_2d), 0.5);
  assert.equal(layout([a, b], [a]).hit, 1);
  assert.equal(layout([a], [b]).hit, 1);
  assert.equal(layout([a], [b], 0.75).hit, 0);
  assert.equal(layout([a], [{ ...a, region_type: '视图区' }]).hit, 0);
  assert.equal(layout([a, b], [a, { ...a, box_2d: [50, 0, 100, 100] }]).hit, 2);
});
test('技术要求分条，保留跨行标准号和小数', () => {
  assert.deepEqual(clauses(['技术要求', '1.按标准GB/T123-', '2024验收。', '2、宽度小于', '0.1mm。']), [
    '1.按标准GB/T123-2024验收。',
    '2、宽度小于0.1mm。',
  ]);
});
test('识别散列 BOM 和管口表，空列保留，合并符号按首行定位', () => {
  const line = (y: number, values: string[]) =>
    values.map((text, i) => ({ x: 20 * i, y, text })).filter((t) => t.text);
  const { rows } = looseParts([
    ...line(100, ['序号', '代号', '名称', '规格', '材料', '数量', '备注']),
    ...line(80, ['2', '', '螺母', 'M8', '铜', '3', '外购']),
  ]);
  assert.deepEqual(rows, [['2', '', '螺母', '铜', '3', '', 'M8', '外购']]);
  const ports = portSchedule([...line(10, ['符号', '公称尺寸', '用途']), ...line(20, ['a', '', '出口'])]);
  assert.deepEqual(ports?.rows, [['a', '', '出口']]);
  const groups = [
    ['', '甲'],
    ['d', '乙'],
  ];
  const points = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 20 },
    { x: 0, y: 20 },
  ];
  alignMergedCells(
    groups,
    [
      [{ x: 20, y: 5, text: '甲', tag: '名称' }],
      [
        { x: 20, y: 15, text: '乙', tag: '名称' },
        { x: 5, y: 10, text: 'd', tag: '管口符号' },
      ],
    ],
    [points]
  );
  assert.deepEqual(groups, [
    ['d', '甲'],
    ['', '乙'],
  ]);
});
test('CAD 原文、尺寸和明细优先，模型不能通过无效 ID 编造注释', () => {
  const page: CadPage = {
    sheet: 'A4',
    title: { 图名: '端盖', 图号栏: '客户A，项目1', 材料栏: '总图' },
    ports: [],
    texts: [{ x: 10, y: 130, text: '注：去毛刺。' }],
    dimensions: [{ x: 20, y: 10, text: '4-Φ12' }],
    bom: [['1', '', '螺母', '铜', '4', '', 'M8', '']],
  };
  const result = assemble(page, {
    layout: [['标题栏', '图签', [820, 25, 980, 945]]],
    title: { part_name: '虚构', part_number: '客户A' },
    bom: [['2', '', '螺栓', '钢', 1]],
    notes: [
      ['技术要求', [0, 0, 10]],
      ['技术要求', [0]],
    ],
    dims: [[0, '端盖孔径', '尺寸']],
  });
  assert.equal(result.title_block.part_number, '');
  assert.equal(result.title_block.part_name, '端盖');
  assert.equal(result.title_block.material, '');
  assert.equal(result.bom_items[0].quantity, 4);
  assert.equal(result.bom_items[0].notes, 'M8');
  assert.deepEqual(result.technical_requirements, ['注：去毛刺。']);
  assert.equal(result.semantic_dimensions[0].numeric_value, 12);
});
test('图签和尺寸语义需要原始依据，保留明确图号与尺寸值', () => {
  const page: CadPage = { sheet:'A4', title:{材料栏:'304－2B'}, texts:[], ports:[], bom:[],
    dimensions:['Φ104*2','122','12','R8'].map((text,x)=>({text,x,y:1})) };
  const plan = {layout:[['视图区','主视图',[0,0,900,900]]], title:{part_number:'304-2B'}, notes:[],
    dims:[[0,'管径','尺寸'],[1,'外圆半径','尺寸'],[2,'剖面处壁厚','尺寸'],[3,'圆角半径','尺寸']]};
  const out = assemble(page,plan);
  assert.equal(out.title_block.part_number,'');
  assert.equal(out.title_block.material,'304－2B');
  assert.deepEqual(out.semantic_dimensions.map(d=>d.value),page.dimensions.map(d=>d.text));
  for (const i of [1,2]) {
    assert.match(out.semantic_dimensions[i].semantic_key,/待核/);
    assert.ok(out.semantic_dimensions[i].confidence < 0.7);
  }
  assert.equal(out.semantic_dimensions[3].semantic_key,'圆角半径');
  assert.equal(assemble({...page,title:{图号栏:'304-2B',材料栏:'304-2B'}},plan).title_block.part_number,'304-2B');
  assert.equal(assemble({...page,title:{材料栏:'部件图'}},plan).title_block.material,'');
});
test('服务端模型别名和显式配置优先级，外部自定义 URL 不继承服务端密钥', (t) => {
  const before = process.env;
  process.env = {
    ...before,
    OPENAI_MODEL_NAME: '',
    OPENAI_MODEL: 'fallback',
    OPENAI_BASE_URL: 'https://model.example/v1',
    OPENAI_API_KEY: 'dummy',
  };
  t.after(() => {
    process.env = before;
  });
  assert.equal(resolveOpenAiConfig().modelName, 'fallback');
  assert.equal(
    resolveOpenAiConfig({ provider: 'openai_compatible', baseUrl: 'https://other.example' }).apiKey,
    ''
  );
  process.env.OPENAI_MODEL_NAME = 'priority';
  assert.equal(resolveOpenAiConfig({ provider: 'openai_compatible' }).modelName, 'priority');
});
test('炸开的图框用内外两层边框确定纸张，不受越界辅助线影响', () => {
  function rect(x: number, y: number, w: number, h: number) {
    return [{ x, y }, { x, y: y + h }, { x: x + w, y: y + h }, { x: x + w, y }];
  }
  const outer = rect(100, -220, 630, 891);
  const inner = rect(175, -205, 540, 861);
  assert.equal(borderFrame([outer]), undefined);
  assert.equal(borderFrame([outer, rect(175, -205, 500, 861)]), undefined);
  assert.deepEqual(borderFrame([inner, outer, [{ x: 730, y: -1000 }, { x: 730, y: 671 }]]), {
    sheet: 'A4', origin: { x: 100, y: -220 }, w: 630, h: 891,
  });
});

test('本地 30 份样本哈希、独立性、分组和参考答案自评', { skip: !existsSync(root + 'labels/') }, () => {
  const all = samples('all');
  assert.equal(new Set(all.map((s) => s.dwg)).size, 30);
  assert.equal(samples('dev').length, 20);
  assert.equal(samples('test').length, 10);
  for (const s of all) {
    verified(root + 'inputs/' + s.id + '.dwg', s.dwg);
    verified(root + 'inputs/' + s.id + '.png', s.png);
    const label: Label = JSON.parse(verified(root + 'labels/' + s.id + '.json', s.labels).toString('utf8'));
    assert.equal(label.id, s.id);
    for (const m of Object.values(measure(label, label.expected))) assert.equal(m.expected, m.hit);
  }
});

import { discoverModels, testVision, visionModels } from '../server/discovery.ts';

import { createCanvas, loadImage } from '@napi-rs/canvas';

test('发现时保留所有对话候选，去重并排除嵌入和重排，不凭名称或声明判定通过', () => {
  assert.deepEqual(visionModels([
    {id:'alias', input_modalities:['text']}, 'alias', 'qwen4-35b-a3b',
    {id:'custom', supports_vision:true}, 'vl-embedding', 'rerank', null,
  ]), ['alias','qwen4-35b-a3b','custom'].map(id => ({id, capability:'unknown'})));
});

test('模型发现和图片测试使用同一接口配置，鉴权失败不回显密钥', async (t) => {
  const config = { baseUrl: 'https://8.8.8.8/v1/chat/completions/', apiKey: 'dummy', modelName: 'custom' };
  let authorized = false;
  let correct = false;
  t.mock.method(globalThis, 'fetch', async (url: URL | string, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer dummy');
    assert.equal(options.redirect, 'error');
    if (String(url).endsWith('/models')) {
      assert.equal(String(url),'https://8.8.8.8/v1/models');
      return authorized ? Response.json({data:['custom']}) : new Response('dummy',{status:401});
    }
    assert.equal(String(url),'https://8.8.8.8/v1/chat/completions');
    const body = JSON.parse(String(options.body));
    assert.equal(body.model,'custom');
    assert.equal(body.messages[0].content[0].type,'text');
    assert.match(body.messages[0].content[0].text,/color/);
    assert.equal(body.messages[0].content[1].type,'image_url');
    assert.match(body.messages[0].content[1].image_url.url,/^data:image\/png;base64,/);
    const img = await loadImage(Buffer.from(body.messages[0].content[1].image_url.url.split(',')[1], 'base64'));
    const ctx = createCanvas(img.width,img.height).getContext('2d');
    ctx.drawImage(img,0,0);
    const names = new Map(Object.entries({
      '255,0,0':'red','0,0,255':'blue','0,128,0':'green',
      '255,255,0':'yellow','0,0,0':'black','255,255,255':'white',
    }));
    const colors = [64,192,320].map(x => names.get(ctx.getImageData(x,96,1,1).data.slice(0,3).join(',')));
    assert.equal(new Set(colors).size,3);
    assert.ok(colors.every(Boolean));
    const content = correct ? colors.join(', ') : colors.reverse().join(' ');
    return Response.json({choices:[{message:{content}}]});
  });
  await assert.rejects(discoverModels(config), (err: Error) => err.message.includes('401') && !err.message.includes('dummy'));
  authorized = true;
  assert.deepEqual(await discoverModels(config), [{id:'custom', capability:'unknown'}]);
  await assert.rejects(testVision(config), /未正确识别/);
  correct = true;
  await testVision(config);
});

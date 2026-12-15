import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEmptyExtraction, type Box2D, type TitleBlock } from '../src/types/drawing.ts';
import { dataset, root, save, verified, type Sample } from './dataset.ts';

interface Source {
  case_id: string;
  file_sha256: string;
  image_sha256: string;
  page: number;
  annotation_version: number;
}
interface Region {
  id: string;
  kind: 'Table' | 'Note' | 'PartDrawing';
  bbox: Box2D;
}
interface Answer extends Source {
  semantic_status: string;
  expected: {
    key_value_attributes: { kind: string; name: string; value: string; unit: string; region_ids: string[] }[];
    standalone_text: { kind: string; text: string; region_ids: string[] }[];
    tables: {
      kind: string;
      name: string | null;
      region_ids: string[];
      columns: { column: number; labels: string[] }[];
      rows: { cells: { column: number; text: string; status: string }[] }[];
    }[];
  };
}

const source = process.argv[2];
if (dataset !== 'dwg30') throw Error('旧集导入器只能写入 dwg30，请先取消 DRAWINGAI_EVAL_DATASET 设置');
if (!source) throw new Error('请传入含 inputs.jsonl 和 answers.jsonl 的评测数据目录');
// SHA256SUMS hashes actual file bytes, including the line endings of the region files.
const sums = new Map(
  readFileSync(join(source, 'SHA256SUMS'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [digest, name] = line.split(/\s+/);
      return [name, digest];
    })
);
function load<T>(file: string): T[] {
  return verified(join(source, file), sums.get(file)!)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}
const titleMap: Record<string, keyof TitleBlock> = {
  图名: 'part_name',
  图号: 'part_number',
  材料: 'material',
  比例: 'scale',
  设计: 'designer',
  图幅: 'sheet_size',
  版本: 'version',
};
function convert(answer: Answer, regions: Region[]) {
  const { key_value_attributes: attrs, tables, standalone_text: notes } = answer.expected;
  const ref = createEmptyExtraction();
  const knownTitle: (keyof TitleBlock)[] = [];
  const extraTitle: Record<string, string> = {};
  const design: string[][] = [];
  const bomExtra: Record<string, string>[] = [];
  function box(id: string): Box2D {
    if (!id) return [0, 0, 0, 0]; // Unlocalized text is still valid for transcription.
    const region = regions.find((r) => r.id === id);
    if (!region) throw new Error('引用区域不存在 ' + id);
    const [x, y, X, Y] = region.bbox;
    return [y, x, Y, X].map((n) => Math.min(1000, Math.max(0, Math.round(n * 1000)))) as Box2D;
  }
  for (const a of attrs) {
    if (a.kind === 'other') design.push([a.name, a.value, a.unit]);
    else if (titleMap[a.name]) {
      knownTitle.push(titleMap[a.name]);
      ref.title_block[titleMap[a.name]] = a.value;
    } else extraTitle[a.name] = a.value;
  }
  if (design.length)
    ref.other_tables.push({
      id: 'design',
      table_name: '设计数据表',
      table_type: '设计数据表',
      headers: ['项目', '数值', '单位'],
      rows: design,
      box_2d: box(attrs.find((a) => a.kind === 'other')!.region_ids[0]),
    });
  for (const [i, t] of tables.entries()) {
    const headers = t.columns.map((c) => c.labels.at(-1) || '');
    const rows = t.rows.map((r) =>
      t.columns.map((c) => r.cells.find((v) => v.column === c.column)?.text.trim() ?? '')
    );
    if (t.kind === '明细栏') {
      for (const row of rows) {
        const cell = (name: string) => row[headers.indexOf(name)] || '';
        const quantity = Number(cell('数量'));
        if (!cell('序号') || !cell('数量') || !Number.isFinite(quantity))
          throw new Error('请复核 BOM 序号或数量 ' + answer.case_id);
        ref.bom_items.push({
          id: 'bom-' + ref.bom_items.length,
          seq: cell('序号'),
          part_number: cell('代号'),
          name: cell('名称'),
          material: cell('材料'),
          quantity,
          unit_weight: cell('单重'),
          notes: [cell('规格'), cell('备注')].filter(Boolean).join(' '),
        });
        bomExtra.push({
          seq: cell('序号'),
          specification: cell('规格'),
          remarks: cell('备注'),
          total: cell('总重'),
          quota: cell('定额'),
        });
      }
    } else
      ref.other_tables.push({
        id: 'tbl-' + i,
        table_name: t.name || t.kind,
        table_type: t.kind,
        headers,
        rows,
        box_2d: box(t.region_ids[0]),
      });
  }
  const tech = (k: string) => k === 'technical_note' || k === 'section_clause';
  for (const [i, n] of notes.entries()) {
    if (tech(n.kind)) ref.technical_requirements.push(n.text);
    else if (n.kind === 'caption')
      ref.semantic_dimensions.push({
        id: 'caption-' + i,
        semantic_key: '视图标题',
        category: '视图标识',
        value: n.text,
        numeric_value: null,
        unit: '',
        box_2d: box(n.region_ids[0]),
        confidence: 1,
      });
    else
      ref.standalone_texts.push({
        id: 'txt-' + i,
        text: n.text,
        box_2d: box(n.region_ids[0]),
        type: n.kind === 'order' ? '订单号' : n.kind === 'usage' ? '用途' : '通用附注',
      });
  }
  // The supplied boxes may combine the title and parts list and do not encode a fine role.
  for (const [i, r] of regions.entries()) {
    const has = (ids: string[]) => ids.includes(r.id);
    const type =
      r.kind === 'PartDrawing'
        ? '视图区'
        : r.kind === 'Table'
          ? attrs.some((a) => a.kind === 'title_block' && has(a.region_ids))
            ? '标题栏'
            : tables.some((t) => t.kind === '明细栏' && has(t.region_ids))
              ? '明细栏'
              : '工程附表'
          : notes.some((n) => tech(n.kind) && has(n.region_ids))
            ? '技术要求区'
            : '独立说明区';
    ref.layout_regions.push({ id: 'lay-' + i, label: type, region_type: type, box_2d: box(r.id) });
  }
  return {
    id: answer.case_id,
    status: answer.semantic_status,
    version: answer.annotation_version,
    knownTitle,
    expected: ref,
    extraTitle,
    bomExtra,
  };
}

const inputs = load<Source>('inputs.jsonl');
const answers = load<Answer>('answers.jsonl');
const manifest: Sample[] = [];
if (inputs.length !== 30 || answers.length !== 30 || new Set(inputs.map((c) => c.file_sha256)).size !== 30)
  throw new Error('需要 30 个独立 DWG 和 30 份答案');
mkdirSync(root + 'inputs', { recursive: true });
mkdirSync(root + 'labels', { recursive: true });
for (let i = 1; i <= 30; i++) {
  const id = 'P' + String(i).padStart(2, '0');
  const input = inputs.find((c) => c.case_id === id);
  const answer = answers.find((c) => c.case_id === id);
  if (
    !input ||
    !answer ||
    input.page !== 1 ||
    answer.page !== input.page ||
    input.file_sha256 !== answer.file_sha256 ||
    input.annotation_version !== answer.annotation_version
  )
    throw new Error('样本与标注不匹配 ' + id);
  const file = (name: string, hash: string) => verified(join(source, 'inputs', id, name), hash);
  const dwg = file('original.dwg', input.file_sha256);
  const png = file('page.png', input.image_sha256);
  const regions = JSON.parse(file('regions.json', sums.get(`inputs/${id}/regions.json`)!).toString('utf8'));
  if (
    regions.file_sha256 !== input.file_sha256 ||
    regions.image_sha256 !== input.image_sha256 ||
    regions.coordinate_system !== 'page_normalized_xyxy'
  )
    throw new Error('区域标注不匹配 ' + id);
  const boxes = regions.boxes;
  if (!dwg.toString('ascii', 0, 4).startsWith('AC10') || png.toString('ascii', 1, 4) !== 'PNG')
    throw new Error('原图格式异常 ' + id);
  writeFileSync(root + 'inputs/' + id + '.dwg', dwg);
  writeFileSync(root + 'inputs/' + id + '.png', png);
  const labels = save(root + 'labels/' + id + '.json', convert(answer, boxes));
  manifest.push({
    id,
    split: i <= 20 ? 'dev' : 'test',
    dwg: input.file_sha256,
    png: input.image_sha256,
    labels,
  });
}
save(root + 'manifest.json', manifest);
console.log('DWG、PNG 和标签校验完成', manifest.length);

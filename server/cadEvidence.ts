import type { Mark } from './dwg.ts';
import type { BomItem } from '../src/types/drawing.ts';
import { pad, type PageGeometry } from '../src/lib/pageGeometry.ts';

// 表头在底部的管件清单。先定位数量列，再核对每个基线上的名称，防止把合并的管件号也算作一行。
export function fittingRows(texts: Mark[]) {
  const headers = texts.filter(t => t.text === '管件号');
  if (headers.length !== 1) return;
  const first = headers[0];
  const labels = texts.filter(t => Math.abs(t.y - first.y) <= 3 && t.x > first.x &&
      !/^(重量|单件|总计|SINGLE|TOTAL)$/.test(t.text.replace(/\s/g, '')))
    .sort((a,b) => a.x - b.x);
  if (!['图号或标准号','名称','数量','材料','备注'].every((s,i) => labels[i]?.text.replace(/\s/g, '') === s)) return;
  const [code, , qty, , note] = labels;
  const amounts = texts.filter(t => Math.abs(t.x - qty.x) <= 3 && t.y < first.y && /^[1-9]\d*$/.test(t.text))
    .sort((a,b) => b.y - a.y);
  const rows: Mark[] = [];
  for (const amount of amounts) {
    if ((rows.at(-1)?.y ?? first.y) - amount.y > 25) break;
    const cells = texts.filter(t => t.x > code.x + 4 && t.x < qty.x - 4 && Math.abs(t.y - amount.y) <= 3);
    if (cells.length !== 1 || !/[\u4e00-\u9fff]/.test(cells[0].text)) return;
    rows.push(cells[0]);
  }
  if (rows.length < 2 || !rows.some(t => t.text.startsWith('接管'))) return;
  rows.reverse();
  return { rows, box: pad([rows[0].y, first.x, first.y + 6, note.x], 10) };
}

// 旧图使用通用明细块存管口表，属性名本身不能说明列的含义。须先对上整行印刷表头。
export function taggedPorts(texts: Mark[], geometry?: PageGeometry) {
  if (!geometry) return;
  const tags = ['NO', 'PARTNO', 'PARTNAME', 'NUM', 'MATERIAL', 'ONE', 'ALL', 'NOTICE'];
  const headers = ['符号', '公称直径', '公称压力', '连接标准', '法兰型式', '连接面型式', '用途或名称', '设备中心线至法兰密封面距离'];
  const groups = new Map<string, Mark[]>();
  for (const t of texts) {
    if (!t.block || !t.tag || !tags.includes(t.tag)) continue;
    const row = groups.get(t.block) ?? [];
    row.push(t);
    groups.set(t.block, row);
  }
  const rows = [...groups.values()].map(row => row.sort((a, b) => a.x - b.x)).sort((a, b) => a[0].y - b[0].y);
  if (rows.length < 2 || rows.some((row, i) => row.length !== tags.length ||
      row.some((t, j) => t.tag !== tags[j] || Math.abs(t.y - row[0].y) > 4 || Math.abs(t.x - rows[0][j].x) > 5) ||
      (i > 0 && (row[0].y <= rows[i - 1][0].y || row[0].y - rows[i - 1][0].y > 35)))) return;
  const first = rows[0][0], last = rows[0][tags.length - 1];
  const printed = geometry.texts.filter(({ box }) => {
    const x = (box[1] + box[3]) / 2, y = (box[0] + box[2]) / 2;
    return x >= first.x - 18 && x <= last.x + 45 && y < first.y - 4 && y >= first.y - 35;
  }).sort((a, b) => a.box[0] - b.box[0] || a.box[1] - b.box[1]);
  const labels = printed.map(t => t.text).join('').replace(/\s/g, '');
  if (!labels.includes(headers.join(''))) return;
  return { table_name: '管口表', headers, rows: rows.map(row => row.map(t => t.text)),
    box_2d: [Math.min(...printed.map(t => t.box[0])), Math.min(...printed.map(t => t.box[1])),
      Math.min(1000, rows.at(-1)![0].y + 7), Math.max(...printed.map(t => t.box[3]))] };
}

// 管件表的合并符号格跨两行。以原图中两行名称和居中的符号为证，不能只看序号相同。
export function sharedPortRow(items: BomItem[], index: number, texts?: Mark[]) {
  if (!texts?.length || !index) return false;
  const compact = (s: string) => s.normalize('NFKC').replace(/\s/g, '').replace(/[ØΦφ∅]/g, 'Φ').toUpperCase();
  const a = items[index - 1], b = items[index];
  const symbol = compact(b.seq);
  if (!/^[A-Z][A-Z0-9,、~-]*$/.test(symbol) || compact(a.seq) !== symbol ||
      items.filter(row => compact(row.seq) === symbol).length !== 2) return false;
  // 表头在下方时裁图可能按序号自下而上返回，仍按图面上下位置验证。
  const [first, second] = /^(法兰|手孔)/.test(compact(a.name))
    ? [compact(b.name), compact(a.name)] : [compact(a.name), compact(b.name)];
  if (!(first.startsWith('接管') && second.startsWith('法兰')) &&
      !(first.startsWith('补强圈') && second.startsWith('手孔'))) return false;
  const labels = texts.filter(t => compact(t.text) === symbol);
  const lower = texts.filter(t => compact(t.text) === second);
  return texts.some(top => compact(top.text) === first && lower.some(bottom => {
    const gap = bottom.y - top.y;
    return gap >= 6 && gap <= 30 && Math.abs(top.x - bottom.x) <= 4 &&
      labels.some(label => label.x < top.x && top.x - label.x <= 150 &&
        Math.abs(label.y - (top.y + bottom.y) / 2) <= gap / 4);
  }));
}

export const techHeading = /^(?:其他)?技术(?:要求|条件)(?:及说明)?[:：]?$/;

// undefined = unclassified (requires visual review), '' = metadata only.
export function drawingNumber(raw: string | undefined) {
  if (!raw?.trim()) return undefined;
  const fields = raw
    .normalize('NFKC')
    .split(/[,;，；\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const numbers = fields.filter((s) => {
    if (/图号|图纸|代号|品号/.test(s)) return true;
    return (
      !/^(客户|项目|订单)(?:编号|号|名称)?\s*:?\s*[a-zA-Z0-9._/-]+$/.test(s) &&
      !/^项目(?:编号|号)?\s*:?\s*[A-Za-z]*\d+[A-Za-z0-9._/-]*[\u4e00-\u9fff]{1,8}$/.test(s)
    );
  });
  if (!numbers.length && fields.length) return '';
  if (numbers.length !== 1) return undefined;
  if (fields.length > 1 && !numbers[0].startsWith('图号')) return undefined;
  const value = numbers[0].replace(/^图号\s*:?\s*/, '');
  // 封头排料图可在图号栏并列多个型号，保留原文中的乘号。
  if (value.split('/').every(part => /^EH[AB]\d+[*×]\d+(?:\.\d+)?$/i.test(part))) return value;
  return /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(value) ? value : undefined;
}
export const category = (value: string) =>
  /^(总图|设备总图|总装图|装配图|部件图?|零件图)$/.test(value.replace(/\s/g, ''));

export function noteKind(text: string) {
  const s = text.replace(/\s/g, '');
  if (/^按甲方来图及要求绘制[。.]?$/.test(s)) return '通用附注';
  if (/^注[：:]\d+[.、].*(?:必须|严禁|不得)/.test(s)) return '技术要求';
  if (/用[，,]?\d+(件|套)\/台[。.]?$/.test(s)) return '用途';
  if (/^(?:[\u4e00-\u9fffA-Za-z0-9（）()ⅠⅡⅢ-]+\d+(?:件|套)\/台[，,]共\d+台[。.]?)+$/.test(s)) return '用途';
  if (/^(?:理论展开尺寸|说明[:：][（(]\d+[）)]|锻件符合.*要求[。.]?$)/.test(s)) return '技术要求';
  if (
    /^(?:\d+套\/台)?共\d+(台|件|套)[。.]?$/.test(s) ||
    /用[，,]?(?:\d+(件|套)\/台[，,]?)?共\d+(台|件|套)[。.]?$/.test(s)
  )
    return '用途';
  if (/^注[：:].*(下料|加工|焊接|制作|装配|切割|去毛刺|处理|检验|公差)/.test(s)) return '技术要求';
  if (/^订单号[:：]?[A-Za-z0-9-]+$/.test(s)) return '订单号';
  if (/^.{2,}用DN\d+.{1,}用$/i.test(s)) return '用途';
}

// Recover a single aligned numbered block. Never bridge a gap, another
// column or a missing number. A final dangling sentence is ambiguous.
export function numberedBlock(texts: Mark[]) {
  const headings = texts.filter((t) => techHeading.test(t.text.replace(/\s/g, '')));
  if (headings.length !== 1) return;
  const h = headings[0];
  const numbered = (m: Mark) => m.text.match(/^(\d{1,2})[.、．](?!\d)/);
  const starts = texts.filter(
    (m) => m.y > h.y && m.y - h.y <= 50 && Math.abs(m.x - h.x) < 200 && numbered(m)?.[1] === '1',
  );
  if (starts.length !== 1) return;
  const first = starts[0];
  const lines = texts.filter((m) => m.y >= first.y && Math.abs(m.x - first.x) <= 14).sort((a, b) => a.y - b.y);
  const groups: Mark[][] = [];
  let prev = h;
  for (const m of lines) {
    if (m.y - prev.y > 50) break;
    const num = numbered(m);
    if (num) {
      if (Number(num[1]) !== groups.length + 1) return;
      groups.push([m]);
    } else {
      if (/[。；;]$/.test(prev.text)) break;
      if (!groups.length || m.y - prev.y > 30 || !/[\u4e00-\u9fff]/.test(m.text)) return;
      groups.at(-1)!.push(m);
    }
    prev = m;
  }
  if (groups.length >= 2 && /[。；;]$/.test(prev.text)) return groups;
}

// Read a two-column property table only when the rows, units and value
// column can be located independently of the model's proposed values.
export function designRows(texts: Mark[]) {
  const anchors = texts.filter((m) => /^(技术特性表|设计数据表)$/.test(m.text.replace(/\s/g, '')));
  if (anchors.length !== 1) return;
  const a = anchors[0];
  const labels = texts
    .filter(
      (m) =>
        m.y > a.y &&
        m.y - a.y < 180 &&
        Math.abs(m.x - a.x) < 120 &&
        /^(设计压力|设计温度|介质|全容积)(MPa|°C|℃|m³?|m3)?$/.test(m.text.replace(/\s/g, '')),
    )
    .sort((x, y) => x.y - y.y);
  if (labels.length < 2 || labels.some((m) => Math.abs(m.x - labels[0].x) > 6)) return;
  const rows: string[][] = [];
  let column: number | undefined;
  for (const label of labels) {
    const [, key, u] = label.text.replace(/\s/g, '').match(/^(设计压力|设计温度|介质|全容积)(.*)$/)!;
    const cells = texts.filter((t) => Math.abs(t.y - label.y) <= 4 && t.x > label.x + 25 && t.x < a.x + 120);
    if (!cells.length && !u) continue;
    if (cells.length !== 1 || (column !== undefined && Math.abs(cells[0].x - column) > 6)) return;
    column = cells[0].x;
    let unit = u;
    if (u === 'm') {
      if (!texts.some((t) => t.text === '3' && t.x > label.x && t.x <= label.x + 24 && Math.abs(t.y - label.y) <= 5))
        return;
      unit = 'm³';
    }
    rows.push([key, cells[0].text, unit]);
  }
  if (rows.length >= 2 && new Set(rows.map((r) => r[0])).size === rows.length) return { rows, labels };
}

import type { Mark } from './dwg.ts';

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
  return numbers[0].match(/^(?:图号\s*:?\s*)?([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/)?.[1];
}
export const category = (value: string) =>
  /^(总图|设备总图|总装图|装配图|部件图?|零件图)$/.test(value.replace(/\s/g, ''));

export function noteKind(text: string) {
  const s = text.replace(/\s/g, '');
  if (/用[，,]?\d+(件|套)\/台[。.]?$/.test(s)) return '用途';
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
  const headings = texts.filter((t) => /^技术(?:要求|条件)(?:及说明)?[:：]?$/.test(t.text.replace(/\s/g, '')));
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

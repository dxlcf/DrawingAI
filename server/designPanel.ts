import type { Mark } from './dwg.ts';
import type { Box2D } from '../src/types/drawing.ts';

const clean = (s: string) => s.replace(/\s/g, '');
const unique = (items: Mark[]) => items.length === 1 ? items[0] : undefined;

// 双语无损检测的子表头有时被逐格返回。只折叠明确的键值对，保留所有原文。
export function designCells(row: unknown[], width: number) {
  if (row.length <= width) return row;
  if (row.slice(width).every(v => !String(v ?? '').trim())) return row.slice(0, width);
  if (width === 3 && row.length === 7 && row.every(v => typeof v === 'string' && v.trim()) &&
      /焊接接头类别/.test(String(row[0])) && /无损检测/.test(String(row[2])) &&
      /^(EX\.\s*METHOD%|方法-检测率)$/i.test(String(row[3])) && /^(STD-CLASS|标准-级别)$/i.test(String(row[5]))) {
    return [row.slice(0, 3).join(' '), row.slice(3).join(' '), ''];
  }
  return row;
}

// 设计参数和检验要求左右并排，分区内各自计行。任一列不唯一时沿用整页识别。
export function designPanel(texts: Mark[]) {
  const at = (name: string) => unique(texts.filter(m => clean(m.text) === name));
  const title = at('设计参数'), first = at('容器类别'), last = at('管口及支座方位');
  const standards = at('设计、制造与检验标准'), work = at('制作与检验要求');
  const wire = at('焊丝牌号'), rod = at('焊条牌号'), test = at('焊接接头种类');
  const rate = at('检测率'), rule = at('检测标准'), grade = at('合格级别');
  const pressure = at('耐压'), trial = at('试验');
  if (!title || !first || !last || !standards || !work || !wire || !rod || !test ||
      !rate || !rule || !grade || !pressure || !trial) return;
  const pitch = first.y - title.y;
  if (pitch < 8 || pitch > 32 || Math.abs(standards.y - title.y) > 3 ||
      Math.abs(trial.y - last.y) > 3 || !(title.x < pressure.x && pressure.x < standards.x) ||
      !(first.y < work.y && work.y < wire.y && wire.y < test.y && test.y < pressure.y)) return;
  const near = (a: number, b: number) => Math.abs(a - b) <= pitch * 0.32;
  const split = pressure.x - (standards.x - pressure.x) * 0.12;
  const left = first.x - 6, right = Math.min(1000, Math.round(2 * standards.x - split));
  const body = texts.filter(t => t.x >= left && t.x <= right && t.y >= title.y - 3 && t.y <= last.y + 3);
  const labels = body.filter(t => Math.abs(t.x - first.x) <= 4 && t.y >= first.y)
    .sort((a,b) => a.y - b.y);
  if (labels.at(-1) !== last || !labels.some(m => m.text.includes('设计压力')) ||
      labels.some((m,i) => i && !near(m.y - labels[i - 1].y, pitch))) return;
  const taken = new Set([title, standards, work, pressure, trial, test, rate, rule, grade, ...labels]);
  const params: string[][] = [];
  for (const m of labels) {
    const row = body.filter(t => t.x > first.x + 5 && t.x < split && near(t.y, m.y));
    const value = unique(row.filter(t => t.x > title.x));
    if (!value) return;
    row.forEach(t => taken.add(t));
    const name = clean(m.text);
    let unit = name.match(/(?:MPa|℃|Kg\/m|mm|Kg|年|m)$/)?.[0] ?? '';
    const key = name.slice(0, name.length - unit.length);
    const extra = row.filter(t => t !== value);
    if (unit.endsWith('m') && unit !== 'mm') {
      if (unique(extra)?.text !== '3') return;
      unit += '³';
    } else if (extra.length) return;
    params.push([key, value.text, unit]);
  }
  const side = body.filter(t => t.x >= split).sort((a,b) => a.y - b.y || a.x - b.x);
  const section = (a: Mark, b: Mark) => side.filter(t => t.y > a.y + 3 && t.y < b.y - 3);
  const specs = section(standards, work);
  const prose = section(work, wire).filter(t => !/^[接头型式]$/.test(t.text));
  if (!specs.length || specs.some(t => !near(t.x, specs[0].x)) || !prose.length ||
      prose.some(t => !near(t.x, prose[0].x)) || !prose.at(-1)!.text.endsWith('。')) return;
  const across = (anchor: Mark) => side.filter(t => near(t.y, anchor.y) && t.x > pressure.x + 3)
    .sort((a,b) => a.x - b.x);
  const welding = across(wire);
  if (welding.length !== 3 || welding[1] !== wire || welding[2] !== rod) return;
  [...specs, ...prose, ...welding].forEach(t => taken.add(t));
  const weldRows: string[][] = [], inspection: string[][] = [], pressures: string[][] = [];
  for (const anchor of section(wire, test).filter(m => near(m.x, welding[0].x))) {
    const row = across(anchor);
    row.forEach(t => taken.add(t));
    if (row.every(t => t.text === '/')) continue;
    if (row.length !== 3 || row.some((m,i) => Math.abs(m.x - welding[i].x) > 7)) return;
    weldRows.push(row.map(m => m.text));
  }
  for (const anchor of section(test, pressure).filter(m => near(m.x, rate.x))) {
    const row = across(anchor);
    row.forEach(t => taken.add(t));
    if (row.every(t => t.text === '/')) continue;
    // 长接头名称的插入点可能在本行上沿，其他列仍须在同一基线上。
    if (row[0] === anchor) {
      const label = unique(side.filter(t => t.x > pressure.x + 3 && t.x < rate.x &&
        t.y < anchor.y && anchor.y - t.y <= pitch / 2 && t.text.length > 3));
      if (label) {
        taken.add(label);
        row.unshift(label);
      }
    }
    const index = row.indexOf(anchor);
    if (index < 1 || row.length !== index + 3 || !near(row[index+1].x, rule.x) ||
        !near(row[index+2].x, grade.x)) return;
    inspection.push([row.slice(0, index).map(m => m.text).join(' '), ...row.slice(index).map(m => m.text)]);
  }
  for (const anchor of [pressure, trial]) {
    const row = across(anchor);
    if (row.length !== 2 || !row[0].text.includes('试验压力')) return;
    row.forEach(t => taken.add(t));
    pressures.push(row.map(t => t.text));
  }
  if (!weldRows.length || !inspection.length) return;
  const y = (m: Mark) => Math.round(m.y - pitch / 2);
  const end = Math.round(last.y + pitch / 2);
  const table = (name: string, headers: string[], rows: string[][], top: number, bottom: number,
    x1 = Math.round(split), x2 = right) => ({ table_name: name, table_type: name, headers, rows,
      box_2d: [top, x1, bottom, x2] as Box2D });
  const tables = [
    table('设计数据表', ['项目','数值','单位'], params, y(title), end, left, Math.round(split)),
    table(clean(standards.text), ['标准'], specs.map(m => [m.text]), y(standards), y(work)),
    table(clean(work.text), ['接头型式'], [[prose.map(t => t.text).join('')]], y(work), y(wire)),
    table('焊接材料表', welding.map(m => m.text), weldRows, y(wire), y(test)),
    table('无损检测表', [test,rate,rule,grade].map(m => m.text), inspection, y(test), y(pressure)),
    table('耐压试验表', ['项目','数值'], pressures, y(pressure), end),
  ];
  // 不能因套用已知版式而吞掉格外的文字或另一组数据。
  if (body.some(m => !taken.has(m) &&
      !(Math.abs(m.x - pressure.x) <= 3 && /^[接头型式焊材料无损检测]$/.test(clean(m.text))))) return;
  return { body, tables };
}

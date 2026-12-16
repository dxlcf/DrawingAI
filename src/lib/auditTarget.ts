import type { AuditSection, DrawingExtractionResult, OtherTable } from '../types/drawing.ts';
import { titleKeys, titleLabels } from './titleFields.ts';

function rowNumber(text: string) {
  const match = text.match(/第(\d+)行|行(\d+)|^(\d+)行/);
  return Number(match?.[1] ?? match?.[2] ?? match?.[3]);
}

export function auditRowId(data: DrawingExtractionResult, section: AuditSection, message: string) {
  const text = message.normalize('NFKC').replace(/\s/g, '');
  if (section === 'title') {
    const field = text.split(/[，,:。]/)[0].replace('图纸类型', '图纸类别').replace('版本', '版次');
    if (field.includes('图号栏原文') || field.includes('number_cell_text')) return 'title:number_cell_text';
    const keys = titleKeys.filter(key => field.includes(key) || field.includes(titleLabels[key]));
    if (keys.length === 1) return 'title:' + keys[0];
  }
  if (section === 'bom') {
    const item = data.bom_items[rowNumber(text) - 1];
    if (item) return 'bom:' + item.id;
  }
  if (section === 'tech' || section === 'standalone') {
    const rows = section === 'tech' ? data.technical_requirements : data.standalone_texts;
    const number = Number(text.match(/第(\d+)[条项行]/)?.[1]);
    const index = rows.length === 1 && !number ? 0 : number - 1;
    if (index >= 0 && index < rows.length)
      return section === 'tech' ? 'tech:' + index : data.standalone_texts[index].id;
  }
}

export function auditTableTarget(tables: OtherTable[], message: string) {
  const compact = (s: string) => s.normalize('NFKC').replace(/\s/g, '').replace(/技术特性表/g, '设计数据表');
  const text = compact(message);
  const matches = tables.filter(t => {
    const name = compact(t.table_name);
    return name && text.includes(name);
  });
  const table = matches.length === 1 ? matches[0] : tables.length === 1 ? tables[0] : undefined;
  if (!table) return;
  const row = rowNumber(text);
  return { id: table.id, row: row > 0 && row <= table.rows.length ? row : undefined };
}

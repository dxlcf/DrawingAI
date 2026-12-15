import type { DrawingExtractionResult } from '../types/drawing.ts';

// 匹配完整数字串，避免把 1,2,3、1,234.56 拆成多个小数。
const token = /[0-9０-９]+(?:[.,，][0-9０-９]+)+/g;
function decimal(value: string) {
  return /^\d+,\d+$/.test(value.normalize('NFKC')) ? value.replace(/[,，]/, '.') : value;
}

export function numericField(text: string) {
  return text.replace(token, decimal);
}

export function bomQuantity(value: unknown) {
  const quantity = Number(numericField(String(value)));
  return Number.isFinite(quantity) ? quantity : 1;
}

export function engineeringText(text: string) {
  return text.replace(token, (value, index) => {
    const left = text.slice(0, index);
    const right = text.slice(index + value.length);
    const labelled = /(?:单重|总重|重量|质量|净重|毛重|单件重|合计重|数量|尺寸|直径|半径|长度|厚度|宽度|高度|压力|温度|硬度|粗糙度|公差|转速|功率|角度|密度|流量|[ΦØ⌀±]|\bRa?)\s*[：:=]?\s*[+−-]?$/i.test(left);
    const unit = /^\s*(?:kg|mg|g|t|mm|cm|μm|µm|m|k?pa|mpa|bar|k?w|k?n|m?a|k?v|hz|rpm|ml|l|千克|公斤|克|吨|毫米|米|度|℃|°|%|％)(?![a-z])/i.test(right);
    return labelled || (unit && !/[a-z\d]$/i.test(left)) ? decimal(value) : value;
  });
}

// 原地更新，返回是否发生变化。保留字符串精度、标注框和校对元数据。
export function normalizeEngineeringNumbers(data: DrawingExtractionResult, includeDimensions = true) {
  let changed = false;
  function convert(text: string, numeric = false) {
    if (typeof text !== 'string') return text;
    const next = numeric ? numericField(text) : engineeringText(text);
    if (next !== text) changed = true;
    return next;
  }
  for (const row of data.bom_items ?? []) {
    row.unit_weight = convert(row.unit_weight, true);
    row.notes = convert(row.notes);
    if ('total_weight' in row && typeof row.total_weight === 'string') {
      row.total_weight = convert(row.total_weight, true);
    }
  }
  for (const table of data.other_tables ?? []) {
    for (const row of table.rows) row.forEach((cell, i) => {
      const header = table.headers[i] ?? '';
      if (/序号|代号|编号|图号|版本|标准|牌号|日期|型号|编码|位号/.test(header)) return;
      const numeric = /单重|总重|重量|质量|单件|总计|数量|尺寸|直径|厚度|长度|压力|温度|公差|功率|转速|流量|密度|面积|体积|参数值|数值|规格|kg|mm|MPa/i.test(header);
      const scalar = !/备注|说明|名称|材料|列表/.test(header) && /^\s*[+−-]?\d+[,，]\d+\s*$/.test(cell);
      row[i] = convert(cell, scalar || (numeric && !/[：:=]/.test(cell)));
    });
  }
  for (const note of data.standalone_texts ?? []) note.text = convert(note.text);
  for (const dim of data.semantic_dimensions ?? []) {
    if (dim.category === '引线注释') dim.value = convert(dim.value);
    else if (includeDimensions && ['尺寸', '公差', '形位公差', '粗糙度'].includes(dim.category)) {
      dim.value = convert(dim.value, true);
    }
  }
  for (const list of [data.technical_requirements, data.flags?.process_and_precision_flags]) {
    list?.forEach((text, i) => list[i] = convert(text));
  }
  if (data.flags?.summary) data.flags.summary = convert(data.flags.summary);
  return changed;
}

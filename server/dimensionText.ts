import { numericField } from '../src/lib/engineeringNumbers.ts';

// 只改小数分隔符，保留人工输入的符号、空格和小数位。
export function dimensionText(value: string, category: string) {
  if (category === '引线注释') {
    // 部分历史标注把半径或螺纹尺寸归入引线注释。
    if (!/^(?:R|[ΦØ⌀]|M\d+(?:[.,]\d+)?\s*[×x*])\s*\d+[,，]\d+(?:\s*mm)?$/i.test(value.trim())) return value;
  } else if (!['尺寸', '公差', '粗糙度', '形位公差'].includes(category)) return value;
  return numericField(value);
}

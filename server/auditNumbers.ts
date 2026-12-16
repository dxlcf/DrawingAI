import { engineeringText, numericField } from '../src/lib/engineeringNumbers.ts';

export const numberRule = '工程量按数值核对，Φ1.6-2mm 与 Φ1.60-2.0mm 等价，不报错、不纠正。逐项核对范围、符号、公差、单位和限定条件，不得舍入。图号、代号、牌号、版本等标识仍按原文核对。';

// 十进制数用整数部分和有效小数位比较，避免浮点舍入吞掉微小差异。
function decimal(token: string) {
  const [whole, fraction = ''] = token.split('.');
  const digits = fraction.replace(/0+$/, '');
  return whole.replace(/^0+(?=\d)/, '') + (digits ? '.' + digits : '');
}

const quantity = /(?<![\d.])\d+(?:\.\d+)?(?:[-~～至±×]\d+(?:\.\d+)?)*(?!\.\d)/g;
const label = /(?:直径|半径|尺寸|厚度|长度|宽度|高度|重量|单重|总重|数量|温度|压力|公差|粗糙度|角度|[ΦφØ⌀±]|Ra|L=)[:=]?[+−-]?$/;
const unit = /^(?:mm|cm|μm|m|kg|mg|g|t|MPa|kPa|Pa|bar|kW|W|kN|N|Hz|rpm|mL|L|毫米|千克|公斤|米|吨|度|°|%)(?![A-Za-z])/;

export function measurementKey(value: string, numeric = false) {
  const text = value.normalize('NFKC');
  const source = (numeric ? numericField(text) : engineeringText(text)).replace(/\s+/g, '');
  return source.replace(quantity, (match, index) => {
    const left = source.slice(0, index), right = source.slice(index + match.length);
    if (!label.test(left) && !(unit.test(right) && !/[A-Za-z]$/.test(left)) &&
        !(numeric && /^[+−-]?$/.test(left) && !right)) return match;
    return match.replace(/\d+(?:\.\d+)?/g, decimal);
  });
}

export function cellKey(value: string, header: string) {
  if (/^值$|数值|数量|单件|总计|单重|总重|尺寸|压力|温度|厚度|重量|直径|长度/.test(header)) return measurementKey(value, true);
  if (/备注|规格|说明/.test(header)) return measurementKey(value);
  return value.normalize('NFKC').replace(/\s+/g, '');
}

// 仅处理明确列出两个量的单一差异。含其他问题、标识符或缺少任一侧时保留提示。
export function equivalentReading(message: string) {
  const text = message.normalize('NFKC').replace(/\s+/g, '').replace(/。$/, '');
  const parts = text.split(/,原图(?:为|是|:)/);
  if (parts.length !== 2 || /图号|代号|版本|牌号|型号|编号|标准|遗漏|缺失|错误/.test(text)) return false;
  const left = parts[0]
    .replace(/^(?:[\u4e00-\u9fff]{1,12}表)?(?:第\d+[条行]|行\d+)/, '')
    .replace(/^[\u4e00-\u9fff]{0,12}?(?:直径|厚度|长度|宽度|高度|压力|温度|重量|单重|公差|数值|尺寸)/, '')
    .replace(/^(?:为|:|提取为)/, '');
  const right = parts[1];
  const reading = /^[ΦφØ⌀±+−-]?\d+(?:\.\d+)?(?:[-~至±×]\d+(?:\.\d+)?)*[a-zA-Zμ°%]*$/;
  return left !== right && reading.test(left) && reading.test(right) &&
    measurementKey(left, true) === measurementKey(right, true);
}

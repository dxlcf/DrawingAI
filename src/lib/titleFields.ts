import type { LayoutRegion, TitleBlock } from '../types/drawing.ts';

export const titleLabels: Record<keyof TitleBlock, string> = {
  part_number: '图号',
  number_cell_text: '图号栏原文',
  part_name: '图名',
  material: '材料',
  version: '版次',
  scale: '比例',
  sheet_size: '图幅',
  designer: '设计人',
  projection_method: '投影法',
  general_tolerance: '一般公差',
  logo_text: '徽标文字',
  logo_symbol: '徽标图案',
  equipment_name: '设备名称',
  weight: '重量',
  release_date: '发布日期',
  drawing_type: '图纸类别',
  design_stage: '设计阶段',
  unit: '单位',
  sheet_number: '页次',
};
export const titleKeys = Object.keys(titleLabels) as (keyof TitleBlock)[];
export const isLogoField = (key: keyof TitleBlock) => key === 'logo_text' || key === 'logo_symbol';

// Older layouts used a standalone region for a logo. Mixed captions can still contain real notes.
export function isLogoLabel(value: string) {
  const label = value.replace(/\s/g, '').replace(/区$/, '');
  return /^(徽标|商标|logo)$/i.test(label) ||
    /^(企业|公司|厂商|图签|独立|单位|品牌)(徽标|标识|标志|商标|logo)$/i.test(label);
}

export function isLogoRegion(r: LayoutRegion) {
  return r.region_type === '企业徽标' || (r.region_type === '独立说明区' && isLogoLabel(r.label));
}

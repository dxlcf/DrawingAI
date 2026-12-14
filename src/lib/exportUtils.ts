import type { BomItem, DrawingExtractionResult } from '../types/drawing';

function triggerDownload(content: string, mime: string, fileName: string): void {
  downloadFile(new Blob([content], { type: mime }), fileName);
}

export function downloadFile(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeCsvCell(val: string | number): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportDrawingJson(extraction: DrawingExtractionResult, baseName: string): void {
  const cleanName = (baseName || 'drawing_extraction').replace(/\.[^/.]+$/, '');
  const json = JSON.stringify(extraction, null, 2);
  triggerDownload(json, 'application/json;charset=utf-8', `${cleanName}_全要素解析.json`);
}

export function exportSingleBomCsv(
  bomItems: BomItem[],
  parentPartNumber: string,
  parentPartName: string
): void {
  const headers = ['父级图号', '父级名称', '序号', '子件图号', '版本', '名称', '材料', '数量', '单重', '备注'];
  const lines = [headers.map(escapeCsvCell).join(',')];

  for (const item of bomItems) {
    lines.push(
      [
        parentPartNumber,
        parentPartName,
        item.seq,
        item.part_number,
        item.version || '',
        item.name,
        item.material,
        item.quantity,
        item.unit_weight,
        item.notes,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  const csvWithBom = '\uFEFF' + lines.join('\r\n');
  const safePart = parentPartNumber || 'BOM';
  triggerDownload(csvWithBom, 'text/csv;charset=utf-8', `${safePart}_BOM明细.csv`);
}

export interface FlatBomExportRow {
  status?: string;
  version?: string;
  level: number;
  parentPartNumber: string;
  seq: string;
  partNumber: string;
  name: string;
  material: string;
  quantity: number;
  totalQuantity: number;
  unitWeight: string;
  notes: string;
  linkedInKb: boolean;
}

export function exportAggregatedBomCsv(rows: FlatBomExportRow[]): void {
  const headers = [
    '层级',
    '父级图号',
    '序号',
    '图号/代号',
    '版本',
    '名称',
    '材料',
    '单套数量',
    '累计数量',
    '单重',
    '已入库图纸',
    '关系状态',
    '备注',
  ];
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        `L${r.level}`,
        r.parentPartNumber,
        r.seq,
        r.partNumber,
        r.version || '',
        r.name,
        r.material,
        r.quantity,
        r.totalQuantity,
        r.unitWeight,
        r.linkedInKb ? '是' : '否',
        r.status || '',
        r.notes,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  const csvWithBom = '\uFEFF' + lines.join('\r\n');
  triggerDownload(csvWithBom, 'text/csv;charset=utf-8', `DrawingAI_多级BOM汇总_${new Date().toISOString().slice(0, 10)}.csv`);
}

export function exportMaterialSummary(rows: FlatBomExportRow[]) {
  const lines = [['图号/代号', '版本', '物料', '材料', '累计数量', '单重', '关系状态', '规格及备注'].join(',')];
  for (const r of rows) lines.push([r.partNumber, r.version || '', r.name, r.material, r.totalQuantity,
    r.unitWeight, r.status || '', r.notes].map(escapeCsvCell).join(','));
  triggerDownload('\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8', 'DrawingAI_物料汇总.csv');
}

export function exportBomTreeJson(treeData: unknown): void {
  const json = JSON.stringify(treeData, null, 2);
  triggerDownload(
    json,
    'application/json;charset=utf-8',
    `DrawingAI_多级BOM结构树_${new Date().toISOString().slice(0, 10)}.json`
  );
}

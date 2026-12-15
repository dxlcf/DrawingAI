import { createEmptyExtraction, type DrawingRecord, type SourceFileFormat } from '../types/drawing';
import type { TaskInfo } from './parseQueue';

export const statusLabels = {
  pending: '待解析',
  queued: '排队中',
  retrying: '等待重试',
  running: '解析中',
  syncing: '同步中',
  parsed: '已解析',
  passed: '自动通过',
  needs_review: '待复核',
  reviewed: '已校对',
  error: '解析失败',
  stopped: '已停止',
};
export type DrawingStatus = keyof typeof statusLabels;

export const statusGroups = {
  pending: '待解析', running: '解析中', needs_review: '待复核', completed: '已完成', error: '解析失败',
};

export const statusGroupByStatus: Record<DrawingStatus, keyof typeof statusGroups> = {
  pending: 'pending', stopped: 'pending',
  queued: 'running', retrying: 'running', running: 'running', syncing: 'running',
  parsed: 'needs_review', needs_review: 'needs_review',
  passed: 'completed', reviewed: 'completed',
  error: 'error',
};

export function hasResult(record: DrawingRecord) {
  return record.resultStatus !== 'pending';
}

export function drawingStatus(record: DrawingRecord, runningId?: string, waiting?: ReadonlyMap<string, TaskInfo>): DrawingStatus {
  if (record.id === runningId) return 'running';
  const queued = waiting?.get(record.id);
  if (queued) return queued.retry ? 'retrying' : 'queued';
  const last = record.lastAttempt?.status;
  if (last === 'stopped' || last === 'error') return last;
  return resultStatus(record);
}

export function resultStatus(record: DrawingRecord): DrawingStatus {
  if (record.resultStatus === 'parsed' && record.extraction.audit) return record.extraction.audit.status;
  return record.resultStatus ?? 'parsed';
}

export const acceptedExtensions = '.dwg,.dxf,.pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff';
const extensions = new Set(acceptedExtensions.split(','));

export function supportedFile(file: File) {
  return extensions.has(file.name.slice(file.name.lastIndexOf('.')).toLowerCase());
}

function directory(file: File) {
  const path = file.webkitRelativePath || '';
  return path.slice(0, path.lastIndexOf('/') + 1);
}

export function sourceFormat(file: File): SourceFileFormat {
  if (/\.dwg$/i.test(file.name)) return 'dwg';
  if (/\.dxf$/i.test(file.name)) return 'dxf';
  if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') return 'pdf';
  if (/\.(png|jpg|jpeg|webp|tif|tiff)$/i.test(file.name) || file.type.startsWith('image/')) return 'image';
  throw new Error('不支持的文件格式，请选择 DWG、DXF、PDF 或图片。');
}

// Match case-insensitive base names within each directory, never across subfolders.
export function groupUploads(files: File[]): File[][] {
  const paths = new Map<string, File[]>();
  for (const file of files) {
    const path = directory(file) + file.name.toLowerCase();
    const bucket = paths.get(path) ?? [];
    bucket.push(file);
    paths.set(path, bucket);
  }
  const remaining = new Set(files);
  const groups: File[][] = [];
  for (const file of files) {
    if (!remaining.delete(file)) continue;
    const ext = file.name.slice(-4).toLowerCase();
    if (ext === '.dwg' || ext === '.png') {
      const name = file.name.slice(0, -4).toLowerCase() + (ext === '.dwg' ? '.png' : '.dwg');
      const pair = paths.get(directory(file) + name)?.find((f) => remaining.has(f));
      if (pair) {
        remaining.delete(pair);
        groups.push(ext === '.dwg' ? [file, pair] : [pair, file]);
        continue;
      }
    }
    groups.push([file]);
  }
  return groups;
}

// No PDF rendering, CAD conversion or model access during import.
export function newDrawing(files: File[]): DrawingRecord {
  const file = files[0];
  if (!file || files.some((f) => !f.size)) throw new Error('文件为空。');
  const format = sourceFormat(file);
  const now = new Date().toISOString();
  return {
    id: 'drw-' + crypto.getRandomValues(new Uint32Array(4)).join('-'),
    fileName: file.name,
    relativePath: file.webkitRelativePath || undefined,
    sourceFormat: format,
    sourceFiles: files,
    createdAt: now,
    updatedAt: now,
    resultStatus: 'pending',
    pageCount: 1,
    thumbnailDataUrl: '',
    imageDataUrl: '',
    extraction: createEmptyExtraction(),
  };
}

export function matchesDrawing(drawing: DrawingRecord, query: string) {
  const { part_name, part_number } = drawing.extraction.title_block;
  return [drawing.relativePath || drawing.fileName, part_name, part_number].some((s) =>
    s.toLowerCase().includes(query.trim().toLowerCase())
  );
}

export function storageError(error: unknown) {
  return error instanceof Error ? error.message : '无法访问共享图纸库，请检查服务连接。';
}

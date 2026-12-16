import type { AppSettings, DrawingRecord } from '../types/drawing';
import type { PageData, Submission, TaskInfo, TaskInput, TaskSnapshot } from './parseQueue';
import { base64ToUint8Array } from './pdfPipeline';

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch('/api/parse-tasks' + path, {
    ...options, headers: { ...options.headers, 'X-Drawing-Library': 'shared' }, cache: 'no-store',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || '任务服务请求失败 (HTTP ' + response.status + ')');
  }
  return response.status === 204 ? undefined as T : response.json();
}

export const listTasks = () => request<TaskSnapshot>('');
export const fetchPage = (id: string) => request<PageData>('/' + id + '/preview');
export const stopTask = (id: string) => request<void>('/' + id + '/stop', { method: 'POST' });
export const setConcurrency = (concurrency: number) => request<{ concurrency: number }>('/concurrency', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ concurrency }),
});

function fromBase64(data: string) {
  return new Blob([new Uint8Array(base64ToUint8Array(data))]);
}

export function submitTasks(
  records: DrawingRecord[], settings: AppSettings, retry = false, page?: number
) {
  const body = new FormData();
  const inputs = records.map((record): TaskInput => {
    const { fileName, sourceFiles, sourceFormat } = record;
    const input: TaskInput = {
      drawingId: record.id, fileName, format: sourceFormat, paired: false,
      page: page ?? (retry || records.length > 1 ? record.lastAttempt?.page : undefined) ?? record.activePage ?? 1,
    };
    if (record.dwgSheet) {
      input.storedSheet = true;
    } else if (sourceFiles?.length) {
      input.paired = sourceFiles.length === 2;
      for (const file of sourceFiles) body.append('files', file, file.name);
    } else if (record.dwgBase64) {
      body.append('files', fromBase64(record.dwgBase64), fileName);
      if (!record.pdfBase64) {
        input.paired = true;
        body.append('files', fromBase64(record.imageDataUrl.split(',')[1]), 'page.png');
      }
    } else if (record.pdfBase64) {
      input.format = 'pdf';
      input.dxfTextContext = record.dxfTextContext;
      body.append('files', fromBase64(record.pdfBase64), fileName);
    } else {
      input.format = 'preview';
      input.dxfTextContext = record.dxfTextContext;
      body.append('files', fromBase64(record.imageDataUrl.split(',')[1]), 'page.png');
    }
    return input;
  });
  const llm = settings.llm;
  const manifest: Submission = { inputs, settings: { ...settings, llm }, retry };
  body.append('manifest', JSON.stringify(manifest));
  return request<TaskSnapshot>('', { method: 'POST', body });
}

import { convertDxfToPdf } from './dxfToPdf';
import {
  base64ToUint8Array,
  createThumbnailFromDataUrl,
  decodeImageFileToDataUrl,
  loadPdfFromBlob,
  renderPdfPageToDataUrl,
  uint8ArrayToBase64,
  type LoadedPdfHandle,
} from './pdfPipeline';
import {
  type DrawingRecord,
} from '../types/drawing';
import {
  applyStep,
  finishTrace,
  formatBytes,
  newTrace,
  planRemaining,
  PROGRESS_MIME,
  streamLines,
  type ParseTrace,
  type ProgressEvent,
  type StepId,
} from './progress';

// Preview only. Analysis and batch processing are independent of this dialog.
export class PreviewJob {
  private controller = new AbortController();
  private report: (trace: ParseTrace) => void;
  private failed?: StepId;
  trace: ParseTrace;

  constructor(
    fileName: string,
    report: (trace: ParseTrace) => void
  ) {
    this.report = report;
    this.trace = newTrace(fileName, 1, ['input']);
  }

  get signal() {
    return this.controller.signal;
  }

  private update(next: ParseTrace) {
    this.signal.throwIfAborted();
    this.trace = next;
    this.report(next);
  }

  private step(id: StepId, status: 'running' | 'done', detail: string) {
    this.update(applyStep(this.trace, { type: 'step', id, status, detail }));
  }

  stop() {
    this.controller.abort();
  }

  failure(err: unknown) {
    const message = err instanceof Error ? err.message : '解析失败，请重试。';
    return finishTrace(this.trace, 'error', message, this.failed);
  }

  private async readReply(response: Response) {
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error || data?.message || '请求失败 (HTTP ' + response.status + ')');
    }
    if (!response.body || !response.headers.get('content-type')?.includes(PROGRESS_MIME)) {
      throw new Error('服务未返回解析进度，请确认已启动最新的项目服务。');
    }
    for await (const line of streamLines(response.body)) {
      this.signal.throwIfAborted();
      if (!line) continue;
      const event: ProgressEvent = JSON.parse(line);
      switch (event.type) {
        case 'step':
          this.update(applyStep(this.trace, event));
          break;
        case 'error':
          this.failed = event.id;
          throw new Error(event.message);
        case 'pdf':
          return event;
      }
    }
    throw new Error('解析进度连接中断，未收到最终结果。');
  }

  private async convertDwg(file: File, key?: string) {
    const data = new FormData();
    data.append('file', file, file.name);
    this.step('decode', 'running', '正在提交 DWG 文件');
    const res = await fetch('/api/convert/dwg-to-pdf' + (key ? '?frame=' + encodeURIComponent(key) : ''), {
      method: 'POST',
      body: data,
      signal: this.signal,
      headers: { Accept: PROGRESS_MIME },
    }).catch(() => {
      throw new Error('无法连接 DrawingAI，请检查应用连接。');
    });
    const reply = await this.readReply(res);
    if (reply.type !== 'pdf') throw new Error('内置转换未返回 PDF。');
    return new Blob([new Uint8Array(base64ToUint8Array(reply.base64))], { type: 'application/pdf' });
  }

  // Read-only local preview. Submitted tasks are prepared independently on the server.
  async prepare(record: DrawingRecord, viewerPdf?: Blob) {
    this.step('input', 'running', '读取已入库的原文件');
    const files = record.sourceFiles;
    if (!files?.length) throw new Error('找不到图纸原文件。');
    const kind = record.sourceFormat;
    const source = kind === 'dwg' ? files[0] : undefined;
    const pair = !!source && files.length === 2;
    const file = pair ? files[1] : files[0];
    const stages: StepId[] = [];
    if (kind === 'dwg' && !pair) {
      stages.push('decode');
      stages.push('pdf');
    } else if (kind === 'dxf') stages.push('dxf');
    const size = formatBytes(files.reduce((sum, f) => sum + f.size, 0));
    const label = pair ? 'DWG + PNG · 使用配对页图' : file.name.split('.').pop()?.toUpperCase();
    this.update(planRemaining(this.trace, [...stages, 'preview']));
    this.step('input', 'done', label + ' · ' + size);

    let pdf: LoadedPdfHandle | undefined;
    let dxfTextContext: string | undefined;
    let textCount = 0;
    let imageDataUrl: string;
    let detail: string;
    if (pair || kind === 'image') {
      this.step('preview', 'running', '载入图像并生成缩略图');
      imageDataUrl = await decodeImageFileToDataUrl(file);
      detail = pair ? '配对页图 · ' + file.name : '图像已解码';
    } else {
      let blob: Blob = file;
      if (kind === 'dwg') {
        if (viewerPdf) {
          this.step('decode', 'done', 'MLightCAD 已加载原始 DWG');
          this.step('pdf', 'done', '矢量 PDF · ' + formatBytes(viewerPdf.size));
          blob = viewerPdf;
        } else {
          blob = await this.convertDwg(file, record.dwgSheet?.key);
        }
      } else if (kind === 'dxf') {
        this.step('dxf', 'running', '读取文字实体并生成 PDF');
        const result = await convertDxfToPdf(file);
        textCount = result.textEntityCount;
        dxfTextContext = result.dxfTextContext;
        blob = result.pdfBlob;
        this.step('dxf', 'done', textCount + ' 条文字 · PDF ' + formatBytes(blob.size));
      }
      this.step('preview', 'running', 'PDF.js 正在渲染第 1 页');
      pdf = await loadPdfFromBlob(blob);
      try {
        this.signal.throwIfAborted();
        const rendered = await renderPdfPageToDataUrl(pdf.pdfDoc, 1, source ? 2400 : 1800);
        imageDataUrl = rendered.imageDataUrl;
        detail = '第 1 / ' + pdf.pageCount + ' 页 · ' + rendered.width + ' × ' + rendered.height + ' px';
      } finally {
        void pdf.pdfDoc.loadingTask.destroy();
      }
    }
    const thumbnailDataUrl = await createThumbnailFromDataUrl(imageDataUrl, 480);
    this.step('preview', 'done', detail);
    const draft: DrawingRecord = {
      ...record,
      thumbnailDataUrl,
      imageDataUrl,
      pdfBase64: pdf && uint8ArrayToBase64(pdf.pdfBytes),
      dxfTextCount: textCount,
      pageCount: pdf?.pageCount ?? 1,
      dxfTextContext,
    };
    return draft;
  }
}

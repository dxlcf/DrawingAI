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
  createEmptyExtraction,
  type AppSettings,
  type DrawingRecord,
  type LayoutRegion,
} from '../types/drawing';
import {
  analysisSteps,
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

// One instance per attempt. Only the small, public step summaries are saved with a drawing.
export class ParseJob {
  private controller = new AbortController();
  private report: (trace: ParseTrace) => void;
  private layout: (regions: LayoutRegion[]) => void;
  private failed?: StepId;
  trace: ParseTrace;

  constructor(
    fileName: string,
    page: number,
    report: (trace: ParseTrace) => void,
    layout: (regions: LayoutRegion[]) => void
  ) {
    this.report = report;
    this.layout = layout;
    this.trace = newTrace(fileName, page, ['input']);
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
    return finishTrace(this.trace, 'stopped');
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
        case 'layout':
          this.layout(event.regions);
          break;
        case 'error':
          this.failed = event.id;
          throw new Error(event.message);
        case 'pdf':
        case 'result':
          return event;
      }
    }
    throw new Error('解析进度连接中断，未收到最终结果。');
  }

  private async convertDwg(file: File, custom: string) {
    const data = new FormData();
    data.append('file', file, file.name);
    this.step(custom ? 'pdf' : 'decode', 'running', '正在提交 DWG 文件');
    const res = await fetch(custom || '/api/convert/dwg-to-pdf', {
      method: 'POST',
      body: data,
      signal: this.signal,
      headers: custom ? {} : { Accept: PROGRESS_MIME },
    }).catch(() => {
      throw new Error('无法连接 DWG 转换服务，请检查服务是否已启动。');
    });
    if (custom) {
      if (!res.ok) throw new Error('外部转换失败 (HTTP ' + res.status + ')');
      const file = await res.blob();
      this.step('pdf', 'done', '外部转换 · ' + formatBytes(file.size));
      return file;
    }
    const reply = await this.readReply(res);
    if (reply.type !== 'pdf') throw new Error('转换服务缺少 PDF。');
    return new Blob([new Uint8Array(base64ToUint8Array(reply.base64))], { type: 'application/pdf' });
  }

  async prepare(files: File[], settings: AppSettings) {
    this.step('input', 'running', '检查文件格式与大小');
    const source = files.find((f) => /\.dwg$/i.test(f.name));
    const png = files.find((f) => /\.png$/i.test(f.name));
    const pair =
      files.length === 2 &&
      source &&
      png &&
      source.name.slice(0, -4).toLowerCase() === png.name.slice(0, -4).toLowerCase();
    const canUseCad = settings.llm.provider === 'openai_compatible';
    if (files.length > 1 && !pair) throw new Error('请选一份图纸，或同时选择一对同名 DWG 和 PNG 页图。');
    if (pair && !canUseCad) throw new Error('配对解析需要在系统设置选择 OpenAI 兼容接口。');
    if (pair && source.size + png.size > 24 * 1024 * 1024) throw new Error('配对文件合计不能超过 24 MB。');

    const file = pair ? png : files[0];
    const isImage = /\.(png|jpg|jpeg|webp|tif|tiff)$/i.test(file.name) || file.type.startsWith('image/');
    const kind = source
      ? 'dwg'
      : /\.dxf$/i.test(file.name)
        ? 'dxf'
        : /\.pdf$/i.test(file.name) || file.type === 'application/pdf'
          ? 'pdf'
          : 'image';
    if (kind === 'image' && !isImage) throw new Error('不支持的文件格式，请上传 DWG / DXF / PDF / 图片。');
    const custom = settings.dwgConvertApiUrl.trim();
    const stages: StepId[] = [];
    if (kind === 'dwg' && !pair) {
      if (!custom) stages.push('decode');
      stages.push('pdf');
    } else if (kind === 'dxf') stages.push('dxf');
    const keepSource = source && (pair || source.size <= 15 * 1024 * 1024);
    const size = formatBytes(files.reduce((sum, f) => sum + f.size, 0));
    const label = pair ? 'DWG + PNG · 使用配对页图' : file.name.split('.').pop()?.toUpperCase();
    this.update(planRemaining(this.trace, [...stages, 'preview', ...analysisSteps(!!keepSource && canUseCad)]));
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
        blob = await this.convertDwg(file, custom);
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
      this.signal.throwIfAborted();
      const rendered = await renderPdfPageToDataUrl(pdf.pdfDoc, 1, source ? 2400 : 1800);
      imageDataUrl = rendered.imageDataUrl;
      detail = '第 1 / ' + pdf.pageCount + ' 页 · ' + rendered.width + ' × ' + rendered.height + ' px';
    }
    const thumbnailDataUrl = await createThumbnailFromDataUrl(imageDataUrl, 480);
    const dwgBase64 =
      source && keepSource && (!pdf || pdf.pageCount === 1)
        ? uint8ArrayToBase64(new Uint8Array(await source.arrayBuffer()))
        : undefined;
    if (source && !dwgBase64)
      detail += pdf && pdf.pageCount > 1 ? ' · 多页按图像解析' : ' · 超过 15 MB，按图像解析';
    this.step('preview', 'done', detail);
    const now = new Date().toISOString();
    const draft: DrawingRecord = {
      id: 'drw-' + Date.now(),
      fileName: this.trace.fileName,
      sourceFormat: kind,
      createdAt: now,
      updatedAt: now,
      thumbnailDataUrl,
      imageDataUrl,
      pdfBase64: pdf && uint8ArrayToBase64(pdf.pdfBytes),
      dwgBase64,
      pageCount: pdf?.pageCount ?? 1,
      dxfTextContext,
      extraction: createEmptyExtraction(),
    };
    return { draft, textCount, pdf };
  }

  async analyze(record: DrawingRecord, settings: AppSettings) {
    const dwgBase64 = settings.llm.provider === 'openai_compatible' ? record.dwgBase64 : undefined;
    if (this.trace.steps.length === 1) {
      this.step('input', 'running', '读取已载入的图纸');
      this.step('input', 'done', '复用第 ' + this.trace.page + ' 页预览' + (dwgBase64 ? '与 DWG 原文件' : ''));
    }
    this.update(planRemaining(this.trace, analysisSteps(!!dwgBase64)));
    this.step(dwgBase64 ? 'entities' : 'vision', 'running', '向解析服务提交图纸');
    const response = await fetch('/api/ai/analyze-drawing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: PROGRESS_MIME },
      signal: this.signal,
      body: JSON.stringify({
        imageBase64: record.imageDataUrl,
        dwgBase64,
        mimeType: record.imageDataUrl.match(/^data:(image\/[^;]+);/)?.[1] || 'image/png',
        dxfTextContext: record.dxfTextContext || '',
        fileName: record.fileName,
        pageNumber: this.trace.page,
        llmConfig: settings.llm,
      }),
    }).catch(() => {
      throw new Error('无法连接图纸解析服务，请检查服务是否已启动。');
    });
    const result = await this.readReply(response);
    if (result.type !== 'result' || !result.extraction) throw new Error('未收到完整解析结果。');
    return {
      ...record,
      updatedAt: new Date().toISOString(),
      extraction: result.extraction,
      parseTrace: finishTrace(this.trace, 'done'),
    };
  }
}

import { readFile } from 'node:fs/promises';
import { createCanvas, loadImage, type Canvas, type Image } from '@napi-rs/canvas';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { RenderCrops } from './regionCrop.ts';
import UTIF from 'utif';
import { convertDxfToPdf } from '../src/lib/dxfToPdf.ts';
import { formatBytes, type StepId } from '../src/lib/progress.ts';
import type { PageData, TaskInput } from '../src/lib/parseQueue.ts';
import { pageGeometry, pdfAnchors, type PageGeometry, type TextAnchor } from '../src/lib/pageGeometry.ts';
import type { AppSettings, DrawingExtractionResult } from '../src/types/drawing.ts';
import { CadError, convertDwg } from './cad.ts';
import { type CustomLlmConfig } from './model.ts';
import { Progress } from './progress.ts';

export interface AnalysisInput {
  geometry?: PageGeometry;
  renderCrops?: RenderCrops;
  imageBase64: string;
  mimeType?: string;
  dwgBase64?: string;
  frameKey?: string;
  dxfTextContext?: string;
  fileName: string;
  pageNumber: number;
  llmConfig: CustomLlmConfig;
}
export type Analyze = (input: AnalysisInput, progress: Progress) => Promise<DrawingExtractionResult>;

export interface WorkItem {
  input: TaskInput;
  files: string[];
  readSheet?: () => Buffer;
  settings: AppSettings;
}

export function preparationSteps({ format, paired }: TaskInput): StepId[] {
  const steps: StepId[] = ['input'];
  if (format === 'dwg' && !paired) steps.push('decode', 'pdf');
  if (format === 'dxf') steps.push('dxf');
  return [...steps, 'preview'];
}


async function withPdfPage<T>(bytes: Buffer, number: number, signal: AbortSignal,
  read: (page: PDFPageProxy, count: number) => Promise<T>) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  try {
    const pdf = await task.promise;
    signal.throwIfAborted();
    return await read(await pdf.getPage(number), pdf.numPages);
  } finally {
    await task.destroy();
  }
}

async function drawPdf(page: PDFPageProxy, scale: number, signal: AbortSignal, crop?: number[]) {
  signal.throwIfAborted();
  const viewport = page.getViewport({ scale });
  const [x, y, width, height] = crop ?? [0, 0, viewport.width, viewport.height];
  const canvas = createCanvas(Math.ceil(width), Math.ceil(height));
  const render = page.render({
    canvas: canvas as unknown as HTMLCanvasElement, viewport,
    transform: crop ? [1, 0, 0, 1, -x, -y] : undefined,
    canvasContext: canvas.getContext('2d') as unknown as CanvasRenderingContext2D,
  });
  const cancel = () => render.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await render.promise;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  signal.throwIfAborted();
  return { canvas, viewport };
}

async function renderPdf(bytes: Buffer, number: number, edge: number, signal: AbortSignal) {
  return withPdfPage(bytes, number, signal, async (page, pageCount) => {
    const raw = page.getViewport({ scale: 1 });
    const longest = Math.max(raw.width, raw.height);
    const scale = Math.min(3.5, Math.max(1.5, edge / longest), 5000 / longest);
    const { canvas, viewport } = await drawPdf(page, scale, signal);
    // A damaged or missing text layer must never prevent a visual parse.
    const texts = await page.getTextContent()
      .then(content => pdfAnchors(content, viewport.transform, canvas.width, canvas.height))
      .catch(() => []);
    return { canvas, pageCount, texts, scale };
  });
}

// Reuse the preview's rotated viewport and rounded pixel dimensions. Only
// allocate the requested rectangle at the higher resolution, never a giant page.
function pdfCrops(bytes: Buffer, number: number, width: number, height: number, scale: number): RenderCrops {
  return (boxes, signal) => withPdfPage(bytes, number, signal, async page => {
    const urls: string[] = [];
    for (const [t, l, b, r] of boxes) {
      const w = width * (r - l) / 1000, h = height * (b - t) / 1000;
      const zoom = Math.min(5, 2000 / Math.max(w, h));
      const { canvas } = await drawPdf(page, scale * zoom, signal,
        [width * l * zoom / 1000, height * t * zoom / 1000, w * zoom, h * zoom]);
      urls.push(canvas.toDataURL('image/png'));
    }
    return urls;
  });
}

async function renderImage(bytes: Buffer, name: string) {
  if (/\.tiff?$/i.test(name)) {
    const data = new Uint8Array(bytes).buffer;
    const [ifd] = UTIF.decode(data);
    UTIF.decodeImage(data, ifd);
    const canvas = createCanvas(ifd.width, ifd.height);
    const ctx = canvas.getContext('2d');
    const rgba = ctx.createImageData(ifd.width, ifd.height);
    rgba.data.set(UTIF.toRGBA8(ifd));
    ctx.putImageData(rgba, 0, 0);
    return canvas;
  }
  const image = await loadImage(bytes);
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext('2d').drawImage(image, 0, 0);
  return canvas;
}

function thumbnail(canvas: Canvas) {
  const scale = Math.min(1, 480 / canvas.width);
  const thumb = createCanvas(Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale)));
  const ctx = thumb.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, thumb.width, thumb.height);
  ctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
  return thumb.toDataURL('image/jpeg', 0.84);
}

function geometryFor(canvas: Canvas | Image, texts?: TextAnchor[]) {
  const scale = Math.min(1, 2000 / Math.max(canvas.width, canvas.height));
  const sample = scale === 1 && 'getContext' in canvas ? canvas :
    createCanvas(Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale)));
  const ctx = sample.getContext('2d');
  if (sample !== canvas) ctx.drawImage(canvas, 0, 0, sample.width, sample.height);
  return pageGeometry(ctx.getImageData(0, 0, sample.width, sample.height), texts);
}

// The standalone API and offline paired-DWG evaluator receive only a rendered
// image. Decode local bytes, never fetch a user-supplied URL.
export async function imageGeometry(url: string) {
  if (!/^data:image\/(?:png|jpeg|webp);base64,/i.test(url)) return;
  try {
    return geometryFor(await loadImage(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')));
  } catch {
    return undefined;
  }
}

function pageImages(canvas: Canvas, pageCount: number) {
  return { imageDataUrl: canvas.toDataURL('image/png'), thumbnailDataUrl: thumbnail(canvas), pageCount };
}

// Only regenerate single-page DWG previews containing undecoded CAD text.
export async function repairDwgPreview(saved: string, source: Buffer, frameKey?: string) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  async function inspect(pdf: Buffer) {
    const task = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true });
    try {
      const doc = await task.promise;
      if (doc.numPages !== 1) return;
      const page = await doc.getPage(1);
      const { items } = await page.getTextContent();
      const text = items.map(i => 'str' in i ? i.str : '').join('');
      return { text, escaped: /\\U\+[0-9A-F]{4}/i.test(text) };
    } finally {
      await task.destroy();
    }
  }
  if (!(await inspect(Buffer.from(saved,'base64')))?.escaped) return;
  const progress = new Progress();
  const pdf = await convertDwg(source, progress, frameKey);
  const result = await inspect(pdf);
  if (!result?.text.trim() || result.escaped) throw new Error('转换后的图面文字未通过检查');
  const { canvas, pageCount } = await renderPdf(pdf, 1, 2400, progress.signal);
  return { ...pageImages(canvas, pageCount), pdfBase64: pdf.toString('base64') };
}

export async function prepareDrawing(item: WorkItem, progress: Progress) {
  const { input, files, settings } = item;
  const { format, fileName, paired, page } = input;
  const [source, png] = await progress.run('input', '读取已提交的图纸', async () => {
    const data = item.readSheet ? [item.readSheet()] : await Promise.all(files.map((path) => readFile(path, { signal: progress.signal })));
    if (format === 'dwg' && !/^AC10\d{2}$/.test(data[0].toString('latin1', 0, 6))) {
      throw new CadError(400, '无效的 DWG 文件头。');
    }
    if (paired && data[0].length + data[1].length > 24 * 1048576) {
      throw new CadError(413, '配对文件合计不能超过 24 MB。');
    }
    return data;
  }, (data) => (paired ? 'DWG + PNG' : format.toUpperCase()) + ' · ' + formatBytes(data.reduce((n, f) => n + f.length, 0)));

  let pdf: Buffer | undefined;
  let dxfTextContext = input.dxfTextContext;
  let dxfTextCount: number | undefined;
  if (format === 'dwg' && !paired) {
    pdf = await convertDwg(source, progress, input.frameKey);
  }
  if (format === 'pdf') pdf = source;
  if (format === 'dxf') {
    const result = await progress.run('dxf', '读取 DXF 文字并出图', () =>
      convertDxfToPdf(new File([new Uint8Array(source)], fileName),
        () => createCanvas(1, 1) as unknown as HTMLCanvasElement),
      (r) => r.textEntityCount + ' 条文字 · PDF ' + formatBytes(r.pdfBlob.size));
    pdf = Buffer.from(await result.pdfBlob.arrayBuffer());
    dxfTextContext = result.dxfTextContext;
    dxfTextCount = result.textEntityCount;
  }
  const { rendered, geometry, renderCrops } = await progress.run('preview', '生成第 ' + page + ' 页预览', async () => {
    try {
      const { canvas, pageCount, texts, scale } = pdf
        ? await renderPdf(pdf, page, format === 'dwg' ? 2400 : 1800, progress.signal)
        : { canvas: await renderImage(png ?? source, format === 'image' ? fileName : 'page.png'), pageCount: 1, texts: [], scale: 1 };
      progress.signal.throwIfAborted();
      return {
        rendered: pageImages(canvas, pageCount), geometry: geometryFor(canvas, texts),
        renderCrops: pdf ? pdfCrops(pdf, page, canvas.width, canvas.height, scale) : undefined,
      };
    } catch {
      throw new CadError(422, '无法生成图纸预览，请检查文件和页码。');
    }
  }, (r) => '第 ' + page + ' / ' + r.rendered.pageCount + ' 页' +
      (r.geometry.texts.length ? ' · ' + r.geometry.texts.length + ' 处 PDF 文字' : ''));
  const data: PageData = {
    ...rendered, activePage: page, pdfBase64: pdf?.toString('base64'), dxfTextContext, dxfTextCount,
  };
  const dwg = format === 'dwg' && rendered.pageCount === 1 && (paired || source.length <= 15 * 1048576);
  const analysis: AnalysisInput = {
    imageBase64: data.imageDataUrl, mimeType: 'image/png', fileName, pageNumber: page,
    frameKey: input.frameKey,
    dwgBase64: dwg ? source.toString('base64') : undefined,
    dxfTextContext, llmConfig: settings.llm, geometry, renderCrops,
  };
  return { data, analysis };
}

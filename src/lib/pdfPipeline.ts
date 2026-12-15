import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import UTIF from 'utif';
import type { DrawingRecord } from '../types/drawing';
import { pageGeometry, pdfAnchors, type TextAnchor } from './pageGeometry';
import { alignDrawing } from './alignDrawing';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface LoadedPdfHandle {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageCount: number;
  pdfBytes: Uint8Array;
}

export async function loadPdfFromBytes(bytes: Uint8Array): Promise<LoadedPdfHandle> {
  // Clone bytes because pdf.js may transfer the underlying ArrayBuffer to the worker
  const copyForPdfJs = new Uint8Array(bytes.byteLength);
  copyForPdfJs.set(bytes);
  const copyForStore = new Uint8Array(bytes.byteLength);
  copyForStore.set(bytes);

  const loadingTask = pdfjsLib.getDocument({ data: copyForPdfJs });
  const pdfDoc = await loadingTask.promise;
  return {
    pdfDoc,
    pageCount: pdfDoc.numPages,
    pdfBytes: copyForStore,
  };
}

export async function loadPdfFromBlob(blob: Blob): Promise<LoadedPdfHandle> {
  const buf = await blob.arrayBuffer();
  return loadPdfFromBytes(new Uint8Array(buf));
}

export async function renderStoredPage(pdfBase64: string, number: number) {
  const { pdfDoc } = await loadPdfFromBytes(base64ToUint8Array(pdfBase64));
  try {
    const { imageDataUrl } = await renderPdfPageToDataUrl(pdfDoc, number);
    const thumbnailDataUrl = await createThumbnailFromDataUrl(imageDataUrl);
    return { imageDataUrl, thumbnailDataUrl, activePage: number };
  } finally {
    void pdfDoc.loadingTask.destroy();
  }
}

// Reuse the saved page image so opening a legacy result never changes the
// preview, calls a model, or writes to the shared library.
export async function alignStoredPage(record: DrawingRecord) {
  const image = new Image();
  image.src = record.imageDataUrl;
  await image.decode();
  const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  let texts: TextAnchor[] = [];
  if (record.pdfBase64) {
    const { pdfDoc } = await loadPdfFromBytes(base64ToUint8Array(record.pdfBase64));
    try {
      const page = await pdfDoc.getPage(record.activePage ?? 1);
      const raw = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(image.width / raw.width, image.height / raw.height) });
      if (Math.abs(viewport.height - image.height) > 2 || Math.abs(viewport.width - image.width) > 2) return record;
      texts = pdfAnchors(await page.getTextContent(), viewport.transform, image.width, image.height);
    } finally {
      await pdfDoc.loadingTask.destroy();
    }
  }
  const geometry = pageGeometry(ctx.getImageData(0, 0, canvas.width, canvas.height), texts);
  return { ...record, extraction: alignDrawing(record.extraction, geometry) };
}

export async function renderPdfPageToDataUrl(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  targetLongEdge = 1800
): Promise<{ imageDataUrl: string; width: number; height: number }> {
  const safePage = Math.max(1, Math.min(pdfDoc.numPages, pageNumber));
  const page = await pdfDoc.getPage(safePage);
  const baseViewport = page.getViewport({ scale: 1 });
  const longEdge = Math.max(baseViewport.width, baseViewport.height);
  const scale = Math.min(3.5, Math.max(1.5, targetLongEdge / Math.max(longEdge, 1)));
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({
    canvasContext: ctx,
    viewport,
    canvas,
  }).promise;

  return {
    imageDataUrl: canvas.toDataURL('image/png'),
    width: canvas.width,
    height: canvas.height,
  };
}

export async function createThumbnailFromDataUrl(
  dataUrl: string,
  maxWidth = 480
): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const ratio = Math.min(1, maxWidth / Math.max(img.width, 1));
      const w = Math.max(1, Math.round(img.width * ratio));
      const h = Math.max(1, Math.round(img.height * ratio));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', 0.84));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

export async function decodeImageFileToDataUrl(file: File): Promise<string> {
  const lower = file.name.toLowerCase();
  const isTiff =
    lower.endsWith('.tif') ||
    lower.endsWith('.tiff') ||
    file.type === 'image/tiff';

  if (isTiff) {
    const buffer = await file.arrayBuffer();
    const ifds = UTIF.decode(buffer);
    if (!ifds || ifds.length === 0) {
      throw new Error('无法解码 TIFF 图像文件，文件可能已损坏。');
    }
    UTIF.decodeImage(buffer, ifds[0]);
    const rgba = UTIF.toRGBA8(ifds[0]);
    const canvas = document.createElement('canvas');
    canvas.width = ifds[0].width;
    canvas.height = ifds[0].height;
    const ctx = canvas.getContext('2d')!;
    const imgData = ctx.createImageData(canvas.width, canvas.height);
    imgData.data.set(rgba);
    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/png');
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取图片文件失败。'));
    reader.readAsDataURL(file);
  });
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function triggerPdfDownload(pdfBytes: Uint8Array, fileName: string): void {
  const safeBytes = new Uint8Array(pdfBytes.byteLength);
  safeBytes.set(pdfBytes);
  const blob = new Blob([safeBytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName.toLowerCase().endsWith('.pdf') ? fileName : `${fileName}.pdf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

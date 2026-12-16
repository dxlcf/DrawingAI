import { useEffect, useState } from 'react';
import type { DrawingRecord } from '../types/drawing';
import type { SheetFrame } from './drawingSheet';

type Model = { header: string; body: Blob };
const models = new Map<File, Promise<Model>>();

async function readModel(file: File): Promise<Model> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch('/api/convert/dwg-view', { method: 'POST', body: form });
  const { svg } = await res.json();
  if (!res.ok || typeof svg !== 'string') throw new Error('无法生成快速预览');
  const end = svg.indexOf('>', svg.indexOf('<svg')) + 1;
  if (!end || !svg.slice(0, end).includes('viewBox=')) throw new Error('图幅不可用');
  return { header: svg.slice(0, end), body: new Blob([svg.slice(end)]) };
}

// The SVG already contains the entire model. Change only the viewport, sharing
// the immutable body across sheets. Never attach drawing markup to the DOM.
function modelFor(file: File) {
  let pending = models.get(file);
  if (!pending) {
    pending = readModel(file);
    pending.catch(() => { if (models.get(file) === pending) models.delete(file); });
    if (models.size >= 2) models.delete(models.keys().next().value!);
    models.set(file, pending);
  }
  return pending;
}

export function useQuickDwg(file?: File, frame?: SheetFrame) {
  const [result, setResult] = useState<{ file: File; frame?: SheetFrame; url?: string }>();
  useEffect(() => {
    setResult(undefined);
    if (!file) return;
    let closed = false;
    let url: string | undefined;
    modelFor(file).then(({ header, body }) => {
      if (closed) return;
      if (frame) {
        const { origin, w, h } = frame;
        header = header.replace(/viewBox="[^"]+"/, `viewBox="${origin.x} ${-origin.y - h} ${w} ${h}"`)
          .replace(/width="[^"]+" height="[^"]+"/, `width="1600" height="${1600 * h / w}"`);
      }
      url = URL.createObjectURL(new Blob([header, body], { type: 'image/svg+xml' }));
      const image = new Image();
      image.src = url;
      return image.decode().then(() => {
        if (!closed) setResult({ file, frame, url });
      });
    }).catch(() => { if (!closed) setResult({ file, frame }); });
    return () => { closed = true; if (url) URL.revokeObjectURL(url); };
  }, [file, frame]);
  return file && result?.file === file && result.frame === frame ? result : undefined;
}

type Page = Pick<DrawingRecord, 'pdfBase64' | 'imageDataUrl' | 'thumbnailDataUrl' | 'pageCount'>;
const previews: { file: File; key: string; page: Page; size: number }[] = [];
export function cachedPdf(record: DrawingRecord, key: string) {
  const hit = previews.find(p => p.file === record.sourceFiles?.[0] && p.key === key);
  return hit && { ...record, ...hit.page };
}

export function rememberPdf(record: DrawingRecord, key: string) {
  const file = record.sourceFiles?.[0];
  const { pdfBase64, imageDataUrl, thumbnailDataUrl, pageCount } = record;
  if (!file || !pdfBase64) return;
  const size = pdfBase64.length + imageDataUrl.length + thumbnailDataUrl.length;
  const old = previews.findIndex(p => p.file === file && p.key === key);
  if (old >= 0) previews.splice(old, 1);
  previews.unshift({ file, key, page: { pdfBase64, imageDataUrl, thumbnailDataUrl, pageCount }, size });
  while (previews.length > 8 || previews.reduce((sum, p) => sum + p.size, 0) > 48 * 1024 * 1024)
    previews.pop();
}

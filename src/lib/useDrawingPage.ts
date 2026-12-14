import { useEffect, useRef, useState } from 'react';
import type { DrawingRecord } from '../types/drawing';
import { base64ToUint8Array, renderStoredPage, triggerPdfDownload } from './pdfPipeline';

// Paging is temporary. Never overlay a saved extraction on a different page.
export function useDrawingPage(record?: DrawingRecord) {
  const [page, setPage] = useState<{ source: DrawingRecord; view: DrawingRecord }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const current = page && page.source === record ? page : undefined;
  const displayed = current?.view ?? record;
  useEffect(() => {
    setPage(undefined);
    setLoading(false);
    setError('');
    return () => { request.current++; };
  }, [record?.id, record?.imageDataUrl]);

  async function changePage(number: number) {
    if (!record?.pdfBase64 || loading) return;
    setError('');
    if (number === (record.activePage ?? 1)) {
      setPage(undefined);
      return;
    }
    const token = ++request.current;
    setLoading(true);
    try {
      const rendered = await renderStoredPage(record.pdfBase64, number);
      if (token === request.current) setPage({ source: record, view: { ...record, ...rendered } });
    } catch {
      if (token === request.current) setError('无法加载该页，请重试。');
    } finally {
      if (token === request.current) setLoading(false);
    }
  }

  return {
    displayed, error, loading, otherPage: !!current,
    canvas: {
      currentPage: displayed?.activePage ?? 1,
      pageCount: displayed?.pageCount ?? 1,
      onPageChange: changePage,
      hasPdfDownload: !!record?.pdfBase64,
      onDownloadPdf: () => {
        if (record?.pdfBase64) {
          triggerPdfDownload(base64ToUint8Array(record.pdfBase64), record.fileName.replace(/\.[^/.]+$/, '') + '.pdf');
        }
      },
    },
  };
}

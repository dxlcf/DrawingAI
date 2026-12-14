import { useEffect, useRef, useState } from 'react';
import { AlertCircle, FileScan, X } from 'lucide-react';
import { PreviewJob } from '../lib/previewJob';
import { hasResult } from '../lib/drawingLibrary';
import { useDrawingPage } from '../lib/useDrawingPage';
import type { DrawingRecord } from '../types/drawing';
import type { ParseTrace } from '../lib/progress';
import { DrawingCanvas } from './DrawingCanvas';
import { PreparingDrawing } from './ParseProgress';

interface Props {
  record: DrawingRecord;
  onClose: () => void;
  onOpen: (record: DrawingRecord, start: boolean) => Promise<boolean>;
  busy: boolean;
  submissionError: string;
}

export function DrawingPreview({ record, onClose, onOpen, busy, submissionError }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [ready, setReady] = useState(record.imageDataUrl ? record : undefined);
  const [trace, setTrace] = useState<ParseTrace>();
  const [error, setError] = useState('');
  const page = useDrawingPage(ready);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  useEffect(() => {
    if (record.imageDataUrl) return;
    const preview = new PreviewJob(record.fileName, setTrace);
    preview.prepare(record).then((draft) => {
      if (!preview.signal.aborted) setReady(draft);
    }).catch((err) => {
      if (!preview.signal.aborted) setError(preview.failure(err).error || '无法生成预览。');
    });
    return () => { preview.stop(); };
  }, [record]);

  const showResult = hasResult(record) && !page.otherPage;
  return (
    <dialog ref={dialog} aria-label="图纸预览" onCancel={onClose}
      className="m-auto w-[94vw] h-[90dvh] rounded-xl bg-white text-slate-900 shadow-2xl backdrop:bg-slate-950/55">
      <div className="flex h-full flex-col p-3">
        <header className="mb-3 flex items-center gap-3 pl-1">
          <h2 className="text-sm font-semibold">图纸预览</h2>
          <span className="hidden sm:block truncate text-xs text-slate-500">{record.fileName}</span>
          <button className="action-primary ml-auto" disabled={busy || page.loading || !page.displayed}
            onClick={async () => {
              if (page.displayed && await onOpen(page.displayed, !showResult)) onClose();
            }}>
            <FileScan className="size-4" />
            {showResult ? '查看解析结果' : page.displayed && page.displayed.pageCount > 1 ? '解析当前页' : '开始解析'}
          </button>
          <button onClick={onClose} className="icon-action" aria-label="关闭预览"><X className="size-5" /></button>
        </header>
        {(page.error || submissionError) && <p role="alert" className="text-xs text-red-700">{page.error || submissionError}</p>}
        <div className="min-h-0 flex-1">
          {page.displayed ? (
            <DrawingCanvas previewOnly {...page.canvas} parsing={page.loading}
              dxfTextCount={page.displayed.dxfTextCount}
              imageDataUrl={page.displayed.imageDataUrl} fileName={record.fileName}
              layoutRegions={[]} otherTables={[]} dimensions={[]} standaloneTexts={[]}
              activeHighlight={null} selectedId={null} onSelectBox={() => {}} onHoverBox={() => {}} />
          ) : error ? (
            <div role="alert" className="cad-viewport-grid flex h-full flex-col items-center justify-center gap-3 p-6 text-sm">
              <AlertCircle className="size-7 text-amber-600" />
              <strong>预览失败，原文件仍保存在图纸库中</strong>
              <span>{error}</span>
            </div>
          ) : trace && <PreparingDrawing trace={trace} />}
        </div>
      </div>
    </dialog>
  );
}

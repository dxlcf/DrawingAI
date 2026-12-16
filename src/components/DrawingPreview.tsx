import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Download, FileScan, RefreshCw, X } from 'lucide-react';
import { cachedPdf, rememberPdf, useQuickDwg } from '../lib/dwgPreview';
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
  onSplit?: () => void;
}

function exportViewerPdf(viewer: Window, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(fail, 45000);
    function close() {
      clearTimeout(timer);
      signal.removeEventListener('abort', fail);
      port1.close();
    }
    function fail() {
      close();
      reject(new Error('MLightCAD 导出失败'));
    }
    signal.addEventListener('abort', fail, { once: true });
    port1.onmessage = ({ data }) => {
      if (!(data instanceof Uint8Array) || !data.length) return fail();
      close();
      resolve(new Blob([data.slice()], { type: 'application/pdf' }));
    };
    viewer.postMessage('export-pdf', location.origin, [port2]);
  });
}

function downloadOriginal(file: File) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function DrawingPreview({ record, onClose, onOpen, busy, submissionError, onSplit }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [trace, setTrace] = useState<ParseTrace>();
  const [error, setError] = useState('');
  const source = record.sourceFormat === 'dwg' ? record.sourceFiles?.[0] : undefined;
  const paired = record.sourceFiles?.length === 2;
  const standalone = !!source && !paired && !record.dwgSheet;
  const searchKey = record.dwgSheet?.key ?? 'search';
  const [ready, setReady] = useState(() => record.imageDataUrl && (!standalone || record.pdfBase64)
    ? record : source && !paired ? cachedPdf(record, searchKey) : undefined);
  const [view, setView] = useState<'pdf' | 'dwg' | 'search'>('pdf');
  const original = view === 'dwg';
  const [vector, setVector] = useState(() => standalone ? cachedPdf(record, 'vector') : undefined);
  const [exportFailed, setExportFailed] = useState(false);
  const viewer = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'fallback'>(standalone && !vector ? 'loading' : 'idle');
  const [generation, setGeneration] = useState(0);
  const fallback = status === 'fallback' || exportFailed;
  const useVector = standalone && !fallback && view !== 'search';
  const page = useDrawingPage(useVector ? vector : ready);
  const sheet = useMemo(() => {
    if (!record.dwgSheet) return;
    const [x, y, w, h] = record.dwgSheet.key.split(',').map(Number);
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0)
      return { origin: { x, y }, w, h, sheet: '' };
  }, [record.dwgSheet]);
  const pending = !original && !page.displayed && !error && !paired;
  const quick = useQuickDwg((original && status === 'fallback') ||
    (pending && !record.imageDataUrl && (!record.dwgSheet || sheet)) ? source : undefined, original ? undefined : sheet);
  const interim = pending && (record.imageDataUrl || quick?.url);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  useEffect(() => {
    if (status !== 'loading') return;
    const timer = window.setTimeout(() => setStatus('fallback'), 45000);
    function receive(event: MessageEvent) {
      if (event.origin !== location.origin || event.source !== viewer.current?.contentWindow) return;
      if (event.data !== 'dwg-ready' && event.data !== 'dwg-failed') return;
      clearTimeout(timer);
      setStatus(event.data === 'dwg-ready' ? 'ready' : 'fallback');
    }
    window.addEventListener('message', receive);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
    };
  }, [status]);

  useEffect(() => {
    if (!standalone || status !== 'ready' || vector) return;
    const preview = new PreviewJob(record.fileName, () => {});
    exportViewerPdf(viewer.current!.contentWindow!, preview.signal)
      .then(pdf => preview.prepare(record, pdf))
      .then(draft => {
        if (!preview.signal.aborted) {
          rememberPdf(draft, 'vector');
          setVector(draft);
        }
      }).catch(() => {
        if (!preview.signal.aborted) setExportFailed(true);
      });
    return () => preview.stop();
  }, [record, standalone, status, generation, vector]);

  const needSearchable = standalone && (fallback || view === 'search');
  useEffect(() => {
    if (ready || (standalone && !needSearchable)) return;
    setError('');
    const preview = new PreviewJob(record.fileName, setTrace);
    preview.prepare(record).then((draft) => {
      if (!preview.signal.aborted) {
        if (source && !paired) rememberPdf(draft, searchKey);
        setReady(draft);
      }
    }).catch((err) => {
      if (preview.signal.aborted) return;
      if (record.imageDataUrl) setReady(record);
      setError(preview.failure(err).error || '无法生成预览。');
    });
    return () => { preview.stop(); };
  }, [record, standalone, needSearchable, ready, source, paired, searchKey]);

  const image = original ? quick?.url : page.displayed?.imageDataUrl || interim || undefined;
  const dwgError = quick && !quick.url ? '无法显示 DWG，请下载原件用 CAD 软件打开。' : '';
  const failure = original ? dwgError : useVector ? '' : error;
  const generating = useVector && !vector;

  const showResult = hasResult(record) && !page.otherPage;
  return (
    <dialog ref={dialog} aria-label="图纸预览" onCancel={onClose}
      className="m-auto w-[94vw] h-[90dvh] rounded-xl bg-white text-slate-900 shadow-2xl backdrop:bg-slate-950/55">
      <div className="flex h-full flex-col p-3">
        <header className="mb-3 flex items-center gap-3 pl-1">
          <h2 className="text-sm font-semibold">图纸预览</h2>
          <span className="hidden sm:block truncate text-xs text-slate-500">{record.fileName}</span>
          <button className="action-primary ml-auto" disabled={busy || page.loading || (!showResult && !page.displayed && !interim)}
            onClick={async () => {
              const target = showResult || interim ? record : page.displayed;
              if (target && await onOpen(target, !showResult)) onClose();
            }}>
            <FileScan className="size-4" />
            {showResult ? '查看解析结果' : page.displayed && page.displayed.pageCount > 1 ? '解析当前页' : '开始解析'}
          </button>
          <button onClick={onClose} className="icon-action" aria-label="关闭预览"><X className="size-5" /></button>
        </header>
        {source && (
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            <div role="group" aria-label="预览方式" className="inline-flex rounded-lg bg-slate-100 p-1">
              {(['pdf', 'dwg', 'search'] as const).map(tab => {
                if (tab === 'search' && (record.dwgSheet || paired || (fallback && view !== 'search'))) return null;
                const name = tab === 'dwg' ? '原始 DWG' : tab === 'search' ? '可搜索 PDF' : paired ? '配对 PNG' : record.dwgSheet ? '分图 PDF' : 'PDF 预览';
                return <button key={tab} aria-pressed={view === tab} onClick={() => {
                  if (tab === 'dwg' && (status === 'idle' || status === 'fallback')) setStatus('loading');
                  setView(tab);
                }}
                  className="cursor-pointer rounded-md px-3 py-1.5 font-medium text-slate-600 hover:text-blue-700 aria-pressed:bg-white aria-pressed:text-blue-700 aria-pressed:shadow-sm">
                  {name}
                </button>;
              })}
            </div>
            {standalone && onSplit && <button className="rounded-md bg-blue-50 px-3 py-2 font-medium text-blue-700 hover:bg-blue-100" disabled={busy} onClick={onSplit}>识别图框并拆图</button>}
            {standalone && (status === 'ready' || vector) && view !== 'search' && (
              <button className="inline-flex cursor-pointer items-center gap-1 text-slate-600 hover:text-blue-700 disabled:opacity-50"
                disabled={generating} onClick={() => {
                  if (status === 'idle') setStatus('loading');
                  setVector(undefined);
                  setExportFailed(false);
                  setGeneration(n => n + 1);
                  setView('pdf');
                }} title="从当前 DWG 重新导出模型空间主图，不修改图纸库">
                <RefreshCw className={generating ? 'size-3.5 animate-spin' : 'size-3.5'} />
                {generating ? '生成中…' : '重新生成 PDF'}
              </button>
            )}
            <button className="ml-auto inline-flex cursor-pointer items-center gap-1 text-slate-600 hover:text-blue-700"
              onClick={() => downloadOriginal(source)}>
              <Download className="size-3.5" />下载原件
            </button>
          </div>
        )}
        {interim && <p className="mb-2 text-xs text-slate-500">快速预览 · 正在准备高清 PDF，完成后自动切换</p>}
        {!interim && record.dwgSheet && <p className="mb-2 text-xs text-slate-500">{original ? '原始 DWG 包含全部图框' : '图框 ' + record.dwgSheet.index + ' · 可搜索 PDF，仅解析本图框'}</p>}
        {original && <p className="mb-2 text-xs text-slate-500">{status === 'fallback' ? 'MLightCAD 加载失败，已切换至简化二维视图' : 'MLightCAD · 只读视图'}</p>}
        {!interim && !original && standalone && <p className="mb-2 text-xs text-slate-500">
          {fallback ? 'MLightCAD 导出不可用，已切换至服务端 PDF' : useVector
            ? 'MLightCAD · 黑白矢量 PDF，文字为轮廓' : '服务端生成 · 可搜索文字，排版可能与 DWG 视图不同'}
        </p>}
        {image && failure && <p role="alert" className="mb-2 text-xs text-red-700">{failure}</p>}
        {(page.error || submissionError) && <p role="alert" className="text-xs text-red-700">{page.error || submissionError}</p>}
        <div className="relative min-h-0 flex-1">
          {source && (status === 'loading' || status === 'ready') && (
            <div className={`absolute inset-0 overflow-hidden rounded-lg bg-slate-900 ${original ? '' : 'invisible'}`}>
              <iframe ref={viewer} title="MLightCAD 原始 DWG" src="/cad.html" className="h-full w-full border-0"
                onLoad={event => event.currentTarget.contentWindow?.postMessage(source, location.origin)} />
              {status === 'loading' && <div role="status" className="absolute inset-0 grid place-items-center bg-slate-900 text-sm text-white">正在打开 DWG…</div>}
            </div>
          )}
          {original && status !== 'fallback' ? null : image ? (
            <DrawingCanvas previewOnly {...page.canvas} hasPdfDownload={!original && page.canvas.hasPdfDownload} parsing={page.loading}
              dxfTextCount={page.displayed?.dxfTextCount}
              imageDataUrl={image} fileName={record.fileName}
              layoutRegions={[]} otherTables={[]} dimensions={[]} standaloneTexts={[]}
              activeHighlight={null} selectedId={null} onSelectBox={() => {}} onHoverBox={() => {}} />
          ) : failure ? (
            <div role="alert" className="cad-viewport-grid flex h-full flex-col items-center justify-center gap-3 p-6 text-sm">
              <AlertCircle className="size-7 text-amber-600" />
              <strong>预览失败，原文件仍保存在图纸库中</strong>
              <span>{failure}</span>
            </div>
          ) : original ? (
            <div role="status" className="cad-viewport-grid grid h-full place-items-center text-sm text-slate-600">正在读取原始 DWG…</div>
          ) : generating ? (
            <div role="status" className="cad-viewport-grid grid h-full place-items-center text-sm text-slate-600">正在生成 MLightCAD 矢量 PDF…</div>
          ) : trace && <PreparingDrawing trace={trace} />}
        </div>
      </div>
    </dialog>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Database, Loader2, Pause, Play, RefreshCw, X } from 'lucide-react';
import { newDrawing } from '../lib/drawingLibrary';
import { useDrawingPage } from '../lib/useDrawingPage';
import { PreviewJob } from '../lib/previewJob';
import { searchApi } from '../lib/searchClient';
import type { DrawingRecord } from '../types/drawing';
import type { SearchReference, SearchStatus } from '../types/search';

export interface Reference {
  source: SearchReference;
  title: string;
  preview: string;
}

export function ReferenceDialog({
  project,
  file,
  close,
  select,
}: {
  project: string;
  file: File;
  close: () => void;
  select: (value: Reference) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [record, setRecord] = useState<DrawingRecord>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const page = useDrawingPage(record);
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    const job = new PreviewJob(file.name, () => {});
    (async () => {
      if (file.size > 50 * 1024 * 1024) throw new Error('参考文件不能超过 50 MB');
      const preview = await job.prepare(newDrawing([file]));
      if (!job.signal.aborted) setRecord(preview);
    })().catch((e) => {
      if (!job.signal.aborted) setError(e.message);
    });
    return () => {
      job.stop();
      request.current?.abort();
      modal.close();
    };
  }, [file]);
  async function confirm() {
    const current = page.displayed;
    if (!current || page.loading || busy) return;
    const ctl = (request.current = new AbortController());
    setBusy(true);
    setError('');
    try {
      const source = await searchApi<SearchReference>(
        project,
        '/reference',
        { image: current.imageDataUrl },
        ctl.signal
      );
      if (!ctl.signal.aborted)
        select({
          source,
          title: file.name + (current.pageCount > 1 ? ' · 第 ' + current.activePage + ' 页' : ''),
          preview: current.thumbnailDataUrl,
        });
    } catch (e) {
      if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : '处理参考图失败');
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      onCancel={close}
      aria-label="选择参考页"
      className="m-auto w-[min(680px,94vw)] rounded-xl bg-white p-5 text-sm shadow-xl backdrop:bg-slate-950/45"
    >
      <header className="mb-3 flex items-center gap-2">
        <strong>选择参考页</strong>
        <span className="min-w-0 flex-1 truncate text-xs text-slate-500">{file.name}</span>
        <button className="icon-action" aria-label="关闭参考图" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="grid h-[min(52dvh,440px)] place-items-center overflow-hidden rounded border border-slate-200 bg-slate-50">
        {page.displayed ? (
          <img alt="参考页预览" className="size-full min-h-0 object-contain" src={page.displayed.imageDataUrl} />
        ) : error ? (
          '预览失败'
        ) : (
          <span className="flex gap-2">
            <Loader2 size={18} className="animate-spin" />
            正在生成预览
          </span>
        )}
      </div>
      {(error || page.error) && (
        <p role="alert" className="mt-2 text-red-700">
          {error || page.error}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {record && record.pageCount > 1 && (
          <select
            className="library-input"
            aria-label="PDF 参考页"
            disabled={page.loading || busy}
            value={page.canvas.currentPage}
            onChange={(e) => void page.canvas.onPageChange(Number(e.target.value))}
          >
            {Array.from({ length: record.pageCount }, (_, i) => (
              <option key={i} value={i + 1}>
                第 {i + 1} 页
              </option>
            ))}
          </select>
        )}
        <span className="flex-1 text-xs text-slate-500">仅用所选页生成向量，不加入图纸库</span>
        <button className="action-primary" disabled={!record || busy || page.loading} onClick={confirm}>
          {busy ? '生成向量中…' : '使用这张参考图'}
        </button>
      </div>
    </dialog>
  );
}

export function IndexControl({ project, drawings }: { project: string; drawings: DrawingRecord[] }) {
  const [status, setStatus] = useState<SearchStatus>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const popover = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const ctl = new AbortController();
    async function poll() {
      let wait = 6000;
      try {
        const s = await searchApi<SearchStatus>(project, '/index', undefined, ctl.signal);
        if (ctl.signal.aborted) return;
        setStatus(s);
        setError('');
        if (s.online && s.enabled && s.pending && !s.paused) wait = 1400;
      } catch (e) {
        if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : '索引状态不可用');
      }
      if (!ctl.signal.aborted) timer = setTimeout(poll, wait);
    }
    void poll();
    function outside(e: PointerEvent) {
      if (popover.current && !popover.current.contains(e.target as Node)) popover.current.open = false;
    }
    document.addEventListener('pointerdown', outside);
    return () => {
      clearTimeout(timer);
      ctl.abort();
      document.removeEventListener('pointerdown', outside);
    };
  }, [project, drawings.length]);
  async function act(action: string) {
    if (busy) return;
    setBusy(true);
    try {
      setStatus(await searchApi<SearchStatus>(project, '/index', { action }));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新失败');
    } finally {
      setBusy(false);
    }
  }
  const s = status;
  const running = s?.enabled && s.online && !s.paused && s.pending > 0;
  const label = !s
    ? '索引状态'
    : !s.enabled
      ? '启用索引'
      : !s.online
        ? '向量离线'
        : s.paused
          ? '索引已暂停'
          : running
            ? '正在索引'
            : s.failures.length
              ? '索引异常'
              : '索引就绪';
  return (
    <details
      className="relative text-xs"
      ref={popover}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.currentTarget.open = false;
      }}
    >
      <summary className="flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-md px-1 text-slate-600 hover:bg-slate-100">
        {running ? (
          <Loader2 size={14} className="animate-spin text-blue-600" />
        ) : (
          <Database
            size={14}
            className={s?.online && s.enabled && !s.failures.length ? 'text-teal-600' : 'text-amber-600'}
          />
        )}
        <span>{label}</span>
        {s?.enabled && (
          <span className="hidden tabular-nums sm:inline">
            {s.ready}/{s.total}
          </span>
        )}
        <ChevronDown size={13} />
      </summary>
      <div className="absolute right-0 z-30 mt-2 w-[min(330px,88vw)] rounded-xl border border-slate-200 bg-white p-4 shadow-xl max-sm:fixed max-sm:right-3">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-semibold">项目向量索引</h3>
          <span className={s?.online ? 'text-teal-700' : 'text-amber-700'}>
            Qdrant · {s?.online ? '已连接' : '未连接'}
          </span>
        </div>
        {s && (
          <>
            <progress
              className="h-1.5 w-full overflow-hidden rounded accent-blue-600"
              value={s.ready}
              max={Math.max(s.total, 1)}
            />
            <div className="my-2 flex justify-between tabular-nums">
              <span>
                完成 {s.ready}/{s.total}
              </span>
              <span>待处理 {s.pending}</span>
              <span>失败 {s.failures.length}</span>
            </div>
            <p className="text-slate-500">
              文本片段 {s.text} 条　整页图像 {s.image} 张
            </p>
            {s.active && (
              <p className="mt-2 truncate text-blue-700">
                正在处理 {drawings.find((d) => d.id === s.active)?.fileName}
              </p>
            )}
            {!s.enabled && (
              <p className="mt-3 leading-5">
                启用后自动将本项目的文本片段和高清页图发送给“检索模型”中配置的嵌入模型，可能产生费用。
              </p>
            )}
            {s.message && <p className="mt-2 text-amber-700">{s.message}</p>}
            {s.failures.length > 0 && (
              <ul className="mt-2 max-h-32 overflow-auto text-red-700">
                {s.failures.map((x) => (
                  <li key={x.drawing}>
                    {drawings.find((d) => d.id === x.drawing)?.fileName} · {x.message}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              {!s.enabled ? (
                <button className="action-primary" disabled={busy} onClick={() => act('enable')}>
                  <Check size={14} />
                  启用索引
                </button>
              ) : (
                <>
                  <button
                    className="action-secondary"
                    disabled={busy}
                    onClick={() => act(s.paused ? 'resume' : 'pause')}
                  >
                    {s.paused ? <Play size={13} /> : <Pause size={13} />}
                    {s.paused ? '恢复' : '暂停'}
                  </button>
                  <button className="action-secondary" disabled={busy} onClick={() => act('rebuild')}>
                    <RefreshCw size={13} />
                    重建索引
                  </button>
                  {s.failures.length > 0 && (
                    <button className="action-primary" disabled={busy} onClick={() => act('retry')}>
                      重试失败项
                    </button>
                  )}
                </>
              )}
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="mt-2 text-red-700">
            {error}
          </p>
        )}
      </div>
    </details>
  );
}

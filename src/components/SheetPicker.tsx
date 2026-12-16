import { useEffect, useRef, useState } from 'react';
import { Loader2, ScanLine, X } from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import type { SheetChoice } from '../lib/drawingSheet';
import { newDrawing } from '../lib/drawingLibrary';
import { useQuickDwg } from '../lib/dwgPreview';
import { PreviewJob } from '../lib/previewJob';

export async function detectSheets(file: File): Promise<SheetChoice[]> {
  const data = new FormData();
  data.append('file', file);
  const res = await fetch('/api/convert/dwg-sheets', { method: 'POST', body: data });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || '无法识别图框');
  return result.sheets;
}

export interface SheetSource {
  parent: DrawingRecord;
  sheets: SheetChoice[];
}

export function splitDrawing(parent: DrawingRecord, sheet: SheetChoice, index: number) {
  const record = newDrawing(parent.sourceFiles!);
  const label = [sheet.number, sheet.name].filter(Boolean).join(' ').replace(/[\\/:*?"<>|]/g, '-').slice(0, 90);
  record.projectId = parent.projectId;
  record.dwgSheet = { parentId: parent.id, key: sheet.key, index };
  record.fileName = parent.fileName.replace(/\.dwg$/i, '') + ' · 图框 ' + index + (label ? ' · ' + label : '') + '.dwg';
  if (parent.relativePath) record.relativePath = parent.relativePath.slice(0, -parent.fileName.length) + record.fileName;
  return record;
}

interface Props extends SheetSource {
  existing: Set<string>;
  busy: boolean;
  onClose: () => void;
  onSave: (records: DrawingRecord[], parse: boolean) => void;
}

export function SheetPicker({ parent, sheets, existing, busy, onClose, onSave }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [chosen, setChosen] = useState(new Set<string>());
  const [focus, setFocus] = useState(0);
  const [fallback, setFallback] = useState<{ key: string; image?: string; error?: string }>();
  const available = sheets.filter(s => !existing.has(s.key));
  const selected = available.filter(s => chosen.has(s.key));
  const current = sheets[focus];
  const quick = useQuickDwg(parent.sourceFiles?.[0], current);
  const backup = fallback?.key === current.key ? fallback : undefined;
  const image = quick?.url || backup?.image;
  const error = backup?.error;

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    if (!quick || quick.url || backup) return;
    const job = new PreviewJob(parent.fileName, () => {});
    const timer = setTimeout(() => {
      job.prepare(splitDrawing(parent, current, focus + 1)).then(page => {
        if (!job.signal.aborted) setFallback({ key: current.key, image: page.imageDataUrl });
      }).catch(err => {
        if (!job.signal.aborted) setFallback({ key: current.key, error: err.message || '此图框暂时无法预览' });
      });
    }, 200);
    return () => { clearTimeout(timer); job.stop(); };
  }, [parent, current, focus, quick, backup]);

  function save(parse: boolean) {
    onSave(selected.map(s => splitDrawing(parent, s, sheets.indexOf(s) + 1)), parse);
  }

  return <dialog ref={dialog} aria-label="选择图框" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}
    className="m-auto h-[min(86dvh,780px)] w-[min(96vw,1120px)] rounded-xl bg-white text-sm text-slate-900 shadow-xl backdrop:bg-slate-950/50">
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-slate-200 px-4 py-3">
        <ScanLine className="size-5 shrink-0 text-blue-600" />
        <div className="min-w-0"><h2 className="font-semibold">选择图框 · 共 {sheets.length} 张</h2>
          <p className="truncate text-xs text-slate-500">{parent.fileName}</p></div>
        <button className="icon-action ml-auto" aria-label="关闭拆图" disabled={busy} onClick={onClose}><X className="size-5" /></button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row-reverse">
        <div className="cad-viewport-grid relative flex h-[30%] shrink-0 items-center justify-center p-3 md:h-auto md:flex-1">
          <span className="absolute top-2 left-2 rounded bg-slate-800/90 px-2 py-1 text-xs text-white">图框 {focus + 1} · {current.sheet}{quick?.url && ' · 快速预览'}</span>
          {image ? <img className="max-h-full max-w-full object-contain shadow" src={image} alt={'图框 ' + (focus + 1) + ' 预览'} /> :
            error ? <p role="alert" className="text-xs text-red-700">{error}</p> :
            <Loader2 aria-label="生成分图预览" className="size-5 animate-spin text-blue-600" />}
        </div>
        <div className="flex min-h-0 flex-1 flex-col border-slate-200 md:w-80 md:flex-none md:border-r">
          <div className="flex justify-between border-b border-slate-100 px-4 py-2 text-xs text-slate-500">
            <span>点击图名预览，勾选要拆出的图纸</span>
            <button className="text-blue-700" disabled={busy || !available.length} onClick={() =>
              setChosen(new Set(selected.length === available.length ? [] : available.map(s => s.key)))}>
              {selected.length && selected.length === available.length ? '清空' : '全选'}</button>
          </div>
          <div className="min-h-0 overflow-y-auto">
            {sheets.map((s, i) => <div key={s.key} className={'flex items-center border-l-3 pr-3 ' +
              (i === focus ? 'border-blue-600 bg-blue-50' : 'border-transparent hover:bg-slate-50')}>
              <label className="flex p-3"><input type="checkbox" className="size-4 accent-blue-600" aria-label={'选择图框 ' + (i+1)}
                checked={chosen.has(s.key) || existing.has(s.key)} disabled={busy || existing.has(s.key)}
                onChange={e => {
                  const next = new Set(chosen);
                  if (e.target.checked) next.add(s.key); else next.delete(s.key);
                  setChosen(next);
                  setFocus(i);
                }} /></label>
              <button type="button" className="min-w-0 flex-1 py-2.5 text-left" onClick={() => setFocus(i)} aria-pressed={focus === i}>
                <span className="block truncate font-medium">{i+1}. {s.name || '未识别图名'}</span>
                <span className="block truncate font-mono text-xs text-slate-500">{s.number || '待解析图号'}</span>
              </button>
              <span className="text-xs text-slate-500">{existing.has(s.key) ? '已拆分' : s.sheet}</span>
            </div>)}
          </div>
        </div>
      </div>
      <footer className="flex flex-wrap items-center gap-2 border-t border-slate-200 p-3">
        <p className="mr-auto text-xs text-slate-600">已选 {selected.length} 张 · 保留原始 DWG，每张独立入库</p>
        <button className="action-secondary" disabled={busy || !selected.length} onClick={() => save(false)}>仅保存</button>
        <button className="action-primary" disabled={busy || !selected.length} onClick={() => save(true)}>{busy ? '处理中…' : '拆分并解析'}</button>
      </footer>
    </div>
  </dialog>;
}

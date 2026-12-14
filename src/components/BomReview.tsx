import { useEffect, useRef, useState } from 'react';
import { Check, Eye, Link2, RotateCcw, Sparkles, X } from 'lucide-react';
import { relationLabels, type BomDecision, type BomGraph, type BomLink } from '../types/bom';
import { sheetName } from '../lib/bom';
import { storageError } from '../lib/drawingLibrary';

interface Props {
  graph: BomGraph;
  link: BomLink;
  onOpen: (id: string) => void;
  onClose: () => void;
  onSave: (choice: BomDecision, revision: number) => Promise<void>;
}

export function BomReview({ graph, link, onOpen, onSave, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState(link.child || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const initialRevision = useRef(graph.revision);
  const stale = initialRevision.current !== graph.revision;
  const sheets = new Map(graph.sheets.map(s => [s.id, s]));
  const parent = sheets.get(link.parent)!;
  const item = parent.items[link.index];
  const candidates = [...link.candidates].sort((a,b) => Number(!!b.ai) - Number(!!a.ai));
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  async function save(mode: BomDecision['mode']) {
    if (stale || saving) return;
    setSaving(true);
    try {
      await onSave({ mode, key:link.key, child: mode === 'link' ? target : undefined }, initialRevision.current);
      onClose();
    } catch (err) { setError(storageError(err)); }
    finally { setSaving(false); }
  }
  return (
    <dialog ref={dialog} onCancel={onClose} aria-label="校对 BOM 关系"
      className="my-auto mr-0 ml-auto h-dvh max-h-dvh w-[min(100vw,480px)] max-w-full bg-white text-slate-900 shadow-2xl backdrop:bg-slate-950/35">
      <div className="flex h-full flex-col text-xs">
        <header className="flex items-center gap-2 border-b border-slate-200 px-5 py-4">
          <Link2 className="size-5 text-blue-700" />
          <h2 className="flex-1 text-base font-semibold">校对 BOM 关系</h2>
          <button className="icon-action" aria-label="关闭校对" onClick={onClose}><X className="size-4" /></button>
        </header>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          <section className="rounded-lg border border-slate-200 bg-slate-50 p-4 leading-5">
            <button className="flex w-full items-center gap-1 text-left text-blue-700 hover:underline" onClick={() => onOpen(parent.id)}>
              <Eye className="size-4 shrink-0" />{sheetName(parent)}
            </button>
            <div className="mt-2 font-medium text-slate-900">
              <span className="mr-2 font-mono text-slate-500">#{item.seq}</span>
              <span className="text-base font-semibold">{item.name || '未命名物料'}</span>
              <span className="ml-2 font-mono">× {item.quantity}</span>
            </div>
            <p className="mt-1 break-words text-slate-600">{[item.part_number || '无代号', item.version && '版 ' + item.version,
              item.material, item.unit_weight, item.notes].filter(Boolean).join(' · ')}</p>
            <div className="mt-3 border-t border-slate-200 pt-2 text-slate-600">
              <strong className="mr-2 text-slate-800">{relationLabels[link.status]}</strong>{link.reason}
            </div>
          </section>
          {!!candidates.length && <section>
            <h3 className="mb-2 font-semibold">候选子图 · {candidates.length}</h3>
            <div className="space-y-2">
              {candidates.map(c => {
                const sheet = sheets.get(c.id)!;
                return (
                  <div key={c.id} className={'rounded-md border p-3 ' + (target === c.id ? 'border-blue-500 bg-blue-50/60' : 'border-slate-200')}>
                    <div className="flex items-start gap-2">
                      <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                        <input type="radio" name="candidate" className="mt-1 accent-blue-700" checked={target === sheet.id}
                          onChange={() => setTarget(sheet.id)} />
                        <span className="min-w-0">
                          <span className="block text-sm font-medium break-words">{sheetName(sheet)}</span>
                          <span className="mt-1 block break-all text-slate-500">{[sheet.file,sheet.material].filter(Boolean).join(' · ')}</span>
                        </span>
                      </label>
                      <button className="icon-action shrink-0" aria-label={'预览 ' + sheet.file} onClick={() => onOpen(sheet.id)}><Eye className="size-4" /></button>
                    </div>
                    <p className="mt-2 pl-5 leading-5 text-slate-600">{c.reason} · 规则评分 {c.score}</p>
                    {c.ai && <p className="mt-1 pl-5 leading-5 text-teal-800">
                      <Sparkles className="mr-1 inline size-3.5" />AI 推荐 · 置信度 {Math.round(c.ai.confidence * 100)}%　{c.ai.reason}
                    </p>}
                  </div>
                );
              })}
            </div>
          </section>}
          <section>
            <label className="block font-semibold">指定项目内的子图
              <select className="library-input mt-2 block w-full font-normal" value={target} onChange={e => setTarget(e.target.value)}>
                <option value="">选择已解析图纸…</option>
                {graph.sheets.filter(d => d.id !== parent.id).map(d =>
                  <option key={d.id} value={d.id}>{sheetName(d)} · {d.file}</option>)}
              </select>
            </label>
            {target && <button className="mt-2 text-blue-700 hover:underline" onClick={() => onOpen(target)}>预览所选图纸</button>}
            <p className="mt-2 leading-5 text-slate-500">确认后将锁定关系。若该物料无需子图，可选择“仅保留物料”，数量仍计入汇总。</p>
          </section>
        </div>
        <footer className="border-t border-slate-200 p-4">
          {(error || stale) && <p role="alert" className="mb-2 text-red-700">{stale ? '项目已更新，请关闭后重新核对。' : error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            {link.locked && <button className="action-secondary mr-auto" disabled={stale || saving} onClick={() => void save('reset')}>
              <RotateCcw className="size-3.5" />恢复自动
            </button>}
            <button className="action-secondary" disabled={stale || saving} onClick={() => void save('leaf')}>仅保留物料</button>
            <button className="action-primary" disabled={stale || saving || !target} onClick={() => void save('link')}>
              <Check className="size-4" />确认关联
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}

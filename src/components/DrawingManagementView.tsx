import { DrawingSheetImage, DrawingViewSwitch } from './DrawingDisplay';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight, CheckCircle2, Download, Eye, FileScan, Files, FolderOpen, FolderTree, HardDrive,
  ListChecks, Loader2, Search, Trash2, Upload, X,
} from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';
import type { ChatSettings } from './AiChatPanel';
import type { Projects } from '../lib/useProjects';
import {
  acceptedExtensions, groupUploads, hasResult, matchesDrawing, newDrawing, resultStatus, statusGroupByStatus, statusGroups, storageError, supportedFile,
} from '../lib/drawingLibrary';
import type { ParsingSession } from '../lib/useParsing';
import { downloadFile } from '../lib/exportUtils';
import { base64ToUint8Array } from '../lib/pdfPipeline';
import { formatBytes } from '../lib/progress';
import { BomExplorerView } from './BomExplorerView';
import { preferredSheets } from '../lib/drawingSheet';
import { SheetPicker, detectSheets, splitDrawing, type SheetSource } from './SheetPicker';
import { DrawingPreview } from './DrawingPreview';
import { StatusBadge } from './DrawingStatus';

interface Props extends ChatSettings {
  store: Projects;
  onMove: (to: string, records: DrawingRecord[]) => Promise<boolean>;
  uploading: boolean;
  setUploading: (value: boolean) => void;
  drawings: DrawingRecord[];
  results: DrawingRecord[];
  session: ParsingSession;
  onQueue: (records?: DrawingRecord[]) => Promise<boolean>;
  onSave: (record: DrawingRecord) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onOpen: (record: DrawingRecord, start: boolean) => Promise<boolean>;
}

function downloadSource(record: DrawingRecord) {
  const source = record.sourceFiles?.[0];
  if (source) return downloadFile(source, source.name);
  // Older records may only have a converted PDF or an image of the current page.
  const dwg = record.dwgBase64;
  const pdf = record.pdfBase64;
  const data = record.imageDataUrl;
  const ext = dwg ? 'dwg' : pdf ? 'pdf' : data.slice(11, data.indexOf(';')) || 'png';
  const bytes = base64ToUint8Array(dwg || pdf || data.split(',')[1]);
  downloadFile(new Blob([new Uint8Array(bytes)]), record.fileName.replace(/\.[^/.]+$/, '') + '.' + ext);
}

function formatName(record: DrawingRecord) {
  if (record.sourceFiles?.length === 2) return 'DWG + PNG';
  return record.sourceFormat === 'image' ? record.fileName.split('.').pop()?.toUpperCase() : record.sourceFormat.toUpperCase();
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function DrawingManagementView({ drawings, results, session, onQueue, onSave, onDelete, onOpen,
  store, settings, onOpenSettings, onMove, uploading, setUploading }: Props) {
  const folderInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<'files' | 'bom'>('files');
  const [grid, setGrid] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [split, setSplit] = useState<SheetSource>();
  const [preview, setPreview] = useState<DrawingRecord>();
  const [dragging, setDragging] = useState(false);
  const [moving, setMoving] = useState(false);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const [deleteProgress, setDeleteProgress] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const [autoParse, setAutoParse] = useState(false);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [uploadProgress, setUploadProgress] = useState('');

  useEffect(() => {
    if (!uploading && !deleteProgress) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [uploading, !!deleteProgress]);

  async function inspectSheets(parent: DrawingRecord) {
    setPreview(undefined);
    setUploading(true);
    setUploadProgress('识别图框');
    setError('');
    try {
      const sheets = await detectSheets(parent.sourceFiles![0]);
      if (sheets.length < 2) setNotice('未识别到多个标准图框，可直接解析主图。');
      else setSplit({ parent, sheets });
    } catch (err) {
      setError(storageError(err));
    } finally {
      setUploading(false);
    }
  }

  async function saveSheets(records: DrawingRecord[], failures: string[]) {
    const saved: DrawingRecord[] = [];
    for (const record of records) {
      try {
        await onSave(record);
        saved.push(record);
      } catch (err) {
        failures.push(record.fileName + ' · ' + storageError(err));
      }
    }
    return saved;
  }

  async function submitUploads(records: DrawingRecord[], failures: string[]) {
    if (!records.length) return false;
    try {
      if (await session.addUploads(records)) return true;
      failures.push('请在图纸列表中重新提交解析。');
    } catch (err) {
      failures.push(storageError(err));
    }
    return false;
  }

  async function addMissingSheets(records: DrawingRecord[]) {
    setUploading(true);
    setUploadProgress('拆图');
    const failures: string[] = [];
    try {
      const saved = await saveSheets(records, failures);
      const submitted = await submitUploads(saved, failures);
      setError(failures.join(' / '));
      setNotice('已保留原图，新增 ' + saved.length + ' 张分图' + (submitted ? '，已提交解析' : ''));
      setSplit(undefined);
    } finally {
      setUploading(false);
    }
  }

  async function upload(files: File[]) {
    if (!files.length || uploading || session.saving) return;
    setTab('files');
    setUploading(true);
    setNotice('');
    setError('');
    setStatus('');
    setQuery('');
    setSelection(new Set());
    const supported = files.filter(supportedFile);
    const skipped = files.length - supported.length;
    const groups = groupUploads(supported);
    const failures: string[] = [];
    const saved: DrawingRecord[] = [];
    let originals = 0;
    let omitted = 0;
    for (const [index, group] of groups.entries()) {
      setUploadProgress((index + 1) + ' / ' + groups.length);
      try {
        const drawing = { ...newDrawing(group), projectId: store.id };
        await onSave(drawing);
        if (drawing.sourceFormat === 'dwg' && group.length === 1) {
          try {
            const sheets = await detectSheets(group[0]);
            if (sheets.length > 1) {
              originals++;
              const preferred = preferredSheets(sheets);
              omitted += sheets.length - preferred.length;
              const records = preferred.map(s => splitDrawing(drawing, s, sheets.indexOf(s) + 1));
              saved.push(...await saveSheets(records, failures));
              continue;
            }
          } catch (err) {
            failures.push(drawing.fileName + ' 已保存，图框识别失败，请手动解析。' + storageError(err));
            continue;
          }
        }
        saved.push(drawing);
      } catch (err) {
        failures.push((group[0].webkitRelativePath || group[0].name) + ' · ' + storageError(err));
      }
    }
    const count = saved.length;
    const summary = [];
    const targets = saved.filter(d => autoParse || d.dwgSheet);
    const submitted = await submitUploads(targets, failures);
    if (originals) summary.push('已保留 ' + originals + ' 份多图框原件');
    if (omitted) summary.push('已跳过 ' + omitted + ' 张同图大图幅');
    if (count) summary.push('已保存 ' + count + ' 张图纸');
    if (submitted) summary.push(targets.length + ' 张已提交解析，可关闭页面');
    if (skipped) summary.push('已跳过 ' + skipped + ' 个不支持的文件');
    setNotice(count || originals ? summary.join('，') : '');
    if (!groups.length) failures.unshift('未找到支持的图纸');
    setError([...failures, ...(count || originals ? [] : summary)].join(' / '));
    setUploading(false);
  }

  function pickFiles(event: React.ChangeEvent<HTMLInputElement>) {
    void upload(Array.from(event.target.files ?? []));
    event.target.value = '';
  }

  function toggleSelection(records: DrawingRecord[], checked: boolean) {
    setSelection((prev) => {
      const next = new Set(prev);
      for (const d of records) {
        if (checked) next.add(d.id);
        else next.delete(d.id);
      }
      return next;
    });
  }

  async function remove(record: DrawingRecord) {
    if (session.locked(record.id) || !window.confirm('确定删除「' + record.fileName + '」及其解析结果？此操作无法撤销。')) return;
    setError('');
    setNotice('');
    try {
      await onDelete(record.id);
      toggleSelection([record], false);
    } catch (err) {
      setError(storageError(err));
    }
  }

  function displayStatus(d: DrawingRecord) {
    const current = session.status(d);
    return current === 'stopped' && hasResult(d) ? resultStatus(d) : current;
  }

  const matched = drawings.filter((d) => matchesDrawing(d, query));
  const counts = { pending: 0, running: 0, needs_review: 0, completed: 0, error: 0 };
  const filtered = matched.filter((d) => {
    const group = statusGroupByStatus[displayStatus(d)];
    counts[group]++;
    return !status || status === group;
  });
  const selectable = filtered.filter((d) => !session.locked(d.id));
  const selected = selectable.filter((d) => selection.has(d.id));
  async function removeSelected() {
    const total = selected.length;
    if (!total || deleteProgress || !window.confirm(
      '确定从「' + store.current?.name + '」删除选中的 ' + total + ' 份图纸？原件、解析结果和人工校对记录将一并删除，无法撤销。',
    )) return;
    setError('');
    setNotice('');
    deleteDialog.current?.showModal();
    const failures: string[] = [];
    const removed: DrawingRecord[] = [];
    try {
      for (const [index, record] of selected.entries()) {
        setDeleteProgress((index + 1) + ' / ' + total);
        try {
          await onDelete(record.id);
          removed.push(record);
        } catch (err) {
          failures.push((record.relativePath || record.fileName) + ' · ' + storageError(err));
        }
      }
      toggleSelection(removed, false);
      setNotice('已删除 ' + removed.length + ' 份图纸');
      if (failures.length) setError(failures.length + ' 份删除失败：' + failures.join(' / '));
    } finally {
      deleteDialog.current?.close();
      setDeleteProgress('');
    }
  }
  const allChecked = !!selectable.length && selected.length === selectable.length;
  const assemblyIds = selected.filter(d => hasResult(d) && d.extraction.bom_items.length).map(d => d.id);
  async function move(to: string) {
    const target = store.projects.find(p => p.id === to);
    if (!target || !selected.length || moving) return;
    setError('');
    setNotice('');
    setMoving(true);
    try {
      if (await onMove(to, selected)) {
        setNotice('已移动 ' + selected.length + ' 份图纸到「' + target.name + '」，已更新两边的 BOM。');
        setSelection(new Set());
      }
    } catch (err) { setError(storageError(err)); }
    finally { setMoving(false); }
  }

  const selectAll = (
    <input type="checkbox" className="size-4 align-middle accent-blue-600" aria-label="全选当前筛选结果"
      checked={allChecked} disabled={!selectable.length}
      ref={(input) => { if (input) input.indeterminate = selected.length > 0 && !allChecked; }}
      onChange={(e) => toggleSelection(selectable, e.target.checked)} />
  );
  const items = tab === 'files' && filtered.map((d) => {
    const tb = d.extraction.title_block;
    const busy = session.locked(d.id);
    const checked = selection.has(d.id) && !busy;
    const path = d.relativePath || d.fileName;
    const result = hasResult(d);
    const pair = d.sourceFiles?.[1];
    const size = d.sourceFiles?.reduce((sum, f) => sum + f.size, 0);
    const storage = d.dwgSheet ? '共享原件' : size ? formatBytes(size) : '';
    const checkbox = (
      <input type="checkbox" className="size-4 align-middle accent-blue-600" aria-label={'选择 ' + path}
        disabled={busy} checked={checked} onChange={(e) => toggleSelection([d], e.target.checked)} />
    );
    const actions = (
      <div className="flex flex-wrap items-center justify-end gap-0.5">
        <button className="mr-1 inline-flex items-center gap-1 rounded px-1.5 py-1.5 font-medium whitespace-nowrap text-blue-700 hover:bg-blue-100 disabled:opacity-45"
          disabled={session.saving || uploading} onClick={async () => {
            if (await onOpen(d, !result && !busy)) toggleSelection([d], false);
          }}>
          {busy ? '查看进度' : result ? '查看结果' : d.lastAttempt ? '重试解析' : '开始解析'}
          <ArrowRight className="size-3.5" />
        </button>
        <button className="icon-action hidden sm:inline-flex" onClick={() => { session.dismiss(); setPreview(d); }} title="预览图纸" aria-label="预览图纸"><Eye className="size-4" /></button>
        <button className="icon-action" onClick={() => downloadSource(d)} title={d.sourceFiles ? '下载原文件' : '下载图纸'} aria-label="下载图纸"><Download className="size-4" /></button>
        {pair && <button className="icon-action" title="下载配对页图" onClick={() => downloadFile(pair, pair.name)}>PNG</button>}
        <button className="icon-action hover:!bg-red-50 hover:!text-red-600" disabled={busy || uploading}
          title="删除图纸" aria-label="删除图纸" onClick={() => void remove(d)}><Trash2 className="size-4" /></button>
      </div>
    );
    if (grid) return (
      <article key={d.id} className={`overflow-hidden rounded-xl border bg-white text-xs shadow-xs transition ${checked ? 'border-blue-500 ring-1 ring-blue-500' : 'border-slate-200 hover:border-blue-300'}`}>
        <div className="relative">
          <button className="drawing-sheet group flex h-52 w-full items-center justify-center overflow-hidden border-b border-slate-200 p-2"
            onClick={() => { session.dismiss(); setPreview(d); }} aria-label={'预览 ' + path}>
            <DrawingSheetImage record={d} title={tb.part_name || d.fileName} />
          </button>
          <label className="absolute top-2 left-2 cursor-pointer rounded bg-white p-1.5 shadow-xs">{checkbox}</label>
        </div>
        <div className="space-y-1.5 p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="truncate text-sm font-semibold" title={tb.part_name || d.fileName}>{tb.part_name || d.fileName}</h3>
            <StatusBadge record={d} status={displayStatus(d)} />
          </div>
          <p className="truncate text-slate-500" title={path}>{path}</p>
          <div className="flex gap-2 font-mono text-slate-500">
            <span className="shrink-0">{formatName(d)}</span>
            <span className="truncate" title={tb.part_number}>{tb.part_number}</span>
            <span className="ml-auto shrink-0">{storage}</span>
          </div>
        </div>
        <div className="border-t border-slate-100 px-2 py-1.5">{actions}</div>
      </article>
    );
    return (
      <tr key={d.id} aria-selected={checked} className="group transition-colors hover:bg-blue-50/40 aria-selected:bg-blue-50 [&>td]:px-3 [&>td]:py-3.5">
        <td>
          {checkbox}
        </td>
        <td>
          <button className="flex w-full items-center gap-3 text-left" onClick={() => { session.dismiss(); setPreview(d); }} title={'预览 ' + path}>
            <span className="hidden h-12 w-17 shrink-0 items-center justify-center overflow-hidden rounded border border-slate-200 bg-slate-50 text-slate-400 sm:flex">
              {d.thumbnailDataUrl
                ? <img className="h-full w-full object-contain" alt="" src={d.thumbnailDataUrl} />
                : <FileScan className="size-6" strokeWidth={1.4} />}
            </span>
            <span className="min-w-0 space-y-1">
              <span className="flex items-center gap-2">
                <span className="truncate text-sm font-medium text-slate-900 group-hover:text-blue-700">{tb.part_name || d.fileName}</span>
                {d.isDemo && <span className="hidden shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 sm:block">示例</span>}
              </span>
              <span className="block truncate text-[11px] text-slate-500">
                {d.relativePath || (tb.part_name ? d.fileName : formatName(d))}{storage ? ' · ' + storage : ''}
              </span>
              <span className="block sm:hidden"><StatusBadge record={d} status={displayStatus(d)} /></span>
            </span>
          </button>
        </td>
        <td className="hidden truncate font-mono text-slate-600 xl:table-cell" title={tb.part_number}>{tb.part_number || '—'}</td>
        <td className="hidden font-mono text-slate-600 lg:table-cell">{formatName(d)}</td>
        <td className="hidden sm:table-cell"><StatusBadge record={d} status={displayStatus(d)} /></td>
        <td className="hidden text-slate-500 tabular-nums 2xl:table-cell">{dateFormat.format(new Date(d.updatedAt))}</td>
        <td className="sm:!pr-5">
          {actions}
        </td>
      </tr>
    );
  });

  return (
    <div className="relative flex h-full min-h-0 flex-col"
      onDragOver={(event) => {
        event.preventDefault();
        if (!uploading && !session.saving && event.dataTransfer.types.includes('Files')) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void upload(Array.from(event.dataTransfer.files));
      }}>
      <dialog ref={deleteDialog} onCancel={event => event.preventDefault()}
        className="m-auto rounded-lg bg-white p-5 text-sm shadow-xl backdrop:bg-slate-900/30">
        <div role="status" className="flex items-center gap-2">
          <Loader2 className="size-4 animate-spin" />正在删除图纸 {deleteProgress}
        </div>
      </dialog>
      <input type="file" ref={fileInput} multiple className="hidden" aria-label="选择图纸文件"
        accept={acceptedExtensions} onChange={pickFiles} />
      <input type="file" ref={folderInput} multiple className="hidden" aria-label="选择图纸文件夹"
        {...{ webkitdirectory: '' }} onChange={pickFiles} />
      {dragging && (
        <div className="pointer-events-none absolute inset-3 z-40 grid place-content-center rounded-xl border-2 border-dashed border-blue-500 bg-blue-50/95 text-center text-sm font-semibold text-blue-800">
          <Upload className="mx-auto mb-3 size-8" />松开即可上传，文件将保存到服务器
        </div>
      )}
      <header className="shrink-0 border-b border-slate-200 bg-white px-4 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3 pt-5 pb-3">
          <div className="flex items-center gap-4">
            <h1 className="text-xl font-semibold tracking-tight">图纸管理</h1>
            <span className="hidden items-center gap-1.5 text-xs text-slate-500 sm:inline-flex">
              <HardDrive className="size-3.5" /><span className="max-w-48 truncate">{store.current?.name}</span>
            </span>
          </div>
          {tab === 'files' && <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">多图框 DWG 自动拆分并解析</span>
            <label className="mr-2 inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700"
              title="勾选后，其他文件也会自动提交解析">
              <input type="checkbox" className="size-4 accent-blue-600" checked={autoParse}
                disabled={uploading || session.saving} onChange={(e) => setAutoParse(e.target.checked)} />
              其他文件上传后自动解析
            </label>
            <button className="action-secondary" disabled={uploading || session.saving} onClick={() => folderInput.current?.click()}>
              <FolderOpen className="size-4" />上传文件夹
            </button>
            <button className="action-primary" disabled={uploading || session.saving} onClick={() => fileInput.current?.click()}>
              {uploading ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}
              {uploading ? (session.submitting ? '提交中…' : '保存中 ' + uploadProgress) : '上传图纸'}
            </button>
          </div>}
        </div>
        <div className="flex gap-6 text-sm">
          <button className="library-tab" aria-pressed={tab === 'files'} onClick={() => setTab('files')}>
            <Files className="size-4" />全部图纸 <span className="text-xs tabular-nums">{drawings.length}</span>
          </button>
          <button className="library-tab" aria-pressed={tab === 'bom'} onClick={() => setTab('bom')}>
            <FolderTree className="size-4" />BOM 物料清单
          </button>
        </div>
      </header>

      {tab === 'bom' ? (
        <div className="min-h-0 flex-1">
          <BomExplorerView drawings={results} onOpenDrawing={setPreview} store={store} settings={settings}
            onOpenSettings={onOpenSettings} selected={assemblyIds} />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3 sm:p-6">
          <div className="flex flex-wrap items-center gap-3">
            <label className="relative min-w-40 max-w-sm flex-1">
              <Search className="absolute top-2.5 left-3 size-4 text-slate-400" />
              <input type="search" className="library-input w-full pl-9" value={query}
                onChange={(e) => { setQuery(e.target.value); setSelection(new Set()); }} placeholder="搜索文件名、路径、图号或图名" aria-label="搜索图纸" />
            </label>
            <select aria-label="解析状态" value={status} onChange={(e) => { setStatus(e.target.value); setSelection(new Set()); }} className="library-input w-full sm:w-44">
              <option value="">全部状态（{matched.length}）</option>
              {Object.entries(counts).map(([key, count]) => (
                <option key={key} value={key}>{statusGroups[key as keyof typeof statusGroups]}（{count}）</option>
              ))}
            </select>
            <div className="ml-auto flex items-center gap-3">
              {session.batch.length > 0 && (
                <button className="action-secondary" onClick={() => onQueue()}>
                  <ListChecks className="size-4" />
                  {session.active.size || session.waiting.size ? '查看队列 · ' + (session.waiting.size + session.active.size) : '查看本次任务'}
                </button>
              )}
              <DrawingViewSwitch label="图纸视图" grid={grid} setGrid={setGrid} />
            </div>
          </div>

          {selected.length > 0 && (
            <div role="group" aria-label="批量操作" className="grid grid-cols-2 items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 sm:flex sm:flex-wrap">
              <div className="col-span-2 mr-auto flex items-center gap-3 text-xs">
                <span className="font-medium text-blue-800">已选 {selected.length} 份</span>
                <button className="flex items-center gap-1 py-1 text-slate-600 hover:text-blue-700" onClick={() => setSelection(new Set())}>
                  <X className="size-3.5" />清空选择
                </button>
              </div>
              <button className="action-secondary !border-red-200 !text-red-700 hover:!bg-red-50"
                disabled={moving || uploading || session.saving || !!deleteProgress} onClick={() => void removeSelected()}>
                <Trash2 className="size-4" />批量删除
              </button>
              {store.projects.length > 1 && (
                <select className="library-input min-w-0 sm:max-w-44" value="" aria-label="移动到项目"
                  disabled={moving || uploading || session.saving} onChange={e => void move(e.target.value)}>
                  <option value="" disabled>{moving ? '正在移动…' : '移动到项目…'}</option>
                  {store.projects.filter(p => p.id !== store.id).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              )}
              {!store.legacy && assemblyIds.length > 0 && <button className="action-secondary" onClick={() => setTab('bom')}>
                <FolderTree className="size-4" />构建 BOM ({assemblyIds.length})
              </button>}
              <button className="action-primary"
                disabled={session.saving || uploading}
                onClick={async () => {
                  if (await onQueue(selected)) setSelection(new Set());
                }}>
                <FileScan className="size-4" />批量解析
              </button>
            </div>
          )}

          {session.error && (
            <div role="alert" className="flex justify-between gap-2 rounded border border-red-200 bg-red-50 p-2 text-xs text-red-800">
              {session.error}<button onClick={session.dismiss}>关闭</button>
            </div>
          )}
          {(notice || error) && (
            <div className="flex items-start justify-between gap-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs">
              <div className="min-w-0 space-y-1">
                {notice && <div role="status" className="flex items-center gap-2 text-emerald-700"><CheckCircle2 className="size-4" />{notice}</div>}
                {error && <div role="alert" className="max-h-24 overflow-y-auto break-all text-red-700">{error}</div>}
              </div>
              <button aria-label="关闭提示" onClick={() => { setNotice(''); setError(''); }}><X className="size-4 text-slate-500" /></button>
            </div>
          )}

          <div className="min-h-44 overflow-auto">
            {grid ? (
              <>
                <label className="flex w-fit items-center gap-2 px-1 pb-3 text-xs text-slate-600">
                  {selectAll}全选当前结果（{filtered.length}）
                </label>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,244px),1fr))] gap-3.5 p-px">
                  {items}
                </div>
              </>
            ) : (
              <table className="w-full table-fixed overflow-clip rounded-lg border border-slate-200 bg-white text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-100 text-slate-600">
                  <tr className="[&>th]:px-3 [&>th]:py-3 [&>th]:font-medium">
                    <th className="w-9 sm:w-11">
                      {selectAll}
                    </th>
                    <th>图纸名称 / 文件</th>
                    <th className="hidden w-[16%] xl:table-cell">图号</th>
                    <th className="hidden w-28 lg:table-cell">格式</th>
                    <th className="hidden w-24 sm:table-cell">解析状态</th>
                    <th className="hidden w-38 2xl:table-cell">更新时间</th>
                    <th className="w-27 text-right sm:w-64 sm:!pr-5">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items}
                </tbody>
              </table>
            )}
            {!filtered.length && (
              <div className="flex flex-col items-center gap-3 px-4 py-12 text-sm text-slate-500">
                <Files className="size-8 text-slate-400" />
                {drawings.length ? '没有匹配的图纸，请调整搜索内容或状态。' : '拖入图纸或点击「上传图纸」开始入库。'}
              </div>
            )}
          </div>
          <p className="text-xs leading-5 text-slate-500">
            支持 DWG、DXF、PDF、PNG、JPG、WEBP 和 TIFF，可多选或拖放。上传文件夹时包含子目录，同一目录下的同名 DWG 和 PNG 会配对保存。
          </p>
        </div>
      )}
      {split && <SheetPicker key={split.parent.id} {...split} busy={uploading}
        existing={new Set(drawings.flatMap(d => d.dwgSheet?.parentId === split.parent.id ? [d.dwgSheet.key] : []))}
        onSave={addMissingSheets} onClose={() => setSplit(undefined)} />}
      {preview && <DrawingPreview record={preview} onSplit={() => void inspectSheets(preview)} submissionError={session.error} busy={session.saving || uploading || session.locked(preview.id)} onOpen={onOpen} onClose={() => setPreview(undefined)} />}
    </div>
  );
}

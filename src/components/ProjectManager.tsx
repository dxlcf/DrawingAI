import { useEffect, useRef, useState } from 'react';
import { Check, Folder, FolderPlus, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { Projects } from '../lib/useProjects';
import { DEFAULT_PROJECT } from '../types/bom';
import { storageError } from '../lib/drawingLibrary';

interface Props {
  store: Projects;
  onSelect: (id: string) => boolean;
  onClose: () => void;
}

export function ProjectManager({ store, onSelect, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  function edit(id = '', value = '') {
    setEditing(id);
    setName(value);
    setError('');
    input.current?.focus();
  }
  async function perform(action: () => Promise<void>) {
    setError('');
    setBusy(true);
    try { await action(); }
    catch (err) { setError(storageError(err)); }
    finally { setBusy(false); }
  }
  return (
    <dialog ref={dialog} aria-label="项目管理" onCancel={onClose}
      className="m-auto w-[min(92vw,480px)] rounded-xl bg-white text-slate-900 shadow-2xl backdrop:bg-slate-950/40">
      <header className="flex items-center gap-2 border-b border-slate-200 px-5 py-4">
        <FolderPlus className="size-5 text-blue-600" />
        <h2 className="flex-1 font-semibold">项目管理</h2>
        <button className="icon-action" onClick={onClose} aria-label="关闭项目管理"><X className="size-4" /></button>
      </header>
      <div className="p-5 text-xs">
        <form onSubmit={e => {
          e.preventDefault();
          if (!name.trim() || busy) return;
          void perform(async () => {
            if (editing) {
              await store.rename(editing, name.trim());
              edit();
            } else {
              const key = await store.create(name.trim());
              if (onSelect(key)) onClose();
              else edit();
            }
          });
        }} className="flex gap-2">
          <input className="library-input min-w-0 flex-1" aria-label="项目名称" maxLength={60} ref={input}
            placeholder="输入项目名称" value={name} onChange={e => setName(e.target.value)} />
          <button type="submit" className="action-primary" disabled={busy || !name.trim()}>
            {editing ? <Check className="size-4" /> : <Plus className="size-4" />}{editing ? '保存名称' : '新建项目'}
          </button>
          {editing && <button type="button" className="action-secondary" onClick={() => edit()}>取消</button>}
        </form>
        {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}
        <p className="mt-3 leading-5 text-slate-500">切换项目后，图纸、BOM 和检索范围会一起切换。勾选图纸可批量移动到其他项目。</p>
        <div className="mt-4 max-h-[44vh] divide-y divide-slate-100 overflow-y-auto border-y border-slate-200">
          {store.projects.map(p => (
            <div key={p.id} className="flex items-center gap-1 py-2">
              <button disabled={busy} className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left text-sm hover:text-blue-700"
                onClick={() => { if (onSelect(p.id)) onClose(); }}>
                <Folder className="size-4 shrink-0 text-blue-600" />
                <span className="truncate">{p.name}</span>
                {p.id === store.id && <span className="shrink-0 text-xs text-blue-700">当前</span>}
              </button>
              <span className="mr-2 text-slate-500">{p.count} 份</span>
              <button className="icon-action" aria-label={'重命名 ' + p.name} title="重命名" disabled={busy}
                onClick={() => edit(p.id, p.name)}><Pencil className="size-3.5" /></button>
              <button className="icon-action hover:text-red-600" aria-label={'删除 ' + p.name}
                title="仅可删除空项目，默认项目保留" disabled={busy || !!p.count || p.id === DEFAULT_PROJECT}
                onClick={() => {
                  if (window.confirm('确认删除空项目「' + p.name + '」？')) void perform(async () => {
                    await store.remove(p.id);
                    if (p.id === store.id) onSelect(DEFAULT_PROJECT);
                    if (p.id === editing) edit();
                  });
                }}><Trash2 className="size-4" /></button>
            </div>
          ))}
        </div>
      </div>
    </dialog>
  );
}

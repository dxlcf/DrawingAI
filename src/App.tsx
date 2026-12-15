import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FileScan,
  Files,
  Search,
  Settings,
  Compass,
  FolderKanban,
  FolderPlus,
  Menu,
  X,
} from 'lucide-react';
import type { ActiveModule, AppSettings, DrawingRecord } from './types/drawing';
import {
  deleteDrawing,
  getAllDrawings,
  loadSettings,
  saveDrawing,
  saveSettings,
} from './lib/storage';
import { DrawingManagementView } from './components/DrawingManagementView';
import { DrawingParsingView } from './components/DrawingParsingView';
import { DrawingSearchView } from './components/DrawingSearchView';
import { hasResult, storageError } from './lib/drawingLibrary';
import { useParsing } from './lib/useParsing';
import { SettingsModal } from './components/SettingsModal';
import { ProjectManager } from './components/ProjectManager';
import { useProjects } from './lib/useProjects';
import { DEFAULT_PROJECT } from './types/bom';
import type { Evidence } from './types/search';

export default function App() {
  const [activeModule, setActiveModule] = useState<ActiveModule>('management');
  const [loading, setLoading] = useState(true);
  const [initError, setInitError] = useState('');
  const [drawings, setDrawings] = useState<DrawingRecord[]>([]);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchVisited, setSearchVisited] = useState(false);
  const [resultViewKey, setResultViewKey] = useState(0);
  const [evidence, setEvidence] = useState<Evidence>();
  const [managing, setManaging] = useState(false);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    getAllDrawings()
      .then((list) => setDrawings(list))
      .catch((err) => setInitError(storageError(err)))
      .finally(() => setLoading(false));
  }, []);

  const onStored = useCallback((records: DrawingRecord[], removed: string[]) => {
    setDrawings(previous => {
      const map = new Map(previous.map(d => [d.id, d]));
      for (const id of removed) map.delete(id);
      for (const d of records) {
        if ((map.get(d.id)?.version ?? 0) < (d.version ?? 1)) map.set(d.id, d);
      }
      return [...map.values()].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
    });
    if (removed.length) setSearchVisited(false);
  }, []);
  const save = useCallback(async (record: DrawingRecord) => {
    const saved = await saveDrawing(record);
    onStored([saved], []);
  }, [onStored]);
  const ready = !loading && !initError;
  const store = useProjects(drawings, ready);
  const members = useMemo(() => drawings.filter(d => (d.projectId ?? DEFAULT_PROJECT) === store.id), [drawings, store.id]);
  const results = useMemo(() => members.filter(hasResult), [members]);
  const session = useParsing(members, settings, save, ready, onStored);

  function switchProject(id: string) {
    if (id === store.id) return true;
    if (uploading || session.saving || !session.select()) return false;
    store.select(id);
    setSearchVisited(false);
    setActiveModule('management');
    setMobileNavOpen(false);
    return true;
  }

  async function moveDrawings(to: string, records: DrawingRecord[]) {
    if (session.record && records.some(d => d.id === session.record?.id) && !session.select()) return false;
    await store.move(to, records);
    onStored(records.map(d => ({ ...d, projectId: to, version: d.version! + 1 })), []);
    setSearchVisited(false);
    return true;
  }

  const handleDeleteDrawing = async (id: string) => {
    if (session.locked(id)) return;
    const target = drawings.find(d => d.id === id);
    if (!target) return;
    await deleteDrawing(target);
    setDrawings((previous) => previous.filter((d) => d.id !== id));
    // Clear cached answers and citations that may reference the deleted drawing.
    setSearchVisited(false);
    if (session.record?.id === id) session.clear();
  };

  function navigate(module: ActiveModule) {
    if (module === 'search') setSearchVisited(true);
    if (module === 'parsing' && !session.record && members.length) {
      session.select(members.find((d) => !hasResult(d)) ?? members[0]);
    }
    setActiveModule(module);
    setMobileNavOpen(false);
  }

  async function openDrawing(record: DrawingRecord, start = false, source?: Evidence) {
    const retry = start && record.lastAttempt && !hasResult(record);
    const accepted = retry ? await session.retry(record, record.activePage)
      : start ? await session.start(record) : session.select(record);
    if (!accepted) return false;
    setEvidence(source);
    if (!start && hasResult(record) && !session.locked(record.id)) {
      session.closeProgress(record);
      // An explicit result link should open the saved page, even after paging elsewhere.
      setResultViewKey((key) => key + 1);
    }
    setActiveModule('parsing');
    setMobileNavOpen(false);
    return true;
  }

  async function openQueue(selection?: DrawingRecord[]) {
    if (selection ? !await session.startBatch(selection) : !session.select()) return false;
    setResultViewKey((key) => key + 1);
    setActiveModule('parsing');
    setMobileNavOpen(false);
    return true;
  }

  const handleSaveSettings = (next: AppSettings) => {
    setSettings(next);
    saveSettings(next);
  };

  const navItems: Array<{
    id: ActiveModule;
    label: string;
    sublabel: string;
    icon: typeof FileScan;
    count?: number;
  }> = [
    { id: 'management', label: '图纸管理', sublabel: 'Drawings', icon: Files, count: members.length },
    { id: 'parsing', label: '图纸解析', sublabel: session.active.size || session.waiting.size ? '解析 ' + session.active.size + ' · 等待 ' + session.waiting.size : 'Analysis', icon: FileScan },
    { id: 'search', label: '图纸检索', sublabel: 'Search', icon: Search },
  ];

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full">
      {/* Brand Wordmark */}
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
        <button
          type="button"
          onClick={() => {
            navigate('management');
          }}
          className="flex items-center gap-2.5 text-left cursor-pointer"
        >
          <div className="w-8 h-8 rounded-md bg-blue-600 text-white flex items-center justify-center shrink-0">
            <Compass className="w-4.5 h-4.5" />
          </div>
          <span className="text-base font-bold tracking-tight text-white whitespace-nowrap">
            DrawingAI
          </span>
        </button>

        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          className="md:hidden p-1 text-slate-400 hover:text-white cursor-pointer"
          aria-label="关闭侧边栏"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <div className="mx-3 mt-4 flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1.5">
        <FolderKanban className="size-4 shrink-0 text-blue-300" />
        <select aria-label="当前项目" className="min-w-0 flex-1 truncate bg-slate-800 py-1 text-xs text-slate-100 outline-blue-400"
          value={store.id} disabled={uploading || session.saving || store.legacy} onChange={e => switchProject(e.target.value)}>
          {store.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button aria-label="项目管理" title="新建或管理项目" disabled={uploading || session.saving || store.legacy}
          className="rounded p-1 text-slate-300 hover:bg-slate-700 hover:text-white"
          onClick={() => setManaging(true)}><FolderPlus className="size-4" /></button>
      </div>
      <nav className="flex-1 px-3 py-4 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeModule === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                navigate(item.id);
              }}
              className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-md text-left transition-colors cursor-pointer ${
                active
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-medium leading-tight whitespace-nowrap truncate">
                    {item.label}
                  </div>
                  <div
                    className={`text-[11px] leading-tight mt-0.5 ${
                      active ? 'text-blue-100' : 'text-slate-500'
                    }`}
                  >
                    {item.sublabel}
                  </div>
                </div>
              </div>
              {typeof item.count === 'number' && (
                <span
                  className={`text-xs font-mono tabular-nums shrink-0 ${
                    active ? 'text-blue-100' : 'text-slate-500'
                  }`}
                >
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* System Settings Action */}
      <div className="p-3 border-t border-slate-800">
        <button
          type="button"
          onClick={() => {
            setSettingsOpen(true);
            setMobileNavOpen(false);
          }}
          className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-md text-left text-slate-300 hover:bg-slate-800 hover:text-white transition-colors cursor-pointer"
        >
          <Settings className="w-4 h-4 shrink-0" />
          <div className="min-w-0">
            <div className="text-sm font-medium leading-tight">系统设置</div>
            <div className="text-[11px] text-slate-500 font-mono truncate mt-0.5">
              {settings.llm.modelName || '服务端默认模型'}
            </div>
          </div>
        </button>
      </div>
    </div>
  );

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-slate-50 text-slate-900">
      {/* Desktop Deep Slate Sidebar */}
      <aside className="hidden md:flex md:w-52 shrink-0 bg-slate-900 text-slate-100 flex-col border-r border-slate-800">
        {renderSidebarContent()}
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div className="w-64 bg-slate-900 text-slate-100 h-full shadow-2xl">
            {renderSidebarContent()}
          </div>
          <button
            type="button"
            aria-label="关闭导航"
            onClick={() => setMobileNavOpen(false)}
            className="flex-1 bg-slate-900/50"
          />
        </div>
      )}

      {/* Main High-Density Workspace */}
      <div className="flex-1 flex flex-col min-w-0 h-full">
        {/* Mobile Header Bar */}
        <div className="md:hidden flex items-center justify-between px-4 py-2.5 bg-slate-900 text-white shrink-0">
          <button
            type="button"
            onClick={() => setMobileNavOpen(true)}
            className="p-1.5 text-slate-200 hover:text-white cursor-pointer"
            aria-label="打开菜单"
          >
            <Menu className="w-5 h-5" />
          </button>
          <button className="flex min-w-0 items-center gap-2 text-sm font-medium" disabled={uploading || session.saving || store.legacy}
            onClick={() => setManaging(true)}><FolderKanban className="size-4 shrink-0" />
            <span className="truncate">{store.current?.name || 'DrawingAI'}</span></button>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="p-1.5 text-slate-200 hover:text-white cursor-pointer"
            aria-label="系统设置"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>

        <main className="flex-1 min-h-0 flex flex-col">
          {store.error && <div role="alert" className="bg-amber-50 px-4 py-2 text-xs text-amber-900">{store.error}{!store.legacy && ' 正在重试。'}</div>}
          {(session.syncError || session.submitting > 0) && (
            <div role="status" className="shrink-0 border-b border-blue-100 bg-blue-50 px-4 py-2 text-xs text-blue-800">
              {session.submitting ? '正在向后端提交 ' + session.submitting + ' 份图纸，请在提交完成后关闭页面。' : session.syncError}
            </div>
          )}
          {loading || (ready && !store.current) ? (
            <div className="m-auto text-sm text-slate-500">正在读取共享图纸库…</div>
          ) : initError ? (
            <div className="m-auto text-center text-sm" role="alert">
              <p>读取共享图纸库失败，{initError}</p>
              <button className="action-secondary mt-3" onClick={() => location.reload()}>重新加载</button>
            </div>
          ) : (
            <>
              <div hidden={activeModule !== 'management'} className="h-full min-h-0">
                <DrawingManagementView
                  key={store.id} store={store} settings={settings} onOpenSettings={() => setSettingsOpen(true)} onMove={moveDrawings}
                  uploading={uploading} setUploading={setUploading}
                  drawings={session.tasks} results={results}
                  session={session} onQueue={openQueue}
                  onSave={save} onDelete={handleDeleteDrawing} onOpen={openDrawing}
                />
              </div>
              <div hidden={activeModule !== 'parsing'} className="h-full min-h-0">
                <DrawingParsingView key={store.id + resultViewKey} drawings={session.tasks} session={session} evidence={evidence}
                  settings={settings} onOpenSettings={() => setSettingsOpen(true)} onManage={() => navigate('management')} />
              </div>
              <div hidden={activeModule !== 'search'} className="h-full min-h-0">
                {(searchVisited || activeModule === 'search') && (
                  <DrawingSearchView key={store.id} projectId={store.id} graph={store.graph} drawings={results} onOpenDrawing={(r,e)=>openDrawing(r,false,e)}
                    settings={settings} onOpenSettings={() => setSettingsOpen(true)} />
                )}
              </div>
            </>
          )}
        </main>
      </div>

      {/* System Settings Modal */}
      {managing && <ProjectManager store={store} onSelect={switchProject} onClose={() => setManaging(false)} />}
      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onSaveSettings={handleSaveSettings}
        concurrency={session.concurrency}
        connected={session.connected}
        onConcurrencyChange={session.configure}
      />
    </div>
  );
}

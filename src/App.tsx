import { useEffect, useState } from 'react';
import {
  FileScan,
  FolderTree,
  Database,
  Settings,
  Compass,
  Menu,
  X,
} from 'lucide-react';
import type { ActiveModule, AppSettings, DrawingRecord } from './types/drawing';
import {
  deleteDrawing,
  ensureInitialDemoData,
  getAllDrawings,
  loadServerDefaults,
  loadSettings,
  restoreDemoData,
  saveDrawing,
  saveSettings,
} from './lib/storage';
import { WorkspaceView } from './components/WorkspaceView';
import { BomExplorerView } from './components/BomExplorerView';
import { KnowledgeRagView } from './components/KnowledgeRagView';
import { SettingsModal } from './components/SettingsModal';

export default function App() {
  const [activeModule, setActiveModule] = useState<ActiveModule>('workspace');
  const [workspaceKey, setWorkspaceKey] = useState(0);
  const [drawings, setDrawings] = useState<DrawingRecord[]>([]);
  const [activeRecord, setActiveRecord] = useState<DrawingRecord | null>(null);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    loadServerDefaults()
      .then((defaults) => { if (defaults) setSettings(defaults); })
      .catch(() => { /* Keep the initial settings when offline. */ });
    ensureInitialDemoData()
      .then((list) => setDrawings(list))
      .catch((err) => {
        console.error('Failed to initialize knowledge base:', err);
      });
  }, []);

  const handleSaveToKnowledgeBase = async (record: DrawingRecord) => {
    await saveDrawing(record);
    const updated = await getAllDrawings();
    setDrawings(updated);
  };

  const handleDeleteDrawing = async (id: string) => {
    await deleteDrawing(id);
    const updated = await getAllDrawings();
    setDrawings(updated);
    if (activeRecord?.id === id) {
      setWorkspaceKey(key => key + 1);
      setActiveRecord(null);
    }
  };

  const handleOpenDrawingInWorkspace = (record: DrawingRecord) => {
    setWorkspaceKey(key => key + 1);
    setActiveRecord(record);
    setActiveModule('workspace');
    setMobileNavOpen(false);
  };

  const handleSaveSettings = (next: AppSettings) => {
    setSettings(next);
    saveSettings(next);
  };

  const handleRestoreDemos = async () => {
    const updated = await restoreDemoData();
    setDrawings(updated);
  };

  const navItems: Array<{
    id: ActiveModule;
    label: string;
    sublabel: string;
    icon: typeof FileScan;
    count?: number;
  }> = [
    {
      id: 'workspace',
      label: '图纸解析工作台',
      sublabel: 'Workspace',
      icon: FileScan,
    },
    {
      id: 'bom',
      label: 'BOM 物料清单库',
      sublabel: 'BOM Explorer',
      icon: FolderTree,
      count: drawings.reduce((sum, d) => sum + d.extraction.bom_items.length, 0),
    },
    {
      id: 'knowledge',
      label: '知识库与 RAG 检索',
      sublabel: 'Knowledge & RAG',
      icon: Database,
      count: drawings.length,
    },
  ];

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full">
      {/* Brand Wordmark */}
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
        <button
          type="button"
          onClick={() => {
            setActiveModule('workspace');
            setMobileNavOpen(false);
          }}
          className="flex items-center gap-2.5 text-left cursor-pointer"
        >
          <div className="w-8 h-8 rounded-md bg-blue-600 text-white flex items-center justify-center shrink-0">
            <Compass className="w-4.5 h-4.5" />
          </div>
          <span className="text-base font-bold tracking-tight text-white whitespace-nowrap">
            DrawingAI Pro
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

      {/* Primary Modules */}
      <nav className="flex-1 px-3 py-4 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeModule === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveModule(item.id);
                setMobileNavOpen(false);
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
              {settings.llm.provider === 'openai_compatible'
                ? settings.llm.modelName || 'OpenAI 兼容接口'
                : '内置 Gemini 引擎'}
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
          <span className="text-sm font-bold tracking-tight">DrawingAI Pro</span>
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
          {/* Preserve live progress across navigation. Explicitly opening another record resets the job. */}
          <div hidden={activeModule !== 'workspace'} className="h-full min-h-0">
            <WorkspaceView
              key={workspaceKey}
              drawings={drawings}
              activeRecord={activeRecord}
              onActiveRecordChange={setActiveRecord}
              onSaveToKnowledgeBase={handleSaveToKnowledgeBase}
              settings={settings}
            />
          </div>

          {activeModule === 'bom' && (
            <BomExplorerView
              drawings={drawings}
              onOpenDrawing={handleOpenDrawingInWorkspace}
            />
          )}

          {activeModule === 'knowledge' && (
            <KnowledgeRagView
              drawings={drawings}
              onOpenDrawing={handleOpenDrawingInWorkspace}
              onDeleteDrawing={handleDeleteDrawing}
              settings={settings}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          )}
        </main>
      </div>

      {/* System Settings Modal */}
      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onSaveSettings={handleSaveSettings}
        drawingCount={drawings.length}
        onRestoreDemos={handleRestoreDemos}
      />
    </div>
  );
}

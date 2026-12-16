import React, { useState, useEffect, useRef } from 'react';
import { X, Eye, EyeOff, ScanEye, Radar, SlidersHorizontal, Check, Loader2, Database } from 'lucide-react';
import type { SearchModels, SearchScope, SearchConnection } from '../types/search';
import { searchApi } from '../lib/searchClient';
import { MAX_CONCURRENCY, validConcurrency } from '../lib/parseQueue';
import type { AppSettings } from '../types/drawing';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSaveSettings: (next: AppSettings) => void;
  concurrency: number;
  connected: boolean;
  onConcurrencyChange: (value: number) => Promise<void>;
}

type Model = { id: string; capability: 'image' | 'pending' | 'testing' | 'failed'; reason?: string };
const field =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm shadow-xs outline-none focus:border-blue-500 focus:ring-3 focus:ring-blue-100';
const button =
  'inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-50';

export function SettingsModal(props: SettingsModalProps) {
  return props.open ? <SettingsForm {...props} /> : null;
}

const SettingsForm: React.FC<SettingsModalProps> = ({
  open,
  onClose,
  settings,
  onSaveSettings,
  concurrency,
  connected,
  onConcurrencyChange,
}) => {
  const [limit, setLimit] = useState(String(concurrency));
  const [configError, setConfigError] = useState('');
  const [applying, setApplying] = useState(false);
  useEffect(() => {
    if (open) {
      setLimit(String(concurrency));
      setConfigError('');
    }
  }, [open, concurrency]);

  const provider = 'openai_compatible';
  const [baseUrl, setBaseUrl] = useState(settings.llm.baseUrl);
  const [apiKey, setApiKey] = useState(settings.llm.apiKey);
  const [modelName, setModelName] = useState(settings.llm.modelName);
  const [showKey, setShowKey] = useState(false);
  const [search, setSearch] = useState<SearchModels>();
  const [health, setHealth] = useState<{online:boolean; configured:boolean;models:SearchModels}>();
  const [tab, setTab] = useState(0);
  useEffect(()=>{
    if(tab!==2||health) return;
    searchApi<{online:boolean; configured:boolean;models:SearchModels}>('','search/health')
      .then(data=>{setHealth(data);setSearch(data.models);}).catch(e=>setConfigError(e.message));
  },[tab,health]);

  function connectionFields(scope: SearchScope) {
    if (!search) return null;
    const item = search.connections?.[scope] || {};
    const shared = scope === 'shared';
    function update(change: SearchConnection) {
      setSearch(current => current && ({ ...current, connections: {
        ...current.connections, [scope]: { ...item, ...change },
      }}));
      resetNotice();
      setConfigError('');
    }
    return <div className="grid gap-3 sm:grid-cols-2 text-xs font-medium">
      <label className="min-w-0">API Base URL
        <input className={field} value={item.baseUrl || ''} disabled={!!busy}
          placeholder={shared ? 'https://api.example.com/v1' : '留空使用共用地址'}
          onChange={e => update({baseUrl:e.target.value})}/>
      </label>
      <div className="min-w-0">
        <label>API Key
          <input className={field} type="password" autoComplete="new-password" disabled={!!busy}
            value={item.apiKey || ''}
            placeholder={item.hasKey && !item.clearKey ? '已保存，留空保留' : shared ? '填写共用 API Key' : '同地址可用共用密钥'}
            onChange={e => update({apiKey:e.target.value, clearKey:false})}/>
        </label>
        {item.hasKey && !item.apiKey && <button type="button" disabled={!!busy}
          className="mt-2 text-blue-600" onClick={()=>update({clearKey:!item.clearKey})}>
          {item.clearKey ? '保存时清除密钥 · 撤销' : '清除已保存的密钥'}
        </button>}
      </div>
    </div>;
  }

  const handleSave = async () => {
    if (!validConcurrency(Number(limit))) {
      setConfigError('并发数量必须是 1 到 ' + MAX_CONCURRENCY + ' 之间的整数。');
      return;
    }
    setApplying(true);
    try {
      if(search && JSON.stringify(search)!==JSON.stringify(health?.models))
        await searchApi('','search/models',search,undefined,'PUT');
      if (Number(limit) !== concurrency) await onConcurrencyChange(Number(limit));
      onSaveSettings({
        llm: { provider, baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), modelName: modelName.trim() },
      });
      onClose();
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : '无法保存配置。');
    } finally {
      setApplying(false);
    }
  };

  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const [models, setModels] = useState<Model[]>([]);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState({ ok: true, message: '' });
  const [filter, setFilter] = useState('');
  const [visionOnly, setVisionOnly] = useState(false);
  const candidates = models.filter((m) => m.capability === 'image');
  const shown = (visionOnly && candidates.length ? candidates : models).filter((m) =>
    m.id.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  function reset() {
    setNotice({ ok: true, message: '' });
    setModels([]);
    setFilter('');
  }
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const completed = models.filter(m => m.capability === 'image' || m.capability === 'failed').length;

  async function request(action: 'models' | 'test-provider') {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(action);
    resetNotice();
    async function post(path: string, id: string) {
      const res = await fetch('/api/ai/' + path, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          llmConfig: { provider, baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), modelName: id },
        }),
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) {
        const reason = res.status === 429 ? '请求限流' :
          [408, 504].includes(res.status) || /timeout|timed out|超时/i.test(data.error) ? '请求超时' :
          data.error?.includes('未正确识别') ? '识别未通过' : '连接失败';
        throw Object.assign(new Error(data.error || '请求失败'), { reason });
      }
      return data;
    }
    function update(id: string, capability: Model['capability'], reason?: string) {
      setModels(rows => rows.map(m => m.id === id ? { id, capability, reason } : m));
    }
    async function test(id: string) {
      update(id, 'testing');
      try {
        const data = await post('test-provider', id);
        if (data.ok !== true) throw new Error('未收到测试结果');
        update(id, 'image');
        if (action === 'test-provider')
          setNotice({ ok: true, message: '连接成功，示例图片识别正确 · ' + data.latencyMs + ' ms' });
      } catch (error) {
        if (signal.aborted) return;
        update(id, 'failed', error instanceof Error && 'reason' in error ? String(error.reason) : '连接失败');
        if (action === 'test-provider') throw error;
      }
    }
    try {
      if (action === 'test-provider') return await test(modelName.trim());
      reset();
      setVisionOnly(false);
      const data = await post('models', modelName.trim());
      const ids = data.models.map((m: Model) => m.id) as string[];
      if (!ids.length) throw new Error('没有找到可选模型，请手动填写模型 ID。');
      setModels(ids.map(id => ({ id, capability: 'pending' })));
      let next = 0;
      async function worker() {
        while (!signal.aborted && next < ids.length) await test(ids[next++]);
      }
      await Promise.all(Array.from({ length: Math.min(3, ids.length) }, worker));
      setModels(rows => [...rows].sort((a, b) => Number(b.capability === 'image') - Number(a.capability === 'image')));
    } catch (error) {
      if (!signal.aborted)
        setNotice({ ok: false, message: error instanceof Error ? error.message : '无法连接服务' });
    } finally {
      active.current = null;
      setBusy('');
    }
  }
  function resetNotice() {
    setNotice({ ok: true, message: '' });
  }
  return (
    <dialog
      ref={dialog}
      aria-label="系统设置"
      onCancel={onClose}
      className="m-auto w-[min(600px,94vw)] max-h-[92dvh] rounded-2xl bg-white text-slate-800 shadow-2xl backdrop:bg-slate-950/45 backdrop:backdrop-blur-sm"
    >
      <div className="flex max-h-[92dvh] flex-col text-sm">
        <header className="px-6 pt-5 border-b border-slate-200">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold">系统设置</h2>
            <button aria-label="关闭" className="rounded-lg p-2 hover:bg-slate-100" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
          <nav className="flex gap-3 sm:gap-7 mt-2">
            {['视觉模型', '解析任务', '检索模型'].map((label, i) => {
              const Icon = [ScanEye, SlidersHorizontal, Database][i];
              return (
                <button
                  key={label}
                  aria-pressed={tab === i}
                  onClick={() => {setTab(i);resetNotice();setConfigError('');}}
                  className={
                    'flex items-center gap-2 py-3 border-b-2 font-medium ' +
                    (tab === i
                      ? 'border-blue-600 text-blue-700'
                      : 'border-transparent text-slate-500')
                  }
                >
                  <Icon size={16} />
                  {label}
                </button>
              );
            })}
          </nav>
        </header>
        <div className="overflow-y-auto p-6 space-y-5">
          {tab===2 ? <div className="space-y-4">
            {search && health ? <>
              <div className="rounded-lg bg-slate-50 p-3 text-xs leading-6">
                <p className="font-semibold">Qdrant · {health.online?'已连接':'未连接'}　已保存的检索配置 · {health.configured?'已配置':'缺少地址或密钥'}</p>
                <p className="text-slate-600">设置对所有项目生效。三个模型默认共用下方配置，可分别覆盖。更换嵌入模型会更新已启用项目的向量，可能产生费用。</p>
              </div>
              <h3 className="text-sm font-semibold">共用连接</h3>
              {connectionFields('shared')}
              {(['text','image','rerank'] as const).map(key=><div key={key} className="border-t border-slate-200 pt-3"><label className="block space-y-1 text-xs font-medium">
                <span>{{text:'文本嵌入 · 2560 维', image:'整图嵌入 · 2048 维',rerank:'多模态重排 · 留空关闭'}[key]}</span>
                <input className={field} disabled={!!busy} value={search[key]} onChange={e=>{setSearch({...search,[key]:e.target.value.trim()});resetNotice();}}/>
              </label>
                <details className="mt-2 text-xs">
                  <summary className="cursor-pointer text-blue-600 mb-2">
                    单独配置 URL 和 Key · {search.connections?.[key]?.baseUrl || search.connections?.[key]?.apiKey ||
                      (search.connections?.[key]?.hasKey && !search.connections[key]?.clearKey) ? '已覆盖' : '使用共用连接'}
                  </summary>
                  {connectionFields(key)}
                </details>
              </div>)}
              <button className={button} disabled={!!busy} onClick={async()=>{
                setBusy('search');resetNotice();
                try {
                  await searchApi('','search/models/test',search);
                  setNotice({ok:true,message:'文字和整图嵌入正常'+(search.rerank?'，重排正常':'')});
                } catch(e) {setNotice({ok:false,message:e instanceof Error?e.message:'检测失败'});}
                finally { setBusy(''); }
              }}>{busy==='search'?'检测中…':'测试检索能力'}</button>
              <p role="status" className={notice.ok?'text-teal-700':'text-red-600'}>{notice.message}</p>
            </> : !configError && '正在读取服务状态…'}
          </div> : tab===0 ? (
            <>
              <h3 className="font-semibold">OpenAI 兼容接口</h3>
              <fieldset disabled={!!busy} className="space-y-4">
                <label className="block space-y-2">
                  <span>API 地址</span>
                  <input
                    className={field}
                    placeholder="https://api.example.com/v1"
                    value={baseUrl}
                    onChange={(e) => {
                      setBaseUrl(e.target.value);
                      reset();
                    }}
                  />
                </label>
                <div className="space-y-2">
                  <label htmlFor="model-key">API Key</label>
                  <div className="relative mt-2">
                    <input
                      id="model-key"
                      autoComplete="off"
                      type={showKey ? 'text' : 'password'}
                      className={field + ' pr-12'}
                      placeholder="填写模型服务的 API Key"
                      value={apiKey}
                      onChange={(e) => {
                        setApiKey(e.target.value);
                        reset();
                      }}
                    />
                    <button
                      aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                      className="absolute right-3 top-3 text-slate-500"
                      onClick={() => setShowKey(!showKey)}
                    >
                      {showKey ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </div>
                  <p className="text-xs text-slate-500">
                    填写的密钥会保存在当前浏览器中。
                  </p>
                </div>
                <div className="border-t border-slate-100 pt-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <label htmlFor="model-id" className="font-medium">
                      视觉语言模型
                    </label>
                    <button
                      className="inline-flex items-center gap-1.5 text-blue-700 font-medium hover:underline"
                      onClick={() => request('models')}
                    >
                      {busy === 'models' ? (
                        <Loader2 className="animate-spin" size={16} />
                      ) : (
                        <Radar size={16} />
                      )}
                      {busy === 'models' ? (models.length ? `测试中 ${completed}/${models.length}` : '获取中…') : '发现模型'}
                    </button>
                  </div>
                  <p className="text-xs text-slate-500">每次发现都会逐个发送文字和示例图片，可能产生多次调用费用。</p>
                  <input
                    id="model-id"
                    className={field}
                    placeholder="从列表选择或手动输入模型 ID"
                    value={modelName}
                    onChange={(e) => {
                      setModelName(e.target.value);
                      resetNotice();
                    }}
                  />
                </div>
                {!!models.length && (
                  <div className="rounded-lg border border-slate-200 overflow-hidden">
                    <div className="flex flex-wrap gap-2 items-center justify-between p-2.5 text-xs">
                      <span>共 {models.length} 个模型 · {candidates.length} 个通过图文测试</span>
                      {candidates.length > 0 && (
                        <label className="flex items-center gap-1">
                          <input
                            type="checkbox"
                            checked={visionOnly}
                            onChange={(e) => setVisionOnly(e.target.checked)}
                          />
                          仅看视觉模型
                        </label>
                      )}
                    </div>
                    <input
                      aria-label="筛选模型"
                      className="bg-slate-50 w-full p-2.5 text-xs"
                      placeholder="按模型 ID 搜索"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    />
                    <div className="max-h-40 overflow-auto">
                      {shown.map((m) => (
                        <button
                          key={m.id}
                          onClick={() => {
                            setModelName(m.id);
                            resetNotice();
                          }}
                          className="w-full px-3 py-2 flex items-center gap-2 text-left hover:bg-blue-50"
                        >
                          <span className="flex-1 break-all">{m.id}</span>
                          {m.id === modelName && <Check size={15} className="text-blue-600" />}
                          {m.capability !== 'image' && (
                            <span className="shrink-0 text-xs text-slate-500">
                              {m.capability === 'pending' ? '等待测试' : m.capability === 'testing' ? '测试中…' : m.reason}
                            </span>
                          )}
                          {m.capability === 'image' && (
                            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-teal-700">
                              <Eye size={15} aria-hidden="true" /> 视觉
                            </span>
                          )}
                        </button>
                      ))}
                      {!shown.length && <p className="p-3">没有匹配的模型</p>}
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  <button className={button} onClick={() => request('test-provider')}>
                    {busy === 'test-provider' ? '测试中…' : '测试连接'}
                  </button>
                  <span className="text-xs text-slate-500">发送文字和示例图片，可能产生费用。</span>
                </div>
              </fieldset>
              <p role="status" className={notice.ok ? 'text-teal-700' : 'text-red-600'}>
                {notice.message}
              </p>
            </>
          ) : (
            <>
              <label className="flex justify-between items-center">
                解析并发数量
                <input
                  className={field + ' max-w-24'}
                  disabled={!connected}
                  type="number"
                  min={1}
                  max={MAX_CONCURRENCY}
                  value={limit}
                  onChange={(e) => setLimit(e.target.value)}
                />
              </label>
              <p className="text-xs text-slate-500">
                {connected
                  ? '影响服务端所有解析任务，范围 1 至 ' + MAX_CONCURRENCY
                  : '队列未连接，暂时无法修改并发数量。'}
              </p>
            </>
          )}
        </div>
        {configError && (
          <p role="alert" className="px-6 pb-2 text-red-600">
            {configError}
          </p>
        )}
        <footer className="flex justify-end gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
          <button className={button} onClick={onClose}>
            取消
          </button>
          <button
            disabled={applying || !!busy}
            className="rounded-lg bg-blue-600 px-5 py-2 text-white hover:bg-blue-700 disabled:opacity-50"
            onClick={handleSave}
          >
            {applying ? '保存中…' : '保存设置'}
          </button>
        </footer>
      </div>
    </dialog>
  );
};

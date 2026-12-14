import React, { useEffect, useState } from 'react';
import {
  X,
  Server,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Database,
  RotateCcw,
  Cpu,
  Eye,
  EyeOff,
  PlugZap,
} from 'lucide-react';
import type { AppSettings, LlmProviderMode } from '../types/drawing';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSaveSettings: (next: AppSettings) => void;
  drawingCount: number;
  onRestoreDemos: () => Promise<void>;
}

const OPENAI_PRESETS = [
  {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    modelName: 'gpt-4o',
  },
  {
    label: '阿里云百炼 (Qwen-VL)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelName: 'qwen-vl-max',
  },
  {
    label: '硅基流动 (SiliconFlow)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    modelName: 'Qwen/Qwen2.5-VL-72B-Instruct',
  },
  {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelName: 'openai/gpt-4o',
  },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onClose,
  settings,
  onSaveSettings,
  drawingCount,
  onRestoreDemos,
}) => {
  const [provider, setProvider] = useState<LlmProviderMode>(settings.llm.provider);
  const [baseUrl, setBaseUrl] = useState(settings.llm.baseUrl);
  const [apiKey, setApiKey] = useState(settings.llm.apiKey);
  const [modelName, setModelName] = useState(settings.llm.modelName);
  const [showKey, setShowKey] = useState(false);

  const [dwgUrl, setDwgUrl] = useState(settings.dwgConvertApiUrl);
  const [testingModel, setTestingModel] = useState(false);
  const [modelTestResult, setModelTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const [testingDwg, setTestingDwg] = useState(false);
  const [dwgTestResult, setDwgTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    if (open) {
      setProvider(settings.llm.provider);
      setBaseUrl(settings.llm.baseUrl);
      setApiKey(settings.llm.apiKey);
      setModelName(settings.llm.modelName);
      setDwgUrl(settings.dwgConvertApiUrl);
      setModelTestResult(null);
      setDwgTestResult(null);
      setShowKey(false);
    }
  }, [open, settings]);

  if (!open) return null;

  const handleTestModel = async () => {
    setTestingModel(true);
    setModelTestResult(null);
    try {
      const res = await fetch('/api/ai/test-provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          llmConfig: {
            provider,
            baseUrl: baseUrl.trim(),
            apiKey: apiKey.trim(),
            modelName: modelName.trim(),
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setModelTestResult({
          ok: false,
          message: data.error || data.message || `测试失败 (HTTP ${res.status})`,
        });
      } else {
        setModelTestResult({
          ok: true,
          message: data.message || '模型接口连接正常。',
        });
      }
    } catch (err) {
      setModelTestResult({
        ok: false,
        message: `测试请求失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTestingModel(false);
    }
  };

  const handleTestDwgEndpoint = async () => {
    setTestingDwg(true);
    setDwgTestResult(null);
    try {
      const target = dwgUrl.trim();
      if (!target) {
        const res = await fetch('/api/convert/health');
        const data = await res.json();
        setDwgTestResult({
          ok: res.ok && data.ok,
          message: !res.ok || !data.ok
            ? data.error || 'DWG 服务暂不可用。'
            : data.externalConverterConfigured
              ? '本地解析引擎已就绪。服务端已配置外部转换地址，转 PDF 时会向该地址发送 DWG。'
              : '本地 DWG 解析和 PDF 转换已就绪。引擎为 LibreDWG、ezdxf 和 ReportLab。',
        });
      } else {
        const res = await fetch(target, { method: 'OPTIONS' }).catch(() => null);
        if (res && res.status < 500) {
          setDwgTestResult({
            ok: true,
            message: `外部接口响应正常 (HTTP ${res.status})，可用于 DWG 转 PDF 管线。`,
          });
        } else {
          setDwgTestResult({
            ok: false,
            message: '未能通过浏览器预检访问该地址，请确认服务已启动并允许跨域 (CORS)。',
          });
        }
      }
    } catch (err) {
      setDwgTestResult({
        ok: false,
        message: `检测失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTestingDwg(false);
    }
  };

  const handleSave = () => {
    onSaveSettings({
      dwgConvertApiUrl: dwgUrl.trim(),
      llm: {
        provider,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        modelName: modelName.trim(),
      },
    });
    onClose();
  };

  const handleRestore = async () => {
    setRestoring(true);
    try {
      await onRestoreDemos();
      setDwgTestResult({
        ok: true,
        message: '已恢复 5 份内置跨专业工程示例图纸（含机械零件图、装配图及带设计数据表/管口表的设备总图）。',
      });
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/55 flex items-center justify-center p-4">
      <div className="bg-white border border-slate-200 rounded-lg max-w-xl w-full max-h-[90vh] flex flex-col shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 shrink-0">
          <h2 className="text-base font-semibold text-slate-900">系统设置</h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 rounded transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-6 overflow-y-auto flex-1">
          {/* 1. AI Model Engine Config (Built-in Gemini OR Custom OpenAI-Compatible) */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <Cpu className="w-4 h-4 text-blue-600" />
                <span>AI 多模态解析与 RAG 模型引擎</span>
              </div>
            </div>

            {/* Segmented Mode Switch */}
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-md">
              <button
                type="button"
                onClick={() => {
                  setProvider('builtin_gemini');
                  setModelTestResult(null);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors cursor-pointer ${
                  provider === 'builtin_gemini'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                内置 Gemini 引擎（默认）
              </button>
              <button
                type="button"
                onClick={() => {
                  setProvider('openai_compatible');
                  setModelTestResult(null);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors cursor-pointer ${
                  provider === 'openai_compatible'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                OpenAI 兼容接口（URL / Key / Model）
              </button>
            </div>

            {provider === 'builtin_gemini' ? (
              <div className="p-3.5 rounded-md bg-slate-50 border border-slate-200 text-xs text-slate-600 leading-relaxed">
                当前使用平台内置的 Gemini 多模态解析引擎（由服务端自动托管，开箱即用）。如需接入 GPT-4o、Qwen-VL、OpenRouter、OneAPI 或其他 OpenAI 格式模型，请切换至右侧“OpenAI 兼容接口”。
              </div>
            ) : (
              <div className="space-y-3 pt-1">
                {/* Quick Provider Presets */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-slate-500 mr-0.5">快捷填充：</span>
                  <button
                    type="button"
                    onClick={() => {
                      setBaseUrl('');
                      setApiKey('');
                      setModelName('');
                      setModelTestResult(null);
                    }}
                    className="px-2 py-1 text-[11px] font-medium text-slate-700 bg-slate-100 hover:bg-blue-50 hover:text-blue-700 rounded border border-slate-200 cursor-pointer"
                  >
                    使用服务端 .env
                  </button>
                  {OPENAI_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        setBaseUrl(preset.baseUrl);
                        setModelName(preset.modelName);
                      }}
                      className="px-2 py-1 text-[11px] font-medium text-slate-700 bg-slate-100 hover:bg-blue-50 hover:text-blue-700 rounded border border-slate-200 transition-colors cursor-pointer"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                {/* Base URL */}
                <label className="block">
                  <span className="block text-xs font-medium text-slate-700 mb-1">
                    API Base URL（兼容 OpenAI <code className="font-mono text-[11px]">/v1</code> 或完整 <code className="font-mono text-[11px]">/chat/completions</code>）
                  </span>
                  <input
                    type="url"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                  />
                </label>

                {/* API Key */}
                <label className="block">
                  <span className="block text-xs font-medium text-slate-700 mb-1">
                    API Key
                  </span>
                  <div className="relative">
                    <input
                      type={showKey ? 'text' : 'password'}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      autoComplete="off"
                      placeholder="sk-..."
                      className="w-full pl-3 pr-9 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                      aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                    >
                      {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </label>

                {/* Model Name */}
                <label className="block">
                  <span className="block text-xs font-medium text-slate-700 mb-1">
                    Model Name（图纸解析建议选择支持图像输入的多模态视觉模型）
                  </span>
                  <input
                    type="text"
                    value={modelName}
                    onChange={(e) => setModelName(e.target.value)}
                    placeholder="例如：gpt-4o、qwen-vl-max、Qwen/Qwen2.5-VL-72B-Instruct"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                  />
                </label>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] text-slate-500">
                    三项留空时使用服务端 .env，密钥仅在服务端读取
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleTestModel()}
                    disabled={testingModel}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {testingModel ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <PlugZap className="w-3.5 h-3.5" />
                    )}
                    <span>测试模型连接</span>
                  </button>
                </div>
              </div>
            )}

            {modelTestResult && (
              <div
                className={`flex items-start gap-2 p-3 rounded-md text-xs border ${
                  modelTestResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-red-50 border-red-200 text-red-800'
                }`}
              >
                {modelTestResult.ok ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                )}
                <span>{modelTestResult.message}</span>
              </div>
            )}
          </section>

          {/* 2. DWG Conversion Service Config */}
          <section className="pt-5 border-t border-slate-200 space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Server className="w-4 h-4 text-blue-600" />
              <span>外部 DWG 转 PDF 地址（可选）</span>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              留空默认使用本项目的开源服务{' '}
              <code className="font-mono bg-slate-100 px-1.5 py-0.5 rounded text-slate-700">
                POST /api/convert/dwg-to-pdf
              </code>
              。接收 <code className="font-mono">multipart/form-data</code> 字段{' '}
              <code className="font-mono">file</code>，返回{' '}
              <code className="font-mono">application/pdf</code> 二进制流。
            </p>
            <div className="flex items-center gap-2">
              <input
                type="url"
                value={dwgUrl}
                onChange={(e) => setDwgUrl(e.target.value)}
                placeholder="使用本地服务时留空"
                className="flex-1 px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
              <button
                type="button"
                onClick={() => void handleTestDwgEndpoint()}
                disabled={testingDwg}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {testingDwg && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>检测连通性</span>
              </button>
            </div>
          </section>

          {/* 3. Local IndexedDB KB Management */}
          <section className="pt-5 border-t border-slate-200 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <Database className="w-4 h-4 text-blue-600" />
                <span>本地知识库持久化存储 (IndexedDB)</span>
              </div>
              <span className="text-xs font-mono tabular-nums text-slate-500">
                当前 {drawingCount} 份档案
              </span>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              已解析图纸的全要素 JSON、缩略图与标准化 PDF 均保存在本地 IndexedDB 中，刷新页面不丢失。
            </p>
            <button
              type="button"
              onClick={() => void handleRestore()}
              disabled={restoring}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors cursor-pointer"
            >
              {restoring ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RotateCcw className="w-3.5 h-3.5" />
              )}
              <span>恢复内置工程示例图纸</span>
            </button>
          </section>

          {dwgTestResult && (
            <div
              className={`flex items-start gap-2 p-3 rounded-md text-xs border ${
                dwgTestResult.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-amber-50 border-amber-200 text-amber-800'
              }`}
            >
              {dwgTestResult.ok ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              )}
              <span>{dwgTestResult.message}</span>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3.5 bg-slate-50 border-t border-slate-200 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 rounded-md transition-colors cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="px-4 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer"
          >
            保存配置
          </button>
        </div>
      </div>
    </div>
  );
};

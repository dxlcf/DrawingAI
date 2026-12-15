import dns from 'dns/promises';
import net from 'net';
import { streamLines } from '../src/lib/progress.ts';
import type { ModelHooks } from './progress.ts';
import type { AssistantMessage, FunctionCall, ToolMessage } from '../src/types/chat.ts';

export interface CustomLlmConfig {
  provider?: 'openai_compatible';
  baseUrl?: string;
  apiKey?: string;
  modelName?: string;
}

// Keep the provider's status separate from the message shown to the user.
export class ModelError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ---------- Outbound URL validation (blocks loopback, private, and link-local/metadata ranges) ----------
function isPrivateOrReservedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
    if (lower.startsWith('fe80:') || lower.startsWith('ff')) return true; // link-local / multicast
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

export async function validateExternalApiUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ModelError(400, '请填写有效的 API Base URL。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ModelError(400, 'API Base URL 格式无效，请填写完整的 http(s):// 地址。');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ModelError(400, '仅支持 http:// 或 https:// 协议的 API 地址。');
  }
  if (parsed.username || parsed.password) {
    throw new ModelError(400, 'URL 中不允许包含内嵌认证信息，请使用独立的 API Key 字段。');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new ModelError(400, '出于网络安全限制，不允许请求本机或内网保留域名地址。');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new ModelError(400, '出于网络安全限制，不允许请求私有网段、环回或元数据 IP 地址。');
    }
    return parsed;
  }

  try {
    const addresses = await dns.lookup(host, { all: true });
    if (!addresses.length || addresses.some((a) => isPrivateOrReservedIp(a.address))) {
      throw new ModelError(400, '目标域名解析至受限私有网络地址，请求已被拒绝。');
    }
  } catch (err) {
    if (err instanceof ModelError) throw err;
    const status = (err as NodeJS.ErrnoException).code === 'ENOTFOUND' ? 400 : 503;
    throw new ModelError(status, `无法解析目标 API 域名 (${host})，请检查 URL 拼写是否正确。`);
  }

  return parsed;
}

function buildChatCompletionsEndpoint(baseUrl: URL): string {
  const path = baseUrl.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '');
  baseUrl.pathname = path + '/chat/completions';
  return baseUrl.toString();
}

// ---------- OpenAI-Compatible Chat Completions Client ----------
type OpenAiMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail?: 'high' | 'low' | 'auto' } }
    >;

export type OpenAiChatMessage = AssistantMessage | ToolMessage | {
  role: 'system' | 'user' | 'assistant';
  content: OpenAiMessageContent;
};

export interface Usage {
  prompt: number;
  completion: number;
  model: string;
}

// Only opt in to an explicit public summary, never raw provider reasoning.
function publicSummary(value: unknown) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter(p => p?.type === 'summary_text' && typeof p.text === 'string').map(p => p.text).join('');
}

export async function readModelStream(
  body: ReadableStream<Uint8Array>,
  onChars?: (n: number) => void,
  onDelta?: (text: string) => void,
  onSummary?: (text: string) => void
) {
  let content = '';
  let model: string | undefined;
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  let ended = false;
  const calls = new Map<number, FunctionCall>();
  for await (const line of streamLines(body)) {
    if (!line.startsWith('data:')) continue;
    const value = line.slice(5).trim();
    if (value === '[DONE]') {
      ended = true;
      break;
    }
    if (!value) continue;
    const part = JSON.parse(value);
    if (part.error) throw new Error('模型输出流异常，请重新解析。');
    if (part.model) model = part.model;
    if (part.usage) usage = part.usage;
    const choice = part.choices?.[0];
    for (const fragment of choice?.delta?.tool_calls ?? []) {
      const index = fragment.index ?? 0;
      if (!Number.isInteger(index) || index < 0 || (fragment.type && fragment.type !== 'function'))
        throw new Error('无法识别的工具调用分片');
      const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (fragment.id) call.id = fragment.id;
      call.function.name += fragment.function?.name ?? '';
      call.function.arguments += fragment.function?.arguments ?? '';
      calls.set(index, call);
    }
    const summary = publicSummary(choice?.delta?.reasoning_summary);
    if (summary) onSummary?.(summary);
    const delta = choice?.delta?.content;
    const text = Array.isArray(delta)
      ? delta.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('')
      : delta;
    if (typeof text === 'string' && text.length) {
      content += text;
      onChars?.(content.length);
      onDelta?.(text);
    }
    if (choice?.finish_reason) ended = true;
  }
  if (!ended || (!content && !calls.size)) throw new Error('模型输出流意外中断，未收到完整结果。');
  const tool_calls = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
  const message = calls.size ? { content: content || null, tool_calls } : { content };
  return { model, usage, choices: [{ message }] };
}

type ChatOptions = ModelHooks & {
  baseUrl: string;
  apiKey: string;
  modelName: string;
  messages: OpenAiChatMessage[];
  expectJson?: boolean;
  maxTokens?: number;
  deterministic?: boolean;
  onDelta?: (text: string) => void;
  onSummary?: (text: string) => void;
};

export async function callOpenAiCompatibleChat(options: ChatOptions): Promise<string> {
  const message = await requestChatCompletion(options);
  if (message.tool_calls) throw new Error('模型返回了未请求的工具调用');
  return message.content?.trim() ?? '';
}

export async function requestChatCompletion(options: ChatOptions & {
  tools?: { type: 'function'; function: { name: string; description: string; parameters: object } }[];
  toolChoice?: 'required' | 'auto';
}): Promise<AssistantMessage> {
  const validatedUrl = await validateExternalApiUrl(options.baseUrl);
  const endpoint = buildChatCompletionsEndpoint(validatedUrl);
  const model = options.modelName.trim();
  const apiKey = options.apiKey.trim();

  if (!model) {
    throw new ModelError(400, '请先在系统设置中填写 Model Name（模型名称）。');
  }
  if (!apiKey) {
    throw new ModelError(400, '请先在系统设置中填写对应模型的 API Key。');
  }

  let streaming = !!(options.onChars || options.onDelta);
  let toolChoice = options.toolChoice;
  const doRequest = async (withJsonMode: boolean) => {
    const body: Record<string, unknown> = {
      model,
      messages: options.messages,
    };
    if (options.tools) {
      body.tools = options.tools;
      if (toolChoice) body.tool_choice = toolChoice;
    }
    if (withJsonMode) {
      body.response_format = { type: 'json_object' };
    }
    if (streaming) {
      body.stream = true;
      if (options.onUsage) body.stream_options = { include_usage: true };
    }
    if (options.deterministic) {
      body.temperature = 0;
      if (/qwen/i.test(model)) body.enable_thinking = false;
    }
    if (typeof options.maxTokens === 'number') {
      body.max_tokens = options.maxTokens;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
      });

      if (!resp.ok) {
        const rawText = await resp.text();
        let detail = rawText.slice(0, 300);
        try {
          const errObj = JSON.parse(rawText);
          detail = errObj?.error?.message || errObj?.message || detail;
        } catch {
          // keep text slice
        }
        return { ok: false as const, status: resp.status, detail };
      }

      const data =
        resp.body && resp.headers.get('content-type')?.includes('text/event-stream')
          ? await readModelStream(resp.body, options.onChars, options.onDelta, options.onSummary)
          : await resp.json();
      options.onUsage?.({
        prompt: Number(data.usage?.prompt_tokens || 0),
        completion: Number(data.usage?.completion_tokens || 0),
        model: data.model || model,
      });
      const message = data?.choices?.[0]?.message;
      const summary = publicSummary(message?.reasoning_summary);
      if (summary) options.onSummary?.(summary);
      const choice = message?.content;
      let content = '';
      if (typeof choice === 'string') {
        content = choice;
      } else if (Array.isArray(choice)) {
        content = choice
          .map((part: { type?: string; text?: string }) =>
            (!part?.type || part.type === 'text' || part.type === 'output_text') && typeof part?.text === 'string' ? part.text : '')
          .join('');
      }
      if (!streaming || !resp.headers.get('content-type')?.includes('text/event-stream')) {
        options.onChars?.(content.length);
      }
      const reply: AssistantMessage = { role: 'assistant', content: choice == null ? null : content };
      if (message?.tool_calls?.length) {
        const ids = new Set<string>();
        reply.tool_calls = message.tool_calls.map((call: FunctionCall) => {
          if (call.type !== 'function' || typeof call.id !== 'string' || !call.id || ids.has(call.id) ||
              typeof call.function?.name !== 'string' || typeof call.function.arguments !== 'string')
            throw new Error('模型返回的工具调用不完整');
          ids.add(call.id);
          return { id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments } };
        });
      }
      return { ok: true as const, reply };
    } finally {
      clearTimeout(timer);
    }
  };

  let result = await doRequest(Boolean(options.expectJson));
  if (!result.ok && options.tools && [400, 422].includes(result.status) && /tool_choice/i.test(result.detail)) {
    toolChoice = undefined;
    options.onRetry?.('网关不支持指定工具选择方式，正在使用默认方式');
    result = await doRequest(false);
  }
  if (
    !result.ok &&
    streaming &&
    [400, 422].includes(result.status) &&
    /stream|include_usage/i.test(result.detail)
  ) {
    streaming = false;
    options.onRetry?.('模型不支持流式响应，正在改用普通请求');
    result = await doRequest(Boolean(options.expectJson));
  }

  // Some OpenAI-compatible gateways/VL models do not support response_format: json_object -> retry once without it
  if (!result.ok && options.expectJson && result.status === 400) {
    const lowerDetail = result.detail.toLowerCase();
    if (
      lowerDetail.includes('response_format') ||
      lowerDetail.includes('json_object') ||
      lowerDetail.includes('unsupported')
    ) {
      options.onRetry?.('模型不支持 JSON 模式，正在以兼容格式重试');
      result = await doRequest(false);
    }
  }

  if (!result.ok) {
    if (result.status === 401 || result.status === 403) {
      throw new ModelError(
        result.status,
        `自定义模型接口鉴权失败 (HTTP ${result.status})，请检查 API Key 是否有效：${result.detail}`
      );
    }
    if (result.status === 404) {
      throw new ModelError(
        result.status,
        `自定义模型接口路径或模型名称不存在 (HTTP 404)，请核对 Base URL 与 Model Name：${result.detail}`
      );
    }
    if (result.status === 429) {
      throw new ModelError(result.status, `自定义模型接口触发限流或配额不足 (HTTP 429)：${result.detail}`);
    }
    throw new ModelError(result.status, `自定义模型接口返回错误 (HTTP ${result.status})：${result.detail}`);
  }

  return result.reply;
}

export function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  // Strip markdown code fences if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    }
    throw new Error('模型返回内容不是合法的 JSON 结构，请确认所选模型支持图像理解与 JSON 输出。');
  }
}

export function resolveOpenAiConfig(llmConfig?: CustomLlmConfig): {
  baseUrl: string;
  apiKey: string;
  modelName: string;
} {
  const baseUrl = llmConfig?.baseUrl?.trim() || process.env.OPENAI_BASE_URL?.trim() || '';
  const sameEndpoint = baseUrl === process.env.OPENAI_BASE_URL?.trim();
  return {
    baseUrl,
    apiKey: llmConfig?.apiKey?.trim() || (sameEndpoint ? process.env.OPENAI_API_KEY?.trim() : '') || '',
    modelName: llmConfig?.modelName?.trim() || (sameEndpoint ? process.env.OPENAI_MODEL_NAME?.trim() || process.env.OPENAI_MODEL?.trim() : '') || '',
  };
}

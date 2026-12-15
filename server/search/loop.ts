import type { ChatListener, FunctionCall, ToolMessage } from '../../src/types/chat.ts';
import type { SearchFilters } from '../../src/types/search.ts';
import { ModelError, requestChatCompletion, type OpenAiChatMessage } from '../model.ts';
import { SearchError } from './filters.ts';
import { toolMarkup } from '../answerGuard.ts';

export interface Plan {
  tools?: string[];
  query?: string;
  filters?: SearchFilters;
  bom?: string;
  ids?: number[];
}

const descriptions = {
  search_structured: '按图号、图名、材料、尺寸等工程条件筛选图纸',
  search_fulltext: '按原文关键词查询图纸',
  search_semantic: '融合关键词与语义检索相关图纸',
  search_visual: '按参考图或外形查找相似图纸',
  get_evidence: '根据前面返回的证据序号核对原文',
  query_bom: '查询装配图、父子关系、待确认明细或多级用量',
  aggregate: '对筛选全集计数或列清单，query 仅用于额外的原文包含条件',
};
const bomModes = ['parents', 'children', 'totals', 'pending', 'assemblies'];
const filters = {
  type: 'object',
  properties: Object.fromEntries([
    ...'number version name material dimension category measure unit fit'.split(' ').map(k => [k, { type: 'string' }]),
    ...'min max quantity upper lower'.split(' ').map(k => [k, { type: 'number' }]),
    ...['flags', 'tableTerms'].map(k => [k, { type: 'array', items: { type: 'string' } }]),
  ]),
  additionalProperties: false,
};
const tools = Object.entries(descriptions).map(([name, description]) => ({
  type: 'function' as const,
  function: {
    name, description,
    parameters: {
      type: 'object',
      properties: name === 'get_evidence'
        ? { ids: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 12 } }
        : name === 'query_bom'
          ? { filters, bom: { type: 'string', enum: bomModes } }
          : { query: { type: 'string' }, filters },
      required: name === 'get_evidence' ? ['ids'] : name === 'query_bom' ? ['bom'] : [],
      additionalProperties: false,
    },
  },
}));

function parseCall(call: FunctionCall): Plan {
  const { name, arguments: args } = call.function;
  if (!Object.hasOwn(descriptions, name)) throw new SearchError('未知检索工具');
  let value;
  try { value = JSON.parse(args); } catch { throw new SearchError('工具参数不是有效 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SearchError('工具参数格式错误');
  const { query = '', filters, ids, bom } = value;
  if (typeof query !== 'string') throw new SearchError('检索词格式错误');
  if (name === 'get_evidence') {
    if (!Array.isArray(ids) || !ids.length || ids.length > 12 || !ids.every(n => Number.isInteger(n) && n > 0))
      throw new SearchError('需要 1 至 12 个有效证据序号');
    return { tools: [name], ids };
  }
  if (name === 'query_bom') {
    if (!bomModes.includes(bom)) throw new SearchError('装配查询类型无效');
    return { tools: [name], query: '', filters, bom };
  }
  return { tools: name === 'aggregate' && query ? [name, 'search_fulltext'] : [name], query, filters };
}

// The same assistant/tool messages drive both the next completion and the UI.
// Never convert internal retrieval steps into synthetic provider calls.
export async function runSearchLoop(options: {
  model: { baseUrl: string; modelName: string; apiKey: string };
  system: string;
  context: unknown;
  signal: AbortSignal;
  notify?: ChatListener;
  isCurrent: () => boolean;
  execute: (plan: Plan, round: number) => Promise<{ observations: unknown[]; warnings: string[]; answer?: string }>;
}) {
  const { model, system, context, signal, notify, execute } = options;
  const input = { role: 'user' as const, content: JSON.stringify(context) };
  const messages: OpenAiChatMessage[] = [{ role: 'system', content: system }, input];
  for (let round = 0; round <= 3; round++) {
    signal.throwIfAborted();
    notify?.({ type: 'turn', round: round + 1, model: model.modelName, input: round ? undefined : input });
    let assistant;
    try {
      assistant = await requestChatCompletion({
        ...model, signal, messages, deterministic: true, maxTokens: 3000,
        tools: round < 3 ? tools : undefined,
        toolChoice: round ? 'auto' : 'required',
        onDelta: notify && (text => notify({ type: 'delta', text })),
        onSummary: notify && (text => notify({ type: 'summary', text })),
        onRetry: notify && (message => notify({ type: 'status', message })),
      });
    } catch (error) {
      if (!round && error instanceof ModelError && [400, 422].includes(error.status) &&
          /tool|function.call/i.test(error.message)) return { compatible: true } as const;
      throw error;
    }
    if (!assistant.tool_calls && toolMarkup.test(assistant.content ?? '')) {
      if (!round) return { compatible: true } as const;
      notify?.({ type: 'local', text: '模型未给出有效正文，改用已查到的证据组织回答。' });
      return { answer: '' };
    }
    messages.push(assistant);
    notify?.({ type: 'assistant', message: assistant });
    if (!assistant.tool_calls) {
      if (!round) return { compatible: true } as const;
      if (!assistant.content?.trim()) throw new SearchError('未收到模型回复，请重试。');
      return { answer: assistant.content.trim() };
    }
    if (round === 3 || assistant.tool_calls.length > 8) throw new SearchError('工具调用超过上限，请缩小查询范围。');
    let verified: string | undefined;
    for (const call of assistant.tool_calls) {
      signal.throwIfAborted();
      let output;
      try {
        if (verified) output = { skipped: '已得到完整核验结果' };
        else {
          output = await execute(parseCall(call), round);
          verified = output.answer;
        }
      } catch (error) {
        if (!(error instanceof SearchError)) throw error;
        output = { error: error.message };
      }
      if (!options.isCurrent()) throw new SearchError('引用的图纸已更新，请重新查询');
      const message: ToolMessage = { role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) };
      messages.push(message);
      notify?.({ type: 'tool', message });
    }
    if (verified) {
      notify?.({ type: 'local', text: '工具已返回完整核验结果，直接使用该结果。' });
      return { answer: verified };
    }
  }
  throw new SearchError('未收到完整的检索结果。');
}

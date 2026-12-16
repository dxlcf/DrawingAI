import { setTimeout as delay } from 'node:timers/promises';
import { validateExternalApiUrl, resolveOpenAiConfig } from '../model.ts';
import type { Channel, SearchModels, SearchScope } from '../../src/types/search.ts';

export const dimensions = { text: 2560, image: 2048 };
export function defaults(): SearchModels {
  return {
    text: process.env.SEARCH_TEXT_MODEL || 'qwen3-embedding-4b',
    image: process.env.SEARCH_IMAGE_MODEL || 'qwen3-vl-embedding-2b',
    rerank: process.env.SEARCH_RERANK_MODEL ?? 'qwen3-vl-reranker-2b',
  };
}

export function connection(models: SearchModels, scope: SearchScope) {
  const fallback = resolveOpenAiConfig();
  const shared = models.connections?.shared;
  const sharedUrl = shared?.baseUrl || fallback.baseUrl;
  const sharedKey = shared?.keyUrl === sharedUrl && shared.apiKey
    ? shared.apiKey : sharedUrl === fallback.baseUrl ? fallback.apiKey : '';
  const local = models.connections?.[scope];
  const baseUrl = local?.baseUrl || sharedUrl;
  const apiKey = local?.keyUrl === baseUrl && local.apiKey
    ? local.apiKey : baseUrl === sharedUrl ? sharedKey : '';
  return { baseUrl, apiKey };
}

type Input = string | { image: string; text?: string };

export function normalize(vector: number[], size: number) {
  if (!Array.isArray(vector) || vector.length !== size || !vector.every(Number.isFinite))
    throw new Error('向量维度或数值无效，预期 ' + size + ' 维');
  const norm = Math.hypot(...vector);
  if (!norm || !Number.isFinite(norm)) throw new Error('向量范数无效');
  return vector.map((n) => n / norm);
}

export class SearchProvider {
  models: SearchModels;
  constructor(models = defaults()) {
    this.models = models;
  }

  async request(scope: Channel | 'rerank', body: object, signal: AbortSignal, background = false) {
    const endpoint = scope === 'rerank' ? 'rerank' : 'embeddings';
    const { baseUrl, apiKey } = connection(this.models, scope);
    if (!baseUrl || !apiKey) throw new Error('请配置检索模型的 URL 和 API Key');
    const url = await validateExternalApiUrl(baseUrl);
    url.pathname =
      url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models|embeddings|rerank)$/, '') +
      '/' +
      endpoint;
    for (let i = 0; ; i++) {
      signal.throwIfAborted();
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(background ? 60000 : 15000)]),
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(() => null);
      signal.throwIfAborted();
      if (response?.ok)
        return response.json().catch(() => {
          throw new Error('模型返回数据无效');
        });
      if (i >= (background ? 2 : 0) || (response && ![408, 429, 500, 502, 503, 504].includes(response.status))) {
        throw new Error(response ? '模型请求失败 (HTTP ' + response.status + ')' : '模型超时或连接失败');
      }
      await delay(2000 * (i + 1), undefined, { signal });
    }
  }

  async embed(kind: Channel, input: Input[], signal: AbortSignal, background = false): Promise<number[][]> {
    if (!input.length) return [];
    const data = await this.request(
      kind,
      { model: this.models[kind], input, encoding_format: 'float' },
      signal,
      background
    );
    if (!Array.isArray(data?.data) || data.data.length !== input.length) throw new Error('返回的向量数量不匹配');
    const result: number[][] = [];
    for (const [i, row] of data.data.entries()) {
      const index = row.index ?? i;
      if (!Number.isInteger(index) || index < 0 || index >= input.length || result[index])
        throw new Error('向量顺序无效');
      result[index] = normalize(row.embedding, dimensions[kind]);
    }
    return result;
  }

  async rerank(query: string, documents: Input[], signal: AbortSignal): Promise<number[]> {
    const top = Math.min(8, documents.length);
    const data = await this.request(
      'rerank',
      {
        model: this.models.rerank,
        query,
        documents,
        top_n: top,
        return_documents: false,
      },
      signal
    );
    const order: number[] = data?.results?.map((r: { index: number }) => r.index);
    if (
      !order?.length ||
      new Set(order).size !== top ||
      order.length !== top ||
      order.some((i) => !Number.isInteger(i) || i < 0 || i >= documents.length)
    )
      throw new Error('重排结果无效');
    return order;
  }

  async test(signal: AbortSignal) {
    const { createCanvas } = await import('@napi-rs/canvas');
    const canvas = createCanvas(224, 224);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'blue';
    ctx.fillRect(0, 0, 224, 224);
    const image = canvas.toDataURL('image/png');
    const [text] = await this.embed('text', ['蓝色方块'], signal);
    const [visual] = await this.embed('image', [{ image }], signal);
    await this.embed('image', ['蓝色方块'], signal);
    if (this.models.rerank) await this.rerank('蓝色方块', [{ image, text: '蓝色方块' }], signal);
    return { text: text.length, image: visual.length, rerank: !!this.models.rerank };
  }
}

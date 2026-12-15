import type { Channel } from '../../src/types/search.ts';
import { dimensions } from './providers.ts';

export interface VectorPoint {
  id: string;
  vector: number[];
  payload: {
    library: string;
    project: string;
    drawing: string;
    page: number;
    page_id: string;
    version: string;
    chunk: string;
    evidence: string[];
    kind: string;
    region: string;
    model: string;
    hash: string;
  };
}
export interface VectorMatch {
  id: string;
  score: number;
  payload: VectorPoint['payload'];
}
const indexes = {
  library: 'keyword',
  project: 'keyword',
  drawing: 'keyword',
  page: 'integer',
  page_id: 'keyword',
  kind: 'keyword',
  model: 'keyword',
  hash: 'keyword',
};

export class Qdrant {
  private url: string;
  private key: string;
  private prefix: string;
  constructor(options: { url?: string; key?: string; prefix?: string } = {}) {
    this.url = (options.url || process.env.QDRANT_URL || 'http://127.0.0.1:6333').replace(/\/+$/, '');
    this.key = options.key ?? process.env.QDRANT_API_KEY ?? '';
    this.prefix = options.prefix || 'drawing';
  }

  async call(kind: Channel, path: string, method = 'GET', body?: object, signal?: AbortSignal) {
    const res = await fetch(this.url + '/collections/' + this.prefix + '_' + kind + '_v1' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]),
      headers: { 'Content-Type': 'application/json', ...(this.key ? { 'api-key': this.key } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }).catch(() => {
      throw new Error('无法连接 Qdrant，请检查服务状态');
    });
    if (res.status === 404 && method === 'GET' && !path) return null;
    if (!res.ok) throw new Error('Qdrant 请求失败 (HTTP ' + res.status + ')');
    return (await res.json()).result;
  }

  async ensure(signal: AbortSignal) {
    const created: Channel[] = [];
    for (const kind of ['text', 'image'] as const) {
      const info = await this.call(kind, '', 'GET', undefined, signal);
      if (!info) {
        await this.call(
          kind,
          '',
          'PUT',
          { vectors: { size: dimensions[kind], distance: 'Cosine' }, hnsw_config: { m: 16, ef_construct: 100 } },
          signal
        );
        created.push(kind);
      } else {
        const vectors = info.config?.params?.vectors;
        if (vectors?.size !== dimensions[kind] || vectors.distance !== 'Cosine')
          throw new Error('Qdrant ' + kind + ' 集合维度或距离配置不匹配');
      }
      for (const [field_name, field_schema] of Object.entries(indexes)) {
        if (!info?.payload_schema?.[field_name])
          await this.call(kind, '/index?wait=true', 'PUT', { field_name, field_schema }, signal);
      }
    }
    return created;
  }

  async write(kind: Channel, points: VectorPoint[], signal: AbortSignal) {
    if (points.length) await this.call(kind, '/points?wait=true', 'PUT', { points }, signal);
  }
  async remove(kind: Channel, ids: string[], signal: AbortSignal) {
    if (ids.length) await this.call(kind, '/points/delete?wait=true', 'POST', { points: ids }, signal);
  }
  async read(kind: Channel, ids: string[], signal: AbortSignal, vectors = true): Promise<VectorPoint[]> {
    if (!ids.length) return [];
    return this.call(kind, '/points', 'POST', { ids, with_vector: vectors, with_payload: true }, signal);
  }

  // Explicitly selected backup only. Never widen the scope of a user query.
  async fromBackup(
    kind: Channel,
    scope: { library: string; project: string; model: string },
    inputs: { drawing: string; hash: string }[],
    signal: AbortSignal
  ): Promise<VectorPoint[]> {
    const must = Object.entries(scope).map(([key, value]) => ({ key, match: { value } }));
    const should = inputs.map(({ drawing, hash }) => ({
      must: [
        { key: 'drawing', match: { value: drawing } },
        { key: 'hash', match: { value: hash } },
      ],
    }));
    const result = await this.call(
      kind,
      '/points/scroll',
      'POST',
      {
        filter: { must, should },
        limit: Math.max(32, inputs.length * 4),
        with_vector: true,
        with_payload: true,
      },
      signal
    );
    return result.points;
  }
  async query(
    kind: Channel,
    vector: number[],
    scope: { library: string; project: string; model: string },
    pages: string[],
    limit: number,
    signal: AbortSignal
  ): Promise<VectorMatch[]> {
    if (!pages.length) return [];
    const must = Object.entries(scope).map(([key, value]) => ({ key, match: { value } }));
    const result = await this.call(
      kind,
      '/points/query/groups',
      'POST',
      {
        query: vector,
        group_by: 'page_id',
        group_size: 2,
        limit,
        filter: { must: [...must, { key: 'page_id', match: { any: pages } }] },
        with_payload: true,
        with_vector: false,
      },
      signal
    );
    return result.groups.flatMap((g: { hits: VectorMatch[] }) => g.hits);
  }
}

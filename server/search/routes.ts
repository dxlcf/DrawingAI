import express, { type Express, type Request, type Response } from 'express';
import type { DrawingStore } from '../drawingStore.ts';
import type { SearchModels } from '../../src/types/search.ts';
import { SearchIndexer } from './indexer.ts';
import { SearchEngine } from './engine.ts';
import { connection, SearchProvider } from './providers.ts';
import { SearchError } from './filters.ts';
import { chatHandler } from '../chat.ts';
import { ModelError, validateExternalApiUrl } from '../model.ts';

const scopes = ['shared', 'text', 'image', 'rerank'] as const;

export function publicModels({ text, image, rerank, connections }: SearchModels) {
  return { text, image, rerank, connections: Object.fromEntries(scopes.map(scope => {
    const item = connections?.[scope];
    return [scope, { baseUrl: item?.baseUrl || '', hasKey: !!item?.apiKey }];
  })) };
}

export async function validateModels(v: SearchModels, previous: SearchModels) {
  if (
    !v ||
    ![v.text, v.image, v.rerank].every((s) => typeof s === 'string' && /^[\w:./-]{0,160}$/.test(s)) ||
    !v.text ||
    !v.image
  )
    throw new SearchError('请检查模型 ID');
  const connections: NonNullable<SearchModels['connections']> = {};
  const models = { text: v.text, image: v.image, rerank: v.rerank, connections };
  for (const scope of scopes) {
    const input = v.connections?.[scope];
    const old = previous.connections?.[scope];
    if (!input) {
      connections[scope] = old;
      continue;
    }
    if (typeof input.baseUrl !== 'string' || typeof (input.apiKey ?? '') !== 'string')
      throw new SearchError('请检查检索模型地址和密钥');
    const baseUrl = input.baseUrl.trim();
    if (baseUrl) {
      try {
        const url = await validateExternalApiUrl(baseUrl);
        if (url.search || url.hash) throw new Error();
      } catch {
        throw new SearchError('请填写有效的 API Base URL，不含认证信息、查询参数或片段');
      }
    }
    connections[scope] = { baseUrl };
    const { baseUrl: target } = connection(models, scope);
    const apiKey = input.apiKey?.trim() || (!input.clearKey && old?.apiKey);
    if (apiKey) {
      if (!target || (!input.apiKey?.trim() && old?.keyUrl !== target))
        throw new SearchError('地址已更改或为空，请重新填写或清除对应的 API Key');
      connections[scope] = { baseUrl, apiKey, keyUrl: target };
    }
    if (baseUrl && !connection(models, scope).apiKey)
      throw new SearchError('请为新的检索模型地址填写 API Key');
  }
  return models;
}

export function mountSearch(app: Express, library: DrawingStore, index = new SearchIndexer(library.search)) {
  const engine = new SearchEngine(index);
  const { store } = index;
  function handler(fn: (req: Request, project: string, signal: AbortSignal) => unknown) {
    return async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      if (req.get('X-Drawing-Library') !== 'shared') return void res.sendStatus(403);
      const project = String(req.params.id || req.body?.projectId || '');
      if (
        (req.params.id || req.body?.mode === 'search') &&
        !store.db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)
      )
        return void res.status(404).json({ error: '找不到该项目' });
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        const data = await fn(req, project, controller.signal);
        if (!controller.signal.aborted) res.json(data);
      } catch (e) {
        if (controller.signal.aborted) return;
        if (e instanceof SearchError) res.status(400).json({ error: e.message });
        else if (e instanceof ModelError)
          res.status(e.status).json({ error: '问答模型请求失败，请检查模型配置或稍后重试' });
        else {
          const message =
            e instanceof Error && /^(模型请求失败|模型超时|向量维度|重排结果|请配置检索模型)/.test(e.message)
              ? e.message
              : '检索服务暂时不可用，请检查模型及索引状态';
          res.status(502).json({ error: message });
        }
      }
    };
  }
  app.get(
    '/api/search/health',
    handler(() => ({
      online: index.online,
      message: index.message,
      models: publicModels(store.models),
      configured: (['text', 'image', 'rerank'] as const).every(scope =>
        !store.models[scope] || !!connection(store.models, scope).apiKey),
    }))
  );
  app.post(
    '/api/search/models/test',
    handler(async (req, _, signal) => new SearchProvider(await validateModels(req.body, store.models)).test(signal))
  );
  app.put(
    '/api/search/models',
    handler(async (req) => {
      const previous = store.models;
      const models = await validateModels(req.body, previous);
      if (previous !== store.models) throw new SearchError('检索配置已更新，请重新打开设置');
      index.configure(models);
      return { models: publicModels(models) };
    })
  );
  const path = '/api/projects/:id/search';
  app.get(
    path + '/index',
    handler((_, id) => index.status(id))
  );
  app.post(
    path + '/index',
    handler((req, id) => {
      const action = req.body?.action;
      if (!['enable', 'pause', 'resume', 'rebuild', 'retry'].includes(action))
        throw new SearchError('索引操作无效');
      index.action(id, action);
      return index.status(id);
    })
  );
  app.post(
    path + '/reference',
    handler((req, id, signal) => engine.reference(id, req.body?.image, signal))
  );
  app.post(
    path,
    handler((req, id, signal) => engine.search(id, req.body || {}, signal))
  );
  app.post('/api/ai/rag-chat', chatHandler(engine, library));
  index.start();
  return index;
}

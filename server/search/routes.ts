import express, { type Express, type Request, type Response } from 'express';
import type { DrawingStore } from '../drawingStore.ts';
import type { SearchModels } from '../../src/types/search.ts';
import { SearchIndexer } from './indexer.ts';
import { SearchEngine } from './engine.ts';
import { SearchProvider } from './providers.ts';
import { SearchError } from './filters.ts';
import { askSearch } from './agent.ts';
import { ModelError } from '../model.ts';

function validateModels(v: SearchModels) {
  if (
    !v ||
    ![v.text, v.image, v.rerank].every((s) => typeof s === 'string' && /^[\w:./-]{0,160}$/.test(s)) ||
    !v.text ||
    !v.image
  )
    throw new SearchError('请检查模型 ID');
  return { text: v.text, image: v.image, rerank: v.rerank };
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
            e instanceof Error && /^(模型请求失败|模型超时|向量维度|重排结果|请配置服务端)/.test(e.message)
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
      models: store.models,
      configured: !!(process.env.OPENAI_BASE_URL && process.env.OPENAI_API_KEY),
    }))
  );
  app.post(
    '/api/search/models/test',
    handler((req, _, signal) => new SearchProvider(validateModels(req.body)).test(signal))
  );
  app.put(
    '/api/search/models',
    handler((req) => {
      const models = validateModels(req.body);
      index.configure(models);
      return { models };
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
  const chat = handler((req, id, signal) => {
    if (typeof req.body.query !== 'string' || !req.body.query.trim()) throw new SearchError('请输入问题');
    return askSearch(engine, id, () => library.projects.graph(id), req.body, signal);
  });
  app.post('/api/ai/rag-chat', (req, res, next) => (req.body?.mode === 'search' ? chat(req, res) : next()));
  index.start();
  return index;
}

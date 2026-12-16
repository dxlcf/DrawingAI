import { SHARED } from './drawingStore.ts';
import express, { type Express } from 'express';
import multer from 'multer';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Submission } from '../src/lib/parseQueue.ts';
import type { Analyze, WorkItem } from './prepare.ts';
import { discardFiles, QueueError, TaskQueue } from './taskQueue.ts';

function parseSubmission(raw: string, files: Express.Multer.File[]): { items: WorkItem[]; retry: boolean } {
  const { inputs, settings, retry } = JSON.parse(raw) as Submission;
  const model = settings?.llm;
  if (!Array.isArray(inputs) || !inputs.length || !model ||
      model.provider !== 'openai_compatible' ||
      ![model.apiKey, model.baseUrl, model.modelName].every((s) => typeof s === 'string')) {
    throw new QueueError('请检查任务及模型配置。');
  }
  let index = 0;
  const items = inputs.map((input) => {
    if (!input || typeof input.drawingId !== 'string' || !/^[\w-]{1,150}$/.test(input.drawingId) ||
        typeof input.fileName !== 'string' || !input.fileName || input.fileName.length > 512 ||
        !['dwg', 'dxf', 'pdf', 'image', 'preview'].includes(input.format) ||
        !Number.isInteger(input.page) || input.page < 1 ||
        typeof input.paired !== 'boolean' || (input.paired && input.format !== 'dwg') ||
        (input.dxfTextContext !== undefined && typeof input.dxfTextContext !== 'string')) {
      throw new QueueError('图纸任务参数无效。');
    }
    if (input.storedSheet === true) return { input, settings, files: [] };
    const list = files.slice(index, index + (input.paired ? 2 : 1));
    index += input.paired ? 2 : 1;
    if (list.some((file) => !file.size)) throw new QueueError('无法解析空文件。');
    return { input, settings, files: list.map((f) => f.path) };
  });
  if (index !== files.length) throw new QueueError('图纸与上传文件数量不匹配。');
  return { items, retry: retry === true };
}

export function mountParseTasks(app: Express, analyze: Analyze, describe: (error: unknown) => string) {
  const project = createHash('sha256').update(import.meta.url.split('?')[0]).digest('hex').slice(0, 16);
  const root = process.env.DRAWINGAI_DATA_DIR || join(homedir(), '.drawingai', project);
  const incoming = join(root, 'incoming');
  mkdirSync(incoming, { recursive: true, mode: 0o700 });
  const queue = new TaskQueue(join(root, 'tasks.sqlite'), analyze, describe);
  app.use('/api/drawings', queue.library.routes());
  app.use('/api/projects', queue.library.projects.routes(() => queue.pump()));
  const upload = multer({
    dest: incoming, limits: { fileSize: 50 * 1048576, fields: 1, fieldSize: 8 * 1048576 },
  }).array('files');
  const router = express.Router();

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const token = req.get('X-Drawing-Library');
    if (token === SHARED) {
      res.locals.owner = SHARED;
      return next();
    }
    if (!token || !/^[a-f0-9]{64}$/.test(token)) {
      res.status(401).json({ error: '缺少图纸库标识。' });
      return;
    }
    res.locals.owner = createHash('sha256').update(token).digest('hex');
    next();
  });

  router.get('/', (_req, res) => { res.json(queue.snapshot(res.locals.owner)); });
  router.put('/concurrency', (req, res) => {
    queue.configure(req.body?.concurrency);
    res.json({ concurrency: req.body.concurrency });
  });
  router.post('/', (req, res, next) => {
    upload(req, res, (err) => {
      const files = req.files as Express.Multer.File[] || [];
      if (err) {
        res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
          .json({ error: err.code === 'LIMIT_FILE_SIZE' ? '单个任务文件不能超过 50 MB。' : '任务文件未完整上传。' });
        return;
      }
      try {
        const { items, retry } = parseSubmission(req.body.manifest, files);
        queue.submit(res.locals.owner, items, retry);
      } catch (error) {
        discardFiles(files.map((f) => f.path));
        next(error);
        return;
      }
      res.status(202).json(queue.snapshot(res.locals.owner));
    });
  });
  router.get('/:id/result', (req, res) => {
    const result = queue.result(res.locals.owner, req.params.id);
    if (typeof result !== 'string') return void res.sendStatus(404);
    res.type('application/json').send(result);
  });
  router.get('/:id/preview', (req, res) => {
    const page = queue.preview(res.locals.owner, req.params.id);
    if (!page) return void res.sendStatus(404);
    res.json(page);
  });
  router.post('/:id/ack', (req, res) => {
    queue.acknowledge(res.locals.owner, req.params.id);
    res.sendStatus(204);
  });
  router.post('/:id/stop', (req, res) => {
    queue.cancel(res.locals.owner, req.params.id);
    res.sendStatus(204);
  });
  router.delete('/drawing/:id', (req, res) => {
    queue.forget(res.locals.owner, req.params.id);
    res.sendStatus(204);
  });
  const handleError: express.ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof QueueError) res.status(409).json({ error: err.message });
    else if (err instanceof SyntaxError) res.status(400).json({ error: '任务参数格式无效。' });
    else res.status(500).json({ error: '后端任务存储异常，请检查磁盘空间与目录权限。' });
  };
  router.use(handleError);
  app.use('/api/parse-tasks', router);
  return queue;
}

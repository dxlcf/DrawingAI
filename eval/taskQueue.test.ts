import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { createCanvas } from '@napi-rs/canvas';
import { jsPDF } from 'jspdf';
import { prepareDrawing, type Analyze } from '../server/prepare.ts';
import { analyzeBaseline } from '../server/extraction.ts';
import { callOpenAiCompatibleChat, ModelError } from '../server/model.ts';
import { Progress } from '../server/progress.ts';
import { mountParseTasks } from '../server/taskRoutes.ts';
import { DrawingStore } from '../server/drawingStore.ts';
import { TaskQueue } from '../server/taskQueue.ts';
import { createEmptyExtraction, type AppSettings } from '../src/types/drawing.ts';
import type { TaskInput, TaskSnapshot } from '../src/lib/parseQueue.ts';

const settings: AppSettings = {
  llm: { provider: 'openai_compatible', baseUrl: '', apiKey: 'test-only-key', modelName: 'local' },
};
const png = createCanvas(12, 10).toBuffer('image/png');
const input = (id: string): TaskInput => ({
  drawingId: id, fileName: id + '.png', format: 'image', paired: false, page: 1,
});
const describe = (error: unknown) => (error as Error).message;

async function until(predicate: () => boolean | Promise<boolean>) {
  const end = performance.now() + 5000;
  while (!await predicate()) {
    if (performance.now() > end) assert.fail('等待任务状态超时');
    await delay(10);
  }
}

test('后端队列独立执行、动态调整并发、按图纸库隔离并支持停止和重试', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'drawingai-tasks-'));
  const prior = process.env.DRAWINGAI_DATA_DIR;
  process.env.DRAWINGAI_DATA_DIR = root;
  const releases = new Set<string>();
  const started: string[] = [];
  const analyze: Analyze = async ({ fileName }, progress) => {
    return progress.run('vision', '读取中', async ({ signal }) => {
      started.push(fileName);
      while (!releases.has(fileName)) await delay(5, undefined, { signal });
      if (fileName === 'c.png' && started.filter((f) => f === fileName).length === 1) throw new ModelError(401, '鉴权失败');
      return createEmptyExtraction();
    }, () => '已解析');
  };
  const app = express();
  app.use(express.json());
  let queue = mountParseTasks(app, analyze, describe);
  const token = 'a'.repeat(64);
  const owner = createHash('sha256').update(token).digest('hex');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (prior === undefined) delete process.env.DRAWINGAI_DATA_DIR;
    else process.env.DRAWINGAI_DATA_DIR = prior;
    server.close();
    for (const id of ['a', 'b', 'c', 'd', 'e']) releases.add(id + '.png');
    await until(() => !queue.snapshot(owner).jobs.some((j) => ['running', 'queued'].includes(j.status)));
    queue.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/api/parse-tasks';
  function call(path = '', method = 'GET', body?: FormData | string, key = token) {
    const headers = new Headers({ 'X-Drawing-Library': key });
    if (typeof body === 'string') headers.set('Content-Type', 'application/json');
    return fetch(url + path, { method, body, headers });
  }
  function submit(ids: string[], retry = false) {
    const form = new FormData();
    for (const id of ids) form.append('files', new Blob([new Uint8Array(png)]), id + '.png');
    form.append('manifest', JSON.stringify({ inputs: ids.map(input), settings, retry }));
    return call('', 'POST', form);
  }
  const list = async (): Promise<TaskSnapshot> => (await call()).json();
  const configure = (concurrency: number) => call('/concurrency', 'PUT', JSON.stringify({ concurrency }));
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await list()).concurrency, 1);
  assert.ok((await configure(100)).ok);
  for (const value of [0, 1.5, 101]) assert.equal((await configure(value)).status, 409);
  assert.equal((await list()).concurrency, 100);
  assert.ok((await configure(1)).ok);
  const res = await submit(['a', 'b', 'c', 'd', 'e']);
  assert.equal(res.status, 202);
  const submitted: TaskSnapshot = await res.json();
  const [a, b, c, d, e] = submitted.jobs;
  assert.deepEqual(submitted.jobs.map((j) => j.status), ['running', 'queued', 'queued', 'queued', 'queued']);
  assert.equal((await submit(['extra', 'b'])).status, 409);
  assert.equal((await list()).jobs.length, 5);
  assert.equal((await call('/drawing/a', 'DELETE')).status, 409);
  const other = 'b'.repeat(64);
  assert.deepEqual((await (await call('', 'GET', undefined, other)).json()).jobs, []);
  assert.equal((await call('/' + a.id + '/stop', 'POST', undefined, other)).status, 409);
  assert.equal((await call('/' + e.id + '/stop', 'POST')).status, 204);
  await until(() => started.length === 1);
  assert.equal((await configure(2)).status, 200);
  await until(() => started.length === 2);
  const live = await list();
  assert.equal(live.jobs[1].id, b.id);
  assert.equal(live.jobs[1].trace?.steps.find((s) => s.id === 'vision')?.status, 'running');
  assert.ok(!JSON.stringify(live).includes(settings.llm.apiKey));
  assert.equal((await call('/' + a.id + '/preview', 'GET', undefined, other)).status, 404);
  assert.equal((await call('/' + a.id + '/preview')).status, 200);
  assert.equal((await configure(1)).status, 200);
  releases.add('a.png');
  await until(async () => (await list()).jobs[0].needsSync);
  assert.deepEqual((await list()).jobs.map((j) => j.status), ['done', 'running', 'queued', 'queued']);
  releases.add('b.png');
  releases.add('c.png');
  // No browser connection or progress polling is required to advance the queue.
  await until(() => started.includes('d.png'));
  assert.deepEqual(started, ['a.png', 'b.png', 'c.png', 'd.png']);
  assert.equal((await call('/' + d.id + '/stop', 'POST')).status, 204);
  await until(async () => (await list()).jobs[3].status === 'stopped');
  assert.equal((await call('/' + a.id + '/result', 'GET', undefined, other)).status, 404);
  assert.equal((await (await call('/' + c.id + '/result')).json()).trace.error, '鉴权失败');
  assert.equal((await submit(['c'], true)).status, 409);
  await call('/' + c.id + '/ack', 'POST');
  assert.equal((await call('/' + c.id + '/result')).status, 404);
  assert.equal((await submit(['c'], true)).status, 202);
  await until(async () => (await list()).jobs.at(-1)?.status === 'done');
  const retried = (await list()).jobs.at(-1)!;
  assert.equal(retried.batch, a.batch);
  assert.notEqual(retried.id, c.id);
  assert.equal((await call('/drawing/d', 'DELETE')).status, 204);
  assert.equal((await configure(3)).status, 200);
  queue.close();
  queue = new TaskQueue(join(root, 'tasks.sqlite'), analyze, describe);
  const state = queue.snapshot(owner);
  assert.equal(state.concurrency, 3);
  assert.equal(state.jobs.length, 3);
  assert.ok(state.jobs.every((j) => j.needsSync && j.status === 'done'));
  assert.equal(JSON.parse(String(queue.result(owner, a.id))).trace.status, 'done');
});

async function retryQueue(t: TestContext, ids: string[], analyze: Analyze) {
  const root = await mkdtemp(join(tmpdir(), 'drawingai-retry-'));
  const items = ids.map((id) => ({ input: input(id), settings, files: [join(root, id)] }));
  for (const item of items) await writeFile(item.files[0], png);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const path = join(root, 'tasks.sqlite');
  const queue = new TaskQueue(path, analyze, describe);
  t.after(async () => {
    queue.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const jobs = () => queue.snapshot('owner').jobs;
  queue.submit('owner', items, false);
  return { queue, jobs, items, path };
}

test('请求失败后自动让出并发名额，沿用原文件、任务和批次，仅同步最终结果', async (t) => {
  const calls: string[] = [];
  let first: Progress | undefined;
  const { queue, jobs, items } = await retryQueue(t, ['a', 'b'], async ({ fileName }, progress) => {
    calls.push(fileName);
    if (calls.length === 1) {
      first = progress;
      progress.emit({ type: 'layout', regions: [] });
      throw new TypeError('fetch failed');
    }
    return createEmptyExtraction();
  });
  const [original] = jobs();
  await until(() => jobs()[1].status === 'done');
  const [waiting] = jobs();
  assert.deepEqual(calls, ['a.png', 'b.png']);
  assert.ok(first?.signal.aborted);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.firstStartedAt, original.trace?.startedAt);
  assert.deepEqual(waiting.retry, { number: 1, seconds: 5 });
  assert.equal(waiting.needsSync, false);
  assert.equal(waiting.layout, undefined);
  assert.equal(queue.preview('owner', original.id), undefined);
  assert.equal(queue.result('owner', original.id), null);
  assert.ok(existsSync(items[0].files[0]));
  assert.throws(() => queue.submit('owner', [items[0]], true), /正在处理/);
  assert.throws(() => queue.forget('owner', 'a'), /请先/);
  assert.throws(() => queue.cancel('other', original.id), /不存在/);

  t.mock.timers.tick(4999);
  assert.equal(jobs()[0].retry?.seconds, 1);
  t.mock.timers.tick(1);
  assert.equal(jobs()[0].trace?.autoRetries, 1);
  await until(() => jobs()[0].needsSync);
  assert.deepEqual(calls, ['a.png', 'b.png', 'a.png']);
  assert.equal(jobs()[0].id, original.id);
  assert.equal(jobs()[0].batch, original.batch);
  assert.equal(jobs()[0].status, 'done');
  const output = JSON.parse(String(queue.result('owner', original.id)));
  assert.equal(output.trace.autoRetries, 1);
  assert.equal(output.trace.startedAt, original.trace?.startedAt);
  assert.equal(output.trace.retryWaitMs, 5000);
  assert.ok(output.page.imageDataUrl);
  await until(() => !existsSync(items[0].files[0]));
});

test('限流和超时逐次延长等待，重试两次后保留最后的错误和失败步骤', async (t) => {
  let calls = 0;
  const { queue, jobs, items } = await retryQueue(t, ['a'], async (_, progress) =>
    progress.run('vision', '识别中', () => {
      calls++;
      if (calls === 1) throw new ModelError(429, '限流');
      if (calls === 2) throw new DOMException('timeout', 'AbortError');
      throw new ModelError(503, '服务不可用');
    }, () => '已解析'));
  const id = jobs()[0].id;
  await until(() => jobs()[0].retry?.number === 1);
  t.mock.timers.tick(5000);
  await until(() => jobs()[0].retry?.number === 2);
  assert.equal(jobs()[0].retry?.seconds, 15);
  assert.equal(jobs()[0].needsSync, false);
  t.mock.timers.tick(15000);
  await until(() => jobs()[0].needsSync);
  t.mock.timers.tick(60000);
  assert.equal(calls, 3);
  assert.equal(jobs()[0].status, 'error');
  const { trace } = JSON.parse(String(queue.result('owner', id)));
  assert.equal(trace.autoRetries, 2);
  assert.equal(trace.error, '服务不可用');
  assert.equal(trace.steps.find((s: { id: string }) => s.id === 'vision').status, 'error');
  await until(() => !existsSync(items[0].files[0]));
});

test('停止等待重试的任务会取消调度，配置错误和损坏的文件直接结束', async (t) => {
  const calls: string[] = [];
  const { queue, jobs, items } = await retryQueue(t, ['a', 'b'], async ({ fileName }) => {
    calls.push(fileName);
    if (fileName === 'a.png') throw new SyntaxError('模型输出不完整');
    throw new ModelError(400, '模型配置错误');
  });
  await until(() => jobs()[1].needsSync);
  assert.equal(jobs()[1].status, 'error');
  const [waiting] = jobs();
  assert.ok(waiting.retry);
  const bad = items[0].files[0] + '-invalid';
  await writeFile(bad, 'invalid image');
  queue.submit('owner', [{ input: input('bad'), settings, files: [bad] }], false);
  await until(() => jobs()[2].needsSync);
  assert.equal(jobs()[2].status, 'error');
  queue.cancel('owner', waiting.id);
  assert.equal(jobs()[0].status, 'stopped');
  assert.equal(jobs()[0].needsSync, true);
  const output = JSON.parse(String(queue.result('owner', waiting.id)));
  assert.equal(output.trace.steps[0].status, 'done');
  t.mock.timers.tick(60000);
  assert.deepEqual(calls, ['a.png', 'b.png']);
  await until(() => !existsSync(items[0].files[0]));
});

test('重试到期仍然遵守并发上限和实际排队顺序', async (t) => {
  const calls: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  const { queue, jobs } = await retryQueue(t, ['a', 'b', 'c'], async ({ fileName }) => {
    calls.push(fileName);
    if (calls.length === 1) throw new Error('暂时失败');
    if (fileName === 'b.png') await hold;
    return createEmptyExtraction();
  });
  await until(() => calls.length === 2);
  t.mock.timers.tick(5000);
  const [a, b, c] = jobs();
  assert.equal(b.status, 'running');
  assert.equal(c.queuePosition, 1);
  assert.equal(a.queuePosition, 2);
  assert.deepEqual(a.retry, { number: 1, seconds: 0 });
  queue.configure(2);
  await until(() => jobs()[0].status === 'done');
  assert.deepEqual(calls, ['a.png', 'b.png', 'c.png', 'a.png']);
  release();
  await until(() => jobs()[1].status === 'done');
});

test('等待中关闭服务会取消唤醒，重启后不重复调用模型', async (t) => {
  let calls = 0;
  const analyze: Analyze = async () => {
    calls++;
    throw new Error('连接中断');
  };
  const { queue, jobs, path, items } = await retryQueue(t, ['a'], analyze);
  await until(() => !!jobs()[0].retry);
  const id = jobs()[0].id;
  queue.close();
  const recovered = new TaskQueue(path, analyze, describe);
  try {
    t.mock.timers.tick(60000);
    assert.equal(calls, 1);
    assert.match(JSON.parse(String(recovered.result('owner', id))).trace.error, /服务已重启/);
    await until(() => !existsSync(items[0].files[0]));
  } finally {
    recovered.close();
  }
});

test('模型接口保留 HTTP 状态，重试判断不受错误详情中的数字影响', async (t) => {
  let status = 401;
  t.mock.method(globalThis, 'fetch', async () => new Response('upstream 429 403', { status }));
  const request = () => callOpenAiCompatibleChat({
    baseUrl: 'https://192.0.2.1/v1', apiKey: 'test-only', modelName: 'test', messages: [],
  });
  for (status of [401, 403, 404, 429, 503]) {
    await assert.rejects(request, { status });
  }
});

test('服务重启将未结束的任务标为可重试，不自动重复调用模型', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'drawingai-restart-'));
  const path = join(root, 'tasks.sqlite');
  let calls = 0;
  const paused: Analyze = () => {
    calls++;
    return new Promise(() => {});
  };
  const items = ['first', 'second'].map((id) => ({ input: input(id), settings, files: [join(root, id)] }));
  for (const item of items) await writeFile(item.files[0], png);
  const first = new TaskQueue(path, paused, describe);
  first.submit('owner', items, false);
  await until(() => calls === 1);
  first.close();
  const recovered = new TaskQueue(path, paused, describe);
  t.after(async () => {
    recovered.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const { jobs } = recovered.snapshot('owner');
  assert.deepEqual(jobs.map((j) => j.status), ['error', 'error']);
  for (const job of jobs) {
    const output = JSON.parse(String(recovered.result('owner', job.id)));
    assert.match(output.trace.error, /服务已重启/);
  }
  assert.equal(calls, 1);
});

test('后端从 PDF 指定页、DXF 和配对文件生成模型输入', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'drawingai-render-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const pdf = new jsPDF({ format: [60, 60] });
  pdf.text('Page 1', 5, 10);
  pdf.addPage();
  pdf.text('Page 2', 5, 10);
  pdf.text('50,10', 35, 45, { angle: 90 });
  const file = join(root, 'drawing');
  await writeFile(file, new Uint8Array(pdf.output('arraybuffer')));
  const output = await prepareDrawing({
    input: { ...input('pdf'), fileName: 'drawing.pdf', format: 'pdf', page: 2 }, settings, files: [file],
  }, new Progress());
  assert.equal(output.data.pageCount, 2);
  assert.equal(output.data.activePage, 2);
  assert.match(output.analysis.imageBase64, /^data:image\/png;base64,/);
  assert.ok(!('geometry' in output.data));
  const { geometry } = output.analysis;
  assert.ok(geometry);
  assert.deepEqual(geometry.texts.map(t => t.text), ['Page 2', '50,10']);
  const [top, left, bottom, right] = geometry.texts[1].box;
  assert.ok(top < 600 && left > 480 && right < 620 && bottom >= 750 && bottom - top > right - left);
  const provider = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const prompt = JSON.parse(String(init.body)).messages[1].content[0].text;
    assert.match(prompt, /50,10/);
    assert.doesNotMatch(prompt, /Page 1/);
    const content = JSON.stringify({ semantic_dimensions: [{
      value: '50,10', numeric_value: 5010, box_2d: [480, 560, 530, 630], pdf_ref: 1,
    }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const aligned = await analyzeBaseline({ geometry, imageDataUrl: output.analysis.imageBase64 },
    { baseUrl: 'https://192.0.2.1/v1', apiKey: 'test-only', modelName: 'test' });
  assert.equal(provider.mock.callCount(), 1);
  assert.deepEqual(aligned.semantic_dimensions[0].box_2d, geometry.texts[1].box);
  assert.equal(aligned.semantic_dimensions[0].numeric_value, 50.1);
  provider.mock.restore();

  await writeFile(file, ['0','SECTION','2','ENTITIES','0','LINE','10','1','20','2','11','9','21','8',
    '0','TEXT','10','1','20','2','40','1','1','A-01','0','ENDSEC','0','EOF'].join('\n'));
  const dxf = await prepareDrawing({
    input: { ...input('dxf'), fileName: 'drawing.dxf', format: 'dxf' }, settings, files: [file],
  }, new Progress());
  assert.match(dxf.analysis.dxfTextContext!, /A-01/);

  await writeFile(file, 'AC1024');
  await writeFile(file + '.png', png);
  const pair = await prepareDrawing({
    input: { ...input('pair'), fileName: 'drawing.dwg', format: 'dwg', paired: true }, settings, files: [file, file + '.png'],
  }, new Progress());
  assert.equal(pair.analysis.dwgBase64, Buffer.from('AC1024').toString('base64'));
  assert.ok(pair.data.thumbnailDataUrl);
  assert.deepEqual(pair.analysis.geometry?.texts, []);
});

test('共享库持久化原件与结果，无浏览器确认也可重启读取，拒绝过期校对和重复迁移', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'drawingai-shared-'));
  const prior = process.env.DRAWINGAI_DATA_DIR;
  process.env.DRAWINGAI_DATA_DIR = root;
  const app = express();
  app.use(express.json());
  const analyze: Analyze = async () => createEmptyExtraction();
  let queue = mountParseTasks(app, analyze, describe);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (prior === undefined) delete process.env.DRAWINGAI_DATA_DIR;
    else process.env.DRAWINGAI_DATA_DIR = prior;
    server.close();
    queue.close();
    await rm(root, {recursive:true,force:true,maxRetries:3});
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const api = 'http://127.0.0.1:' + address.port + '/api/';
  const call = (path:string, method='GET', body?:FormData|string, headers:Record<string,string>={}) =>
    fetch(api+path,{method,body,headers:{'X-Drawing-Library':'shared',...headers}});
  const record = {id:'sample',fileName:'图纸.png',sourceFormat:'image',resultStatus:'pending',
    updatedAt:new Date().toISOString(),extraction:createEmptyExtraction()};
  const form = new FormData();
  form.append('record',JSON.stringify(record));
  form.append('info',JSON.stringify([{name:record.fileName,modified:1234}]));
  form.append('files',new Blob([new Uint8Array(png)]),record.fileName);
  assert.equal((await call('drawings','POST',form)).status,201);
  const task = new FormData();
  task.append('files',new Blob([new Uint8Array(png)]),record.fileName);
  task.append('manifest',JSON.stringify({inputs:[input('sample')],settings,retry:false}));
  assert.equal((await call('parse-tasks','POST',task)).status,202);
  await until(()=>queue.snapshot('shared').jobs[0].status==='done');
  assert.equal(queue.snapshot('shared').jobs[0].needsSync,false);
  const result = await (await call('drawings/sample')).json();
  assert.equal(result.record.resultStatus,'parsed');
  assert.equal(result.record.version,2);
  assert.ok(result.record.imageDataUrl);
  assert.equal(result.files[0].name,record.fileName);
  assert.deepEqual(Buffer.from(result.files[0].data,'base64'),png);
  const extraction = createEmptyExtraction();
  extraction.title_block.part_name='校对名称';
  const review = () => call('drawings/sample','PATCH',JSON.stringify({version:2,extraction}),{'Content-Type':'application/json'});
  assert.equal((await review()).status,200);
  assert.equal((await review()).status,409);
  assert.equal((await call('drawings/sample','DELETE',undefined,{'If-Match':'2'})).status,409);
  queue.close();
  queue = new TaskQueue(join(root,'tasks.sqlite'),analyze,describe);
  assert.equal(queue.library.read('sample')?.extraction.title_block.part_name,'校对名称');
  app.use('/after',queue.library.routes());
  const after = api.replace('/api/','/after/');
  const headers = {'X-Drawing-Library':'shared','If-Match':'3'};
  assert.equal((await fetch(after+'sample',{headers,method:'DELETE'})).status,204);
  await fetch(after+'?legacy=1',{headers,method:'POST',body:form});
  assert.equal((await fetch(after+'sample',{headers})).status,404);
  assert.equal(queue.snapshot('shared').jobs.length,0);

  // A split sheet must remain usable independently of the original record.
  const putDwg = async (id: string, key?: string, content = 'AC1027sample') => {
    const data = new FormData();
    data.append('record', JSON.stringify({ ...record, id, fileName: id + '.dwg', sourceFormat: 'dwg',
      dwgSheet: key ? { parentId: 'original', key, index: 1 } : undefined }));
    data.append('info', JSON.stringify(content ? [{ name: 'original.dwg', modified: 1234 }] : []));
    if (content) data.append('files', new Blob([content]), 'original.dwg');
    return (await fetch(after, { method: 'POST', headers, body: data })).status;
  };
  assert.equal(await putDwg('original'), 201);
  assert.equal(await putDwg('different', '0,0,210,297', 'AC1027other'), 409);
  assert.equal(await putDwg('sheet1', '0,0,210,297'), 201);
  assert.equal(await putDwg('duplicate', '0,0,210,297'), 409);
  const db = queue.library.search.db;
  const copies = () => db.prepare('SELECT count(*) n FROM sources').get()!.n;
  assert.equal(copies(), 1);
  assert.equal(await putDwg('sheet2', '240,0,210,297', ''), 201);
  assert.equal(copies(), 1);
  assert.equal((await fetch(after+'original', { method: 'DELETE', headers: { ...headers, 'If-Match': '1' } })).status, 204);
  const child = await (await fetch(after+'sheet1', { headers })).json();
  assert.equal(child.record.dwgSheet.key, '0,0,210,297');
  assert.equal(Buffer.from(child.files[0].data,'base64').toString(), 'AC1027sample');
  assert.equal(queue.library.read('sheet2')?.dwgSheet?.key, '240,0,210,297');
  assert.equal(copies(), 1);
  const ref = await (await fetch(after+'sheet1?source=reference', { headers })).json();
  assert.equal(ref.files[0].original, 'original');
  assert.equal(ref.files[0].data, undefined);
  assert.equal(await (await fetch(after+'sheet1/source', { headers })).text(), 'AC1027sample');
  assert.equal((await fetch(after+'original/source', { headers })).status, 404);

  // Recreate a legacy library with two copies and an already deleted parent.
  db.exec(`INSERT INTO sources SELECT drawing,position,name,mime,modified,bytes FROM drawing_sources;
    DELETE FROM sheet_sources;
    DELETE FROM sources WHERE drawing='original';
    DELETE FROM drawing_migrations WHERE name='shared-dwg-v1'`);
  assert.equal(copies(), 2);
  const migrated = new DrawingStore(db);
  assert.equal(copies(), 1);
  assert.equal(migrated.read('original'), undefined);
  assert.equal(migrated.sourceBytes('sheet1').toString(), 'AC1027sample');
  assert.equal(migrated.sourceBytes('sheet2').toString(), 'AC1027sample');
  assert.equal(migrated.read('sheet1')?.version, 1);
  const removeSheet = (id: string) => fetch(after + id, { method: 'DELETE', headers: { ...headers, 'If-Match': '1' } });
  assert.equal((await removeSheet('sheet1')).status, 204);
  assert.equal(copies(), 1);
  assert.equal((await removeSheet('sheet2')).status, 204);
  assert.equal(copies(), 0);
});

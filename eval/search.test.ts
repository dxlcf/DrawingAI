import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { DrawingStore } from '../server/drawingStore.ts';
import { chatHandler } from '../server/chat.ts';
import { askAssistant } from '../src/lib/chat.ts';
import { askSearch as askSearchClient } from '../src/lib/searchClient.ts';
import type { ChatListener, ChatUpdate } from '../src/types/chat.ts';
import { askSearch } from '../server/search/agent.ts';
import { answerStream } from '../server/answerGuard.ts';
import { SearchEngine, fuse } from '../server/search/engine.ts';
import { findPages, infer, filtersFrom } from '../server/search/filters.ts';
import { SearchIndexer } from '../server/search/indexer.ts';
import { dimensionParts, materialParts, tokens } from '../server/search/projection.ts';
import { validateModels, publicModels } from '../server/search/routes.ts';
import { connection, dimensions, normalize, SearchProvider } from '../server/search/providers.ts';
import { Qdrant, type VectorPoint } from '../server/search/qdrant.ts';
import { createEmptyExtraction, type DrawingRecord, type SemanticDimension } from '../src/types/drawing.ts';
import type { Channel, SearchTrace } from '../src/types/search.ts';

const signal = new AbortController().signal;
const unit = (kind: Channel) => [1, ...Array(dimensions[kind] - 1).fill(0)];
function dim(value: string): SemanticDimension {
  return {
    id: value,
    semantic_key: '安装孔',
    value,
    category: '尺寸',
    unit: 'mm',
    confidence: 0.95,
    numeric_value: null,
    box_2d: [10, 20, 100, 150],
  };
}
function drawing(id: string, material = '304-2B δ3'): DrawingRecord {
  const e = createEmptyExtraction();
  Object.assign(e.title_block, { part_number: id, part_name: '端盖', material, version: 'V1' });
  e.technical_requirements = ['焊缝抛光，符合 GB/T 150.1'];
  e.semantic_dimensions = [dim('4×Φ8'), dim('2-Ø12')];
  e.other_tables = [
    {
      id: 'tbl',
      table_name: '管口表',
      table_type: '管口表',
      headers: ['公称尺寸', '用途'],
      rows: [
        ['40', '排气'],
        ['400', '进料'],
      ],
    },
  ];
  return {
    id,
    fileName: id + '.png',
    resultStatus: 'parsed',
    sourceFormat: 'image',
    pageCount: 1,
    imageDataUrl: 'data:image/png;base64,YWJj',
    thumbnailDataUrl: '',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
    extraction: e,
  };
}
class FakeProvider extends SearchProvider {
  count = { image: 0, text: 0 };
  fail = false;
  async embed(channel: Channel, input: unknown[]) {
    if (this.fail) throw new Error('模型超时');
    this.count[channel] += input.length;
    return input.map(() => unit(channel));
  }
  async rerank(_query: string, docs: unknown[]) {
    return docs.map((_, i) => docs.length - i - 1);
  }
}
class MemoryPoints extends Qdrant {
  data = new Map<string, VectorPoint>();
  async ensure(): Promise<Channel[]> {
    return [];
  }
  async write(_kind: Channel, points: VectorPoint[]) {
    for (const p of points) this.data.set(p.id, p);
  }
  async read(_kind: Channel, ids: string[]) {
    return ids.flatMap((id) => this.data.get(id) || []);
  }
  async query(kind: Channel) {
    // Deliberately return stale and other-project points to test the SQLite recheck.
    return [...this.data.values()]
      .filter((p) => (p.payload.kind === 'image') === (kind === 'image'))
      .map((p) => ({ ...p, score: 1 }));
  }
  async remove(_kind: Channel, ids: string[]) {
    for (const id of ids) this.data.delete(id);
  }
}
function setup(t: TestContext, vectors: Qdrant = new MemoryPoints()) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs (owner TEXT,drawing TEXT,status TEXT)');
  const library = new DrawingStore(db);
  const provider = new FakeProvider(library.search.models);
  const index = new SearchIndexer(library.search, vectors, provider);
  const engine = new SearchEngine(index);
  db.exec("INSERT INTO projects(id,name) VALUES ('other','其他项目')");
  t.after(() => {
    index.close();
    library.projects.close();
    db.close();
  });
  function add(r: DrawingRecord, project = 'default') {
    library.transaction(() => {
      db.prepare('INSERT INTO drawings VALUES (?,1,?,?)').run(r.id, JSON.stringify(r), r.updatedAt);
      library.projects.add(r, project);
      library.search.replace({ ...r, projectId: project });
    });
  }
  const flush = async (worker = index) => {
    for (let i = 0; i < 100; i++) if (!(await worker.runOne(signal))) return;
    assert.fail('队列没有收敛');
  };
  return { library, db, provider, index, engine, add, flush };
}

test('历史明细小数同步更新 BOM 和检索，仅改动已校对记录中的数值格式', t => {
  const { db, library, add } = setup(t);
  const r = drawing('明细校对');
  r.resultStatus = 'reviewed';
  r.extraction.bom_items = [{ id: 'b', seq: '1', part_number: 'A1,2', name: '垫片', material: '钢',
    quantity: 2, unit_weight: '0,50 kg', notes: '人工备注 总重：1，00 kg' }];
  add(r);
  const expected = library.read(r.id)!;
  expected.version = 2;
  expected.extraction.bom_items[0].unit_weight = '0.50 kg';
  expected.extraction.bom_items[0].notes = '人工备注 总重：1.00 kg';
  db.exec("DELETE FROM drawing_migrations WHERE name='engineering-numbers-v1'");
  const reopened = new DrawingStore(db);
  assert.deepEqual(reopened.read(r.id), expected);
  assert.equal(reopened.projects.graph('default').sheets[0].items[0].unit_weight, '0.50 kg');
  assert.ok(db.prepare("SELECT 1 FROM search_evidence WHERE raw LIKE '%1.00 kg%'").get());
  reopened.projects.close();
});

test('尺寸已升级的库单独转换图签重量，保留校对内容和其他逗号', t => {
  const { db, library, add } = setup(t);
  const r = drawing('重量校对');
  r.resultStatus = 'reviewed';
  r.extraction.flags.process_and_precision_flags = ['重量7,01kg', '版本1,2'];
  r.extraction.standalone_texts = [{ id: 'a', type: '说明', text: '重量：0，065 kg；批次1,2', box_2d: [1,2,3,4] }];
  r.extraction.semantic_dimensions = [dim('12,5')];
  add(r);
  const expected = library.read(r.id)!;
  expected.version = 2;
  expected.extraction.flags.process_and_precision_flags[0] = '重量7.01kg';
  expected.extraction.standalone_texts[0].text = '重量：0.065 kg；批次1,2';
  db.exec("DELETE FROM drawing_migrations WHERE name='title-weight-v1'");
  for (let i = 0; i < 2; i++) {
    const reopened = new DrawingStore(db);
    assert.deepEqual(reopened.read(r.id), expected);
    reopened.projects.close();
  }
});

test('历史尺寸只迁移一次，保留人工校对和项目归属，同步检索原文', t => {
  const { db, library, add } = setup(t);
  const r = drawing('历史图');
  r.resultStatus = 'reviewed';
  r.extraction.semantic_dimensions = [
    { ...dim('Φ12,50±0，02'), semantic_key: '人工确认孔径', numeric_value: 12.5 },
    { ...dim('M50 x 1,5'), category: '引线注释' },
    { ...dim('0,48 kg'), category: '引线注释' },
  ];
  add(r, 'other');
  add(drawing('无需转换'));
  const before = library.read(r.id)!;
  db.exec("DELETE FROM drawing_migrations WHERE name='decimal-comma-v1'");
  for (let i = 0; i < 2; i++) {
    const reopened = new DrawingStore(db);
    const after = reopened.read(r.id)!;
    assert.deepEqual(after.extraction.semantic_dimensions.map(d => d.value), ['Φ12.50±0.02', 'M50 x 1.5', '0,48 kg']);
    assert.equal(after.version, 2);
    assert.equal(reopened.read('无需转换')!.version, 1);
    assert.ok(db.prepare('SELECT 1 FROM search_evidence WHERE raw=?').get('Φ12.50±0.02'));
    assert.ok(reopened.projects.graph('other').sheets[0].specs.includes('Φ12.50±0.02'));
    after.extraction.semantic_dimensions.forEach((d, j) => d.value = before.extraction.semantic_dimensions[j].value);
    assert.deepEqual({ ...after, version: 1 }, before);
    reopened.projects.close();
  }
});

test('全半角代号、配合、公差、材料牌号和单位规范化', () => {
  assert.deepEqual(materialParts('304-2B δ3'), { grade: '304', surface: '2B', thickness: 3 });
  assert.equal(materialParts('304组件').grade, '304');
  assert.deepEqual(materialParts('304-2B/δ1.5'), { grade: '304', surface: '2B', thickness: 1.5 });
  assert.equal(materialParts('304L').grade, '304L');
  assert.deepEqual(tokens('ＧＢ／Ｔ 150.1'), tokens('GB/T150.1'));
  assert.ok(tokens('安装孔').includes('安装'));
  assert.equal(dimensionParts(dim('Φ45k6')).fit, 'k6');
  assert.equal(dimensionParts(dim('Φ45±0.05')).lower, -0.05);
  assert.equal(dimensionParts(dim('Ra1.6')).unit, 'μm');
  assert.equal(dimensionParts(dim('60°')).unit, '°');
  assert.throws(() => normalize([0, 0], 2));
  assert.throws(() => filtersFrom({ min: 13, max: 12 }));
  assert.throws(() => filtersFrom({ sql: 'DROP TABLE drawings' }));
});

test('SQL 联合条件在同一标注或表行成立，引用对应原文，项目间不可见', async (t) => {
  const { db, add, engine } = setup(t);
  add(drawing('A-01'));
  add(drawing('B', '304L'));
  add(drawing('C'), 'other');
  const pages = findPages(db, 'default', [infer('材料304'), { quantity: 4 }, { min: 12, unit: 'mm' }]);
  assert.equal(pages.length, 0);
  assert.equal(
    findPages(db, 'default', [{ material: '304', version: 'V1', tableTerms: ['DN40', '进料'] }]).length,
    0
  );
  const result = await engine.search(
    'default',
    { query: '', filters: { material: '304', tableTerms: ['DN40', '排气'], quantity: 2, min: 12 } },
    signal
  );
  assert.deepEqual(
    result.hits.map((h) => h.id),
    ['A-01']
  );
  const e = result.hits[0].evidence;
  assert.equal(e[0].raw, '2-Ø12');
  assert.deepEqual(e[0].box, [10, 20, 100, 150]);
  assert.match(e[1].raw, /排气/);
  assert.equal(
    engine.evidence(
      'other',
      e.map((x) => x.id)
    ).length,
    0
  );
  const lexical = await engine.search('default', { query: '抛光' }, signal);
  assert.equal(lexical.total, 2);
  assert.match(lexical.warnings.join(), /Qdrant/);
  assert.ok(lexical.hits.every((h) => h.evidence.some((x) => x.target === 'tech:0')));
  assert.equal((await engine.search('default', { query: 'Ａ－０１' }, signal)).total, 1);
});

test('向量相似度按通道取最高值，保留负分和零分，关键词不产生相似度', () => {
  const rows = fuse([
    { name: '文本语义', kind: 'text', rows: [
      { page: 'a', refs: [], cosine: -0.35 },
      { page: 'a', refs: [], cosine: -0.12 },
    ] },
    { name: '整图相似', kind: 'image', rows: [{ page: 'a', refs: [], cosine: 0 }] },
    { name: '关键词', rows: [{ page: 'b', refs: [] }] },
  ]);
  assert.deepEqual(rows[0].similarities, { text: -0.12, image: 0 });
  assert.equal(rows[1].similarities, undefined);
});

test('RRF 同一通道每页只计一次，保留多个证据及权重', () => {
  const rows = fuse([
    {
      name: '语义',
      rows: [
        { page: 'a', refs: ['1'] },
        { page: 'a', refs: ['2'] },
        { page: 'b', refs: [] },
      ],
    },
    { name: '视觉', weight: 2, rows: [{ page: 'b', refs: [] }] },
  ]);
  assert.equal(rows[0].page, 'b');
  assert.equal(rows[0].score, 1 / 62 + 2 / 61);
  assert.equal(rows[1].score, 1 / 61);
  assert.deepEqual([...rows[1].refs], ['1', '2']);
});

test('配合大小写、上下偏差和直径联合过滤，未知代号没有虚假原文命中', async (t) => {
  const { db, add, engine } = setup(t);
  const r = drawing('P');
  r.extraction.semantic_dimensions = [dim('Φ45k6'), dim('Φ40±0.03')];
  add(r);
  assert.equal(findPages(db, 'default', [infer('Φ45k6')]).length, 1);
  assert.equal(findPages(db, 'default', [infer('Φ45K6')]).length, 0);
  assert.equal(findPages(db, 'default', [infer('Φ45±0.03')]).length, 0);
  assert.equal(findPages(db, 'default', [infer('Φ40±0.03')]).length, 1);
  assert.equal((await engine.search('default', { query: 'ZZZ99088' }, signal)).total, 0);
});

test('失败重试、暂停恢复、同图复用、冷启动重建、模型切换及临时图隔离', async (t) => {
  const points = new MemoryPoints();
  const { index, library, add, flush, provider, engine } = setup(t, points);
  add(drawing('A'));
  add(drawing('B'));
  add(drawing('C'), 'other');
  index.action('default', 'pause');
  await flush();
  assert.equal(points.data.size, 0);
  index.action('default', 'resume');
  provider.fail = true;
  await flush();
  assert.equal(index.status('default').failures.length, 2);
  provider.fail = false;
  index.action('default', 'retry');
  await flush();
  assert.equal(provider.count.image, 1);
  assert.equal(index.status('default').image, 2);
  assert.equal(index.status('other').enabled, false);
  const before = { ...provider.count };
  const fresh = new SearchIndexer(library.search, points, provider);
  fresh.action('default', 'rebuild');
  await flush(fresh);
  fresh.close();
  assert.deepEqual(provider.count, before);
  const ref = await engine.reference('default', drawing('A').imageDataUrl, signal);
  index.action('other', 'enable');
  await flush();
  await assert.rejects(engine.search('other', { query: '', reference: ref }, signal), /参考图/);
  const similar = await engine.search('default', { query: '', reference: { drawing: 'A' } }, signal);
  assert.deepEqual(similar.hits[0].similarities, { image: 1 });
  assert.deepEqual(
    similar.hits.map((h) => h.id),
    ['B']
  );
  const steps: SearchTrace[] = [];
  const hybrid = await engine.search('default', { query: '抛光', visual: true }, signal, { steps });
  assert.equal(hybrid.total, 2);
  assert.equal(hybrid.hits[0].channels.length, 3);
  assert.deepEqual(hybrid.hits[0].similarities, { text: 1, image: 1 });
  assert.ok(steps.some((s) => s.tool === 'rerank'));
  t.mock.method(provider, 'rerank', async () => {
    throw new Error('timeout');
  });
  const fallback = await engine.search('default', { query: '抛光' }, signal);
  assert.match(fallback.warnings.join(), /融合排名/);
  index.configure({ ...provider.models, image: 'new-model' });
  await flush();
  assert.equal(
    [...points.data.values()].filter((p) => p.payload.kind === 'image' && p.payload.model !== 'new-model')
      .length,
    0
  );
  await assert.rejects(engine.search('default', { query: '', reference: ref }, signal), /参考图/);
});

test('校对与写入并发，旧引用及时失效，移动和删除撤销全文与向量', async (t) => {
  const points = new MemoryPoints();
  const { library, add, flush, engine, index, db } = setup(t, points);
  const r = drawing('A');
  add(r);
  const app = express();
  app.use(express.json());
  app.use('/drawings', library.routes());
  app.use(
    '/projects',
    library.projects.routes(() => {})
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  async function request(path: string, method: string, body?: object) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      body: JSON.stringify(body),
      headers: {
        'X-Drawing-Library': 'shared',
        'Content-Type': 'application/json',
        ...(method === 'DELETE' ? { 'If-Match': '3' } : {}),
      },
    });
    assert.ok(res.ok, await res.text());
  }
  const prev = (await engine.search('default', { query: '抛光' }, signal)).hits[0].evidence;
  const original = points.write.bind(points);
  t.mock.method(
    points,
    'write',
    async (kind: Channel, p: VectorPoint[]) => {
      r.extraction.technical_requirements = ['镀锌'];
      await request('/drawings/A', 'PATCH', { extraction: r.extraction, version: 1 });
      await original(kind, p);
    },
    { times: 1 }
  );
  await flush();
  assert.equal(
    engine.evidence(
      'default',
      prev.map((x) => x.id)
    ).length,
    0
  );
  assert.equal(index.status('default').ready, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM search_fts WHERE search_fts MATCH '抛光'").get()?.n, 0);
  assert.ok(
    [...points.data.values()].every((p) => p.payload.page_id === findPages(db, 'default', [{}])[0].id)
  );
  await request('/projects/default/move', 'POST', { records: [{ id: 'A', version: 2 }], to: 'other' });
  assert.equal((await engine.search('default', { query: '镀锌' }, signal)).total, 0);
  assert.equal((await engine.search('other', { query: '镀锌' }, signal)).total, 1);
  await flush();
  assert.equal(points.data.size, 0);
  index.action('other', 'enable');
  await flush();
  await request('/drawings/A', 'DELETE');
  await flush();
  assert.equal(points.data.size, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM search_fts').get()?.n, 0);
});

const llmConfig = { baseUrl: 'https://8.8.8.8/v1', apiKey: 'test', modelName: 'test' };

// Exercise the real HTTP stream and client decoder. Only the upstream model is stubbed.
async function chatServer(
  t: TestContext,
  provider: (body: { stream?: boolean; response_format?: unknown; tools?: unknown[]; messages: unknown[]; tool_choice?: string }, signal: AbortSignal) => Response
) {
  const { engine, library, add } = setup(t);
  add(drawing('A'));
  const app = express();
  app.use(express.json());
  app.post('/api/ai/rag-chat', chatHandler(engine, library));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/ai/rag-chat') return fetchHttp('http://127.0.0.1:' + address.port + url, init);
    assert.equal(url, llmConfig.baseUrl + '/chat/completions');
    return provider(JSON.parse(String(init.body)), init.signal!);
  });
}

const config = { ...llmConfig, provider: 'openai_compatible' as const };
const context = { projectId: 'default', filters: {}, onEvidence: () => {} };
const sse = (data: string) => new TextEncoder().encode('data: ' + data + '\r\n\r\n');
const delta = (content: string) => sse(JSON.stringify({ choices: [{ delta: { content } }] }));

test(
  '三个问答窗口在模型结束前收到摘要和正文，隐藏内部推理和原始规划，结束后替换引用',
  { timeout: 8000 },
  async (t) => {
    let upstream: ReadableStreamDefaultController<Uint8Array>;
    let plans = 0;
    await chatServer(t, (body) => {
      if (body.tools && !plans++) {
        assert.equal(body.tool_choice, 'required');
        return Response.json({ choices: [{ message: {
          role: 'assistant', content: '先核对图号 A。', reasoning_content: '内部规划',
          tool_calls: [{ id: 'call_A', type: 'function', function: {
            name: 'search_structured', arguments: '{"filters":{"number":"A"}}',
          } }],
        } }] });
      }
      assert.equal(body.stream, true);
      return new Response(
        new ReadableStream({
          start(controller) {
            upstream = controller;
            controller.enqueue(sse('{"choices":[{"delta":{"reasoning_content":"内部信息"}}]}'));
            controller.enqueue(sse('{"choices":[{"delta":{"reasoning_summary":"核对"}}]}'));
            controller.enqueue(sse('{"choices":[{"delta":{"reasoning_summary":[{"type":"summary_text","text":"图名"}]}}]}'));
            controller.enqueue(delta('图纸'));
            // Do not emit another byte until the client has received the first text.
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } }
      );
    });
    for (const mode of ['parsing', 'bom', 'search'] as const) {
      const chunks: string[] = [];
      const events: ChatUpdate[] = [];
      const listener: ChatListener = (event) => {
        events.push(event);
        if (event.type !== 'delta') return;
        chunks.push(event.text);
        if (chunks.length === 1) {
          upstream.enqueue(delta(mode === 'search' ? '端盖[证据:2]' : '端盖'));
          upstream.enqueue(sse('[DONE]'));
          upstream.close();
        }
      };
      if (mode === 'search') {
        const out = await askSearchClient(context, '查找端盖', [], config, signal, listener);
        assert.equal(out.answer, '图纸端盖[证据:1]');
        assert.equal(out.citations[0].drawing, 'A');
        assert.equal(plans, 2);
        const messages = events.filter(e => e.type === 'assistant' || e.type === 'tool').map(e => e.message);
        assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'assistant']);
        assert.equal(messages[0].content, '先核对图号 A。');
        assert.equal(messages[2].content, '图纸端盖[证据:2]');
        assert.deepEqual(events.filter(e => e.type === 'turn').map(e => e.round), [1, 2]);
      } else {
        assert.equal(await askAssistant(mode, '图名', [], [], config, signal, listener), '图纸端盖');
      }
      assert.deepEqual(chunks, ['图纸', mode === 'search' ? '端盖[证据:2]' : '端盖']);
      assert.deepEqual(events.filter(e => e.type === 'summary').map(e => e.text), ['核对', '图名']);
      assert.doesNotMatch(JSON.stringify(events), /内部信息|内部规划|reasoning_content|apiKey/);
    }
  }
);

test('同轮流式调用按 index 拼接，展示消息与下一轮上下文一致', async t => {
  const requests: unknown[][] = [];
  await chatServer(t, body => {
    requests.push(body.messages);
    if (requests.length > 1) return Response.json({ choices: [{ message: { content: '端盖[证据:1]' } }] });
    assert.ok(body.tools?.length);
    const parts = [
      { content: '正在查询端盖。', reasoning_content: '内部信息' },
      { tool_calls: [
        { index: 0, id: 'a1', type: 'function', function: { name: 'search_fulltext', arguments: '{"que' } },
        { index: 1, id: 'b2', type: 'function', function: { name: 'search_structured', arguments: '{"filters":' } },
      ] },
      { tool_calls: [{ index: 1, function: { arguments: '{"number":"A"}}' } }] },
      { tool_calls: [{ index: 0, function: { arguments: 'ry":"端盖"}' } }] },
    ];
    const data = parts.map(delta => 'data: ' + JSON.stringify({ choices: [{ delta }] })).join('\n\n');
    return new Response(data + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const events: ChatUpdate[] = [];
  const result = await askSearchClient(context, '查找端盖', [], config, signal, e => events.push(e));
  const messages = events.filter(e => e.type === 'assistant' || e.type === 'tool').map(e => e.message);
  assert.deepEqual(requests[1].slice(2), messages.slice(0, -1));
  assert.deepEqual(messages[0], { role: 'assistant', content: '正在查询端盖。', tool_calls: [
    { id: 'a1', type: 'function', function: { name: 'search_fulltext', arguments: '{"query":"端盖"}' } },
    { id: 'b2', type: 'function', function: { name: 'search_structured', arguments: '{"filters":{"number":"A"}}' } },
  ] });
  assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['a1', 'b2']);
  assert.match(messages[1].content!, /端盖/);
  assert.equal(result.answer, '端盖[证据:1]');
  assert.doesNotMatch(JSON.stringify(events), /内部信息/);
});

test('不支持工具时明确标出 JSON 兼容模式，不生成伪造的调用', async t => {
  let rounds = 0;
  await chatServer(t, body => {
    if (body.tools) return Response.json({ error: { message: 'tools unsupported' } }, { status: 400 });
    const content = body.response_format
      ? JSON.stringify(rounds++ ? { tools: [] } : { tools: ['search_fulltext'], query: '端盖' })
      : '端盖[证据:1]';
    return Response.json({ choices: [{ message: { content } }] });
  });
  const events: ChatUpdate[] = [];
  const result = await askSearchClient(context, '查找端盖', [], config, signal, e => events.push(e));
  assert.ok(events.some(e => e.type === 'local' && e.text.includes('兼容模式')));
  assert.ok(!events.some(e => e.type === 'tool'));
  assert.equal(result.citations[0].drawing, 'A');
});

test('本地统计不虚构模型轮次或工具调用', async (t) => {
  await chatServer(t, () => assert.fail('本地统计不需要模型'));
  const events: ChatUpdate[] = [];
  const out = await askSearchClient(context, '按材料统计项目中的图纸数量', [], config, signal, e => events.push(e));
  const trace = events.filter(e => e.type !== 'status' && e.type !== 'delta');
  assert.deepEqual(trace.map(e => e.type), ['local']);
  assert.deepEqual(out.steps.map(s => s.tool), ['search_structured', 'aggregate', 'get_evidence']);
  assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), out.answer);
});

test('停止回答会中止上游，流中断不能提交半截答案，旧客户端仍收到 JSON', { timeout: 8000 }, async (t) => {
  let aborted!: () => void;
  const closed = new Promise<void>((resolve) => {
    aborted = resolve;
  });
  let count = 0;
  await chatServer(t, (body, upstreamSignal) => {
    if (!body.stream) return Response.json({ choices: [{ message: { content: '普通答复' } }] });
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(delta('未完成'));
          if (++count === 1)
            upstreamSignal.addEventListener('abort', () => {
              controller.close();
              aborted();
            });
          else controller.close();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } }
    );
  });
  const ctl = new AbortController();
  await assert.rejects(
    askAssistant('parsing', '停止', [], [], config, ctl.signal, () => ctl.abort()),
    { name: 'AbortError' }
  );
  await closed;
  await assert.rejects(askAssistant('bom', '重试', [], [], config, signal), /请求失败|中断/);
  const plain = await fetch('/api/ai/rag-chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'bom', query: '旧客户端', llmConfig: config }),
  });
  assert.deepEqual(await plain.json(), { answer: '普通答复' });
});

test('本地核验回答也分段传输，模型不支持流式时可回退并正常结束', async (t) => {
  let calls = 0;
  await chatServer(t, (body) => {
    calls++;
    if (body.stream) return Response.json({ error: { message: 'stream is unsupported' } }, { status: 400 });
    return Response.json({ choices: [{ message: { content: '兼容\n回复', reasoning_summary: '公开摘要' } }] });
  });
  const chunks: string[] = [];
  const events: ChatUpdate[] = [];
  const listen: ChatListener = (e) => {
    events.push(e);
    if (e.type === 'delta') chunks.push(e.text);
  };
  const out = await askSearchClient(context, '哪些图纸有表面处理或防腐要求？', [], config, signal, listen);
  assert.equal(calls, 0);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), out.answer);
  assert.equal(out.excerpts?.[0].refs[0], 1);
  assert.ok(events.some(e => e.type === 'local'));
  chunks.length = 0;
  assert.equal(await askAssistant('bom', '兼容', [], [], config, signal, listen), '兼容\n回复');
  assert.deepEqual(chunks, ['兼容\n', '回复']);
  assert.ok(events.some(e => e.type === 'summary' && e.text === '公开摘要'));
  assert.equal(calls, 2);
});
function model(t: TestContext, outputs: unknown[]) {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    const result = outputs.shift() as string | { tools: string[]; [k: string]: unknown };
    if (typeof result === 'string') return Response.json({ choices: [{ message: { content: result } }] });
    const { tools, ...args } = result;
    return Response.json({ choices: [{ message: { role: 'assistant', content: null,
      tool_calls: tools.map((name, i) => ({
        type: 'function', id: 'call_' + bodies.length + '_' + i, function: { name, arguments: JSON.stringify(args) },
      })),
    } }] });
  });
  return bodies;
}
test('工具标记跨 SSE 分片时不泄漏，正文小于号可正常显示',()=>{
  const chunks:string[]=[];
  const stream=answerStream(t=>chunks.push(t));
  for(const text of ['a <',' 10','，b > 2'])stream.push(text);
  stream.finish();
  assert.equal(chunks.join(''),'a < 10，b > 2');
  for(const text of ['<','tool','_call','>','参数','</tool_call>'])stream.push(text);
  stream.finish();
  assert.equal(chunks.join(''),'a < 10，b > 2');
});

test('模型简写证据号时按引用顺序重新编号，保留重复引用和真实字段下标',async t=>{
  const {add,engine,library}=setup(t);
  add(drawing('AA-01'));
  model(t,[{tools:['search_structured'],filters:{number:'AA-01'}},
    '依据 [2]、[1]、[证据:2]，字段 items[0]，无效 [999]']);
  const result=await askSearch(engine,'default',()=>library.projects.graph('default'),
    {query:'查找 AA-01',llmConfig},signal);
  assert.equal(result.answer,'依据 [证据:1]、[证据:2]、[证据:1]，字段 items[0]，无效 （引用无效）');
  assert.equal(result.citations.length,2);
  assert.notEqual(result.citations[0].id,result.citations[1].id);
});

test('父图明细与子图总长核对时，分别引用本行和子图标注，顺序可互换',async t=>{
  const {add,engine,library}=setup(t);
  const a=drawing('A-1'),b=drawing('B-2');
  a.extraction.bom_items=[{id:'x',part_number:'B-2',seq:'8',name:'圆管',quantity:1,notes:'L=360',
    material:'',unit_weight:''}];
  b.extraction.semantic_dimensions=[{...dim('320'),semantic_key:'管总长'}];
  add(a);add(b);
  const result=await askSearch(engine,'default',()=>library.projects.graph('default'),
    {query:'子图 B-2 的总长和 A-1 的明细序号8长度一致吗？',llmConfig},signal);
  assert.match(result.answer,/360.*320.*不一致.*40/);
  assert.deepEqual(result.citations.map(c=>[c.drawing,c.source]),[['A-1','bom_items[0]'],['B-2','semantic_dimensions[0]']]);
});

test('跨图补查允许切换本轮图号，界面范围始终有效，工具文本不进入回答', async t=>{
  const {add,engine,library}=setup(t);
  add(drawing('AA-01')); add(drawing('BB-02'));
  const calls=model(t,[{tools:['search_structured'],filters:{number:'AA-01'}},
    {tools:['search_structured'],filters:{number:'BB-02'}},'<tool_call><function=search_fulltext></tool_call>',
    '两张图纸均有记录。']);
  const result=await askSearch(engine,'default',()=>library.projects.graph('default'),
    {query:'比较 AA-01 和 BB-02 的工艺',llmConfig},signal);
  assert.match(JSON.parse(calls[2]).messages.at(-1).content,/BB-02/);
  assert.match(result.answer,/两张图纸均有记录/);
  assert.doesNotMatch(result.answer,/tool_call|<function/);
  assert.deepEqual(result.matches.map(m=>m.evidence.drawing),['AA-01','BB-02']);
});

test('明确多图标题栏查询按每个图号核对，保留筛选，缺图不编造',async t=>{
  const {add,engine,library}=setup(t);
  add(drawing('AA-01')); add(drawing('BB-02','铜'));
  const calls=model(t,[]);
  const query='图号 AA-01 与图号 BB-02 各自的图名和材料是什么？';
  const ask=(filters={})=>askSearch(engine,'default',()=>library.projects.graph('default'),{query,filters,llmConfig},signal);
  const both=await ask();
  assert.match(both.answer,/AA-01.*304/);
  assert.match(both.answer,/BB-02.*铜/);
  assert.deepEqual([...new Set(both.citations.map(c=>c.drawing))].sort(),['AA-01','BB-02']);
  const scoped=await ask({material:'铜'});
  assert.doesNotMatch(scoped.answer,/304/);
  assert.match(scoped.answer,/未找到/);
  assert.equal(calls.length,0);
});

test('工艺问题逐图核对原文，遵守项目和材料范围，排除摘要与无关明细', async (t) => {
  const { add, engine, library } = setup(t);
  const a = drawing('A');
  a.extraction.technical_requirements.push('整体酸洗钝化');
  add(a);
  const b = drawing('B');
  b.extraction.technical_requirements = ['外壁涂防锈漆'];
  add(b);
  const c = drawing('C');
  c.extraction.technical_requirements = [];
  c.extraction.flags.summary = '表面处理';
  c.extraction.bom_items = [
    {
      id: 'r',
      part_number: 'A',
      name: '端盖',
      material: '',
      unit_weight: '',
      quantity: 3,
      seq: '1',
      notes: '防腐',
    },
  ];
  add(c);
  add(drawing('D', '316'));
  add(drawing('E'), 'other');
  const calls = model(t, []);
  const ask = (query: string) =>
    askSearch(
      engine,
      'default',
      () => library.projects.graph('default'),
      { query, filters: { material: '304' }, llmConfig },
      signal
    );
  const out = await ask('哪些图纸有表面处理或防腐要求？');
  assert.match(out.answer, /焊缝抛光/);
  assert.match(out.answer, /外壁涂防锈漆/);
  assert.doesNotMatch(out.answer, /BOM|\.png/);
  assert.match(out.answer, /\*\*2 张\*\*/);
  assert.deepEqual(out.citations.map((e) => e.drawing).sort(), ['A', 'A', 'B']);
  assert.ok(out.citations.some((e) => e.target === 'tech:1' && e.raw.includes('钝化')));
  for (const group of out.excerpts!) {
    for (const ref of group.refs) assert.ok(out.citations[ref - 1].raw.includes(group.text));
  }
  const empty = await ask('哪些图纸需要热处理？');
  assert.match(empty.answer, /未找到/);
  assert.equal(empty.citations.length, 0);
  assert.equal(calls.length, 0);
});

test('工艺摘录按内容合并，同一条原文中的多种要求保留相同引用', async (t) => {
  const { add, engine, library } = setup(t);
  for (const id of ['A', 'B']) {
    const d = drawing(id);
    d.extraction.technical_requirements = ['内壁抛光。外壁必须防锈。'];
    add(d);
  }
  const out = await askSearch(
    engine,
    'default',
    () => library.projects.graph('default'),
    { query: '哪些图纸有表面处理或防腐要求？', llmConfig },
    signal
  );
  assert.equal(out.citations.length, 2);
  assert.equal(out.excerpts?.length, 2);
  assert.ok(out.excerpts?.every((group) => group.refs.join() === '1,2'));
  assert.match(out.answer, /外壁必须防锈/);
});

test('技术问题误选装配图工具时仍查找原文，不直接返回装配清单', async (t) => {
  const { add, engine, library } = setup(t);
  add(drawing('A'));
  const calls = model(t, [
    { tools: ['query_bom'], bom: 'assemblies', query: '', filters: { name: '装配图' } },
    '端盖的焊缝需抛光。[证据:1]',
  ]);
  const out = await askSearch(
    engine,
    'default',
    () => library.projects.graph('default'),
    { query: '端盖的焊缝有哪些抛光要求？', llmConfig },
    signal
  );
  assert.ok(calls.at(-1)?.includes('焊缝抛光'));
  assert.ok(!out.steps.some((s) => s.tool === 'query_bom'));
  assert.equal(out.citations[0].target, 'tech:0');
});

test('材料统计按图纸数量排序，保留未填写项与原始规格引用', async (t) => {
  const { add, engine, library } = setup(t);
  add(drawing('A'));
  add(drawing('B'));
  add(drawing('C', ''));
  const calls = model(t, []);
  const out = await askSearch(
    engine,
    'default',
    () => library.projects.graph('default'),
    { query: '按材料统计项目中的图纸数量', llmConfig },
    signal
  );
  assert.match(out.answer, /共 3 张/);
  assert.match(out.answer, /304-2B δ3 \| 2 张.*\n\| 未填写 \| 1 张/);
  assert.equal(out.citations[0].source, 'title_block.material');
  assert.equal(calls.length, 0);
});

test('Agent 按筛选全集统计牌号，引用原始规格，不把项目内容发给规划器', async (t) => {
  const { add, engine, library } = setup(t);
  for (let i = 0; i < 34; i++) add(drawing('A' + i, i % 2 ? '304' : '304-2B δ3'));
  add(drawing('B', '304L'));
  const calls = model(t, [{ tools: ['aggregate'], filters: { material: '304' } }]);
  const result = await askSearch(
    engine,
    'default',
    () => library.projects.graph('default'),
    {
      query: '牌号为304的图纸有多少张？列举一张',
      llmConfig,
    },
    signal
  );
  assert.match(result.answer, /共 34 张/);
  assert.equal(result.citations[0].source, 'title_block.material');
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes('焊缝抛光'));
});
test('Agent 核对引用、补查不超过两轮，多级 BOM 按实际用量计算', async (t) => {
  const { add, engine, library } = setup(t);
  const a = drawing('A'),
    b = drawing('B');
  a.extraction.bom_items = [
    {
      id: 'row',
      part_number: 'B',
      name: '端盖',
      material: '',
      unit_weight: '',
      quantity: 3,
      seq: '1',
      notes: '',
    },
  ];
  add(a);
  add(b);
  const calls = model(t, [
    { tools: ['query_bom'], bom: 'totals', filters: { number: 'A' } },
    { tools: ['get_evidence'], ids: [1, 9999] },
    { tools: ['get_evidence'], ids: [2] },
    '见原文[证据:1,2] [证据:9999]',
  ]);
  const events: ChatUpdate[] = [];
  const out = await askSearch(
    engine,
    'default',
    () => library.projects.graph('default'),
    { query: '汇总图号 A 的用量', llmConfig },
    signal,
    event => events.push(event)
  );
  const messages = events.filter(e => e.type === 'assistant' || e.type === 'tool').map(e => e.message);
  assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  for (let i = 1; i < calls.length; i++)
    assert.deepEqual(JSON.parse(calls[i]).messages.slice(2), messages.slice(0, 2 * i));
  assert.equal(calls.length, 4);
  assert.ok(calls[3].includes('totalMaterials'));
  assert.equal(out.steps.filter((s) => s.tool === 'refine').length, 2);
  assert.equal(out.citations.length, 2);
  assert.doesNotMatch(out.answer, /9999/);
});

test('完整清单不受模型上下文中的 BOM 行数上限影响', async (t) => {
  const { add, engine, library } = setup(t);
  const parent = drawing('A');
  parent.extraction.bom_items = Array.from({ length: 105 }, (_, i) => ({
    id: 'b' + i,
    seq: String(i + 1),
    name: '零件' + i,
    part_number: 'X-' + i,
    material: '',
    unit_weight: '',
    quantity: 2,
    notes: '',
  }));
  add(parent);
  const calls = model(t, [{ tools: ['query_bom'], bom: 'children', filters: { number: 'A' } }]);
  const out = await askSearch(
    engine,
    'default',
    () => library.projects.graph('default'),
    { query: '列出图号 A 的全部明细', llmConfig },
    signal
  );
  assert.equal(out.citations.length, 105);
  assert.match(out.answer, /零件104/);
  assert.equal(calls.length, 1);
});

test('装配图全集计数，举例只引用指定数量的明细行，版面区域可定位', async (t) => {
  const { add, engine, library } = setup(t);
  for (const id of ['A', 'B', 'C']) {
    const r = drawing(id);
    r.extraction.bom_items = [
      {
        id: 'row',
        part_number: 'D',
        name: '密封圈',
        material: '',
        unit_weight: '',
        quantity: 3,
        seq: '1',
        notes: '',
      },
    ];
    r.extraction.layout_regions = [
      { id: 'view', region_type: '视图区', label: '局部放大图', box_2d: [20, 40, 60, 80] },
    ];
    add(r);
  }
  const found = await engine.search('default', { query: '局部放大图' }, signal);
  assert.ok(found.hits[0].evidence.some((e) => e.target === 'view' && e.box?.[0] === 20));
  model(t, [{ tools: ['query_bom'], bom: 'assemblies' }]);
  const out = await askSearch(
    engine,
    'default',
    () => library.projects.graph('default'),
    { query: '多少张装配图？举例两张', llmConfig },
    signal
  );
  assert.match(out.answer, /3 张含 BOM 明细/);
  assert.equal(out.citations.length, 2);
  assert.equal(out.matches.length, 2);
  assert.equal(out.citations[0].source, 'bom_items[0]');
});

test(
  'Qdrant 真库建集合、按页分组和项目过滤、点删除及重建',
  { skip: process.env.DRAWINGAI_TEST_QDRANT !== '1' },
  async (t) => {
    const q = new Qdrant({ prefix: 'drawing_test_' + randomUUID().replaceAll('-', '') });
    t.after(async () => {
      for (const kind of ['text', 'image'] as const) await q.call(kind, '', 'DELETE');
    });
    const { add, index, engine, flush } = setup(t, q);
    add(drawing('A'));
    add(drawing('B'));
    add(drawing('C'), 'other');
    index.action('other', 'enable');
    await flush();
    assert.equal(index.status('default').ready, 2);
    const result = await engine.search('default', { query: '端盖', visual: true }, signal);
    assert.equal(result.total, 2);
    assert.equal(result.hits[0].channels.length, 3);
    const all = [...findPages(engine.db, 'default', [{}]), ...findPages(engine.db, 'other', [{}])];
    const hits = await q.query(
      'image',
      unit('image'),
      { project: 'default', library: index.store.library, model: index.provider.models.image },
      all.map((p) => p.id),
      20,
      signal
    );
    assert.equal(hits.length, 2);
    const copy = setup(t, q);
    copy.add(drawing('A'));
    const restore = new SearchIndexer(copy.library.search, q, copy.provider, index.store.library);
    await copy.flush(restore);
    assert.equal(restore.status('default').ready, 1);
    assert.notEqual(restore.store.library, index.store.library);
    assert.deepEqual(copy.provider.count, { image: 0, text: 0 });
    restore.close();
    await q.remove(
      'image',
      hits.map((h) => h.id),
      signal
    );
    assert.equal(
      (
        await q.read(
          'image',
          hits.map((h) => h.id),
          signal
        )
      ).length,
      0
    );
    index.action('default', 'rebuild');
    await flush();
    assert.equal(
      (
        await q.read(
          'image',
          hits.map((h) => h.id),
          signal
        )
      ).length,
      2
    );
  }
);

test('检索模型共用连接、单独覆盖、密钥脱敏及地址绑定', async () => {
  const ids = { text: 't', image: 'i', rerank: 'r' };
  const baseUrl = 'https://1.1.1.1/v1';
  const shared = { baseUrl, apiKey: 'secret-shared' };
  const image = { baseUrl: '', apiKey: 'secret-image' };
  const rerank = { baseUrl: 'https://8.8.8.8/v1', apiKey: 'secret-rerank' };
  const saved = await validateModels({ ...ids, connections: { shared, image, rerank } }, ids);
  const view = publicModels(saved);
  assert.doesNotMatch(JSON.stringify(view), /secret-/);
  const updated = await validateModels(view, saved);
  assert.deepEqual(connection(updated, 'text'), shared);
  assert.deepEqual(connection(updated, 'image'), { baseUrl, apiKey: image.apiKey });
  assert.deepEqual(connection(updated, 'rerank'), rerank);
  await assert.rejects(validateModels({ ...ids, connections: {
    shared: { baseUrl: rerank.baseUrl },
  } }, saved), /重新填写/);
  const cleared = await validateModels({ ...ids, connections: {
    image: { baseUrl: '', clearKey: true },
  } }, saved);
  assert.deepEqual(connection(cleared, 'image'), shared);
});

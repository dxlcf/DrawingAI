import assert from 'node:assert/strict';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { projectSheet, reconcile } from '../server/bomRules.ts';
import { TaskQueue } from '../server/taskQueue.ts';
import { DrawingStore } from '../server/drawingStore.ts';
import { bomIssues, expandBom, exportTree, visibleRows } from '../src/lib/bom.ts';
import { bomKnowledge, buildSummary, drawingKnowledge } from '../src/lib/chat.ts';
import { bomFacts, checkReferences, pageFacts } from '../server/knowledge.ts';
import { itemMeasures } from '../src/lib/bomSpecs.ts';
import { createEmptyExtraction, type BomItem, type DrawingRecord } from '../src/types/drawing.ts';
import type { BomGraph } from '../src/types/bom.ts';

function item(part_number: string, quantity = 1, name = part_number): BomItem {
  return { id: '', seq: '', part_number, name, quantity, notes: '', material: '', unit_weight: '' };
}

function drawing(id: string, number: string, items: BomItem[] = [], version = ''): DrawingRecord {
  const extraction = createEmptyExtraction();
  extraction.title_block = { ...extraction.title_block, part_number: number, part_name: id, version };
  extraction.bom_items = items.map((v,i) => ({ ...v, seq: String(i + 1), id: 'row-' + i }));
  return { id, fileName: id + '.png', resultStatus: 'parsed', sourceFormat: 'image', pageCount: 1,
    imageDataUrl: '', thumbnailDataUrl: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), extraction };
}

function build(...records: DrawingRecord[]): BomGraph {
  const sheets = records.map(r => projectSheet(r)!);
  return { projectId: 'default', revision: 0, sheets, links: reconcile(sheets, [], new Set()) };
}

test('装配有向图按路径乘算，一个子装配不重复作为总装，汇总保留无图物料与不同规格', () => {
  const graph = build(
    drawing('设备', 'A', [item('Ｂ – 01', 2), item('C', 3), item('GB/T 6170', 5)]),
    drawing('组件1', 'b-01', [item('Z', 3), { ...item('', 2, '垫片'), notes: 'M8' }]),
    drawing('组件2', 'C', [item('Z', 5), { ...item('', 2, '垫片'), notes: 'M6' }, { ...item('', 0, '外购件') }]),
    drawing('零件', 'Z'));
  const { rows, summary } = expandBom(graph);
  assert.equal(rows.filter(r => !r.level).length, 1);
  assert.equal(summary.length, 5);
  assert.equal(summary.find(r => r.sheetId === '零件')?.totalQuantity, 21);
  assert.equal(summary.find(r => r.status === '标准件')?.totalQuantity, 5);
  assert.equal(summary.find(r => r.status === '外购件')?.totalQuantity, 0);
  assert.equal(expandBom(graph, '组件2').summary.find(r => r.sheetId === '零件')?.totalQuantity, 5);
  const exported = exportTree(rows);
  assert.equal(exported[0].children[0].children[0].totalQuantity, 6);
  assert.ok(!JSON.stringify(exported).includes('candidates'));
  assert.equal(visibleRows(rows, '', new Set([rows[0].path]), true).length, 1);
  assert.deepEqual(visibleRows(rows, 'M6', new Set(), true).map(r => r.level), [0,1,2]);
});

test('同号和版本不符不能自动选图，材料矛盾、文件名、明确版本、缺图与循环可区分', () => {
  const graph = build(
    drawing('父', 'A', [item('P'), { ...item('P'), version: '2' }, { ...item('P'), notes: '版本 3' },
      item('N'), item('A'), item('', 1, '盖板'), item('B')]),
    drawing('盖板1','P', [], '1'), drawing('盖板2','P', [], '2'), drawing('子','B',[item('A')]));
  assert.deepEqual(graph.links.map(e => e.status), ['conflict','auto','conflict','missing','cycle','review','auto','cycle']);
  assert.equal(graph.links[1].child, '盖板2');
  assert.equal(graph.links[5].candidates.length, 2);
  assert.ok(bomIssues(graph).some(i => i.label === '同图号多版本'));
  assert.ok(expandBom(graph).rows.length < 15);
  assert.ok(!expandBom(graph).summary.some(r => r.status === '循环引用'));
  const p = drawing('P', 'P', [{ ...item('D'), material: '钢' }]), d = drawing('D','D');
  d.extraction.title_block.material = '铝';
  assert.equal(build(p,d).links[0].status, 'review');
  assert.equal(build(p,d,drawing('D2','D')).links[0].child, undefined);
});

test('直径命中但总长冲突时停在待确认，保留直属数量，明确的人工决定优先', () => {
  const p=drawing('总装','A',[{...item('B',2,'管'),notes:'φ104*2 L=360'}]);
  const c=drawing('管','B',[item('X',3)]);
  c.extraction.semantic_dimensions=['Φ104*2','320'].map((value,i)=>({
    value,semantic_key:i?'管总长':'管径',id:'d'+i,category:'尺寸',numeric_value:null,unit:'mm',confidence:0.95,box_2d:[0,0,10,10]
  }));
  const g=build(p,c),edge=g.links[0];
  assert.equal(edge.status,'review');
  assert.match(edge.reason,/360.*320/);
  assert.doesNotMatch(edge.candidates[0].reason,/规格相符/);
  assert.equal(expandBom(g,p.id).summary[0].totalQuantity,2);
  assert.equal(reconcile(g.sheets,[],new Set(),{mode:'link',key:edge.key,child:c.id})[0].status,'manual');
  c.extraction.semantic_dimensions[1].value='360';
  assert.equal(build(p,c).links[0].status,'auto');
});

test('材料栏与备注分开写板厚时分别核验牌号和板厚',()=>{
  const p=drawing('总装','A',[{...item('',1,'接水盘'),material:'304-2B',notes:'φ400*δ1.5 H=55'}]);
  const c=drawing('接水盘','B');
  c.extraction.title_block.material='304-2B/δ1.5';
  assert.match(build(p,c).links[0].candidates[0].reason,/材料牌号与板厚一致/);
  c.extraction.title_block.material='304-2B/δ2';
  assert.match(build(p,c).links[0].candidates[0].conflict!,/板厚冲突/);
});

test('单页核长度不能拿同径或总装高度作证，明确同一对象时才判断一致性',()=>{
  const d=drawing('总装','A',[{...item('B',1,'孔管'),notes:'φ104*2 L=360'}]);
  d.extraction.semantic_dimensions=['Φ104*2','320'].map((value,i)=>({
    value,semantic_key:i?'总高度':'孔管直径',id:'d'+i,category:'尺寸',numeric_value:null,unit:'mm',confidence:0.95,box_2d:[0,0,10,10]
  }));
  const q='孔管图面长度和明细序号1的长度备注是否一致？';
  const answer=()=>pageFacts(q,drawingKnowledge(d))!;
  assert.match(answer(),/360[\s\S]*总高度 320[\s\S]*不能据此认定/);
  d.extraction.semantic_dimensions[1].semantic_key='孔管总长';
  assert.match(answer(),/长度不一致/);
  d.extraction.semantic_dimensions[1].value='360';
  assert.match(answer(),/两处长度一致/);
});

test('项目统计、路径数量及图纸引用依据已保存关系计算',()=>{
  const g=build(drawing('总装','AA-01',[item('B',2),{...item('',1,'螺杆'),notes:'M8*12'}]),
    drawing('中间件','B',[{...item('',3,'螺杆'),notes:'M8×12'},{...item('',4,'螺杆'),notes:'M8*120'}]));
  const data=bomKnowledge(g)[0];
  assert.match(bomFacts('项目已关联多少行，需要复核多少行？',g,data)!,/已关联 1 行，需要复核 3 行/);
  const result=bomFacts('按 2 套 AA-01 多级展开，M8*12 螺杆一共需要多少件？',g,data)!;
  assert.match(result,/合计 14 件/);
  assert.match(result,/B ×2.*螺杆 ×3.*小计 12 件/);
  assert.doesNotMatch(result,/120/);
  assert.equal(checkReferences('[文件:不存在.dwg]',g.sheets),'（引用未核实）');
  assert.match(checkReferences('[图号:B]',[...g.sheets,{...g.sheets[1],file:'另一个目录/同名.dwg'}]),/另一个目录/);
  assert.equal(itemMeasures({name:'带材',notes:'展开L=432'}).length,0);
  assert.equal(itemMeasures({name:'管',notes:'L=35 cm'}).length,0);
});

test('旧库升级校验机器字段，保留人工图号，索引同步且重复打开无额外修改',()=>{
  const db=new DatabaseSync(':memory:');
  const old=new DrawingStore(db);
  for(const id of ['auto','human']){
    const r=drawing(id,'304-2B');
    r.extraction.title_block.material='304-2B';
    r.sourceFormat='dwg';
    if(id==='human')r.resultStatus='reviewed';
    const record={...r,parseTrace:{steps:[{id:'entities',output:[['材料栏','304-2B']]}]}};
    db.prepare('INSERT INTO drawings VALUES(?,1,?,?)').run(id,JSON.stringify(record),r.updatedAt);
    old.projects.add(r,'default');
    old.search.replace(r);
  }
  db.exec("UPDATE project_drawings SET data=json_remove(data,'$.measures')");
  const store=new DrawingStore(db);
  assert.equal(store.read('auto')!.extraction.title_block.part_number,'');
  assert.equal(store.read('human')!.extraction.title_block.part_number,'304-2B');
  assert.equal(store.read('human')!.version,1);
  assert.equal(db.prepare("SELECT number FROM search_pages WHERE drawing='auto'").get()?.number,'');
  assert.equal(new DrawingStore(db).read('auto')!.version,2);
  db.close();
});

test('旧预览更新跳过校对、配对及解析中图纸，并检查出图期间发生的版本变化',async ()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs(drawing TEXT,status TEXT)');
  const store=new DrawingStore(db);
  const ids=['parsed','reviewed','pair','running','edit'];
  for (const id of ids) {
    const r=drawing(id,id);
    r.pdfBase64=id;
    r.sourceFormat='dwg';
    if (id==='reviewed') r.resultStatus='reviewed';
    db.prepare('INSERT INTO drawings VALUES(?,1,?,?)').run(id,JSON.stringify(r),r.updatedAt);
    store.projects.add(r,'default');
    db.prepare('INSERT INTO dwg_preview_repairs VALUES(?,1)').run(id);
    for(let n=0;n<(id==='pair'?2:1);n++)
      db.prepare('INSERT INTO sources VALUES(?,?,?,?,?,?)').run(id,n,id,'',0,Buffer.from('original'));
  }
  db.exec("INSERT INTO jobs VALUES('running','running')");
  const calls:string[]=[];
  const count=await store.repairPreviews(async id=>{
    calls.push(id);
    if(id==='edit') db.exec("UPDATE drawings SET version=2 WHERE id='edit'");
    return {imageDataUrl:'new',thumbnailDataUrl:'thumbnail',pdfBase64:'repaired',pageCount:1};
  });
  assert.equal(count,1);
  assert.deepEqual(calls.sort(),['edit','parsed']);
  for(const id of ids)assert.equal(store.read(id)!.pdfBase64,id==='parsed'?'repaired':id);
  assert.equal(db.prepare('SELECT count(*) n FROM dwg_preview_repairs').get()?.n,1);
  db.close();
});

test('人工确认跨重解析、数量变更和明细重排保留，源明细或目标版本改变后要求复核', () => {
  const a = drawing('a','A',[item('',1,'盖板'),item('X')]);
  const b = drawing('b','B');
  const first = build(a,b);
  const saved = reconcile(first.sheets, [], new Set(), { mode:'link', key:first.links[0].key, child:'b' });
  const again = a.extraction.bom_items.reverse();
  again[1].quantity = 4;
  again[1].id = 'new';
  const rerun = () => reconcile([projectSheet(a)!, projectSheet(b)!], saved, new Set(['a','b']));
  assert.equal(rerun()[1].status, 'manual');
  again[1].seq = '3';
  again[0].seq = '1';
  again[0].id = 'new-2';
  assert.deepEqual(rerun().map(e => e.status), ['missing','manual']);
  again[1].seq = '1';
  again[0].seq = '2';
  again[1].name = '底板';
  assert.equal(rerun()[1].status,'stale');
  again[1].name = '盖板';
  b.extraction.title_block.version = 'B';
  assert.equal(rerun()[1].status,'stale');
});

test('旧图纸库一次性迁移，保留原记录版本，跳过已删除和未解析图纸', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE drawings (id TEXT PRIMARY KEY, version INTEGER, record TEXT, updated TEXT)');
  const insert = db.prepare("INSERT INTO drawings VALUES (?,7,?,'2026-01-01')");
  insert.run('a',JSON.stringify(drawing('a','A',[item('B')])));
  insert.run('b',JSON.stringify(drawing('b','B')));
  insert.run('c',null);
  insert.run('d',JSON.stringify({ ...drawing('d','B'),resultStatus:'pending' }));
  const store = new DrawingStore(db);
  assert.equal(store.read('a')?.projectId,'default');
  assert.equal(store.read('a')?.version,7);
  assert.equal(store.projects.graph('default').links[0].child,'b');
  assert.equal(new DrawingStore(db).projects.list()[0].count,3);
  db.close();
});

async function fixture(t: TestContext) {
  const queue = new TaskQueue(':memory:', async () => createEmptyExtraction(), String);
  const app = express();
  app.use(express.json());
  const projects = queue.library.projects;
  app.use('/drawings',queue.library.routes());
  app.use('/projects',projects.routes(() => queue.pump()));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.close(); queue.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const request = fetch;
  const call = (path:string, body?:unknown, method='POST', extra: Record<string,string> = {}) =>
    request('http://127.0.0.1:' + addr.port + '/' + path, { method,
      headers: { 'X-Drawing-Library':'shared', ...(body instanceof FormData ? {} : { 'Content-Type':'application/json' }), ...extra },
      body: body instanceof FormData ? body : JSON.stringify(body) });
  async function add(record: DrawingRecord) {
    const form = new FormData();
    form.append('record',JSON.stringify(record));
    form.append('info','[]');
    assert.equal((await call('drawings',form)).status,201);
  }
  const graph = () => projects.graph('default');
  const submit = (parents?: string[]) => call('projects/default/bom/build',{
    parents, revision:graph().revision, llm:{ apiKey:'test-only-secret',baseUrl:'https://192.0.2.1/v1',modelName:'test' },
  });
  const job = () => projects.list()[0].job!;
  const wait = async () => {
    for (let n=0; n<200 && ['queued','running'].includes(job().status); n++) await delay(5);
    return job();
  };
  return { call, add, graph, projects, queue, submit, job, wait };
}

test('跨项目移动原子生效，拒绝跨项目确认、过期请求和循环，删除后保留人工复核状态', async t => {
  const { call,add,graph,projects,queue } = await fixture(t);
  const { id } = await (await call('projects',{ name:'项目乙' })).json();
  await add(drawing('a','A',[item('B')]));
  await add({ ...drawing('b','B',[item('',1,'组件')]), projectId:id });
  assert.equal(graph().links[0].status,'missing');
  const decide = (i:number,child:string,revision=graph().revision) => call('projects/default/bom/decision',
    {revision,choice:{key:graph().links[i].key,mode:'link',child}});
  assert.equal((await decide(0,'b')).status,409);
  const move = (records:unknown[]) => call('projects/'+id+'/move',{to:'default',records});
  assert.equal((await move([{id:'b',version:1},{id:'none',version:1}])).status,409);
  assert.equal(projects.graph(id).sheets.length,1);
  assert.equal((await move([{id:'b',version:1}])).status,204);
  assert.equal(queue.library.read('b')?.projectId,'default');
  assert.equal(graph().links[0].child,'b');
  assert.equal((await decide(1,'a')).status,409);
  assert.equal((await decide(0,'b',0)).status,409);
  assert.equal((await decide(0,'b')).status,204);
  assert.equal(graph().links[0].status,'manual');
  assert.equal((await call('drawings/b',undefined,'DELETE',{'If-Match':'2'})).status,204);
  assert.equal(graph().links[0].status,'stale');
  assert.equal(graph().links[0].child,undefined);
  assert.equal((await call('projects/'+id,undefined,'DELETE')).status,204);
});

test('独立 BOM 任务只发送选中父图的待确认候选，拒绝越界建议，推荐不自动建边', async t => {
  const { add,graph,submit,wait,projects } = await fixture(t);
  let calls = 0;
  t.mock.method(globalThis,'fetch',async (_url:unknown,init:RequestInit) => {
    calls++;
    const query = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    assert.equal(query.length,1);
    assert.equal(query[0].parent.number,'A');
    const picks = [{row:0,decision:'recommend',choice:'0-12',confidence:1}, {row:0,decision:'recommend',choice:query[0].options[0].choice,confidence:0.9,reason:'来自另一行的说明'}];
    return Response.json({choices:[{message:{content:JSON.stringify({picks})}}]});
  });
  await add(drawing('a','A',[item('',1,'盖板'),item('B')]));
  await add({ ...drawing('盖板','B'),id:'b' });
  await add(drawing('c','C',[item('',1,'盖板')]));
  assert.equal((await submit(['a'])).status,202);
  const finished = await wait();
  assert.equal(finished.status,'done');
  assert.match(finished.trace!.rows[0].result!, /90% · 明细序号 1 · 名称一致/);
  assert.equal(finished.trace!.rows.length, 1);
  assert.deepEqual(finished.trace?.counts, { checked: 2, linked: 1, pending: 1 });
  assert.equal(finished.trace?.rows[0].key, graph().links[0].key);
  assert.equal(finished.revision, graph().revision);
  assert.match(buildSummary(finished), /已比对 1 项明细，其中 1 项有推荐子图/);
  const [context] = bomKnowledge(graph(), finished);
  assert.deepEqual(context.latest_build?.parents, [context.sheets.find(s => s.number === 'A')!.ref]);
  assert.equal(context.bom_relations[0].candidates?.[0].ai?.reason, '明细序号 1 · 名称一致');
  assert.equal(context.bom_relations[0].child, undefined);
  assert.equal(context.bom_relations[1].child, context.sheets.find(s => s.number === 'B')!.ref);
  assert.equal(context.project.pending, 2);
  assert.equal(context.project.recommended, 1);
  assert.equal(calls,1);
  assert.equal(graph().links[0].candidates[0].ai?.reason,'明细序号 1 · 名称一致');
  assert.equal(graph().links[0].child,undefined);
  assert.equal(graph().links[1].child,'b');
  assert.ok(!graph().links[2].candidates[0].ai);
  assert.ok(!JSON.stringify(projects.list()).includes('test-only-secret'));
  assert.ok(!JSON.stringify(graph()).includes('test-only-secret'));
});

test('否定推荐、错误件号和低置信候选不入库，不计推荐数',async t=>{
  const {add,graph,submit,wait}=await fixture(t);
  t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:JSON.stringify({
    picks:[...['材料不同，证据不足放弃','件7位置与图纸吻合','同名','名称一致','同名'].map((reason,row)=>({
      row,reason,choice:(row===4?1:row)+'-0',confidence:row===2?0.3:0.96,decision:row===3?'abstain':'recommend'
    })), {row:3,decision:'recommend',choice:'3-0',confidence:1}]
  })}}]}));
  await add(drawing('assembly','A',Array.from({length:5},()=>item('',1,'骨架'))));
  await add({...drawing('骨架','B'),id:'frame'});
  await submit();
  const job=await wait();
  assert.equal(job.status,'done');
  assert.equal(job.suggested,0);
  assert.equal(job.completed,5);
  assert.ok(graph().links.every(l=>!l.child && !l.candidates[0].ai));
});

test('构建中校对、取消或上游失败均保留已保存关系，过期结果不落库', async t => {
  const { add,graph,submit,wait,call,job } = await fixture(t);
  await add(drawing('a','A',[item('',1,'盖板')]));
  await add({ ...drawing('盖板','B'),id:'b' });
  let release!: () => void;
  let fail = false;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url:unknown, init:RequestInit) => {
    if (fail) {
      await delay(300,undefined,{signal:init.signal!});
      return new Response('test-only-secret',{status:401});
    }
    await blocked;
    init.signal?.throwIfAborted();
    return Response.json({ choices:[{message:{content:'{"picks":[]}'}}] });
  });
  await submit();
  assert.equal(job().status,'running');
  assert.match(job().trace!.rows[0].item, /盖板/);
  assert.ok(job().trace!.rows[0].evidence);
  assert.equal(job().trace!.rows[0].result, undefined);
  assert.match(bomKnowledge(graph(), job())[0].latest_build?.in_progress?.[0].item ?? '', /盖板/);
  const choice = { key:graph().links[0].key,mode:'leaf' };
  assert.equal((await call('projects/default/bom/decision',{ revision:graph().revision,choice })).status,204);
  release();
  assert.equal((await wait()).status,'error');
  assert.equal(graph().links[0].status,'leaf');
  const [updated] = bomKnowledge(graph(), job());
  assert.ok(updated.latest_build?.historical);
  assert.equal(updated.latest_build?.in_progress, undefined);
  assert.equal(updated.bom_relations[0].status, '仅物料');
  assert.equal((await call('projects/default/bom/decision',{ revision:graph().revision,choice:{...choice,mode:'reset'} })).status,204);
  fail = true;
  await submit();
  assert.equal((await call('projects/default/bom/stop',{job:job().id})).status,204);
  assert.equal((await wait()).status,'stopped');
  assert.equal(bomKnowledge(graph(), job())[0].latest_build?.in_progress, undefined);
  await submit();
  assert.equal((await wait()).status,'error');
  assert.ok(!JSON.stringify(job()).includes('test-only-secret'));
  assert.equal(graph().links[0].status,'review');
});

test('大批次的构建过程只保留最近 24 项，项目问答仍能追溯所有已保存的推荐和版次', async t => {
  const { add, graph, submit, wait } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const input = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    const picks = input.map(({ row }: { row: number }) => ({ row, choice: row+'-0', decision:'recommend',confidence: 0.8 }));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ picks }) } }] });
  });
  await add(drawing('root', 'A', Array.from({ length: 28 }, () => item('B', 1, '盖板'))));
  await add({ ...drawing('盖板1', 'B', [], '甲'), id: 'cover1' });
  await add({ ...drawing('盖板2', 'B', [], '乙'), id: 'cover2' });
  await submit();
  const result = await wait();
  assert.equal(result.status, 'done');
  assert.equal(result.trace?.rows.length, 24);
  assert.match(result.trace!.rows[0].evidence, /版 甲/);
  assert.match(result.trace!.rows[0].evidence, /版 乙/);
  assert.equal(result.completed, 28);
  const [context] = bomKnowledge(graph(), result);
  assert.equal(context.project.recommended, 28);
  assert.match(context.bom_relations[0].candidates?.[0].ai?.reason ?? '', /^明细序号 1 · 图号一致、图名或文件名相近/);
  assert.equal(context.project.linked, 0);
  assert.equal(context.latest_build?.parents, '整个项目');
});

test('校对引起的增量更新只改变相关父图，唯一图号及已确认物料不请求模型', async t => {
  const { add, graph, call, submit, wait } = await fixture(t);
  let calls = 0;
  t.mock.method(globalThis,'fetch',async () => { calls++; throw new Error('unexpected'); });
  await add(drawing('a','A',[item('B'),item('GB/T 6170')]));
  await add(drawing('b','B'));
  await add(drawing('c','C',[item('D')]));
  const before = graph().links[2];
  assert.equal((await submit()).status,202);
  assert.equal((await wait()).status,'done');
  assert.equal(calls,0);
  const revision = graph().revision;
  await call('drawings/b',{version:1,extraction:drawing('b','Z').extraction},'PATCH');
  assert.ok(graph().revision > revision);
  assert.equal(graph().links[0].child,undefined);
  assert.deepEqual(graph().links[2],before);
  await call('drawings/b',{version:2,extraction:drawing('b','B').extraction},'PATCH');
  assert.equal(graph().links[0].child,'b');
  const choice = { key:graph().links[0].key,mode:'leaf' };
  await call('projects/default/bom/decision',{ revision:graph().revision,choice });
  await submit();
  assert.equal((await wait()).status,'done');
  assert.equal(graph().links[0].status,'leaf');
  assert.equal(calls,0);
});

test('人工确认随 SQLite 保存，重启后中断的构建不重发模型请求', async () => {
  const db = new DatabaseSync(':memory:');
  const insertStore = new DrawingStore(db);
  const a = drawing('a','A',[item('B')]), b = drawing('b','B');
  for (const record of [a,b]) {
    db.prepare('INSERT INTO drawings VALUES(?,1,?,?)').run(record.id,JSON.stringify(record),record.updatedAt);
    insertStore.projects.add(record,'default');
  }
  const graph = insertStore.projects.graph('default');
  const app = express();
  app.use(express.json(),insertStore.projects.routes(() => {}));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const post = (route:string,body:unknown) => fetch('http://127.0.0.1:'+address.port+'/default/bom/'+route,
      {method:'POST',headers:{'Content-Type':'application/json','X-Drawing-Library':'shared'},body:JSON.stringify(body)});
    const choice={key:graph.links[0].key,mode:'link',child:'b'};
    assert.equal((await post('decision',{revision:graph.revision,choice})).status,204);
    assert.equal((await post('build',{revision:graph.revision+1,llm:{apiKey:'test-only-secret'}})).status,202);
    assert.equal(insertStore.projects.list()[0].job?.status,'queued');
    insertStore.projects.close();
    const reopened = new DrawingStore(db);
    const edge = reopened.projects.graph('default').links[0];
    assert.equal(edge.status,'manual');
    assert.equal(edge.child,'b');
    assert.equal(reopened.projects.list()[0].job?.status,'error');
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM projects').all()).includes('test-only-secret'));
  } finally { server.close(); db.close(); }
});

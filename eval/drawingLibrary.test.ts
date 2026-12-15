import assert from 'node:assert/strict';
import test from 'node:test';
import {
  drawingStatus, statusGroupByStatus, statusLabels, groupUploads, hasResult, matchesDrawing, newDrawing, supportedFile,
} from '../src/lib/drawingLibrary.ts';
import { mergeOutput } from '../src/lib/parseQueue.ts';
import { finishTrace, newTrace } from '../src/lib/progress.ts';
import { askAssistant, citationMatches, drawingKnowledge, parsingKnowledge } from '../src/lib/chat.ts';

test('图纸管理将全部解析状态归入五组', () => {
  const groups: Record<string, string[]> = {};
  for (const key of Object.keys(statusLabels) as (keyof typeof statusLabels)[]) {
    (groups[statusGroupByStatus[key]] ??= []).push(key);
  }
  assert.deepEqual(groups, {
    pending: ['pending', 'stopped'], running: ['queued', 'retrying', 'running', 'syncing'],
    needs_review: ['parsed', 'needs_review'], completed: ['passed', 'reviewed'], error: ['error'],
  });
});

function file(name: string) {
  return new File(['source:' + name], name);
}

test('问答引用优先使用完整路径，同名文件和同号多版本不误跳到第一张', () => {
  const sheets = ['甲','乙'].map(dir => {
    const record = newDrawing([file('支座.dwg')]);
    record.extraction.title_block.part_number = 'A-001';
    return { ...record, relativePath: dir + '/支座.dwg' };
  });
  assert.deepEqual(citationMatches(sheets, '乙/支座.dwg', true), [sheets[1]]);
  assert.equal(citationMatches(sheets, '支座.dwg', true).length, 2);
  assert.equal(citationMatches(sheets, 'a-001', false).length, 2);
  assert.equal(citationMatches(sheets, '丙/支座.dwg', true).length, 0);
});

test('解析追问只使用当前页的公开内容，重试和失败不带入旧结果，检索不发送原件和预览', () => {
  const record = newDrawing([file('A.pdf')]);
  Object.assign(record, { resultStatus: 'parsed', activePage: 2, pdfBase64: 'raw-data', imageDataUrl: 'raw-data',
    dwgBase64: 'raw-data', thumbnailDataUrl: 'raw-data', dxfTextContext: 'raw-data' });
  record.extraction.title_block.part_number = 'P-02';
  record.extraction.standalone_texts.push({ id:'t', text:'去毛刺', type:'说明', box_2d:[0,0,1,1] });
  const active = newTrace(record.fileName, 1, ['preview', 'vision', 'tables']);
  const [progress] = parsingKnowledge(record, active);
  assert.equal(progress.page, 1);
  assert.equal(progress.analysis?.steps[1].name, '版面与标注识别');
  assert.equal(progress.analysis?.steps[2].name, '表格裁图识别');
  for (const trace of [active, finishTrace(active, 'done'), finishTrace(active, 'error', '失败'), newTrace(record.fileName, 2, ['vision'])])
    assert.doesNotMatch(JSON.stringify(parsingKnowledge(record, trace)), /P-02|去毛刺|raw-data/);
  const done = finishTrace(newTrace(record.fileName, 2, ['vision', 'tables']), 'done');
  done.steps[1].output = [['图号', '已被 CAD 原文纠正的裁图读数']];
  const result = JSON.stringify(parsingKnowledge(record, done));
  assert.match(result, /去毛刺/);
  assert.match(result, /P-02/);
  assert.doesNotMatch(result, /已被 CAD 原文纠正的裁图读数/);
  assert.doesNotMatch(result + JSON.stringify(drawingKnowledge(record)), /raw-data|sourceFiles|box_2d/);
});

test('三个问答入口共用模型配置、最近四轮消息与取消信号，并处理空响应', async t => {
  const controller = new AbortController();
  const llm = { provider: 'openai_compatible' as const, modelName: 'test', baseUrl: '', apiKey: '' };
  const messages = Array.from({ length: 12 }, (_, i) => ({
    id: String(i), text: String(i), role: i % 2 ? 'model' as const : 'user' as const, timestamp: '',
  }));
  for (const mode of ['search', 'bom', 'parsing'] as const) {
    const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, '/api/ai/rag-chat');
      assert.equal(init.signal, controller.signal);
      assert.deepEqual(JSON.parse(String(init.body)), {
        mode, query: '追问', knowledgeBase: [{ page: 3 }], llmConfig: llm,
        history: messages.slice(-8).map(({ role, text }) => ({ role, text })),
      });
      return Response.json({ answer: '回答' });
    });
    assert.equal(await askAssistant(mode, '追问', messages, [{ page: 3 }], llm, controller.signal), '回答');
    mock.mock.restore();
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ answer: '   ' }));
  await assert.rejects(askAssistant('bom', '追问', [], [], llm, controller.signal), /未收到模型回复/);
});

test('上传只创建待解析记录，保存原始文件，不依赖转换服务和模型', async () => {
  for (const name of ['A.dwg', 'A.DXF', 'A.pdf', 'A.png', 'A.tiff']) {
    const record = newDrawing([file(name)]);
    assert.equal(drawingStatus(record), 'pending');
    assert.equal(hasResult(record), false);
    assert.equal(record.imageDataUrl, '');
    assert.equal(record.parseTrace, undefined);
    assert.equal(record.pdfBase64, undefined);
    assert.equal(await record.sourceFiles?.[0].text(), 'source:' + name);
    assert.equal(drawingStatus(record, record.id), 'running');
    assert.equal(drawingStatus(record, 'other'), 'pending');
    assert.notEqual(newDrawing([file(name)]).id, record.id);
  }
  assert.throws(() => newDrawing([file('bad.exe')]), /不支持/);
  assert.throws(() => newDrawing([new File([], 'empty.pdf')]), /文件为空/);
});

test('多选时只配对同名 DWG 和 PNG，保留原文件顺序和其余独立图纸', () => {
  const files = ['a.PNG', 'B.pdf', 'A.dwg', 'c.DWG', 'd.png', 'E.dwg', 'e.png'].map(file);
  const records = groupUploads(files).map(newDrawing);
  assert.deepEqual(records.map((d) => d.sourceFiles?.map((f) => f.name)), [
    ['A.dwg', 'a.PNG'], ['B.pdf'], ['c.DWG'], ['d.png'], ['E.dwg', 'e.png'],
  ]);
  assert.equal(records[0].sourceFormat, 'dwg');
});

test('首次失败或停止不进入检索和 BOM，原图仍可重新解析', () => {
  const uploaded = newDrawing([file('P01.dwg')]);
  for (const status of ['error', 'stopped'] as const) {
    const trace = finishTrace(newTrace(uploaded.fileName, 1, ['input']), status);
    const next = mergeOutput(uploaded, 'job', { trace });
    assert.equal(drawingStatus(next), status);
    assert.equal(hasResult(next), false);
    assert.equal(next.id, uploaded.id);
    assert.equal(next.sourceFiles, uploaded.sourceFiles);
    assert.equal(next.lastAttempt, trace);
  }
});

test('校对后的图纸重试失败时保留上次成功的结果、页码和解析过程', () => {
  const uploaded = newDrawing([file('A.pdf')]);
  const success = finishTrace(newTrace(uploaded.fileName, 2, ['input']), 'done');
  const previous = { ...uploaded, resultStatus: 'reviewed' as const, activePage: 2, parseTrace: success };
  previous.extraction.title_block.part_name = '注水泵';
  previous.extraction.title_block.part_number = 'P-002';
  const failed = mergeOutput(previous, 'job', { trace: finishTrace(newTrace(uploaded.fileName, 1, ['input']), 'error') });
  assert.equal(drawingStatus(previous), 'reviewed');
  assert.equal(drawingStatus(failed), 'error');
  assert.equal(hasResult(failed), true);
  assert.equal(failed.activePage, 2);
  assert.equal(failed.lastAttempt?.page, 1);
  assert.equal(failed.parseTrace, success);
  assert.equal(failed.extraction, previous.extraction);
  assert.ok(matchesDrawing(failed, '注水'));
  assert.ok(matchesDrawing(failed, 'p-002'));
  assert.ok(matchesDrawing(failed, 'a.PDF'));
});

test('旧数据和内置示例无需重新解析', () => {
  const { resultStatus, sourceFiles, ...legacy } = newDrawing([file('legacy.pdf')]);
  assert.equal(drawingStatus(legacy), 'parsed');
  assert.ok(hasResult(legacy));
  assert.ok(hasResult({ ...legacy, isDemo: true }));
});

test('文件夹按扩展名筛选，子目录中的同名图纸互不配对，可用路径检索', () => {
  const files = ['项目/一车间/图A.DWG', '项目/二车间/图A.png', '项目/二车间/图a.dwg',
    '项目/三车间/图A.pdf', '项目/忽略.txt', '项目/图.jpg.bak', '项目/图A.svg'].map((path) => {
    const item = file(path.split('/').at(-1)!);
    Object.defineProperty(item, 'webkitRelativePath', { value: path });
    return item;
  });
  const records = groupUploads(files.filter(supportedFile)).map(newDrawing);
  assert.deepEqual(records.map((r) => r.sourceFiles?.length), [1, 2, 1]);
  assert.equal(records[1].fileName, '图a.dwg');
  assert.equal(records[1].relativePath, '项目/二车间/图a.dwg');
  assert.ok(matchesDrawing(records[1], '二车间/图A'));
  assert.equal(records[1].sourceFiles?.[1], files[1]);
});


test('任务结果只应用一次，再次同步不会覆盖用户校对', () => {
  const record = newDrawing([file('part.pdf')]);
  const trace = finishTrace(newTrace(record.fileName, 1, ['input']), 'done');
  const result = { trace, extraction: record.extraction };
  const saved = mergeOutput(record, 'job-1', result);
  const reviewed = { ...saved, resultStatus: 'reviewed' as const };
  assert.equal(mergeOutput(reviewed, 'job-1', result), reviewed);
  const failed = finishTrace(newTrace(record.fileName, 2, ['input']), 'error', '解析失败');
  const next = mergeOutput(reviewed, 'job-2', { trace: failed });
  assert.equal(next.resultStatus, 'reviewed');
  assert.equal(next.parseTrace, trace);
  assert.equal(next.lastAttempt, failed);
  assert.equal(next.sourceFiles, record.sourceFiles);
});

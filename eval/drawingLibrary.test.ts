import assert from 'node:assert/strict';
import test from 'node:test';
import {
  drawingStatus, groupUploads, hasResult, matchesDrawing, newDrawing, supportedFile,
} from '../src/lib/drawingLibrary.ts';
import { mergeOutput } from '../src/lib/parseQueue.ts';
import { finishTrace, newTrace } from '../src/lib/progress.ts';

function file(name: string) {
  return new File(['source:' + name], name);
}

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

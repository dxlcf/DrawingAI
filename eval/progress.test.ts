import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import {
  analysisSteps,
  applyStep,
  finishTrace,
  formatElapsed,
  parseElapsed,
  newTrace,
  planRemaining,
  PROGRESS_MIME,
  streamLines,
  type ProgressEvent,
} from '../src/lib/progress.ts';
import { readModelStream } from '../server/model.ts';
import { Progress } from '../server/progress.ts';
import { askAssistant } from '../src/lib/chat.ts';
import { batchElapsed, type TaskInfo } from '../src/lib/parseQueue.ts';
import type { DrawingRecord } from '../src/types/drawing.ts';

test('队列从首张开工计时，并发不累加，排队不沿用上次耗时，结束后固定', () => {
  const trace = { ...newTrace('a', 1, []), startedAt: 1000, endedAt: 8000, status: 'done' as const };
  const a = { id: 'a', parseTrace: trace } as DrawingRecord;
  const b = { id: 'b', parseTrace: { ...trace, startedAt: 3000, endedAt: 10000 } } as DrawingRecord;
  const waiting = new Map<string, TaskInfo>([['b', { id: 'j', drawingId: 'b', batch: '1', status: 'queued', needsSync: false }]]);
  assert.equal(batchElapsed([b], new Map(), waiting, 12000), undefined);
  assert.equal(batchElapsed([a, b], new Map(), waiting, 12000), 11000);
  assert.equal(batchElapsed([a, b], new Map(), new Map(), 12000), 9000);
  assert.equal(parseElapsed({ ...trace, retryWaitMs: 5000 }, 12000), 2000);
  assert.equal(parseElapsed({ ...trace, retryPausedAt: 3500 }, 12000), 2500);
  assert.equal(formatElapsed(9000), '00:09');
  assert.equal(formatElapsed(3661000), '01:01:01');
});

function fragmented(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
}

test('进度流允许中文字符被分片，兼容 CRLF 和末尾无换行', async () => {
  const lines = [];
  for await (const line of streamLines(fragmented('{"id":"图框"}\r\n{"id":"明细"}')))
    lines.push(JSON.parse(line).id);
  assert.deepEqual(lines, ['图框', '明细']);
});

test('问答按 UTF-8 片段拼接，缺少终止事件时拒绝把暂存内容作为最终回答', async (t) => {
  const partial = '{"type":"delta","text":"齿轮"}\r\n{"type":"delta","text":"装配"}';
  const responses = [partial + '\n{"type":"result","result":{"answer":"核对完成"}}', partial];
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(fragmented(responses.shift()!), {
        headers: { 'Content-Type': PROGRESS_MIME + '; charset=utf-8' },
      })
  );
  const pieces: string[] = [];
  const ask = () =>
    askAssistant(
      'parsing',
      '图名',
      [],
      [],
      { provider: 'openai_compatible', baseUrl: '', modelName: '', apiKey: '' },
      new AbortController().signal,
      (e) => {
        if (e.type === 'delta') pieces.push(e.text);
      }
    );
  assert.equal(await ask(), '核对完成');
  assert.deepEqual(pieces, ['齿轮', '装配']);
  await assert.rejects(ask(), /中断/);
});

test('只对模型正文计数，并接收独立的用量事件', async () => {
  const counts: number[] = [];
  const chunks = [
    ': ping',
    'data: {"choices":[{"delta":{"reasoning_content":"不要显示"}}]}',
    'data: {"choices":[{"delta":{"content":"工程"}}]}',
    'data: {"choices":[{"delta":{"content":"图"},"finish_reason":"stop"}]}',
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}',
    'data: [DONE]',
  ];
  const output = await readModelStream(fragmented(chunks.join('\n\n')), (n) => counts.push(n));
  assert.deepEqual(counts, [2, 3]);
  assert.equal(output.choices[0].message.content, '工程图');
  assert.equal(output.usage?.completion_tokens, 3);
  await assert.rejects(
    readModelStream(fragmented(chunks[2]), () => {}),
    /中断/
  );
});

test('并行任务可逆序完成，失败和停止时保留已完成阶段，后续不再更新', () => {
  let trace = newTrace('test.dwg', 1, analysisSteps(true));
  trace = applyStep(trace, { type: 'step', id: 'entities', status: 'done', detail: 'CAD' });
  trace = applyStep(trace, { type: 'step', id: 'layout', status: 'running', detail: '定位' });
  trace = applyStep(trace, { type: 'step', id: 'semantic', status: 'running', detail: '内容' });
  const stopped = finishTrace(trace, 'stopped');
  assert.deepEqual(
    stopped.steps.map((s) => s.status),
    ['done', 'stopped', 'stopped', 'waiting', 'waiting', 'waiting']
  );
  const error = finishTrace(trace, 'error', '服务超时', 'semantic');
  assert.deepEqual(
    error.steps.map((s) => s.status),
    ['done', 'stopped', 'error', 'waiting', 'waiting', 'waiting']
  );
  const done = { type: 'step', id: 'semantic', status: 'done', detail: '2 项尺寸', duration: 131 } as const;
  assert.equal(applyStep(error, done), error);
  assert.equal(applyStep(stopped, done), stopped);
  const next = applyStep(trace, done);
  assert.deepEqual(
    next.steps.map((s) => s.status),
    ['done', 'running', 'done', 'waiting', 'waiting', 'waiting']
  );
  assert.equal(next.steps[2].duration, 131);
});

test('多页 DWG 以图像模式识别，只展示实际执行的步骤', () => {
  const trace = newTrace('example.dwg', 2, ['preview', ...analysisSteps(true)]);
  const ready = applyStep(trace, { type: 'step', id: 'preview', status: 'done', detail: '第 2 页' });
  assert.deepEqual(
    planRemaining(ready, analysisSteps(false)).steps.map((s) => s.id),
    ['preview', 'vision', 'tables', 'merge', 'audit']
  );
});

test('流式服务上报失败的具体环节，主动断开会中止请求，普通调用继续使用原协议', async () => {
  const messages: ProgressEvent[] = [];
  const req = { get: () => PROGRESS_MIME } as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    set() {},
    write(line: string) {
      messages.push(JSON.parse(line));
    },
    end() {},
  }) as unknown as Response;
  const progress = new Progress(req, res);
  await assert.rejects(
    progress.run(
      'semantic',
      '识别',
      (hooks) => {
        hooks.onChars?.(13);
        throw new Error('internal');
      },
      () => '完成'
    )
  );
  progress.fail('解析出错');
  assert.equal(messages[0].type, 'step');
  assert.deepEqual(messages.at(-1), { type: 'error', id: 'semantic', message: '解析出错' });
  assert.doesNotMatch(JSON.stringify(messages), /internal/);
  const second = new Progress(req, res);
  res.emit('close');
  assert.ok(second.signal.aborted);
  const regular = new Progress({ get: () => '*/*' } as unknown as Request, res);
  assert.equal(regular.streaming, false);
  assert.equal(
    await regular.run(
      'vision',
      '',
      (hooks) => hooks.onChars,
      () => '完成'
    ),
    undefined
  );
});

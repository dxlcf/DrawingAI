import type { DrawingExtractionResult, LayoutRegion } from '../types/drawing.ts';

export const PROGRESS_MIME = 'application/x-ndjson';

export const stepNames = {
  input: '准备图纸',
  decode: '读取 DWG 图元',
  pdf: '生成 PDF',
  dxf: '转换 DXF',
  preview: '生成图纸预览',
  entities: '提取 CAD 数据',
  layout: '版面定位',
  semantic: '工程语义解析',
  vision: '版面与标注识别',
  tables: '表格裁图识别',
  merge: '汇总与校验',
  audit: '自动审核',
};
export type StepId = keyof typeof stepNames;

export interface StepEvent {
  type: 'step';
  id: StepId;
  status: 'running' | 'done';
  detail: string;
  model?: string;
  duration?: number;
  chars?: number;
  tokens?: { input: number; output: number };
  output?: [string, string][];
  retries?: string[];
}

export type ProgressEvent =
  | StepEvent
  | { type: 'layout'; regions: LayoutRegion[] }
  | { type: 'error'; id?: StepId; message: string }
  | { type: 'pdf'; base64: string }
  | { type: 'result'; extraction: DrawingExtractionResult };

export interface ParseStep extends Omit<StepEvent, 'status' | 'type'> {
  status: 'waiting' | 'running' | 'done' | 'error' | 'stopped';
  startedAt?: number;
}

export interface ParseTrace {
  fileName: string;
  page: number;
  startedAt: number;
  neverStarted?: boolean;
  retryPausedAt?: number;
  retryWaitMs?: number;
  autoRetries?: number;
  endedAt?: number;
  status: 'running' | 'done' | 'error' | 'stopped';
  error?: string;
  steps: ParseStep[];
}

export function parseElapsed(trace: ParseTrace, now: number) {
  return Math.max(0, (trace.retryPausedAt ?? trace.endedAt ?? now) - trace.startedAt - (trace.retryWaitMs ?? 0));
}

export function formatElapsed(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return (hours ? pad(hours) + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
}

export function resultSummary(data: DrawingExtractionResult): Pick<StepEvent, 'detail' | 'output'> {
  const title = data.title_block;
  return {
    detail: [
      data.layout_regions.length + ' 个分区',
      data.bom_items.length + ' 行明细',
      data.semantic_dimensions.length + ' 项标注',
      data.technical_requirements.length + ' 条技术要求',
    ].join(' · '),
    output: [
      ['图名', title.part_name],
      ['图号', title.part_number],
      ['图幅', title.sheet_size],
      ...(title.projection_method ? [['投影法', title.projection_method] as [string, string]] : []),
      ...(title.general_tolerance ? [['一般公差', title.general_tolerance] as [string, string]] : []),
      ['附表', data.other_tables.map((t) => t.table_name).join('、')],
      ['独立说明', data.standalone_texts.length + ' 条'],
    ],
  };
}

export function analysisSteps(withCad: boolean): StepId[] {
  return withCad ? ['entities', 'layout', 'semantic', 'tables', 'merge', 'audit'] : ['vision', 'tables', 'merge', 'audit'];
}

export function newTrace(fileName: string, page: number, ids: StepId[]): ParseTrace {
  return {
    fileName,
    page,
    startedAt: Date.now(),
    status: 'running',
    steps: ids.map((id) => ({ id, status: 'waiting', detail: '' })),
  };
}

// An external converter or a multi-page PDF may change which steps apply.
export function planRemaining(trace: ParseTrace, ids: StepId[]): ParseTrace {
  const past = trace.steps.filter((step) => step.status !== 'waiting');
  return { ...trace, steps: [...past, ...ids.map((id) => ({ id, status: 'waiting' as const, detail: '' }))] };
}

export function applyStep(trace: ParseTrace, event: StepEvent): ParseTrace {
  if (trace.status !== 'running') return trace;
  const now = Date.now();
  const { type, ...data } = event;
  const steps = trace.steps.map((step) => {
    if (step.id !== event.id || step.status === 'done') return step;
    const startedAt = step.startedAt ?? now;
    return {
      ...step,
      ...data,
      startedAt,
      duration: data.status === 'done' ? (data.duration ?? now - startedAt) : undefined,
    };
  });
  return { ...trace, steps };
}

export function finishTrace(
  trace: ParseTrace,
  status: 'done' | 'error' | 'stopped',
  error?: string,
  failed?: StepId
): ParseTrace {
  if (trace.status !== 'running') return trace;
  const endedAt = Date.now();
  const problem =
    status === 'error' ? (failed ?? trace.steps.find((s) => s.status === 'running')?.id) : undefined;
  return {
    ...trace,
    status,
    endedAt,
    error,
    steps: trace.steps.map((step) => {
      if (step.status === 'done') return step;
      if (step.status === 'waiting' && step.id !== problem) return step;
      return {
        ...step,
        status: step.id === problem ? 'error' : 'stopped',
        duration: step.startedAt === undefined ? undefined : endedAt - step.startedAt,
      };
    }),
  };
}

// Both NDJSON events and compatible-model SSE can split a UTF-8 character across chunks.
export async function* streamLines(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const parts = (pending + decoder.decode(value, { stream: true })).split('\n');
      pending = parts.pop()!;
      for (const line of parts) yield line.trimEnd();
    }
    pending += decoder.decode();
    if (pending) yield pending.trimEnd();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

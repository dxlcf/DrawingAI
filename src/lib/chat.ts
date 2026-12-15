import { relationLabels, type BomGraph, type BomJob } from '../types/bom.ts';
import type { DrawingRecord, LlmConfig, RagMessage } from '../types/drawing.ts';
import { needsReview } from './bom.ts';
import { PROGRESS_MIME, streamLines, stepNames, type ParseTrace } from './progress.ts';
import type { ChatEvent, ChatListener } from '../types/chat.ts';

export type ChatMode = 'search' | 'parsing' | 'bom';

export function citationMatches(drawings: DrawingRecord[], value: string, byFile: boolean) {
  if (!value) return [];
  if (!byFile) return drawings.filter(d =>
    d.extraction.title_block.part_number.trim().toUpperCase() === value.toUpperCase());
  const exact = drawings.filter(d => (d.relativePath || d.fileName) === value);
  return exact.length ? exact : drawings.filter(d => d.fileName === value);
}

// Pick public engineering fields explicitly. Records also contain originals, PDFs and previews.
export function drawingKnowledge(record: DrawingRecord) {
  const data = record.extraction;
  return {
    file_name: record.relativePath || record.fileName,
    page: record.activePage ?? 1,
    title_block: data.title_block,
    review_notes: record.extraction.review_notes,
    bom_items: data.bom_items.map(({ id: _, ...item }) => item),
    other_tables: data.other_tables.map(({ id: _, box_2d: _box, ...table }) => table),
    technical_requirements: data.technical_requirements,
    semantic_dimensions: data.semantic_dimensions.map(({ id: _, box_2d: _box, ...dim }) => dim),
    flags: data.flags,
  };
}

export function parsingKnowledge(record: DrawingRecord, trace?: ParseTrace) {
  const current = record.resultStatus !== 'pending' && (!trace || trace.status === 'done') &&
    (!trace || trace.page === (record.activePage ?? 1));
  return [{
    ...(current ? {
      ...drawingKnowledge(record),
      standalone_texts: record.extraction.standalone_texts.map(t => t.text),
      regions: record.extraction.layout_regions.map(r => r.label),
    } : { file_name: record.fileName, page: trace?.page ?? record.activePage ?? 1 }),
    analysis: trace && {
      status: trace.status, error: trace.error, retries: trace.autoRetries,
      steps: trace.steps.map(s => ({
        name: stepNames[s.id], status: s.status, detail: s.detail,
        output: current && (['semantic', 'tables', 'merge'].includes(s.id) || record.resultStatus === 'reviewed') ? undefined : s.output,
        duration_ms: s.duration, tokens: s.tokens, received_chars: s.chars,
      })),
    },
  }];
}

export function buildSummary(job: BomJob) {
  if (job.status !== 'done' || !job.completed) return job.message;
  if (!job.suggested) return `已比对 ${job.completed} 项明细，均未获得有效推荐。请在「待确认」中核对候选图纸。`;
  const skipped = job.completed - job.suggested;
  return `已比对 ${job.completed} 项明细，其中 ${job.suggested} 项有推荐子图` +
    (skipped ? `，另有 ${skipped} 项未获得有效推荐。` : '。') +
    '推荐项需人工确认后才会计入装配关系。';
}

// Refer to sheets by a short, unique index. Part numbers alone are ambiguous across versions.
export function bomKnowledge(graph: BomGraph, job?: BomJob) {
  const refs = new Map(graph.sheets.map((s, i) => [s.id, i + 1]));
  const current = job && job.revision === graph.revision ? job : undefined;
  const pending = graph.links.filter(needsReview);
  return [{
    project: {
      id: graph.projectId, revision: graph.revision, drawings: graph.sheets.length, rows: graph.links.length,
      statuses: Object.fromEntries(Object.entries(relationLabels).map(([key,label]) =>
        [label,graph.links.filter(e=>e.status === key).length])),
      assemblies: graph.sheets.filter(s => s.items.length).length,
      linked: graph.links.filter(e => e.child).length,
      pending: pending.length,
      recommended: pending.filter(e => e.candidates.some(c => c.ai)).length,
      recommended_at_least_90_percent: pending.filter(e=>e.candidates.some(c=>(c.ai?.confidence??0)>=0.9)).length,
    },
    latest_build: current ? {
      status: current.status, scope: current.scope, parents: current.parents?.map(id => refs.get(id)) ?? '整个项目',
      message: buildSummary(current), total: current.total, completed: current.completed, suggested: current.suggested,
      rules: current.trace?.counts ?? current.trace?.summary,
      // A finished job's suggestions are in the saved links. Aborted suggestions must never be used.
      in_progress: current.status === 'running' ? current.trace?.rows.map(({ key: _, ...row }) => row) : undefined,
    } : job ? { status: job.status, scope: job.scope, message: buildSummary(job), historical: true } : undefined,
    sheets: graph.sheets.map(({ id, number, name, file, material, version, page, measures }) =>
      ({ ref: refs.get(id), number, name, file, material, version, page,
        dimensions: measures?.length ? measures.map(m=>[m.kind,m.label,m.raw]) : undefined })),
    bom_relations: graph.links.map(e => {
      const { id: _, ...item } = graph.sheets[refs.get(e.parent)! - 1].items[e.index];
      return {
        parent: refs.get(e.parent), row: e.index + 1, ...item,
        status: relationLabels[e.status], reason: e.reason, child: e.child ? refs.get(e.child) : undefined,
        candidates: needsReview(e) && e.candidates.length ? e.candidates.map(c =>
          ({ ref: refs.get(c.id), evidence: c.reason, score: c.score, ai: c.ai })) : undefined,
      };
    }),
  }];
}

export async function requestChat<T extends { answer: string }>(
  body: { mode: ChatMode; query: string; llmConfig: LlmConfig; [key: string]: unknown },
  messages: RagMessage[],
  signal: AbortSignal,
  notify?: ChatListener
): Promise<T> {
  const res = await fetch('/api/ai/rag-chat', {
    method: 'POST',
    headers: { Accept: PROGRESS_MIME, 'Content-Type': 'application/json', 'X-Drawing-Library': 'shared' },
    signal,
    cache: 'no-store',
    body: JSON.stringify({ ...body, history: messages.slice(-8).map(({ role, text }) => ({ role, text })) }),
  });
  function checked(data: T) {
    if (typeof data?.answer !== 'string' || !data.answer.trim()) throw new Error('未收到模型回复，请重试。');
    return data;
  }
  if (!res.ok || !res.headers.get('Content-Type')?.includes(PROGRESS_MIME)) {
    const data = await res.json().catch(() => null);
    signal.throwIfAborted();
    if (!res.ok) throw new Error(data?.error || `智能问答失败 (HTTP ${res.status})`);
    return checked(data);
  }
  if (!res.body) throw new Error('未收到模型回复，请重试。');
  for await (const line of streamLines(res.body)) {
    signal.throwIfAborted();
    if (!line) continue;
    let event: ChatEvent<T>;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error('回答数据格式异常，请重试。');
    }
    if (event.type === 'error') throw new Error(event.message);
    if (event.type === 'result') return checked(event.result);
    if (['delta', 'status', 'summary', 'turn', 'assistant', 'tool', 'local', 'compat'].includes(event.type)) notify?.(event);
  }
  throw new Error('回答传输中断，请重试。');
}

export async function askAssistant(mode: ChatMode, query: string, messages: RagMessage[], knowledgeBase: unknown[],
  llmConfig: LlmConfig, signal: AbortSignal, notify?: ChatListener): Promise<string> {
  const result = await requestChat({ mode, query, knowledgeBase, llmConfig }, messages, signal, notify);
  return result.answer.trim();
}

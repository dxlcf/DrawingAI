import type { LlmConfig, RagMessage } from '../types/drawing';
import type { Evidence, SearchAnswer, SearchFilters, SearchReference } from '../types/search';
import type { ChatListener } from '../types/chat';
import { requestChat } from './chat';

export interface SearchContext {
  projectId: string;
  filters: SearchFilters;
  reference?: SearchReference;
  onEvidence: (e: Evidence) => void;
}

export async function searchApi<T>(
  project: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: string
): Promise<T> {
  const url = project ? '/api/projects/' + encodeURIComponent(project) + '/search' + path : '/api/' + path;
  const response = await fetch(url, {
    method: method || (body ? 'POST' : 'GET'),
    signal,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Drawing-Library': 'shared' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.headers.get('Content-Type')?.includes('application/json'))
    throw new Error('当前后端未提供检索服务，请启动新版后端。');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '检索请求失败');
  return data;
}

export function askSearch(
  context: SearchContext,
  query: string,
  messages: RagMessage[],
  llmConfig: LlmConfig,
  signal: AbortSignal,
  notify?: ChatListener
) {
  const { projectId, filters, reference } = context;
  return requestChat<SearchAnswer>(
    { mode: 'search', projectId, filters, reference, query, llmConfig },
    messages,
    signal,
    notify
  );
}

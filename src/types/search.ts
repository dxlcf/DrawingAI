import type { Box2D } from './drawing.ts';

export type Channel = 'text' | 'image';
export type SearchScope = 'shared' | Channel | 'rerank';
export interface SearchConnection {
  baseUrl?: string;
  apiKey?: string;
  hasKey?: boolean;
  clearKey?: boolean;
  keyUrl?: string;
}
export interface SearchModels {
  connections?: Partial<Record<SearchScope, SearchConnection>>;
  text: string;
  image: string;
  rerank: string;
}
export interface SearchFilters {
  material?: string;
  flags?: string[];
  version?: string;
  number?: string;
  dimension?: string;
  min?: number;
  max?: number;
  unit?: string;
  category?: string;
  quantity?: number;
  measure?: string;
  tableTerms?: string[];
  name?: string;
  fit?: string;
  upper?: number;
  lower?: number;
}
export type SearchReference = { drawing: string } | { token: string };
export interface SearchRequest {
  query: string;
  filters?: SearchFilters;
  reference?: SearchReference;
  visual?: boolean;
  offset?: number;
  limit?: number;
}
export interface Evidence {
  id: string;
  drawing: string;
  page: number;
  version: number;
  target: string;
  label: string;
  raw: string;
  box?: Box2D;
  source: string;
}
export interface SearchHit {
  similarities?: Partial<Record<Channel, number>>;
  id: string;
  page: number;
  score: number;
  channels: string[];
  evidence: Evidence[];
}
export interface SearchResult {
  hits: SearchHit[];
  total: number;
  warnings: string[];
  ranked: boolean;
}
export interface SearchStatus {
  enabled: boolean;
  paused: boolean;
  total: number;
  ready: number;
  pending: number;
  text: number;
  image: number;
  failures: { drawing: string; message: string }[];
  active?: string;
  online: boolean;
  message: string;
  revision: number;
}
export interface SearchTrace {
  tool: string;
  detail: string;
}
export interface SearchAnswer {
  answer: string;
  /** Structured version of the excerpt table following the opening summary. */
  excerpts?: { text: string; refs: number[] }[];
  citations: Evidence[];
  steps: SearchTrace[];
  warnings: string[];
  matches: { evidence: Evidence; channels: string[] }[];
}

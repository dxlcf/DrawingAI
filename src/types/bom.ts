import type { BomItem } from './drawing.ts';

export const DEFAULT_PROJECT = 'default';

export interface BomJob {
  id: string;
  status: 'queued' | 'running' | 'done' | 'stopped' | 'error';
  scope: number;
  /** Omitted for a project-wide run. Older jobs also lack revision metadata. */
  parents?: string[];
  revision?: number;
  total: number;
  completed: number;
  suggested: number;
  trace?: {
    summary: string;
    counts?: { checked: number; linked: number; pending: number };
    rows: { key?: string; item: string; evidence: string; result?: string }[];
  };
  message: string;
}

export interface Project {
  id: string;
  name: string;
  count: number;
  revision: number;
  job?: BomJob;
}

export interface BomSheet {
  id: string;
  file: string;
  page: number;
  number: string;
  name: string;
  version: string;
  material: string;
  category: string;
  references: string;
  specs: string;
  measures?: import('../lib/bomSpecs.ts').BomMeasure[];
  items: BomItem[];
}

export const relationLabels = {
  auto: '自动关联', manual: '人工确认', standard: '标准件', purchased: '外购件',
  leaf: '仅物料', review: '待确认', missing: '缺少图纸', conflict: '版本冲突',
  stale: '需重新确认', cycle: '循环引用',
};

export interface Candidate {
  conflict?: string;
  id: string;
  reason: string;
  score: number;
  ai?: { reason: string; confidence: number };
}

export interface BomLink {
  parent: string;
  index: number;
  key: string;
  status: keyof typeof relationLabels;
  child?: string;
  reason: string;
  candidates: Candidate[];
  locked?: boolean;
}

export interface BomGraph {
  projectId: string;
  revision: number;
  sheets: BomSheet[];
  links: BomLink[];
}

export interface BomDecision {
  key: string;
  mode: 'link' | 'leaf' | 'reset';
  child?: string;
}

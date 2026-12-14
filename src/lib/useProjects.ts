import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_PROJECT, type Project, type BomDecision, type BomGraph } from '../types/bom';
import type { DrawingRecord, LlmConfig } from '../types/drawing';
import { storageError } from './drawingLibrary';

class LegacyServer extends Error {}

async function request<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch('/api/projects' + path, {
    method, headers: { 'Content-Type': 'application/json', 'X-Drawing-Library': 'shared' },
    cache: 'no-store', body: data ? JSON.stringify(data) : undefined,
  });
  if (!path && method === 'GET' && response.headers.get('content-type')?.includes('text/html'))
    throw new LegacyServer('当前服务仍在运行旧版后端。重启 DrawingAI 后即可使用项目管理和多级 BOM。');
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || '无法读取项目数据，请检查服务连接。');
  }
  return response.status === 204 || response.status === 202 ? undefined as T : response.json();
}

const selectionKey = 'drawingai_project';
export function useProjects(drawings: DrawingRecord[], ready: boolean) {
  const [selected, setSelected] = useState(() => localStorage.getItem(selectionKey) || DEFAULT_PROJECT);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<BomGraph>();
  const [generation, refresh] = useState(0);
  const cache = useRef<BomGraph | undefined>(undefined);
  const current = projects.find(p => p.id === selected) ?? projects[0];
  const id = current?.id ?? selected;
  const graph = saved?.projectId === id && current?.revision === saved?.revision ? saved : undefined;
  const select = useCallback((value: string) => {
    localStorage.setItem(selectionKey, value);
    setSelected(value);
  }, []);

  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let timeout: number;
    async function poll() {
      let delay = 3500;
      try {
        const list = await request<Project[]>('');
        if (disposed) return;
        const project = list.find(p => p.id === selected) ?? list[0];
        if (project.id !== selected) select(project.id);
        if (project.job && ['queued','running'].includes(project.job.status)) delay = 650;
        if (cache.current?.projectId !== project.id || cache.current.revision !== project.revision) {
          const data = await request<BomGraph>('/' + project.id + '/bom');
          if (disposed) return;
          if (data.revision !== project.revision) {
            delay = 100;
            return;
          }
          cache.current = data;
          setSaved(data);
        }
        // Publish metadata and graph together so a revision change keeps the current BOM view mounted.
        setProjects(list);
        setError('');
      } catch (err) {
        if (disposed) return;
        if (err instanceof LegacyServer) {
          // Vite may refresh the UI before its Express process has loaded the new routes.
          setProjects([{ id: DEFAULT_PROJECT, name: '共享图纸库', count: drawings.length, revision: -1 }]);
          delay = 8000;
        }
        setError(storageError(err));
      } finally {
        if (!disposed) timeout = window.setTimeout(poll, delay);
      }
    }
    void poll();
    return () => { disposed = true; window.clearTimeout(timeout); };
  }, [selected, generation, drawings, ready, select]);

  async function mutate<T = void>(path: string, data?: unknown, method = 'POST') {
    try { return await request<T>(path, method, data); }
    finally { refresh(v => v + 1); }
  }

  return {
    projects, current, id, graph, error, select, legacy: current?.revision === -1,
    create: async (name: string) => {
      const added = await mutate<{id:string}>('', { name });
      setProjects(list => list.some(p => p.id === added.id) ? list :
        [...list, { ...added, name, count: 0, revision: 0 }]);
      return added.id;
    },
    rename: (key: string, name: string) => mutate('/' + key, { name }, 'PATCH'),
    remove: (key: string) => mutate('/' + key, undefined, 'DELETE'),
    move: (to: string, records: DrawingRecord[]) => mutate('/' + id + '/move', {
      to, records: records.map(({ id, version }) => ({ id, version })),
    }),
    decide: (choice: BomDecision, revision: number) =>
      mutate('/' + id + '/bom/decision', { choice, revision }),
    build: (llm: LlmConfig, parents?: string[]) =>
      mutate('/' + id + '/bom/build', { llm, parents, revision: graph?.revision }),
    stop: (job: string) => mutate('/' + id + '/bom/stop', { job }),
  };
}
export type Projects = ReturnType<typeof useProjects>;

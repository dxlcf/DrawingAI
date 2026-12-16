import { normalizeEngineeringNumbers } from './engineeringNumbers.ts';
import type { AppSettings, DrawingRecord } from '../types/drawing';
import { base64ToUint8Array } from './pdfPipeline';

const DB_NAME = 'drawingai_pro_kb_v1';
const STORE_NAME = 'drawings';
const DB_VERSION = 1;

const SETTINGS_KEY = 'drawingai_pro_settings_v1';

/** Gracefully upgrade legacy records saved before layout_regions / other_tables / drawing_category were introduced */
function normalizeStoredRecord(raw: DrawingRecord): DrawingRecord {
  const ext = raw.extraction as unknown as Record<string, unknown>;
  const rawFlags = (ext?.flags as Record<string, unknown>) || {};
  const drawingCategory = Array.isArray(rawFlags.drawing_category)
    ? (rawFlags.drawing_category as string[])
    : Array.isArray(rawFlags.part_category)
      ? (rawFlags.part_category as string[])
      : [];

  return {
    ...raw,
    extraction: {
      ...raw.extraction,
      layout_regions: Array.isArray(ext?.layout_regions)
        ? (ext.layout_regions as DrawingRecord['extraction']['layout_regions'])
        : [],
      other_tables: Array.isArray(ext?.other_tables)
        ? (ext.other_tables as DrawingRecord['extraction']['other_tables'])
        : [],
      flags: {
        drawing_category: drawingCategory,
        material_tags: Array.isArray(rawFlags.material_tags) ? (rawFlags.material_tags as string[]) : [],
        process_and_precision_flags: Array.isArray(rawFlags.process_and_precision_flags)
          ? (rawFlags.process_and_precision_flags as string[])
          : [],
        summary: typeof rawFlags.summary === 'string' ? rawFlags.summary : '',
      },
    },
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onblocked = () => reject(new Error('旧数据库被占用'));
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
  });
}

async function legacyDrawings(): Promise<DrawingRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    db.close();
    req.onsuccess = () => {
      const list = ((req.result as DrawingRecord[]) || [])
        // Keep edited examples and uploads. Leave untouched legacy examples in IndexedDB.
        .filter((d) => !d.isDemo || d.updatedAt !== d.createdAt || !!d.sourceFiles?.length)
        .map(normalizeStoredRecord);
      list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

type Entry = { id: string; version: number; deleted: number };
type StoredFile = { original?: string; name: string; modified: number; mime: string; data: string };
const versions = new Map<string, number>();
const originalIds = new Map<string, string>();

async function request<T>(path = '', options: RequestInit = {}): Promise<T> {
  const res = await fetch('/api/drawings' + path, {
    ...options,
    cache: 'no-store',
    headers: { ...options.headers, 'X-Drawing-Library': 'shared' },
  });
  if (!res.ok) {
    const error = await res.json().catch(() => null);
    throw new Error(error?.error || '无法访问共享图纸库 (HTTP ' + res.status + ')');
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

async function upload(drawing: DrawingRecord, legacy = false) {
  const { sourceFiles, ...record } = drawing;
  const files = drawing.dwgSheet ? [] : sourceFiles ?? [];
  const body = new FormData();
  body.append('record', JSON.stringify(record));
  body.append(
    'info',
    JSON.stringify(files.map((f) => ({ name: f.name, modified: f.lastModified }))),
  );
  for (const file of files) body.append('files', file, file.name);
  return request<{ version: number }>(legacy ? '?legacy=1' : '', { method: 'POST', body });
}

// Originals are immutable. Share one File across sibling sheets and refreshes.
const originals = new Map<string, Promise<File>>();
function sharedFile(id: string, file: StoredFile) {
  const key = file.original!;
  let pending = originals.get(key);
  if (!pending) {
    pending = fetch('/api/drawings/' + encodeURIComponent(id) + '/source', {
      headers: { 'X-Drawing-Library': 'shared' }, cache: 'no-store',
    }).then(async res => {
      if (!res.ok) throw new Error('无法读取 DWG 原件。');
      return new File([await res.blob()], file.name, { type: file.mime, lastModified: file.modified });
    }).catch(err => { originals.delete(key); throw err; });
    originals.set(key, pending);
  }
  return pending;
}

async function loadRecord(id: string) {
  const { record, files } = await request<{ record: DrawingRecord; files: StoredFile[] }>(
    '/' + encodeURIComponent(id) + '?source=reference',
  );
  if (files.length === 1 && files[0].original)
    record.sourceFiles = [await sharedFile(id, files[0])];
  else if (files.length)
    record.sourceFiles = files.map(
      (f) =>
        new File([base64ToUint8Array(f.data).slice()], f.name, {
          type: f.mime,
          lastModified: f.modified,
        }),
    );
  if (files[0]?.original) originalIds.set(id, files[0].original);
  return normalizeStoredRecord(record);
}

// Only read old browser data for migration. A blocked or unavailable IndexedDB must not prevent server access.
async function migrate() {
  let legacy: DrawingRecord[];
  try {
    if (!globalThis.indexedDB) return;
    if (indexedDB.databases && !(await indexedDB.databases()).some((d) => d.name === DB_NAME)) return;
    legacy = await legacyDrawings();
  } catch (error) {
    console.warn('跳过无法读取的旧浏览器图纸库', error);
    return;
  }
  if (!legacy.length) return;
  const known = new Set((await request<Entry[]>()).map((row) => row.id));
  for (const record of legacy) if (!known.has(record.id)) await upload(record, true);
}

export async function libraryChanges(initial = false) {
  const index = await request<Entry[]>();
  const pending = index.filter(
    (row) => !row.deleted && (initial || row.version !== (versions.get(row.id) ?? 0)),
  );
  const live = new Set(index.filter((row) => !row.deleted).map((row) => row.id));
  const removed = [...versions.keys()].filter((id) => !live.has(id));
  const records: DrawingRecord[] = [];
  for (let i = 0; i < pending.length; i += 4) {
    records.push(...(await Promise.all(pending.slice(i, i + 4).map((row) => loadRecord(row.id)))));
  }
  return {
    records,
    removed,
    commit() {
      for (const id of removed) {
        versions.delete(id);
        originalIds.delete(id);
      }
      const retained = new Set(originalIds.values());
      for (const key of originals.keys()) if (!retained.has(key)) originals.delete(key);
      for (const record of records) versions.set(record.id, record.version!);
    },
  };
}

export async function getAllDrawings() {
  await migrate();
  const changes = await libraryChanges(true);
  changes.commit();
  return changes.records;
}

export async function saveDrawing(record: DrawingRecord) {
  record = { ...record, extraction: structuredClone(record.extraction) };
  normalizeEngineeringNumbers(record.extraction);
  const saved = record.version
    ? await request<{ version: number; updatedAt: string }>('/' + encodeURIComponent(record.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: record.version, extraction: record.extraction }),
      })
    : await upload(record);
  if (record.sourceFormat === 'dwg' && record.sourceFiles?.length === 1) {
    const key = record.dwgSheet?.parentId ?? record.id;
    originalIds.set(record.id, key);
    if (!originals.has(key)) originals.set(key, Promise.resolve(record.sourceFiles[0]));
  }
  versions.set(record.id, saved.version);
  return { ...record, ...saved };
}

export async function deleteDrawing(record: DrawingRecord) {
  await request('/' + encodeURIComponent(record.id), {
    method: 'DELETE',
    headers: { 'If-Match': String(record.version) },
  });
  versions.delete(record.id);
  originalIds.delete(record.id);
  const key = record.dwgSheet?.parentId ?? record.id;
  if (![...originalIds.values()].includes(key)) originals.delete(key);
}

export const DEFAULT_LLM_CONFIG = {
  provider: 'openai_compatible' as const,
  baseUrl: '',
  apiKey: '',
  modelName: '',
};

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      return {
        llm: { ...DEFAULT_LLM_CONFIG },
      };
    }
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const rawLlm = parsed.llm?.provider === 'openai_compatible' ? parsed.llm : undefined;
    return {
      llm: {
        provider: 'openai_compatible',
        baseUrl: typeof rawLlm?.baseUrl === 'string' ? rawLlm.baseUrl : DEFAULT_LLM_CONFIG.baseUrl,
        apiKey: typeof rawLlm?.apiKey === 'string' ? rawLlm.apiKey : '',
        modelName:
          typeof rawLlm?.modelName === 'string' ? rawLlm.modelName : DEFAULT_LLM_CONFIG.modelName,
      },
    };
  } catch {
    return {
      llm: { ...DEFAULT_LLM_CONFIG },
    };
  }
}

export function saveSettings(settings: AppSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

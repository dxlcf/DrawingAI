import type { AppSettings, DrawingRecord } from '../types/drawing';
import { buildAllDemoRecords } from './demoDrawings';

const DB_NAME = 'drawingai_pro_kb_v1';
const STORE_NAME = 'drawings';
const DB_VERSION = 1;

const SETTINGS_KEY = 'drawingai_pro_settings_v1';
const SEEDED_KEY = 'drawingai_pro_seeded_v3';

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
        material_tags: Array.isArray(rawFlags.material_tags)
          ? (rawFlags.material_tags as string[])
          : [],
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
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
  });
}

export async function getAllDrawings(): Promise<DrawingRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      const list = ((req.result as DrawingRecord[]) || []).map(normalizeStoredRecord);
      list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveDrawing(record: DrawingRecord): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteDrawing(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function ensureInitialDemoData(): Promise<DrawingRecord[]> {
  const existing = await getAllDrawings();
  const alreadySeededV2 = localStorage.getItem(SEEDED_KEY) === '1';
  if (alreadySeededV2) {
    return existing;
  }

  // Seed or refresh built-in demo records (preserving any user-created non-demo drawings)
  const demos = await buildAllDemoRecords();
  for (const rec of demos) {
    await saveDrawing(rec);
  }
  localStorage.setItem(SEEDED_KEY, '1');
  return getAllDrawings();
}

export async function restoreDemoData(): Promise<DrawingRecord[]> {
  const demos = await buildAllDemoRecords();
  for (const rec of demos) {
    await saveDrawing(rec);
  }
  localStorage.setItem(SEEDED_KEY, '1');
  return getAllDrawings();
}

export const DEFAULT_LLM_CONFIG = {
  provider: 'builtin_gemini' as const,
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  modelName: 'gpt-4o',
};

export async function loadServerDefaults(): Promise<AppSettings | undefined> {
  if (localStorage.getItem(SETTINGS_KEY)) return;
  const response = await fetch('/api/ai/defaults');
  if (!response.ok) return;
  const { provider } = await response.json();
  if (provider === 'openai_compatible' && !localStorage.getItem(SETTINGS_KEY)) {
    return {
      dwgConvertApiUrl: '',
      llm: { provider, baseUrl: '', apiKey: '', modelName: '' },
    };
  }
}

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      return {
        dwgConvertApiUrl: '',
        llm: { ...DEFAULT_LLM_CONFIG },
      };
    }
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const rawLlm = parsed.llm;
    return {
      dwgConvertApiUrl: typeof parsed.dwgConvertApiUrl === 'string' ? parsed.dwgConvertApiUrl : '',
      llm: {
        provider:
          rawLlm?.provider === 'openai_compatible' ? 'openai_compatible' : 'builtin_gemini',
        baseUrl:
          typeof rawLlm?.baseUrl === 'string'
            ? rawLlm.baseUrl
            : DEFAULT_LLM_CONFIG.baseUrl,
        apiKey: typeof rawLlm?.apiKey === 'string' ? rawLlm.apiKey : '',
        modelName:
          typeof rawLlm?.modelName === 'string'
            ? rawLlm.modelName
            : DEFAULT_LLM_CONFIG.modelName,
      },
    };
  } catch {
    return {
      dwgConvertApiUrl: '',
      llm: { ...DEFAULT_LLM_CONFIG },
    };
  }
}

export function saveSettings(settings: AppSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

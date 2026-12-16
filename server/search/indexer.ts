import type { Channel, SearchModels } from '../../src/types/search.ts';
import { parseDwg } from '../cad.ts';
import { Qdrant, type VectorPoint } from './qdrant.ts';
import { SearchProvider } from './providers.ts';
import { SearchStore } from './store.ts';

export interface Job {
  id: string;
  project: string;
  drawing: string;
  page: number;
  page_id: string;
  version: string;
  hash: string;
  channel: Channel;
  kind: string;
  chunk: string;
  region: string;
  refs: string;
  model: string;
  body: string;
}

// This single consumer owns Qdrant writes. The SQLite transaction that invalidates
// a page also marks all its points for removal, even for a request already in flight.
export class SearchIndexer {
  store: SearchStore;
  provider: SearchProvider;
  vectors: Qdrant;
  online = false;
  message = '正在连接 Qdrant';
  active?: { project: string; drawing: string };
  private current?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private nextCheck = 0;
  private verified = false;
  private cache = new Map<string, number[]>();
  private backup?: string;
  constructor(
    store: SearchStore,
    vectors = new Qdrant(),
    provider = new SearchProvider(store.models),
    backup = process.env.QDRANT_SEED_LIBRARY
  ) {
    this.store = store;
    this.vectors = vectors;
    this.provider = provider;
    if (backup && backup !== store.library && /^[a-f0-9-]{36}$/.test(backup)) this.backup = backup;
  }
  start() {
    this.store.wake = () => this.schedule(0);
    this.schedule(0);
  }
  close() {
    this.closed = true;
    this.current?.abort();
    clearTimeout(this.timer);
    this.store.wake = () => {};
    this.cache.clear();
  }
  status(project: string) {
    return {
      ...this.store.status(project),
      online: this.online,
      message: this.message,
      active: this.active?.project === project ? this.active.drawing : undefined,
    };
  }
  action(project: string, action: string) {
    if (this.active?.project === project) this.current?.abort();
    this.nextCheck = 0;
    this.store.action(project, action);
  }
  configure(models: SearchModels) {
    this.current?.abort();
    this.store.configure(models);
    this.provider.models = models;
  }
  private schedule(ms: number) {
    if (this.closed || this.current) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref();
  }
  private async tick() {
    if (this.closed || this.current) return;
    const ctl = (this.current = new AbortController());
    let timeout = 25;
    try {
      if (!(await this.runOne(ctl.signal))) timeout = 3500;
    } catch {
      if (!ctl.signal.aborted) {
        this.online = false;
        this.message = '索引服务连接中断，稍后自动重试';
        this.nextCheck = 0;
        timeout = 8000;
      }
    } finally {
      this.current = undefined;
      this.active = undefined;
      this.schedule(timeout);
    }
  }

  private async enrich(drawing: string, pageId: string, signal: AbortSignal) {
    const { db } = this.store;
    try {
      const bytes = db.prepare('SELECT bytes FROM drawing_sources WHERE drawing=? AND position=0').get(drawing)?.bytes;
      const source = bytes
        ? Buffer.from(bytes as Uint8Array)
        : Buffer.from(this.store.read(drawing)?.dwgBase64 || '', 'base64');
      const cad = await parseDwg(source, signal, this.store.read(drawing)?.dwgSheet?.key);
      signal.throwIfAborted();
      if (!db.prepare('SELECT 1 FROM search_pages WHERE id=?').get(pageId)) return;
      this.store.transaction(() => {
        db.prepare('INSERT OR REPLACE INTO search_cad VALUES(?,?)').run(
          drawing,
          JSON.stringify([...cad.texts, ...cad.dimensions])
        );
        this.store.replace(this.store.read(drawing)!);
      });
    } catch {
      signal.throwIfAborted();
      db.prepare("UPDATE search_pages SET cad_state='error' WHERE id=?").run(pageId);
    }
  }

  private async check(signal: AbortSignal) {
    const { db } = this.store;
    const created = await this.vectors.ensure(signal);
    signal.throwIfAborted();
    for (const kind of created)
      db.prepare("UPDATE search_vectors SET state='pending' WHERE state='done' AND channel=?").run(kind);
    if (!this.verified) {
      // A restored or replaced volume can be missing an arbitrary subset of the points.
      for (const kind of ['text', 'image'] as const) {
        const ids = db
          .prepare("SELECT id FROM search_vectors WHERE state='done' AND channel=?")
          .all(kind)
          .map((r) => String(r.id));
        for (let i = 0; i < ids.length; i += 256) {
          const batch = ids.slice(i, i + 256);
          const found = new Set((await this.vectors.read(kind, batch, signal, false)).map((x) => x.id));
          signal.throwIfAborted();
          for (const id of batch)
            if (!found.has(id))
              db.prepare("UPDATE search_vectors SET state='pending' WHERE id=? AND state='done'").run(id);
        }
      }
      this.verified = true;
    }
    this.online = true;
    this.message = '';
    this.nextCheck = Date.now() + 20000;
  }

  async runOne(signal: AbortSignal): Promise<boolean> {
    const { db } = this.store;
    if (Date.now() >= this.nextCheck) {
      try {
        await this.check(signal);
      } catch (err) {
        signal.throwIfAborted();
        this.online = false;
        this.verified = false;
        this.message = err instanceof Error && err.message.includes('Qdrant') ? err.message : 'Qdrant 服务不可用';
        this.nextCheck = Date.now() + 10000;
      }
    }
    const cad = db
      .prepare(
        `SELECT p.id,p.project,p.drawing FROM search_pages p LEFT JOIN search_projects s USING(project)
      WHERE p.cad_state='pending' AND COALESCE(s.paused,0)=0 LIMIT 1`
      )
      .get();
    if (cad) {
      this.active = { project: String(cad.project), drawing: String(cad.drawing) };
      await this.enrich(String(cad.drawing), String(cad.id), signal);
      return true;
    }
    if (!this.online) return false;
    const job = db
      .prepare(
        `SELECT v.* FROM search_vectors v JOIN search_projects s USING(project)
      WHERE v.state='pending' AND s.paused=0 ORDER BY v.rowid LIMIT 1`
      )
      .get() as unknown as Job;
    if (job) {
      this.active = { project: job.project, drawing: job.drawing };
      const batch = db
        .prepare(
          `SELECT * FROM search_vectors WHERE state='pending' AND project=? AND channel=?
        ORDER BY rowid LIMIT ?`
        )
        .all(job.project, job.channel, job.channel === 'image' ? 2 : 12) as unknown as Job[];
      try {
        await this.index(batch, signal);
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof Error && err.message.includes('Qdrant')) throw err;
        const error =
          err instanceof Error && /模型|向量|请配置|图片/.test(err.message)
            ? err.message.slice(0, 120)
            : '嵌入请求失败';
        const fail = db.prepare(
          "UPDATE search_vectors SET state='error',error=? WHERE id=? AND model=? AND state='pending'"
        );
        for (const j of batch) fail.run(error, j.id, j.model);
      }
      this.store.revision++;
      return true;
    }
    for (const channel of ['text', 'image'] as const) {
      const ids = db
        .prepare("SELECT id FROM search_vectors WHERE state='removed' AND channel=? LIMIT 256")
        .all(channel)
        .map((r) => String(r.id));
      if (!ids.length) continue;
      await this.vectors.remove(channel, ids, signal);
      signal.throwIfAborted();
      const del = db.prepare("DELETE FROM search_vectors WHERE state='removed' AND id=?");
      this.store.transaction(() => {
        for (const id of ids) del.run(id);
      });
      return true;
    }
    return false;
  }

  private async index(jobs: Job[], signal: AbortSignal) {
    const { db, library } = this.store;
    const { channel, project, model } = jobs[0];
    const key = (hash: string) => [project, channel, model, hash].join('/');
    const unique = Array.from(new Map(jobs.map((j) => [j.hash, j])).values());
    const find = db.prepare(`SELECT id FROM search_vectors WHERE project=? AND model=? AND channel=? AND hash=?
      AND state IN ('done','removed') ORDER BY state LIMIT 1`);
    // A rebuild or interrupted upsert may already have this exact point in Qdrant.
    const reuse = unique
      .filter((j) => !this.cache.has(key(j.hash)))
      .map((j) => String(find.get(project, model, channel, j.hash)?.id ?? j.id));
    if (reuse.length) {
      const existing = await this.vectors.read(channel, reuse, signal);
      for (const x of existing)
        if (x.payload?.library === library && x.payload.project === project && x.payload.model === model)
          this.cache.set(key(x.payload.hash), x.vector);
    }
    const seed = this.backup;
    const candidates = unique.filter((j) => !this.cache.has(key(j.hash)));
    if (seed && candidates.length) {
      const prior = await this.vectors.fromBackup(channel, { library: seed, project, model }, candidates, signal);
      for (const { payload, vector } of prior) {
        if (
          payload.library === seed &&
          payload.project === project &&
          payload.model === model &&
          candidates.some((j) => j.hash === payload.hash && j.drawing === payload.drawing)
        )
          this.cache.set(key(payload.hash), vector);
      }
    }
    const missing = candidates.filter((j) => !this.cache.has(key(j.hash)));
    const current = db.prepare("SELECT 1 FROM search_vectors WHERE id=? AND model=? AND state='pending'");
    signal.throwIfAborted();
    if (jobs.some((j) => !current.get(j.id, j.model))) return;
    if (missing.length) {
      const input = missing.map((j) => {
        if (channel === 'text') return j.body;
        const image = this.store.read(j.drawing)?.imageDataUrl;
        if (!image?.startsWith('data:image/')) throw new Error('缺少可用的完整页图片');
        return { image };
      });
      const vectors = await this.provider.embed(channel, input, signal, true);
      signal.throwIfAborted();
      missing.forEach((j, i) => this.cache.set(key(j.hash), vectors[i]));
    }
    const points: VectorPoint[] = jobs
      .filter((j) => current.get(j.id, j.model))
      .map((j) => ({
        id: j.id,
        vector: this.cache.get(key(j.hash))!,
        payload: {
          library,
          project,
          drawing: j.drawing,
          page: j.page,
          page_id: j.page_id,
          version: j.version,
          chunk: j.chunk,
          evidence: JSON.parse(j.refs),
          kind: j.kind,
          region: j.region,
          model: j.model,
          hash: j.hash,
        },
      }));
    while (this.cache.size > 1024) this.cache.delete(this.cache.keys().next().value!);
    if (!points.length) return;
    await this.vectors.write(channel, points, signal);
    signal.throwIfAborted();
    const done = db.prepare(
      "UPDATE search_vectors SET state='done',error=NULL WHERE id=? AND model=? AND state='pending'"
    );
    this.store.transaction(() => {
      for (const p of points) done.run(p.id, model);
    });
  }
}

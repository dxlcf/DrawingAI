import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { DEFAULT_PROJECT, type BomDecision, type BomGraph, type BomJob, type Project } from '../src/types/bom.ts';
import type { DrawingRecord } from '../src/types/drawing.ts';
import { ProjectError, projectSheet, reaches, reconcile, type StoredLink } from './bomRules.ts';
import { eligible, recommend, recommendationEvidence, validRecommendation } from './bomAgent.ts';
import type { CustomLlmConfig } from './model.ts';

interface Work {
  project: string;
  scope: Set<string>;
  revision: number;
  config?: CustomLlmConfig;
  job: BomJob;
  controller: AbortController;
}

type Snapshot = Omit<BomGraph, 'links'> & { links: StoredLink[] };

export class ProjectStore {
  onMove?: (drawing: string) => void;
  private db: DatabaseSync;
  private transaction: <T>(fn: () => T) => T;
  private pending = new Map<string, Work>();
  private active?: Work;
  private closed = false;

  constructor(db: DatabaseSync, transaction: <T>(fn: () => T) => T) {
    this.db = db;
    this.transaction = transaction;
    db.exec([
      'CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL, revision INTEGER DEFAULT 0 NOT NULL, job TEXT)',
      'CREATE TABLE IF NOT EXISTS project_drawings (drawing TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), data TEXT)',
      'CREATE INDEX IF NOT EXISTS project_members ON project_drawings(project)',
      'CREATE TABLE IF NOT EXISTS bom_relations (parent TEXT PRIMARY KEY REFERENCES project_drawings(drawing) ON DELETE CASCADE, links TEXT NOT NULL)',
    ].join(';'));
    this.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO projects(id, name) VALUES (?,?)').run(DEFAULT_PROJECT, '默认项目');
      for (const project of this.list()) {
        if (project.job && ['queued', 'running'].includes(project.job.status))
          this.saveJob(project.id, { ...project.job, status: 'error', message: '服务已重启，请重新构建。' });
      }
      // A legacy library can contain very large base64 records. Migrate one record at a time.
      const missing = db.prepare('SELECT id FROM drawings WHERE record IS NOT NULL AND id NOT IN (SELECT drawing FROM project_drawings)').all();
      const read = db.prepare('SELECT record FROM drawings WHERE id=?');
      const dirty = new Set<string>();
      for (const row of missing) {
        const record = JSON.parse(String(read.get(row.id)!.record)) as DrawingRecord;
        this.insert(record, DEFAULT_PROJECT);
        dirty.add(record.id);
      }
      if (dirty.size) this.rebuild(DEFAULT_PROJECT, dirty);
    });
  }

  list(): Project[] {
    return this.db.prepare('SELECT *, (SELECT count(*) FROM project_drawings WHERE project=projects.id) AS count FROM projects ORDER BY rowid')
      .all().map(row => ({
        id: String(row.id), name: String(row.name), revision: Number(row.revision), count: Number(row.count),
        job: row.job ? JSON.parse(String(row.job)) : undefined,
      }));
  }

  private revision(id: string, expected?: number) {
    const row = this.db.prepare('SELECT revision FROM projects WHERE id=?').get(id);
    if (!row) throw new ProjectError('项目不存在，请刷新。');
    if (expected !== undefined && expected !== row.revision) throw new ProjectError('项目已更新，请刷新 BOM 后重试。');
    return Number(row.revision);
  }

  private insert(record: DrawingRecord, project: string) {
    const sheet = projectSheet(record);
    this.db.prepare('INSERT INTO project_drawings VALUES (?,?,?)').run(record.id, project, sheet && JSON.stringify(sheet));
    return sheet;
  }

  // Called inside the drawing write transaction, including successful background parses.
  add(record: DrawingRecord, project: string) {
    this.revision(project);
    if (this.insert(record, project)) this.rebuild(project, new Set([record.id]));
  }

  update(record: DrawingRecord) {
    const row = this.db.prepare('SELECT project, data FROM project_drawings WHERE drawing=?').get(record.id)!;
    const sheet = projectSheet(record);
    const data = sheet && JSON.stringify(sheet);
    if (row.data === data) return;
    this.db.prepare('UPDATE project_drawings SET data=? WHERE drawing=?').run(data, record.id);
    this.rebuild(String(row.project), new Set([record.id]));
  }

  remove(id: string) {
    const row = this.db.prepare('DELETE FROM project_drawings WHERE drawing=? RETURNING project,data').get(id);
    if (row?.data) this.rebuild(String(row.project), new Set([id]));
  }

  private snapshot(projectId: string): Snapshot {
    const revision = this.revision(projectId);
    const rows = this.db.prepare('SELECT data,links FROM project_drawings LEFT JOIN bom_relations ON drawing=parent WHERE project=? AND data IS NOT NULL ORDER BY drawing').all(projectId);
    return {
      projectId, revision, sheets: rows.map(r => JSON.parse(String(r.data))),
      links: rows.flatMap(r => r.links ? JSON.parse(String(r.links)) : []),
    };
  }

  graph(projectId: string): BomGraph {
    const graph = this.snapshot(projectId);
    return { ...graph, links: graph.links.map(({ decision, rowId, ...link }: StoredLink) => link) };
  }

  private persist(graph: Snapshot, links: StoredLink[]) {
    this.revision(graph.projectId, graph.revision);
    const groups = new Map<string, StoredLink[]>();
    for (const edge of links) {
      const group = groups.get(edge.parent) ?? [];
      group.push(edge);
      groups.set(edge.parent, group);
    }
    const save = this.db.prepare('INSERT INTO bom_relations VALUES (?,?) ON CONFLICT(parent) DO UPDATE SET links=excluded.links WHERE links<>excluded.links');
    const remove = this.db.prepare('DELETE FROM bom_relations WHERE parent=?');
    for (const doc of graph.sheets) {
      const rows = groups.get(doc.id);
      if (rows) save.run(doc.id, JSON.stringify(rows));
      else remove.run(doc.id);
    }
    this.db.prepare('UPDATE projects SET revision=revision+1 WHERE id=?').run(graph.projectId);
  }

  private rebuild(id: string, dirty: Set<string>) {
    const graph = this.snapshot(id);
    this.persist(graph, reconcile(graph.sheets, graph.links, dirty));
  }

  // Upgrade derived fields in a single transaction. Keep explicit user decisions and
  // only carry forward recommendations still admissible under the current rules.
  refreshMeasures(projectId: string, read: (id: string) => DrawingRecord) {
    const graph = this.snapshot(projectId);
    const update = this.db.prepare('UPDATE project_drawings SET data=? WHERE drawing=?');
    const dirty = new Set<string>();
    for (const [i,old] of graph.sheets.entries()) {
      if (old.measures) continue;
      const sheet = projectSheet(read(old.id));
      if (!sheet) continue;
      graph.sheets[i] = sheet;
      dirty.add(old.id);
      update.run(JSON.stringify(sheet),old.id);
    }
    if (!dirty.size) return;
    const prior = new Map(graph.links.map(l=>[l.key,l]));
    const docs = new Map(graph.sheets.map(s=>[s.id,s]));
    const links = reconcile(graph.sheets,graph.links,dirty);
    for (const link of links) {
      if (link.child || link.locked || link.status!=='review') continue;
      const parent = docs.get(link.parent)!;
      for (const c of link.candidates) {
        const ai = prior.get(link.key)?.candidates.find(old=>old.id===c.id)?.ai;
        if (ai && eligible(parent,link.index,docs.get(c.id)!,c) && validRecommendation(ai,parent.items[link.index].seq))
          c.ai = { confidence: ai.confidence, reason: recommendationEvidence(parent.items[link.index].seq,c) };
      }
    }
    this.persist(graph,links);
  }

  private decide(id: string, choice: BomDecision, revision: number) {
    const graph = this.snapshot(id);
    if (revision !== graph.revision) throw new ProjectError('关系已更新，请重新核对。');
    if (!['reset', 'leaf', 'link'].includes(choice?.mode)) throw new ProjectError('请选择处理方式。');
    const current = graph.links.find(e => e.key === choice.key);
    if (!current) throw new ProjectError('明细已变更。');
    if (choice.mode === 'link') {
      const accepted = new Map<string, string[]>();
      for (const edge of graph.links) {
        if (!edge.child || edge.key === choice.key) continue;
        const list = accepted.get(edge.parent) ?? [];
        list.push(edge.child);
        accepted.set(edge.parent, list);
      }
      if (!choice.child || reaches(accepted, choice.child, current.parent))
        throw new ProjectError('此关联会造成循环引用，请选择其他子图。');
    }
    this.persist(graph, reconcile(graph.sheets, graph.links, new Set(), choice));
  }

  private move(from: string, to: string, records: { id: string; version: number }[]) {
    if (!to || from === to || !Array.isArray(records) || !records.length) throw new ProjectError('请指定图纸和目标项目。');
    this.revision(to);
    const move = this.db.prepare('UPDATE project_drawings SET project=? WHERE drawing=? AND project=?');
    const update = this.db.prepare("UPDATE drawings SET version=version+1,updated=? WHERE id=? AND version=? AND record IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE owner='shared' AND drawing=? AND status IN ('queued','running'))");
    const ids = new Set<string>();
    const now = new Date().toISOString();
    for (const { id, version } of records) {
      if (!move.run(to, id, from).changes || !update.run(now, id, version, id).changes)
        throw new ProjectError('图纸已变更或正在解析，未移动任何图纸。');
      ids.add(id);
      this.onMove?.(id);
    }
    this.rebuild(from, ids);
    this.rebuild(to, ids);
  }

  private saveJob(id: string, job: BomJob) {
    this.db.prepare('UPDATE projects SET job=? WHERE id=?').run(JSON.stringify(job), id);
  }

  private submit(id: string, parents: string[] | undefined, revision: number, config?: CustomLlmConfig) {
    if (this.pending.has(id) || this.active?.project === id) throw new ProjectError('本项目正在构建 BOM。');
    const graph = this.snapshot(id);
    if (revision !== graph.revision) throw new ProjectError('项目已变更，请更新后重试。');
    const assemblies = new Set(graph.sheets.filter(d => d.items.length).map(d => d.id));
    if (parents !== undefined && !Array.isArray(parents)) throw new ProjectError('请检查构建范围。');
    const scope = new Set(parents ?? assemblies);
    if (!scope.size || [...scope].some(key => !assemblies.has(key))) throw new ProjectError('请选择本项目中已有明细的装配图。');
    const job: BomJob = {
      id: randomUUID(), scope: scope.size, parents: parents && [...scope], revision,
      status: 'queued', completed: 0, total: 0, suggested: 0, message: '等待后台执行',
    };
    this.saveJob(id, job);
    this.pending.set(id, { project: id, revision, job, config, scope, controller: new AbortController() });
  }

  private cancel(id: string, jobId: string) {
    const work = this.pending.get(id) ?? (this.active?.project === id ? this.active : undefined);
    if (!work || work.job.id !== jobId) throw new ProjectError('任务已结束或不存在。');
    work.controller.abort();
    if (this.pending.delete(id)) this.saveJob(id, { ...work.job, status: 'stopped', message: '已取消排队。' });
  }

  get running() { return this.active ? 1 : 0; }

  // The parse scheduler grants this worker a slot. Credentials live only for this run.
  startNext(wake: () => void) {
    const work = this.pending.values().next().value;
    if (this.closed || this.active || !work) return false;
    this.pending.delete(work.project);
    this.active = work;
    void this.execute(work).catch(() => console.error('BOM 任务状态写入失败。')).finally(() => {
      this.active = undefined;
      if (!this.closed) wake();
    });
    return true;
  }

  private async execute(work: Work) {
    const { project, revision, scope, job, config, controller: { signal } } = work;
    const progress = () => {
      this.revision(project, revision);
      this.saveJob(project, job);
    };
    try {
      job.status = 'running';
      job.message = '正在检查图号、版本和循环引用';
      progress();
      const graph = this.snapshot(project);
      const links = reconcile(graph.sheets, graph.links, new Set(), undefined, scope);
      const message = await recommend(graph.sheets, links, scope, config, job, signal, progress);
      signal.throwIfAborted();
      this.transaction(() => {
        this.persist(graph, links);
        this.saveJob(project, { ...job, revision: this.revision(project), status: 'done', message });
      });
    } catch (err) {
      if (this.closed) return;
      this.saveJob(project, { ...job, status: signal.aborted ? 'stopped' : 'error',
        message: signal.aborted ? '任务已停止，原关系已保留。' : err instanceof ProjectError
          ? '构建期间项目发生变化，已保留最新关系，请重新构建。'
          : 'AI 分析失败，原关系已保留。请检查模型配置或稍后重试。' });
    }
  }

  close() {
    this.closed = true;
    this.active?.controller.abort();
    this.pending.clear();
  }

  routes(wake: () => void) {
    const router = express.Router();
    router.use((req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (req.get('X-Drawing-Library') !== 'shared') return void res.sendStatus(403);
      next();
    });
    const validName = (value: unknown, id = '') => {
      const name = typeof value === 'string' ? value.trim() : '';
      if (!name || name.length > 60) throw new ProjectError('请输入 1 至 60 个字符的项目名称。');
      if (this.db.prepare('SELECT 1 FROM projects WHERE name=? AND id<>?').get(name, id)) throw new ProjectError('项目名称已存在。');
      return name;
    };
    router.get('/', (_req, res) => { res.json(this.list()); });
    router.post('/', (req, res) => {
      const id = randomUUID();
      this.db.prepare('INSERT INTO projects(id,name) VALUES (?,?)').run(id, validName(req.body?.name));
      res.status(201).json({ id });
    });
    router.patch('/:id', (req, res) => {
      this.revision(req.params.id);
      this.db.prepare('UPDATE projects SET name=? WHERE id=?').run(validName(req.body?.name, req.params.id), req.params.id);
      res.sendStatus(204);
    });
    router.delete('/:id', (req, res) => {
      const { id } = req.params;
      if (id === DEFAULT_PROJECT || this.pending.has(id) || this.active?.project === id ||
          !this.db.prepare('DELETE FROM projects WHERE id=? AND NOT EXISTS (SELECT 1 FROM project_drawings WHERE project=?)').run(id,id).changes)
        throw new ProjectError('仅可删除没有图纸和运行中任务的非默认项目。');
      res.sendStatus(204);
    });
    router.post('/:id/move', (req, res) => {
      this.transaction(() => this.move(req.params.id, req.body.to, req.body.records));
      res.sendStatus(204);
    });
    router.get('/:id/bom', (req, res) => { res.json(this.graph(req.params.id)); });
    router.post('/:id/bom/decision', (req, res) => {
      this.transaction(() => this.decide(req.params.id, req.body.choice, req.body.revision));
      res.sendStatus(204);
    });
    router.post('/:id/bom/build', (req, res) => {
      this.submit(req.params.id, req.body.parents, req.body.revision, req.body.llm);
      res.sendStatus(202);
      wake();
    });
    router.post('/:id/bom/stop', (req, res) => {
      this.cancel(req.params.id, req.body.job);
      res.sendStatus(204);
    });
    const handle: express.ErrorRequestHandler = (err, _req, res, _next) => {
      if (err instanceof ProjectError) res.status(409).json({ error: err.message });
      else res.status(500).json({ error: '项目操作失败，请检查数据后重试。' });
    };
    router.use(handle);
    return router;
  }
}

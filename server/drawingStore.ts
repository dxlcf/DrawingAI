import express from 'express';
import multer from 'multer';
import type { DatabaseSync } from 'node:sqlite';
import type { DrawingRecord } from '../src/types/drawing.ts';
import { mergeOutput, type TaskOutput } from '../src/lib/parseQueue.ts';
import { ProjectStore } from './projectStore.ts';
import { ProjectError } from './bomRules.ts';
import { DEFAULT_PROJECT } from '../src/types/bom.ts';
import { SearchStore } from './search/store.ts';

export const SHARED = 'shared';
class Conflict extends Error {}

export class DrawingStore {
  readonly projects: ProjectStore;
  readonly search: SearchStore;
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS drawings (
        id TEXT PRIMARY KEY, version INTEGER NOT NULL, record TEXT, updated TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sources (
        drawing TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
        mime TEXT NOT NULL, modified INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(drawing,position)
      );
    `);
    this.projects = new ProjectStore(db, fn => this.transaction(fn));
    this.search = new SearchStore(db, fn => this.transaction(fn), id => this.read(id));
    this.projects.onMove = id => this.search.replace(this.read(id)!);
    this.search.bootstrap();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  index() {
    return this.db
      .prepare('SELECT id,version,record IS NULL AS deleted FROM drawings ORDER BY updated DESC')
      .all();
  }

  read(id: string): DrawingRecord | undefined {
    const row = this.db.prepare('SELECT version,record,updated,project FROM drawings JOIN project_drawings ON drawing=id WHERE id=?').get(id);
    if (!row?.record) return;
    return { ...JSON.parse(String(row.record)), version: Number(row.version), projectId: String(row.project), updatedAt: String(row.updated) };
  }

  private checkIdle(id: string) {
    const job = this.db.prepare('SELECT status FROM jobs WHERE owner=? AND drawing=?').get(SHARED, id);
    if (job?.status === 'running' || job?.status === 'queued')
      throw new Conflict('图纸正在解析，请先停止任务。');
  }

  // Called inside the same transaction as the terminal job status.
  finish(id: string, job: string, output: TaskOutput) {
    const current = this.read(id);
    if (!current) throw new Conflict('找不到任务对应的图纸。');
    const next = mergeOutput(current, job, output);
    this.db
      .prepare('UPDATE drawings SET version=version+1, record=?, updated=? WHERE id=?')
      .run(JSON.stringify(next), next.updatedAt, id);
    if (output.trace.status === 'done') {
      this.projects.update(next);
      this.search.replace(next);
    }
  }

  routes() {
    const router = express.Router();
    router.use((req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (req.get('X-Drawing-Library') !== SHARED) return void res.sendStatus(403);
      next();
    });
    router.get('/', (_req, res) => {
      res.json(this.index());
    });
    router.get('/:id', (req, res) => {
      const record = this.read(req.params.id);
      if (!record) return void res.sendStatus(404);
      const files = this.db
        .prepare('SELECT name,mime,modified,bytes FROM sources WHERE drawing=? ORDER BY position')
        .all(record.id)
        .map(({ bytes, ...info }) => ({
          ...info,
          data: Buffer.from(bytes as Uint8Array).toString('base64'),
        }));
      res.json({ record, files });
    });

    const upload = multer({
      limits: { files: 2, fileSize: 50 * 1048576, fields: 2, fieldSize: 128 * 1048576 },
    }).array('files');
    router.post('/', upload, (req, res) => {
      const {
        sourceFiles: _,
        projectId = DEFAULT_PROJECT,
        version: ignored,
        ...record
      } = JSON.parse(req.body.record) as DrawingRecord;
      const files = req.files as Express.Multer.File[];
      const info = JSON.parse(req.body.info);
      if (
        typeof record.id !== 'string' ||
        !/^[\w-]{1,150}$/.test(record.id) ||
        !record.fileName ||
        !record.extraction?.title_block ||
        !Number.isFinite(Date.parse(record.updatedAt)) ||
        !Array.isArray(info) ||
        files.length !== info.length ||
        files.some((f, i) => !f.size || !info[i]?.name || !Number.isFinite(info[i].modified))
      ) {
        return void res.status(400).json({ error: '图纸数据不完整。' });
      }
      this.transaction(() => {
        // Tombstones also prevent a second browser from restoring deleted legacy records.
        const added = this.db
          .prepare('INSERT OR IGNORE INTO drawings VALUES (?,1,?,?)')
          .run(record.id, JSON.stringify(record), record.updatedAt);
        if (!added.changes) {
          if (req.query.legacy === '1') return;
          throw new Conflict('图纸已存在，请刷新后重试。');
        }
        this.projects.add(record, req.query.legacy === '1' ? DEFAULT_PROJECT : projectId);
        const insert = this.db.prepare('INSERT INTO sources VALUES (?,?,?,?,?,?)');
        files.forEach((file, i) =>
          insert.run(record.id, i, info[i].name, file.mimetype, info[i].modified, file.buffer),
        );
        this.search.replace({ ...record, projectId: req.query.legacy === '1' ? DEFAULT_PROJECT : projectId });
        if (req.query.legacy === '1' && record.syncedJobId) {
          this.db
            .prepare('UPDATE jobs SET owner=? WHERE id=? AND drawing=? AND output IS NULL')
            .run(SHARED, record.syncedJobId, record.id);
        }
      });
      res.status(201).json({ version: 1 });
    });

    router.patch('/:id', (req, res) => {
      const id = req.params.id;
      this.checkIdle(id);
      const old = this.read(id);
      if (!old || old.version !== req.body.version)
        throw new Conflict('图纸已在其他页面更新或删除，请刷新后再校对。');
      if (!req.body.extraction?.title_block) return void res.sendStatus(400);
      const next = {
        ...old,
        extraction: req.body.extraction,
        resultStatus: 'reviewed' as const,
        lastAttempt: undefined,
        updatedAt: new Date().toISOString(),
        version: old.version! + 1,
      };
      this.transaction(() => {
        this.db
          .prepare('UPDATE drawings SET record=?,updated=?,version=? WHERE id=?')
          .run(JSON.stringify(next), next.updatedAt, next.version, id);
        this.projects.update(next);
        this.search.replace(next);
      });
      res.json({ version: next.version, updatedAt: next.updatedAt });
    });
    router.delete('/:id', (req, res) => {
      const id = req.params.id;
      this.transaction(() => {
        this.checkIdle(id);
        const changed = this.db
          .prepare(
            'UPDATE drawings SET record=NULL,version=version+1 WHERE id=? AND version=? AND record IS NOT NULL',
          )
          .run(id, Number(req.get('If-Match')));
        if (!changed.changes) throw new Conflict('图纸已更新或删除，请刷新后重试。');
        this.projects.remove(id);
        this.search.remove(id);
        this.db.prepare('DELETE FROM sources WHERE drawing=?').run(id);
        this.db.prepare('DELETE FROM jobs WHERE owner=? AND drawing=?').run(SHARED, id);
      });
      res.sendStatus(204);
    });
    const errors: express.ErrorRequestHandler = (err, _req, res, _next) => {
      if (err instanceof Conflict || err instanceof ProjectError) res.status(409).json({ error: err.message });
      else if (err instanceof multer.MulterError || err instanceof SyntaxError)
        res.status(400).json({ error: '图纸数据格式错误或超出上传限制。' });
      else res.status(500).json({ error: '图纸库读写失败，请检查服务器磁盘空间和权限。' });
    };
    router.use(errors);
    return router;
  }
}

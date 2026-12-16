import { normalizeEngineeringNumbers } from '../src/lib/engineeringNumbers.ts';
import express from 'express';
import multer from 'multer';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeTitleWeights } from './titleWeight.ts';
import type { DrawingRecord } from '../src/types/drawing.ts';
import { mergeOutput, type TaskOutput } from '../src/lib/parseQueue.ts';
import { ProjectStore } from './projectStore.ts';
import { ProjectError } from './bomRules.ts';
import { DEFAULT_PROJECT } from '../src/types/bom.ts';
import { SearchStore } from './search/store.ts';
import { dimensionText } from './dimensionText.ts';
import { checkDrawing } from './drawingChecks.ts';
import { repairDwgPreview } from './prepare.ts';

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
      CREATE TABLE IF NOT EXISTS sheet_sources (
        drawing TEXT PRIMARY KEY, original TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sheets_by_original ON sheet_sources(original);
      CREATE VIEW IF NOT EXISTS drawing_sources AS
        SELECT d.id AS drawing, s.drawing AS original, s.position, s.name, s.mime, s.modified, s.bytes
        FROM drawings d LEFT JOIN sheet_sources l ON l.drawing=d.id
        JOIN sources s ON s.drawing=coalesce(l.original,d.id)
        WHERE d.record IS NOT NULL;
      CREATE TABLE IF NOT EXISTS dwg_preview_repairs (
        drawing TEXT PRIMARY KEY, version INTEGER NOT NULL
      );
    `);
    this.shareExistingSheets();
    this.projects = new ProjectStore(db, fn => this.transaction(fn));
    this.search = new SearchStore(db, fn => this.transaction(fn), id => this.read(id));
    this.projects.onMove = id => this.search.replace(this.read(id)!);
    const legacy = db.prepare("SELECT DISTINCT project FROM project_drawings WHERE data IS NOT NULL AND json_type(data,'$.measures') IS NULL").all();
    for (const row of legacy) this.transaction(() => {
      this.projects.refreshMeasures(String(row.project), id => {
        const record = this.read(id)!;
        const entity = record.parseTrace?.steps?.find(s=>s.id==='entities');
        if (record.resultStatus==='parsed' && record.sourceFormat==='dwg' && entity?.output?.length) {
          const before = JSON.stringify(record.extraction);
          checkDrawing(record.extraction, Object.fromEntries(entity.output));
          if (before!==JSON.stringify(record.extraction)) {
            record.version = record.version! + 1;
            record.updatedAt = new Date().toISOString();
            db.prepare('UPDATE drawings SET record=?,version=version+1,updated=? WHERE id=?')
              .run(JSON.stringify(record),record.updatedAt,id);
            this.search.replace(record);
          }
          if (record.pdfBase64 && record.pageCount===1)
            db.prepare('INSERT OR IGNORE INTO dwg_preview_repairs VALUES (?,?)').run(id,record.version!);
        }
        return record;
      });
    });
    this.migrateDecimalCommas();
    this.search.bootstrap();
  }

  private shareExistingSheets() {
    const db = this.db;
    this.transaction(() => {
      db.exec('CREATE TABLE IF NOT EXISTS drawing_migrations (name TEXT PRIMARY KEY)');
      if (!db.prepare('INSERT OR IGNORE INTO drawing_migrations VALUES (?)').run('shared-dwg-v1').changes) return;
      // Older versions stored a full copy per sheet. If the parent was deleted,
      // restore its bytes under the tombstoned id without restoring the record.
      const rows = db.prepare(`SELECT d.id, p.id AS parent FROM drawings d
        JOIN drawings p ON p.id=json_extract(d.record,'$.dwgSheet.parentId')
        JOIN sources s ON s.drawing=d.id AND s.position=0
        WHERE d.id<>p.id AND json_extract(d.record,'$.sourceFormat')='dwg'
        AND json_extract(p.record,'$.dwgSheet') IS NULL
        AND NOT EXISTS(SELECT 1 FROM sources WHERE drawing IN (d.id,p.id) AND position<>0)`).all();
      const restore = db.prepare(`INSERT OR IGNORE INTO sources
        SELECT ?,position,name,mime,modified,bytes FROM sources WHERE drawing=? AND position=0
        AND EXISTS(SELECT 1 FROM drawings WHERE id=? AND record IS NULL)`);
      const link = db.prepare(`INSERT INTO sheet_sources
        SELECT child.drawing, parent.drawing FROM sources child JOIN sources parent ON child.bytes=parent.bytes
        WHERE child.drawing=? AND parent.drawing=? AND child.position=0 AND parent.position=0`);
      const dropCopy = db.prepare('DELETE FROM sources WHERE drawing=? AND position=0');
      for (const { id, parent } of rows) {
        restore.run(parent, id, parent);
        if (link.run(id, parent).changes) dropCopy.run(id);
      }
    });
  }

  sourceBytes(id: string) {
    const row = this.db.prepare('SELECT bytes FROM drawing_sources WHERE drawing=? AND position=0').get(id);
    if (!row) throw new Conflict('图纸原件不存在。');
    return Buffer.from(row.bytes as Uint8Array);
  }

  private migrateDecimalCommas() {
    const db = this.db;
    this.transaction(() => {
      const register = db.prepare('INSERT OR IGNORE INTO drawing_migrations VALUES (?)');
      const dimensions = register.run('decimal-comma-v1').changes;
      const weights = register.run('title-weight-v1').changes;
      const numbers = register.run('engineering-numbers-v1').changes;
      if (!dimensions && !weights && !numbers) return;
      const save = db.prepare('UPDATE drawings SET record=?,version=version+1 WHERE id=? AND version=?');
      for (const { id } of db.prepare('SELECT id FROM drawings WHERE record IS NOT NULL').all()) {
        const record = this.read(String(id));
        if (!record || record.resultStatus === 'pending') continue;
        let changed = !!weights && normalizeTitleWeights(record.extraction);
        for (const dim of dimensions ? record.extraction.semantic_dimensions ?? [] : []) {
          if (typeof dim.value !== 'string') continue;
          const value = dimensionText(dim.value, dim.category);
          if (value === dim.value) continue;
          dim.value = value;
          changed = true;
        }
        if (numbers && normalizeEngineeringNumbers(record.extraction, false)) changed = true;
        if (!changed) continue;
        const version = record.version!;
        record.version = version + 1;
        if (!save.run(JSON.stringify(record), id, version).changes) throw new Conflict('图纸版本已变化');
        db.prepare('UPDATE dwg_preview_repairs SET version=? WHERE drawing=? AND version=?').run(record.version, id, version);
        this.projects.update(record);
        this.search.replace(record);
      }
    });
  }

  // Render outside transactions. An edit, deletion or new parse always takes priority.
  async repairPreviews(repair = repairDwgPreview) {
    const db = this.db;
    const pending = db.prepare('SELECT * FROM dwg_preview_repairs').all();
    if (!pending.length) return 0;
    const source = db.prepare('SELECT bytes FROM drawing_sources WHERE drawing=? ORDER BY position LIMIT 2');
    const done = db.prepare('DELETE FROM dwg_preview_repairs WHERE drawing=?');
    const busy = db.prepare("SELECT 1 FROM jobs WHERE drawing=? AND status IN ('running','queued')");
    let repaired = 0;
    for (const {drawing,version} of pending) {
      const id = String(drawing);
      try {
        if (busy.get(id)) continue;
        const record = this.read(id);
        const files = source.all(id);
        if (!record || record.version!==version || record.resultStatus!=='parsed' || !record.pdfBase64 ||
          record.sourceFormat!=='dwg' || files.length!==1) {
          done.run(id);
          continue;
        }
        const page = await repair(record.pdfBase64, Buffer.from(files[0].bytes as Uint8Array), record.dwgSheet?.key);
        if (busy.get(id)) continue;
        this.transaction(()=>{
          if (page) {
            const next = {...record,...page,updatedAt:new Date().toISOString(),version:record.version!+1};
            const changed = db.prepare('UPDATE drawings SET record=?,version=?,updated=? WHERE id=? AND version=?')
              .run(JSON.stringify(next),next.version,next.updatedAt,id,version);
            if (changed.changes) {
              this.search.replace(next);
              repaired++;
            }
          }
          done.run(id);
        });
      } catch {
        console.warn('[DWG] 预览更新失败，已保留原预览，下次启动重试',id);
      }
    }
    return repaired;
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
    router.get('/:id/source', (req, res) => {
      const row = this.db.prepare('SELECT bytes FROM drawing_sources WHERE drawing=? AND position=0').get(req.params.id);
      if (!row) return void res.sendStatus(404);
      res.type('application/octet-stream').send(Buffer.from(row.bytes as Uint8Array));
    });
    router.get('/:id', (req, res) => {
      const record = this.read(req.params.id);
      if (!record) return void res.sendStatus(404);
      if (req.query.source === 'reference' && record.sourceFormat === 'dwg') {
        const refs = this.db.prepare('SELECT original,name,mime,modified FROM drawing_sources WHERE drawing=? ORDER BY position').all(record.id);
        if (refs.length === 1) return void res.json({ record, files: refs });
      }
      const files = this.db
        .prepare('SELECT name,mime,modified,bytes FROM drawing_sources WHERE drawing=? ORDER BY position')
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
      // Only the server's analysis pipeline can grant automatic approval.
      delete record.extraction.audit;
      normalizeEngineeringNumbers(record.extraction);
      this.transaction(() => {
        if (record.dwgSheet) {
          const { parentId, key, index } = record.dwgSheet;
          const parent = typeof parentId === 'string' && this.read(parentId);
          if (!parent || parent.projectId !== projectId || parent.dwgSheet || parent.sourceFormat !== 'dwg' ||
              record.sourceFormat !== 'dwg' || files.length > 1 || typeof key !== 'string' || !key || key.length > 150 ||
              !Number.isSafeInteger(index) || index < 1 ||
              !this.db.prepare('SELECT 1 FROM sources WHERE drawing=? AND position=0 AND (? IS NULL OR bytes=?)').get(
                parentId, files[0]?.buffer ?? null, files[0]?.buffer ?? null) ||
              this.db.prepare('SELECT 1 FROM sources WHERE drawing=? AND position=1').get(parentId))
            throw new Conflict('原图或项目已变化，请刷新后重新拆图。');
          if (this.db.prepare(`SELECT 1 FROM drawings JOIN project_drawings ON drawing=id
              WHERE project=? AND json_extract(record,'$.dwgSheet.parentId')=?
              AND json_extract(record,'$.dwgSheet.key')=?`).get(projectId, parentId, key))
            throw new Conflict('所选图框已拆分，请刷新图纸列表。');
        }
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
        if (record.dwgSheet) {
          this.db.prepare('INSERT INTO sheet_sources VALUES (?,?)').run(record.id, record.dwgSheet.parentId);
        } else files.forEach((file, i) =>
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
      normalizeEngineeringNumbers(req.body.extraction);
      const next = {
        ...old,
        extraction: { ...req.body.extraction, review_notes: undefined, audit: undefined },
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
        const link = this.db.prepare('DELETE FROM sheet_sources WHERE drawing=? RETURNING original').get(id);
        const original = link?.original ?? id;
        // A deleted original has a tombstone. Retain the file until its last sheet goes away.
        this.db.prepare(`DELETE FROM sources WHERE drawing=?
          AND NOT EXISTS(SELECT 1 FROM drawings WHERE id=? AND record IS NOT NULL)
          AND NOT EXISTS(SELECT 1 FROM sheet_sources WHERE original=?)`).run(original, original, original);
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

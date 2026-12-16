import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { DrawingRecord } from '../../src/types/drawing.ts';
import type { Channel, SearchModels, SearchStatus } from '../../src/types/search.ts';
import type { Mark } from '../dwg.ts';
import { canonical, digest, materialParts, projectContent, tokens, uuid } from './projection.ts';
import { defaults } from './providers.ts';

export type Transaction = <T>(fn: () => T) => T;
export class SearchStore {
  readonly library: string;
  readonly db: DatabaseSync;
  readonly transaction: Transaction;
  readonly read: (id: string) => DrawingRecord | undefined;
  models: SearchModels;
  revision = 0;
  wake = () => {};
  constructor(db: DatabaseSync, transaction: Transaction, read: (id: string) => DrawingRecord | undefined) {
    this.db = db;
    this.transaction = transaction;
    this.read = read;
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS search_projects (project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,paused INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS search_pages (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, drawing TEXT UNIQUE NOT NULL, page INTEGER, version TEXT,
        file TEXT, number TEXT, name TEXT, material TEXT, grade TEXT, edition TEXT, tags TEXT, image_hash TEXT, cad_state TEXT);
      CREATE INDEX IF NOT EXISTS search_project ON search_pages(project,number);
      CREATE INDEX IF NOT EXISTS search_material ON search_pages(project,grade);
      CREATE TABLE IF NOT EXISTS search_cad (drawing TEXT PRIMARY KEY, marks TEXT);
      CREATE TABLE IF NOT EXISTS search_evidence (
        id TEXT PRIMARY KEY, page_id TEXT REFERENCES search_pages(id) ON DELETE CASCADE,
        source TEXT,target TEXT,label TEXT,raw TEXT,box TEXT);
      CREATE INDEX IF NOT EXISTS evidence_page ON search_evidence(page_id);
      CREATE TABLE IF NOT EXISTS search_dimensions (
        page_id TEXT REFERENCES search_pages(id) ON DELETE CASCADE, ref TEXT, feature TEXT, quantity INTEGER, measure TEXT,
        value REAL, unit TEXT, category TEXT, fit TEXT, upper_dev REAL, lower_dev REAL, original TEXT, confidence REAL);
      CREATE INDEX IF NOT EXISTS dimension_page ON search_dimensions(page_id,unit,value);
      CREATE TABLE IF NOT EXISTS search_bom_rows (
        page_id TEXT REFERENCES search_pages(id) ON DELETE CASCADE, ref TEXT, number TEXT, name TEXT, material TEXT, quantity REAL, row_data TEXT);
      CREATE INDEX IF NOT EXISTS search_bom_page ON search_bom_rows(page_id);
      CREATE TABLE IF NOT EXISTS search_table_cells (
        page_id TEXT REFERENCES search_pages(id) ON DELETE CASCADE, ref TEXT, tbl INTEGER, row_no INTEGER, col_no INTEGER, header TEXT, value TEXT);
      CREATE INDEX IF NOT EXISTS search_cell_page ON search_table_cells(page_id,ref);
      CREATE TABLE IF NOT EXISTS search_chunks (
        id INTEGER PRIMARY KEY, page_id TEXT REFERENCES search_pages(id) ON DELETE CASCADE, kind TEXT, region TEXT, body TEXT, refs TEXT);
      CREATE INDEX IF NOT EXISTS search_chunk_page ON search_chunks(page_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(words);
      CREATE TRIGGER IF NOT EXISTS search_chunk_removed AFTER DELETE ON search_chunks
        BEGIN DELETE FROM search_fts WHERE rowid=OLD.id; END;
      CREATE TABLE IF NOT EXISTS search_vectors (
        id TEXT PRIMARY KEY, project TEXT, page_id TEXT, drawing TEXT, page INTEGER, version TEXT,
        channel TEXT, chunk TEXT, refs TEXT, kind TEXT, region TEXT, hash TEXT, model TEXT, body TEXT,
        state TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS vector_queue ON search_vectors(state,project,page_id);
      CREATE INDEX IF NOT EXISTS vector_cache ON search_vectors(project,model,hash,state);
      CREATE INDEX IF NOT EXISTS vector_page ON search_vectors(page_id);
    `);
    db.prepare("INSERT OR IGNORE INTO search_settings VALUES ('library',?)").run(randomUUID());
    db.prepare("INSERT OR IGNORE INTO search_projects(project) VALUES ('default')").run();
    this.library = String(db.prepare("SELECT value FROM search_settings WHERE key='library'").get()!.value);
    const saved = db.prepare("SELECT value FROM search_settings WHERE key='models'").get();
    this.models = saved ? JSON.parse(String(saved.value)) : defaults();
  }

  // All replace/remove operations run in the same transaction as the drawing write.
  remove(drawing: string, dropCad = true) {
    const db = this.db;
    db.prepare(
      "UPDATE search_vectors SET state='removed' WHERE page_id IN (SELECT id FROM search_pages WHERE drawing=?)"
    ).run(drawing);
    db.prepare('DELETE FROM search_pages WHERE drawing=?').run(drawing);
    if (dropCad) db.prepare('DELETE FROM search_cad WHERE drawing=?').run(drawing);
    this.revision++;
    this.wake();
  }

  replace(record: DrawingRecord) {
    const { db } = this,
      drawing = record.id,
      project = record.projectId || 'default',
      page = record.activePage || 1;
    this.remove(drawing, false);
    if (record.resultStatus === 'pending') return;
    const stored = db.prepare('SELECT marks FROM search_cad WHERE drawing=?').get(drawing);
    const marks: Mark[] = stored ? JSON.parse(String(stored.marks)) : [];
    const imageHash = record.imageDataUrl ? digest(record.imageDataUrl) : '';
    const version = digest(
      JSON.stringify([
        record.extraction,
        record.relativePath,
        record.fileName,
        imageHash,
        stored?.marks,
        record.dxfTextContext,
      ])
    );
    const id = uuid([this.library, project, drawing, page, version].join('/'));
    const { tags, evidence, chunks, dims, bom, cells } = projectContent(record, id, marks);
    const title = record.extraction.title_block;
    const needCad =
      record.sourceFormat === 'dwg' &&
      !stored &&
      (!!record.dwgBase64 || !!db.prepare('SELECT 1 FROM drawing_sources WHERE drawing=? AND position=0').get(drawing));
    db.prepare('INSERT INTO search_pages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      id,
      project,
      drawing,
      page,
      version,
      record.relativePath || record.fileName,
      canonical(title.part_number),
      title.part_name || '',
      canonical(title.material),
      materialParts(title.material).grade,
      canonical(title.version),
      JSON.stringify(tags),
      imageHash,
      needCad ? 'pending' : 'done'
    );
    const ev = db.prepare('INSERT INTO search_evidence VALUES (?,?,?,?,?,?,?)');
    for (const x of evidence)
      ev.run(x.id, id, x.source, x.target || '', x.label || '', x.raw || '', x.box ? JSON.stringify(x.box) : null);
    const dim = db.prepare('INSERT INTO search_dimensions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const { ref, d, parts: p } of dims)
      dim.run(
        id,
        ref,
        p.feature,
        p.quantity,
        p.measure,
        p.value,
        p.unit,
        d.category,
        p.fit ?? null,
        p.upper,
        p.lower,
        canonical([d.semantic_key, d.value, d.category].join(' ')),
        d.confidence ?? null
      );
    const row = db.prepare('INSERT INTO search_bom_rows VALUES (?,?,?,?,?,?,?)');
    for (const { ref, x } of bom)
      row.run(
        id,
        ref,
        canonical(x.part_number),
        x.name || '',
        x.material || '',
        x.quantity ?? null,
        JSON.stringify(x)
      );
    const cell = db.prepare('INSERT INTO search_table_cells VALUES (?,?,?,?,?,?,?)');
    for (const x of cells) cell.run(id, x.ref, x.table, x.row, x.column, x.header, x.value);
    const chunk = db.prepare('INSERT INTO search_chunks(page_id,kind,region,body,refs) VALUES(?,?,?,?,?)');
    const fts = db.prepare('INSERT INTO search_fts(rowid,words) VALUES(?,?)');
    const job = db.prepare(
      `INSERT OR REPLACE INTO search_vectors VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',NULL)`
    );
    const vector = (
      channel: Channel,
      key: string,
      kind: string,
      region: string,
      refs: string[],
      body: string,
      hash: string
    ) => {
      const model = this.models[channel];
      job.run(
        uuid([id, key, model, hash].join('/')),
        project,
        id,
        drawing,
        page,
        version,
        channel,
        key,
        JSON.stringify(refs),
        kind,
        region,
        hash,
        model,
        body
      );
    };
    for (const x of chunks) {
      const r = chunk.run(id, x.kind, x.region, x.body, JSON.stringify(x.refs));
      fts.run(r.lastInsertRowid, tokens(x.body).join(' '));
      if (x.embed) vector('text', x.key, x.kind, x.region, x.refs, x.body, digest(x.body));
    }
    if (imageHash)
      vector(
        'image',
        'image',
        'image',
        '整页',
        evidence.filter((x) => x.source === 'flags.summary').map((x) => x.id),
        '',
        imageHash
      );
  }

  // One record per transaction, including legacy records that only have a saved preview.
  bootstrap() {
    const rows = this.db
      .prepare(
        `SELECT drawing FROM project_drawings WHERE data IS NOT NULL
      AND drawing NOT IN (SELECT drawing FROM search_pages)`
      )
      .all();
    for (const row of rows)
      this.transaction(() => {
        const record = this.read(String(row.drawing));
        if (record) this.replace(record);
      });
  }

  configure(models: SearchModels) {
    this.transaction(() => {
      this.db.prepare("INSERT OR REPLACE INTO search_settings VALUES ('models',?)").run(JSON.stringify(models));
      for (const channel of ['text', 'image'] as const) {
        if (this.models[channel] === models[channel]) continue;
        const rows = this.db
          .prepare("SELECT * FROM search_vectors WHERE channel=? AND state<>'removed'")
          .all(channel);
        const retire = this.db.prepare("UPDATE search_vectors SET state='removed' WHERE id=?");
        const renew = this.db
          .prepare(`INSERT OR REPLACE INTO search_vectors SELECT ?,project,page_id,drawing,page,version,
          channel,chunk,refs,kind,region,hash,?,body,'pending',NULL FROM search_vectors WHERE id=?`);
        for (const row of rows) {
          retire.run(row.id);
          renew.run(uuid([row.page_id, row.chunk, models[channel], row.hash].join('/')), models[channel], row.id);
        }
      }
    });
    this.models = models;
    this.revision++;
    this.wake();
  }

  status(project: string): SearchStatus {
    const setting = this.db.prepare('SELECT paused FROM search_projects WHERE project=?').get(project);
    const rows = this.db
      .prepare(
        `SELECT p.drawing,p.cad_state,
      sum(v.state='done' AND v.channel='text') as text, sum(v.state='done' AND v.channel='image') as image,
      sum(v.state='pending') as pending,max(CASE WHEN v.state='error' THEN v.error END) as error
      FROM search_pages p LEFT JOIN search_vectors v ON v.page_id=p.id AND v.state<>'removed'
      WHERE p.project=? GROUP BY p.id`
      )
      .all(project);
    const failed = rows.filter((x) => x.error || x.cad_state === 'error');
    return {
      enabled: !!setting,
      paused: !!setting?.paused,
      total: rows.length,
      ready: rows.filter((x) => x.cad_state === 'done' && !x.pending && !x.error).length,
      pending: rows.filter((x) => x.pending || x.cad_state === 'pending').length,
      text: rows.reduce((s, r) => s + Number(r.text || 0), 0),
      image: rows.reduce((s, r) => s + Number(r.image || 0), 0),
      failures: failed.map((x) => ({
        drawing: String(x.drawing),
        message: String(x.error || '无法补取 CAD 原文'),
      })),
      online: false,
      message: '',
      revision: this.revision,
    };
  }
  action(project: string, action: string) {
    this.transaction(() => {
      this.db
        .prepare('INSERT OR REPLACE INTO search_projects(project,paused) VALUES(?,?)')
        .run(project, action === 'pause' ? 1 : 0);
      if (action === 'rebuild') {
        for (const row of this.db
          .prepare('SELECT drawing FROM project_drawings WHERE project=? AND data IS NOT NULL')
          .all(project)) {
          const record = this.read(String(row.drawing));
          if (record) this.replace(record);
        }
      }
      if (action === 'retry' || action === 'rebuild') {
        this.db
          .prepare("UPDATE search_pages SET cad_state='pending' WHERE project=? AND cad_state='error'")
          .run(project);
        this.db
          .prepare(
            `UPDATE search_vectors SET state='pending',error=NULL WHERE project=? AND state<>'removed'
          AND (state='error' OR ?='rebuild')`
          )
          .run(project, action);
      }
    });
    this.revision++;
    this.wake();
  }
}

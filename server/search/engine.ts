import { randomUUID } from 'node:crypto';
import type {
  Channel,
  Evidence,
  SearchFilters,
  SearchHit,
  SearchRequest,
  SearchResult,
  SearchTrace,
} from '../../src/types/search.ts';
import { canonical, tokens } from './projection.ts';
import { filtersFrom, findPages, infer, SearchError, type Page } from './filters.ts';
import type { SearchIndexer } from './indexer.ts';

export interface Match {
  page: string;
  refs: string[];
  cosine?: number;
}
export type SearchTool = 'search_semantic' | 'search_visual' | 'search_fulltext' | 'search_structured';
type Lane = { name: string; rows: Match[]; weight?: number; kind?: Channel };
type Options = { tools?: SearchTool[]; filters?: SearchFilters; steps?: SearchTrace[]; full?: boolean };

export function fuse(lanes: Lane[]) {
  type Merged = Pick<SearchHit, 'score' | 'channels' | 'similarities'> & { page: string; refs: Set<string> };
  const merged = new Map<string, Merged>();
  for (const lane of lanes) {
    const seen = new Set<string>();
    for (const row of lane.rows) {
      const m: Merged = merged.get(row.page) || { page: row.page, score: 0, channels: [], refs: new Set<string>() };
      if (lane.kind && row.cosine != null && Number.isFinite(row.cosine)) {
        m.similarities ??= {};
        m.similarities[lane.kind] = Math.max(m.similarities[lane.kind] ?? -Infinity, row.cosine);
      }
      if (!seen.has(row.page)) {
        seen.add(row.page);
        m.score += (lane.weight ?? 1) / (60 + seen.size);
        m.channels.push(lane.name);
      }
      for (const ref of row.refs) m.refs.add(ref);
      merged.set(row.page, m);
    }
  }
  return [...merged.values()].sort((a, b) => b.score - a.score);
}

export class SearchEngine {
  index: SearchIndexer;
  private temporary = new Map<string, { project: string; vector: number[]; model: string; until: number }>();
  constructor(index: SearchIndexer) {
    this.index = index;
  }

  get db() {
    return this.index.store.db;
  }
  get provider() {
    return this.index.provider;
  }

  async reference(project: string, image: string, signal: AbortSignal) {
    if (typeof image !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image))
      throw new SearchError('请提供有效的参考页图片');
    const model = this.provider.models.image;
    const [vector] = await this.provider.embed('image', [{ image }], signal);
    const token = randomUUID();
    for (const [k, v] of this.temporary) if (v.until < Date.now()) this.temporary.delete(k);
    if (this.temporary.size >= 100) this.temporary.delete(this.temporary.keys().next().value!);
    this.temporary.set(token, { project, vector, model, until: Date.now() + 3600000 });
    return { token };
  }

  private async referenceVector(project: string, ref: SearchRequest['reference'], signal: AbortSignal) {
    if (!ref) return;
    if ('token' in ref) {
      const tmp = this.temporary.get(ref.token);
      if (!tmp || tmp.project !== project || tmp.model !== this.provider.models.image || tmp.until < Date.now())
        throw new SearchError('参考图已失效，请重新选择');
      return tmp.vector;
    }
    const r = this.db
      .prepare(`SELECT id FROM search_vectors WHERE project=? AND drawing=? AND channel='image' AND state='done'`)
      .get(project, ref.drawing);
    if (!r) throw new SearchError('参考页尚未建立视觉索引，请查看索引状态');
    const point = (await this.index.vectors.read('image', [String(r.id)], signal))[0];
    if (
      !point ||
      point.payload.library !== this.index.store.library ||
      point.payload.project !== project ||
      point.payload.model !== this.provider.models.image ||
      point.payload.drawing !== ref.drawing ||
      !this.db.prepare("SELECT 1 FROM search_vectors WHERE id=? AND state='done'").get(r.id)
    )
      throw new SearchError('参考图已更新，请重新选择');
    return point.vector;
  }

  evidence(project: string, ids: string[]): Evidence[] {
    const get = this.db.prepare(`SELECT e.*,p.drawing,p.page,d.version FROM search_evidence e
      JOIN search_pages p ON p.id=e.page_id JOIN drawings d ON d.id=p.drawing
      JOIN project_drawings m ON m.drawing=d.id
      WHERE p.project=? AND m.project=p.project AND e.id=? AND d.record IS NOT NULL`);
    return [...new Set(ids)]
      .map((id) => get.get(project, id))
      .filter((r) => r !== undefined)
      .map((r) => ({
        id: String(r.id),
        drawing: String(r.drawing),
        version: Number(r.version),
        page: Number(r.page),
        target: String(r.target),
        label: String(r.label),
        raw: String(r.raw),
        source: String(r.source),
        box: r.box ? JSON.parse(String(r.box)) : undefined,
      }));
  }

  private lexical(query: string, pages: Map<string, Page>, full: boolean) {
    const key = canonical(query);
    const terms = [...new Set(tokens(query))].slice(0, 64);
    const exact = new Map<string, Match>(),
      related = new Map<string, Match>();
    const scope = JSON.stringify([...pages.keys()]);
    const collect = (row: Record<string, unknown>) => {
      const page = String(row.page_id);
      const group = canonical(String(row.body)).includes(key) ? exact : related;
      if (!group.has(page)) group.set(page, { page, refs: JSON.parse(String(row.refs)) });
    };
    // Preserve BM25 order even when the query occurs verbatim in many pages.
    if (terms.length && !full) {
      const sql = this.db.prepare(`SELECT c.page_id,c.refs,c.body,bm25(search_fts) AS rank FROM search_fts
        JOIN search_chunks c ON c.id=search_fts.rowid
        WHERE search_fts MATCH ? AND c.page_id IN (SELECT value FROM json_each(?)) ORDER BY rank,c.id`);
      for (const row of sql.iterate(terms.map((t) => '"' + t + '"').join(' OR '), scope)) {
        collect(row);
        if (exact.size >= 30) break;
      }
    }
    // Literal counts, one-character lookups and code fragments need a substring fallback.
    if (key && (full || key.length === 1 || !terms.length || (/[A-Z0-9Φ]/.test(key) && exact.size < 30))) {
      const raw = this.db.prepare(`SELECT page_id,refs,body FROM search_chunks
        WHERE page_id IN (SELECT value FROM json_each(?)) ORDER BY id`);
      for (const row of raw.iterate(scope)) {
        const page = String(row.page_id);
        if (!exact.has(page) && canonical(String(row.body)).includes(key))
          exact.set(page, { page, refs: JSON.parse(String(row.refs)) });
      }
    }
    if (full) return [...exact.values()];
    for (const page of exact.keys()) related.delete(page);
    return [...exact.values(), ...related.values()].slice(0, 30);
  }

  private async similarity(
    project: string,
    pages: Map<string, Page>,
    kind: Channel,
    request: SearchRequest,
    signal: AbortSignal
  ) {
    const model = this.provider.models[kind];
    const vector =
      kind === 'image' && request.reference
        ? await this.referenceVector(project, request.reference, signal)
        : (await this.provider.embed(kind, [request.query], signal))[0];
    if (!vector) throw new SearchError('参考图不可用');
    const library = this.index.store.library;
    const results = await this.index.vectors.query(
      kind,
      vector,
      { project, library, model },
      [...pages.keys()],
      kind === 'text' ? 30 : 20,
      signal
    );
    const valid = this.db.prepare(
      `SELECT refs FROM search_vectors WHERE id=? AND project=? AND page_id=? AND state='done' AND model=?`
    );
    const found: Match[] = [];
    for (const x of results) {
      const page = x.payload.page_id;
      if (!pages.has(page) || x.payload.library !== library || x.payload.project !== project) continue;
      const row = valid.get(x.id, project, page, model);
      if (row) found.push({ page, refs: JSON.parse(String(row.refs)), cosine: x.score });
    }
    return found;
  }

  async search(
    project: string,
    req: SearchRequest,
    signal: AbortSignal,
    options: Options = {}
  ): Promise<SearchResult> {
    const query = typeof req.query === 'string' ? req.query.trim() : '';
    if (query.length > 2000) throw new SearchError('检索词过长');
    const ref = req.reference;
    if (
      ref &&
      (typeof ref !== 'object' ||
        ('drawing' in ref ? typeof ref.drawing !== 'string' : typeof ref.token !== 'string'))
    )
      throw new SearchError('参考图格式无效');
    const sets = [filtersFrom(req.filters), filtersFrom(options.filters), infer(query)];
    const candidates = findPages(this.db, project, sets, ref && 'drawing' in ref ? ref.drawing : undefined);
    const exact =
      query && !ref ? candidates.filter((p) => [p.number, canonical(p.file)].includes(canonical(query))) : [];
    const pages = new Map((exact.length ? exact : candidates).map((p) => [p.id, p]));
    const warnings: string[] = [];
    const step = (tool: string, detail: string) => options.steps?.push({ tool, detail });
    step('search_structured', pages.size + ' 张符合筛选条件');
    if (!pages.size) return { hits: [], total: 0, ranked: false, warnings };
    const structured =
      options.full ||
      exact.length > 0 ||
      (!query && !ref) ||
      (options.tools?.every((t) => t === 'search_structured') && !ref);
    const tools = new Set<SearchTool>(options.tools || ['search_fulltext', 'search_semantic']);
    if (ref || req.visual || /外形|形状|长得像|相似图|轮廓|布局|剖面|均布孔|外观|视图相似/.test(query))
      tools.add('search_visual');
    if (tools.has('search_semantic')) tools.add('search_fulltext');
    const lanes: Lane[] = [];
    if (options.full && query) {
      const rows = this.lexical(query, pages, true);
      lanes.push({ name: '原文匹配', rows });
      step('search_fulltext', rows.length + ' 张包含指定原文');
    } else if (structured) {
      lanes.push({
        name: exact.length ? '精确匹配' : '结构筛选',
        rows: [...pages.keys()].map((page) => ({ page, refs: [] })),
      });
    } else {
      if (query && tools.has('search_fulltext')) {
        const rows = this.lexical(query, pages, false);
        lanes.push({ name: '关键词', rows });
        step('search_fulltext', rows.length + ' 张命中原文');
      }
      const status = this.index.status(project);
      if (!status.enabled || !this.index.online) {
        warnings.push(status.enabled ? 'Qdrant 不可用，当前仅使用本地检索' : '项目尚未启用向量索引');
      } else if (status.pending || status.failures.length) warnings.push('部分图纸的向量索引尚未就绪');
      const channels = (['text', 'image'] as const).filter((kind) =>
        kind === 'text' ? query && tools.has('search_semantic') : tools.has('search_visual')
      );
      if (status.enabled && this.index.online) {
        const groups = await Promise.all(
          channels.map(async (kind) => {
            const name = kind === 'text' ? '文本语义' : '整图相似';
            try {
              const rows = await this.similarity(project, pages, kind, { ...req, query }, signal);
              step(
                kind === 'text' ? 'search_semantic' : 'search_visual',
                new Set(rows.map((x) => x.page)).size + ' 张候选'
              );
              return { name, kind, rows };
            } catch (e) {
              signal.throwIfAborted();
              if (e instanceof SearchError) throw e;
              warnings.push(name + '检索暂不可用');
              return { name, rows: [] };
            }
          })
        );
        lanes.push(...groups);
      }
      if (ref && !lanes.some((l) => l.name === '整图相似' && l.rows.length))
        warnings.push('当前没有可用的参考图匹配结果');
      if (!ref && Object.keys(sets[2]).length && !lanes.some((l) => l.rows.length)) {
        lanes.push({ name: '结构筛选', rows: [...pages.keys()].map((page) => ({ page, refs: [] })) });
      }
    }
    const ranked = !structured;
    const fused = fuse(lanes);
    const ordered = ranked ? fused.slice(0, 20) : fused;
    const titleRefs = this.db.prepare(`SELECT id FROM search_evidence WHERE page_id=? AND
      source IN ('title_block.part_name','title_block.part_number','title_block.material','title_block.version','flags.summary')`);
    const rows = ordered.map((m) => {
      const p = pages.get(m.page)!;
      const refs = p.refs ? p.refs.split(',') : [];
      const fallback = titleRefs.all(p.id).map((x) => String(x.id));
      const evidence = this.evidence(project, [...refs, ...m.refs, ...fallback]);
      const key = canonical(query);
      const priority = (e: Evidence) =>
        refs.includes(e.id)
          ? 4
          : key && canonical(e.raw).includes(key)
            ? 3
            : (sets.some((f) => f.material) && e.source === 'title_block.material') ||
                (sets.some((f) => f.version) && e.source === 'title_block.version')
              ? 2
              : e.source.startsWith('title_block.') || e.source === 'flags.summary'
                ? 0
                : 1;
      evidence.sort((a, b) => priority(b) - priority(a));
      return {
        p,
        hit: { id: p.drawing, page: p.page, score: m.score, similarities: m.similarities, channels: m.channels, evidence } satisfies SearchHit,
      };
    });
    if (
      ranked &&
      query &&
      this.provider.models.rerank &&
      rows.length > 1 &&
      lanes.some((l) => l.name !== '关键词' && l.rows.length)
    ) {
      try {
        const visual = lanes.some((l) => l.name === '整图相似' && l.rows.length);
        const docs = rows.map(({ p, hit }) => {
          const text = [p.name, p.number, p.material, ...hit.evidence.map((e) => e.label + ' ' + e.raw)]
            .join(' ')
            .slice(0, 1400);
          if (!visual) return text;
          const record = this.index.store.read(p.drawing);
          const image = record?.thumbnailDataUrl || record?.imageDataUrl;
          return image ? { text, image } : text;
        });
        const order = await this.provider.rerank(query, docs, signal);
        const reranked = [...order.map((i) => rows[i]), ...rows.filter((_, i) => !order.includes(i))];
        rows.splice(0, rows.length, ...reranked);
        step('rerank', rows.length + ' 张候选中优先展示 ' + order.length + ' 张');
      } catch {
        signal.throwIfAborted();
        warnings.push('重排不可用，已使用融合排名');
      }
    }
    const check = this.db.prepare(
      'SELECT 1 FROM search_pages p JOIN drawings d ON p.drawing=d.id WHERE p.id=? AND p.project=? AND d.version=? AND d.record IS NOT NULL'
    );
    const hits = rows.filter(({ p }) => check.get(p.id, project, p.current)).map((r) => r.hit);
    const offset = options.full ? 0 : Math.max(0, Number(req.offset) || 0);
    const limit = options.full ? hits.length : Math.max(1, Math.min(100, Number(req.limit) || 20));
    return { hits: hits.slice(offset, offset + limit), total: hits.length, warnings, ranked };
  }
}

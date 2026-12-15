import type { DatabaseSync } from 'node:sqlite';
import type { SearchFilters } from '../../src/types/search.ts';
import { canonical, dimensionUnit } from '../../src/lib/searchValues.ts';

export interface Page {
  id: string;
  drawing: string;
  page: number;
  file: string;
  number: string;
  edition: string;
  name: string;
  material: string;
  grade: string;
  current: number;
  refs: string;
}
export class SearchError extends Error {}

export function filtersFrom(input: unknown): SearchFilters {
  if (!input) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new SearchError('筛选条件格式有误');
  const filters: SearchFilters = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null || v === '') continue;
    if ((k === 'min' || k === 'max' || k === 'quantity' || k === 'lower' || k === 'upper') && Number.isFinite(v))
      filters[k] = v;
    else if (
      (k === 'flags' || k === 'tableTerms') &&
      Array.isArray(v) &&
      v.length <= 50 &&
      v.every((x) => typeof x === 'string' && x.length < 256)
    )
      filters[k] = v;
    else if (
      ['material', 'version', 'number', 'name', 'dimension', 'unit', 'category', 'measure', 'fit'].includes(k) &&
      typeof v === 'string' &&
      v.length <= 256
    )
      Object.assign(filters, { [k]: v.trim() });
    else throw new SearchError('无效的筛选字段或取值');
  }
  if (filters.min != null && filters.max != null && filters.min > filters.max)
    throw new SearchError('尺寸下限不能超过上限');
  return filters;
}

// Only infer explicit engineering patterns. A standalone number may be a drawing number.
export function infer(query: string): SearchFilters {
  const f: SearchFilters = {};
  const q = canonical(query);
  const material = q.match(
    /(?:材料|材质|牌号)(?:为|是|=|:)?([A-Z]*\d{2,}[A-Z]*(?:-\d[A-Z]+)?(?:\/?Δ\d+(?:\.\d+)?)?)/
  )?.[1];
  if (material) f.material = material;
  const code = query.match(/图号\s*(?:为|是|=|[:：])?\s*([a-z0-9][a-z0-9_.\-/]*)/i)?.[1];
  if (code) f.number = code;
  const qty = q.match(/(\d+)(?:个|[×X*-](?=Φ))(?=[^，。]{0,16}(?:孔|Φ))/)?.[1];
  if (qty) f.quantity = Number(qty);
  const size = q.match(
    /(?:孔径|直径|Φ|半径|RA|粗糙度)(?:为|是|=|:|在)?(\d+(?:\.\d+)?)(?:(?:到|至|[-~])(\d+(?:\.\d+)?))?(MM|ΜM|UM|°)?/
  );
  if (size) {
    f.measure = /半径/.test(size[0]) ? '半径' : /粗糙度|RA/.test(size[0]) ? '粗糙度' : '直径';
    f.min = Number(size[1]);
    f.max = Number(size[2] || size[1]);
    if (size[3]) f.unit = size[3] === 'MM' ? 'mm' : size[3] === '°' ? '°' : 'μm';
  }
  if (/安装孔|固定孔/.test(q)) f.dimension = '安装孔';
  const fit = query.normalize('NFKC').match(/[ΦφØø∅⌀]\s*\d+(?:\.\d+)?\s*([A-Za-z]\d{1,2})(?!\d)/)?.[1];
  if (fit) f.fit = fit;
  const dev = q.match(/±(\d+(?:\.\d+)?)/)?.[1];
  if (dev) {
    f.upper = Number(dev);
    f.lower = -Number(dev);
  }
  const dn = q.match(/DN\d+/)?.[0];
  const purpose = q.match(/排气|放空|进料|出料|排污|排液|清洗(?=口)/)?.[0];
  if (dn && (q.includes('管口') || (purpose && q.includes(purpose + '口'))))
    f.tableTerms = purpose ? [dn, purpose] : [dn];
  return f;
}

export function findPages(db: DatabaseSync, project: string, sets: SearchFilters[], exclude?: string): Page[] {
  const where = ['p.project=?', 'm.project=p.project', 's.record IS NOT NULL'];
  const args: (number | string)[] = [project];
  if (exclude) {
    where.push('p.drawing<>?');
    args.push(exclude);
  }
  const dims: string[] = [],
    dimArgs: (number | string)[] = [];
  const terms: string[] = [];
  for (const f of sets) {
    if (f.number) {
      where.push('p.number=?');
      args.push(canonical(f.number));
    }
    if (f.name) {
      where.push('instr(upper(p.name),upper(?))>0');
      args.push(f.name);
    }
    if (f.version) {
      where.push('p.edition=?');
      args.push(canonical(f.version));
    }
    if (f.material) {
      where.push('(p.grade=? OR p.material=?)');
      args.push(canonical(f.material), canonical(f.material));
    }
    for (const tag of f.flags || []) {
      where.push('EXISTS(SELECT 1 FROM json_each(p.tags) WHERE value=?)');
      args.push(tag);
    }
    if (f.dimension) {
      dims.push('(instr(d.original,?) OR instr(d.feature,?))');
      dimArgs.push(canonical(f.dimension), canonical(f.dimension));
    }
    if (f.measure) {
      dims.push('d.measure=?');
      dimArgs.push(f.measure);
    }
    if (f.category) {
      dims.push('d.category=?');
      dimArgs.push(f.category);
    }
    if (f.unit) {
      dims.push('d.unit=?');
      dimArgs.push(dimensionUnit(f.unit));
    }
    if (f.min != null) {
      dims.push('d.value>=?');
      dimArgs.push(f.min);
    }
    if (f.max != null) {
      dims.push('d.value<=?');
      dimArgs.push(f.max);
    }
    if (f.quantity != null) {
      dims.push('d.quantity=?');
      dimArgs.push(f.quantity);
    }
    if (f.fit) {
      dims.push('d.fit=?');
      dimArgs.push(f.fit);
    }
    if (f.upper != null) {
      dims.push('d.upper_dev=?');
      dimArgs.push(f.upper);
    }
    if (f.lower != null) {
      dims.push('d.lower_dev=?');
      dimArgs.push(f.lower);
    }
    terms.push(...(f.tableTerms || []).filter(Boolean));
  }
  // All clauses about a feature must hold on one row, even across Agent and UI constraints.
  let refs = "''";
  if (dims.length) {
    refs =
      `(SELECT group_concat(ref) FROM search_dimensions d WHERE d.page_id=p.id AND ` + dims.join(' AND ') + ')';
    where.push('dim_refs IS NOT NULL');
  }
  let tableRefs = "''";
  if (terms.length) {
    const matches = terms.map((t) =>
      /^DN\d+$/i.test(t)
        ? `(CASE
      WHEN (instr(c.header,'公称尺寸') OR instr(c.header,'公称直径') OR upper(c.header)='DN')
        AND trim(c.value) NOT GLOB '*[^0-9]*' THEN 'DN'||trim(c.value)
      ELSE replace(upper(c.value),' ','') END)=upper(?)`
        : 'instr(upper(c.value),upper(?))>0'
    );
    tableRefs =
      `(SELECT group_concat(ref) FROM (SELECT c.ref FROM search_table_cells c WHERE c.page_id=p.id GROUP BY c.ref
      HAVING ` +
      matches.map((x) => 'max(' + x + ')').join(' AND ') +
      '))';
    where.push('table_refs IS NOT NULL');
  }
  return db
    .prepare(
      `SELECT *,trim(dim_refs||','||table_refs,',') AS refs FROM (
    SELECT p.*,s.version AS current, ` +
        refs +
        ` AS dim_refs,` +
        tableRefs +
        ` AS table_refs
    FROM search_pages p JOIN drawings s ON s.id=p.drawing JOIN project_drawings m ON m.drawing=p.drawing
    WHERE ` +
        where.join(' AND ') +
        ` ORDER BY s.updated DESC,p.id)`
    )
    .all(...dimArgs, ...terms, ...args) as unknown as Page[];
}

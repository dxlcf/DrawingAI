import { createHash } from 'node:crypto';
import { normalized as norm } from '../src/lib/bom.ts';
import { compareMaterial, compareSpecs, sheetMeasures } from '../src/lib/bomSpecs.ts';
import type { BomDecision, BomLink, BomSheet, Candidate } from '../src/types/bom.ts';
import type { BomItem, DrawingRecord } from '../src/types/drawing.ts';

export class ProjectError extends Error {}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const string = (value: unknown) => String(value ?? '').trim();
const dir = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

export function projectSheet(record: DrawingRecord): BomSheet | null {
  if (record.resultStatus === 'pending') return null;
  const { title_block: tb, bom_items, flags, technical_requirements, semantic_dimensions } = record.extraction;
  return {
    id: record.id, file: record.relativePath || record.fileName, page: record.activePage ?? 1,
    name: string(tb.part_name), number: string(tb.part_number), material: string(tb.material), version: string(tb.version),
    category: flags?.drawing_category?.join('、') || '',
    references: (technical_requirements ?? []).join(' ').slice(0, 4000),
    specs: (semantic_dimensions ?? []).map(d => d.value).join(' ').slice(0, 800),
    measures: sheetMeasures(semantic_dimensions ?? []),
    items: (bom_items ?? []).map((item, i) => ({
      id: string(item.id), seq: string(item.seq) || String(i + 1), name: string(item.name),
      part_number: string(item.part_number), material: string(item.material), notes: string(item.notes),
      version: string(item.version) || string(item.notes).match(/(?:版本|版次|REV\.?)\s*[:：]?\s*([A-Z0-9._-]+)/i)?.[1] || '',
      quantity: Number.isFinite(item.quantity) ? item.quantity : 1, unit_weight: string(item.unit_weight),
    })),
  };
}

// Only projected engineering fields enter the matcher. Never copy a preview or a source file to the graph.
export interface StoredLink extends BomLink {
  decision?: { source: string; target?: string; identity?: string };
  rowId: string;
}

function specialPart(item: BomItem) {
  if (/外购|采购件|市购|买入件/.test(item.name + ' ' + item.notes)) return 'purchased';
  if (/标准件/.test(item.name + ' ' + item.notes) ||
      /^(?:GB|JB|HG|NB|SH|ISO|DIN|ANSI|ASME|JIS|EN)(?:\/?T)?[-.]?\d/.test(norm(item.part_number)) ||
      /(?:^|\s)(?:GB|JB|HG|ISO|DIN)(?:\/T)?\s*\d/i.test(item.notes)) return 'standard';
}

function candidate(parent: BomSheet, item: BomItem, doc: BomSheet): Candidate | undefined {
  const pn = norm(item.part_number), number = norm(doc.number);
  const name = norm(item.name), title = norm(doc.name);
  const file = norm(doc.file.split('/').pop()!.replace(/\.[^.]*$/, ''));
  const reasons: string[] = [];
  let score = 0;
  if (pn && pn === number) {
    score = 80;
    reasons.push('图号一致');
  } else if (parent.id === doc.id) return;
  else if (pn && number && pn.replace(/[-_]/g, '') === number.replace(/[-_]/g, '')) {
    score = 55;
    reasons.push('图号分隔符不同');
  } else if (pn.length >= 3 && file.includes(pn)) {
    score = 45;
    reasons.push('文件名含代号');
  }
  if (name && name === title) {
    score += 50;
    reasons.push('名称一致');
  } else if (name.length >= 2 && (title.includes(name) || file.includes(name) || (title.length >= 2 && name.includes(title)))) {
    score += 32;
    reasons.push('图名或文件名相近');
  }
  if (number.length >= 3 && norm(item.notes).includes(number)) {
    score += 40;
    reasons.push('备注引用图号');
  }
  if (number.length >= 3 && norm(parent.references).includes(number)) {
    score += 15;
    reasons.push('技术要求引用图号');
  }
  if (!score) return;
  if (dir(parent.file) && dir(parent.file) === dir(doc.file)) {
    score += 5;
    reasons.push('同一目录');
  }
  const material = compareMaterial(item,doc.material);
  if (material && material !== '板厚冲突') {
    score += material === '材料不同' ? -20 : 10;
    reasons.push(material);
  }
  if (norm(item.version)) {
    const same = norm(item.version!) === norm(doc.version);
    score += same ? 10 : -25;
    reasons.push(same ? '版本一致' : '版本不符或未标注');
  }
  const checks = compareSpecs(item,doc.measures);
  const conflicts = checks.filter(c => c.conflict).map(c =>
    c.kind + '冲突（明细 ' + c.parent.raw + '，子图 ' + c.child.raw + '）');
  if (material === '板厚冲突') conflicts.push('板厚冲突（明细 ' + item.material + ' ' + item.notes + '，子图 ' + doc.material + '）');
  if (conflicts.length) {
    reasons.push(...conflicts);
    score -= 40;
  } else if (checks.length) {
    score += 8;
    reasons.push(checks.map(c=>c.kind).join('、') + '一致');
  }
  return { id: doc.id, reason: reasons.join('、'), score: Math.max(1, Math.min(score, 99)),
    conflict: conflicts.join('，') || undefined };
}

function targetIdentity(d: BomSheet) {
  return hash([d.page, ...[d.number, d.version, d.name, d.material].map(norm)]);
}

function sourceIdentity(parent: BomSheet, item: BomItem) {
  return hash([parent.page, ...[item.part_number, item.version, item.name, item.material, item.notes].map(norm)]);
}

function match(parent: BomSheet, index: number, key: string, docs: Map<string, BomSheet>,
  previous?: StoredLink, choice?: BomDecision): StoredLink {
  const item = parent.items[index];
  const pn = norm(item.part_number);
  const version = norm(item.version ?? '');
  const source = sourceIdentity(parent, item);
  const link: StoredLink = { parent: parent.id, index, key, rowId: item.id, status: 'review', candidates: [],
    reason: '明细未标注图号，请确认是否需要子图。' };
  let decision = previous?.decision;
  if (choice) {
    if (choice.mode === 'reset') decision = undefined;
    else if (choice.mode === 'leaf') decision = { source };
    else {
      const child = docs.get(choice.child ?? '');
      if (!child || child.id === parent.id) throw new ProjectError('请选择本项目内的其他已解析图纸。');
      decision = { source, target: child.id, identity: targetIdentity(child) };
    }
  }
  if (decision) {
    link.decision = decision;
    link.locked = true;
    const child = decision.target && docs.get(decision.target);
    if (decision.source !== source || (decision.target && (!child || decision.identity !== targetIdentity(child)))) {
      link.status = 'stale';
      link.reason = '人工确认的明细或子图已变更、移出或删除，请重新确认。';
    } else {
      link.status = child ? 'manual' : 'leaf';
      link.reason = child ? '已人工指定子图，自动构建不会覆盖。' : '人工确认无需子图。';
      if (child) link.child = child.id;
      return link;
    }
  }
  const kind = specialPart(item);
  if (kind && !decision) {
    link.status = kind;
    link.reason = kind === 'standard' ? '标准代号或标准件标记，无需子图。' : '明细标注为外购，无需子图。';
    return link;
  }
  const exact: BomSheet[] = [];
  for (const doc of docs.values()) {
    if (pn && pn === norm(doc.number)) exact.push(doc);
    const pick = candidate(parent, item, doc);
    if (pick && doc.id !== parent.id) link.candidates.push(pick);
  }
  link.candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  link.candidates = link.candidates.slice(0, 8);
  if (decision) return link;
  const compatible = version ? exact.filter(d => norm(d.version) === version) : exact;
  if (exact.length && !compatible.length) {
    link.status = 'conflict';
    link.reason = '图号匹配，但没有符合指定版本 ' + item.version + ' 的图纸。';
  } else if (compatible.length > 1) {
    link.status = new Set(compatible.map(d => norm(d.version))).size > 1 ? 'conflict' : 'review';
    link.reason = '有 ' + compatible.length + ' 张同图号图纸，请核对版本和文件路径。';
  } else if (compatible.length === 1) {
    const child = compatible[0];
    const conflict = candidate(parent,item,child)?.conflict;
    if (conflict) {
      link.reason = '图号匹配，' + conflict + '，请核对。';
    } else if (norm(item.material) && norm(child.material) && norm(item.material) !== norm(child.material)) {
      link.reason = '图号匹配，材料不同，请核对。';
    } else {
      link.child = child.id;
      link.status = 'auto';
      link.reason = version ? '图号和指定版本唯一匹配。' : '规范化后图号唯一匹配。';
    }
  } else if (link.candidates.length) {
    link.reason = pn ? '没有完全匹配的图号，请核对相近候选。' : '缺少图号，请核对候选图纸。';
  } else if (pn) {
    link.status = 'missing';
    link.reason = '项目中未找到图号 ' + item.part_number + '，请补充图纸或确认无需子图。';
  }
  return link;
}

// Check reachability before accepting an edge. Confirmed links take precedence on automatic rebuilds.
export function reaches(links: Map<string, string[]>, from: string, to: string) {
  const stack = [from], seen = new Set<string>();
  while (stack.length) {
    const current = stack.pop()!;
    if (current === to) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const id of links.get(current) ?? []) stack.push(id);
  }
  return false;
}

export function reconcile(sheets: BomSheet[], previous: StoredLink[], dirty: Set<string>,
  choice?: BomDecision, rebuildParents?: Set<string>) {
  const docs = new Map(sheets.map(d => [d.id, d]));
  const changed = sheets.filter(d => dirty.has(d.id));
  const oldKeys = new Map(previous.map(e => [e.key, e]));
  const oldIds = new Map(previous.filter(e => e.rowId).map(e => [e.parent + '/' + e.rowId, e]));
  const decisions = new Map<string, StoredLink | null>();
  for (const edge of previous) {
    if (!edge.decision || !dirty.has(edge.parent)) continue;
    const id = edge.parent + '/' + edge.decision.source;
    decisions.set(id, decisions.has(id) ? null : edge);
  }
  const affected = (id: string) => dirty.has(id) || !docs.has(id);
  const edges: StoredLink[] = [];
  for (const d of sheets) {
    const ordinals = new Map<string, number>();
    // A row may be renumbered during review. Never give its decision to the new occupant of its old slot.
    const liveIds = new Set(d.items.map(item => item.id).filter(Boolean));
    const signatures = new Map<string, number>();
    if (dirty.has(d.id) && decisions.size) {
      for (const item of d.items) {
        const key = d.id + '/' + sourceIdentity(d, item);
        signatures.set(key, (signatures.get(key) ?? 0) + 1);
      }
    }
    for (const [index, item] of d.items.entries()) {
      // Extraction creates new row ids on every pass. A unique sequence survives reordering and quantity edits.
      const seq = norm(item.seq);
      const n = ordinals.get(seq) ?? 0;
      ordinals.set(seq, n + 1);
      const key = hash([d.id, d.page, seq, n]);
      const slot = oldKeys.get(key);
      const signature = signatures.size && d.id + '/' + sourceIdentity(d, item);
      const sameSource = signature && signatures.get(signature) === 1 && decisions.get(signature);
      const moved = slot?.decision && (liveIds.has(slot.rowId) || signatures.get(d.id + '/' + slot.decision.source) === 1);
      const old = oldIds.get(d.id + '/' + item.id) ||
        (sameSource && !liveIds.has(sameSource.rowId) ? sameSource : undefined) ||
        (moved ? undefined : slot);
      const update = choice?.key === key ? choice : undefined;
      if (!update && old && !dirty.has(d.id) && !rebuildParents?.has(d.id) && old.status !== 'cycle' && old.status !== 'stale' &&
          !(old.child && affected(old.child)) && !old.candidates.some(c => affected(c.id)) &&
          !changed.some(doc => candidate(d, item, doc))) {
        edges.push(old);
      } else {
        edges.push(match(d, index, key, docs, old, update));
      }
    }
  }
  if (choice && !edges.some(e => e.key === choice.key)) throw new ProjectError('该明细已变更，请刷新后再试。');
  const accepted = new Map<string, string[]>();
  const linked = edges.filter(e => e.child).sort((a,b) => Number(!!b.locked) - Number(!!a.locked));
  for (const edge of linked) {
    const child = edge.child!;
    if (reaches(accepted, child, edge.parent)) {
      edge.status = 'cycle';
      edge.reason = '此关联会产生循环引用，已阻止展开。';
      delete edge.child;
    } else {
      const list = accepted.get(edge.parent) ?? [];
      list.push(child);
      accepted.set(edge.parent, list);
    }
  }
  return edges;
}

import type { DwgDatabase, DwgInsertEntity, DwgLWPolylineEntity, DwgPolyline2dEntity } from '@mlightcad/libredwg-web';

type Point = { x: number; y: number };
const sizes: Record<string, number[]> = {
  A0: [1189, 841],
  A1: [841, 594],
  A2: [594, 420],
  A3: [420, 297],
  A4: [210, 297],
};

export interface SheetFrame {
  sheet: string;
  origin: Point;
  w: number;
  h: number;
}

export interface SheetChoice extends SheetFrame {
  key: string;
  number: string;
  name: string;
}

// 模型空间可能按不同比例绘制，按标准纸张面积比较，保留同规格的独立分区。
export function preferredSheets(sheets: SheetChoice[]) {
  const minimum = new Map<string, number>();
  const entries = sheets.map(sheet => {
    const number = sheet.number.trim().toUpperCase();
    const id = JSON.stringify([number, sheet.name.trim()]);
    const size = sizes[sheet.sheet];
    if (!number || !size) return { sheet };
    const area = size[0] * size[1];
    minimum.set(id, Math.min(minimum.get(id) ?? Infinity, area));
    return { sheet, id, area };
  });
  return entries.filter(e => !e.id || e.area === minimum.get(e.id)).map(e => e.sheet);
}

// Require both rectangles: an aspect ratio alone also matches arbitrary parts.
function borderFrames(polylines: Point[][]) {
  const frames: SheetFrame[] = [];
  const rectangles = polylines.flatMap((points) => {
    if (points.length === 5 && points[0].x === points[4].x && points[0].y === points[4].y)
      points = points.slice(0, 4);
    if (points.length !== 4) return [];
    const xs = new Set(points.map(p => p.x)), ys = new Set(points.map(p => p.y));
    if (xs.size !== 2 || ys.size !== 2 || new Set(points.map(p => p.x + ',' + p.y)).size !== 4) return [];
    const x = Math.min(...xs), y = Math.min(...ys);
    return [{ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }];
  });
  rectangles.sort((a, b) => b.w * b.h - a.w * a.h);
  const byX = [...rectangles].sort((a, b) => a.x - b.x);
  for (const outer of rectangles) {
    if (outer.w <= 0 || outer.h <= 0) continue;
    for (const [sheet, [width, height]] of Object.entries(sizes)) {
      const scale = outer.w / width;
      const margin = width > 420 ? 10 : 5;
      const near = (v: number, mm: number) => Math.abs(v / scale - mm) < 0.1;
      if (!near(outer.h, height)) continue;
      let lo = 0, hi = byX.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (byX[mid].x < outer.x + 24.9 * scale) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < byX.length && byX[i].x <= outer.x + 25.1 * scale; i++) {
        const r = byX[i];
        if (near(r.y - outer.y, margin)
          && near(outer.w - r.w, 25 + margin) && near(outer.h - r.h, 2 * margin)) {
          frames.push({ sheet, origin: { x: outer.x, y: outer.y }, w: outer.w, h: outer.h });
          break;
        }
      }
    }
  }
  return frames;
}

export function borderFrame(polylines: Point[][]) {
  return borderFrames(polylines)[0];
}

export function frameKey({ origin, w, h }: SheetFrame) {
  return [origin.x, origin.y, w, h].join(',');
}

export function drawingSheets(db: DwgDatabase): SheetFrame[] {
  // Keep the legacy main sheet first: largest named block, then exploded borders.
  const hidden = new Set(db.tables.LAYER.entries.filter(l => l.off || l.frozen).map(l => l.name));
  const model = db.tables.BLOCK_RECORD?.entries.find(b => b.name.toUpperCase() === '*MODEL_SPACE');
  const entities = model?.entities ?? db.entities;
  const sheets = entities.flatMap((e) => {
    if (e.type !== 'INSERT' || e.isVisible === false || hidden.has(e.layer)) return [];
    const i = e as DwgInsertEntity;
    const sheet = i.name.toUpperCase().match(/(?:^|[-_ ]|图框|图幅)(A[0-4])$/)?.[1];
    if (!sheet || i.rotation || i.xScale <= 0 || i.yScale <= 0) return [];
    const [w, h] = sizes[sheet];
    return [{ sheet, origin: i.insertionPoint, w: w * i.xScale, h: h * i.yScale }];
  });
  sheets.sort((a, b) => b.w * b.h - a.w * a.h);
  const borders = borderFrames(entities.flatMap(e => {
    if (e.isVisible === false || hidden.has(e.layer)) return [];
    if (e.type !== 'LWPOLYLINE' && e.type !== 'POLYLINE2D') return [];
    return [(e as DwgLWPolylineEntity | DwgPolyline2dEntity).vertices];
  }));
  const unique = new Map<string, SheetFrame>();
  for (const f of [...sheets, ...borders]) {
    if (![f.w, f.h, f.origin.x, f.origin.y].every(Number.isFinite)) continue;
    const key = [f.origin.x, f.origin.y, f.w, f.h].map(v => v.toFixed(4)).join(',');
    if (!unique.has(key)) unique.set(key, f);
  }
  return [...unique.values()];
}

export function drawingSheet(db: DwgDatabase) {
  return drawingSheets(db)[0];
}

// pdf-renderer 1.8.8 reserves 2% of the page on every edge even with
// marginMm=0. Fit the inner 96% so an identified sheet keeps its scale.
export function sheetPdfOptions(frame: NonNullable<ReturnType<typeof drawingSheet>>) {
  const { origin, w, h, sheet } = frame;
  const [widthMm, heightMm] = sizes[sheet];
  const dx = w * 0.02, dy = h * 0.02;
  return {
    paper: { widthMm, heightMm },
    fitBox: {
      min: { x: origin.x + dx, y: origin.y + dy },
      max: { x: origin.x + w - dx, y: origin.y + h - dy },
    },
  };
}

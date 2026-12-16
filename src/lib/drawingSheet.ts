import type { DwgDatabase, DwgInsertEntity, DwgLWPolylineEntity, DwgPolyline2dEntity } from '@mlightcad/libredwg-web';

type Point = { x: number; y: number };
const sizes: Record<string, number[]> = {
  A0: [1189, 841],
  A1: [841, 594],
  A2: [594, 420],
  A3: [420, 297],
  A4: [210, 297],
};

// An exploded sheet can have an open outer polyline and an inset border.
// Require both rectangles: the aspect ratio alone also matches arbitrary parts.
export function borderFrame(polylines: Point[][]) {
  const rectangles = polylines.flatMap((points) => {
    if (points.length !== 4) return [];
    const xs = new Set(points.map(p => p.x)), ys = new Set(points.map(p => p.y));
    if (xs.size !== 2 || ys.size !== 2 || new Set(points.map(p => p.x + ',' + p.y)).size !== 4) return [];
    const x = Math.min(...xs), y = Math.min(...ys);
    return [{ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }];
  });
  rectangles.sort((a, b) => b.w * b.h - a.w * a.h);
  for (const outer of rectangles.slice(0, 16)) {
    for (const [sheet, [width, height]] of Object.entries(sizes)) {
      const scale = outer.w / width;
      const margin = width > 420 ? 10 : 5;
      const near = (v: number, mm: number) => Math.abs(v / scale - mm) < 0.1;
      if (!near(outer.h, height)) continue;
      if (rectangles.some(r => near(r.x - outer.x, 25) && near(r.y - outer.y, margin)
        && near(outer.w - r.w, 25 + margin) && near(outer.h - r.h, 2 * margin))) {
        return { sheet, origin: { x: outer.x, y: outer.y }, w: outer.w, h: outer.h };
      }
    }
  }
}

export function drawingSheet(db: DwgDatabase) {
  // Model space may contain construction geometry or several sheets. Prefer the largest sheet.
  const hidden = new Set(db.tables.LAYER.entries.filter(l => l.off || l.frozen).map(l => l.name));
  const sheets = db.entities.flatMap((e) => {
    if (e.type !== 'INSERT' || e.isVisible === false || hidden.has(e.layer)) return [];
    const i = e as DwgInsertEntity;
    const sheet = i.name.toUpperCase().match(/(?:^|[-_ ])(A[0-4])$/)?.[1];
    if (!sheet || i.rotation || i.xScale <= 0 || i.yScale <= 0) return [];
    const [w, h] = sizes[sheet];
    return [{ sheet, origin: i.insertionPoint, w: w * i.xScale, h: h * i.yScale }];
  });
  const best = sheets.sort((a, b) => b.w * b.h - a.w * a.h)[0];
  if (best) return best;
  return borderFrame(db.entities.flatMap(e => {
    if (e.isVisible === false || hidden.has(e.layer)) return [];
    if (e.type !== 'LWPOLYLINE' && e.type !== 'POLYLINE2D') return [];
    return [(e as DwgLWPolylineEntity | DwgPolyline2dEntity).vertices];
  }));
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

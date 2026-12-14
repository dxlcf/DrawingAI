import { jsPDF } from 'jspdf';

interface DxfPoint {
  x: number;
  y: number;
}

type DxfEntity =
  | { type: 'LINE'; x1: number; y1: number; x2: number; y2: number; layer: string }
  | { type: 'LWPOLYLINE'; points: DxfPoint[]; closed: boolean; layer: string }
  | { type: 'CIRCLE'; cx: number; cy: number; r: number; layer: string }
  | { type: 'ARC'; cx: number; cy: number; r: number; startAngle: number; endAngle: number; layer: string }
  | { type: 'ELLIPSE'; cx: number; cy: number; mx: number; my: number; ratio: number; startParam: number; endParam: number; layer: string }
  | { type: 'TEXT'; x: number; y: number; text: string; height: number; rotation: number; layer: string }
  | { type: 'MTEXT'; x: number; y: number; text: string; height: number; layer: string }
  | { type: 'DIMENSION'; x: number; y: number; x1?: number; y1?: number; x2?: number; y2?: number; text: string; layer: string }
  | { type: 'INSERT'; blockName: string; x: number; y: number; sx: number; sy: number; rotation: number; layer: string };

export interface DxfConversionResult {
  pdfBlob: Blob;
  dxfTextContext: string;
  entityCount: number;
  textEntityCount: number;
}

/** Decode DXF unicode escapes like \U+6807 and strip MTEXT control codes */
function cleanDxfText(raw: string): string {
  if (!raw) return '';
  let text = raw
    // Unicode escapes \U+XXXX
    .replace(/\\U\+([0-9A-Fa-f]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    // Special AutoCAD symbols
    .replace(/%%[cC]/g, 'Φ')
    .replace(/%%[pP]/g, '±')
    .replace(/%%[dD]/g, '°')
    // MTEXT paragraph breaks
    .replace(/\\P/g, ' ')
    // MTEXT formatting sequences like \fSimSun|b0|i0; \H2.5; \C1; \W0.8; \A1; \Q15; \L \O
    .replace(/\\[fFHWCQATp][^;]*;/g, '')
    .replace(/\\[LOlo~]/g, '')
    .replace(/[{}]/g, '');

  return text.replace(/\s+/g, ' ').trim();
}

function decodeDxfBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  // If UTF-8 produced replacement chars, fall back to GB18030 (very common for Chinese AutoCAD DXF files)
  if (utf8.includes('\uFFFD')) {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

interface Pair {
  code: number;
  value: string;
}

function tokenizeDxf(content: string): Pair[] {
  const lines = content.split(/\r?\n/);
  const pairs: Pair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i].trim(), 10);
    if (Number.isNaN(code)) continue;
    pairs.push({ code, value: lines[i + 1].trim() });
  }
  return pairs;
}

function parseEntitiesSlice(pairs: Pair[], startIdx: number, endIdx: number): DxfEntity[] {
  const entities: DxfEntity[] = [];
  let i = startIdx;

  while (i < endIdx) {
    if (pairs[i].code !== 0) {
      i++;
      continue;
    }
    const entityType = pairs[i].value.toUpperCase();
    i++;

    // Collect group codes until next code === 0
    const groupStart = i;
    while (i < endIdx && pairs[i].code !== 0) {
      i++;
    }
    const props = pairs.slice(groupStart, i);

    const getNum = (code: number, fallback = 0): number => {
      const found = props.find((p) => p.code === code);
      if (!found) return fallback;
      const n = parseFloat(found.value);
      return Number.isFinite(n) ? n : fallback;
    };

    const getStr = (code: number, fallback = ''): string => {
      const found = props.find((p) => p.code === code);
      return found ? found.value : fallback;
    };

    const layer = getStr(8, '0');

    if (entityType === 'LINE') {
      entities.push({
        type: 'LINE',
        x1: getNum(10),
        y1: getNum(20),
        x2: getNum(11),
        y2: getNum(21),
        layer,
      });
    } else if (entityType === 'LWPOLYLINE') {
      const points: DxfPoint[] = [];
      let curX: number | null = null;
      let flags = 0;
      for (const p of props) {
        if (p.code === 70) flags = parseInt(p.value, 10) || 0;
        if (p.code === 10) curX = parseFloat(p.value);
        if (p.code === 20 && curX !== null) {
          const y = parseFloat(p.value);
          if (Number.isFinite(curX) && Number.isFinite(y)) {
            points.push({ x: curX, y });
          }
          curX = null;
        }
      }
      if (points.length >= 2) {
        entities.push({
          type: 'LWPOLYLINE',
          points,
          closed: (flags & 1) === 1,
          layer,
        });
      }
    } else if (entityType === 'POLYLINE') {
      const flags = Math.round(getNum(70, 0));
      const points: DxfPoint[] = [];
      // Consume subsequent VERTEX entities until SEQEND
      while (i < endIdx && pairs[i].code === 0) {
        const subType = pairs[i].value.toUpperCase();
        if (subType === 'SEQEND') {
          i++;
          while (i < endIdx && pairs[i].code !== 0) i++;
          break;
        }
        if (subType !== 'VERTEX') break;
        i++;
        let vx = 0;
        let vy = 0;
        while (i < endIdx && pairs[i].code !== 0) {
          if (pairs[i].code === 10) vx = parseFloat(pairs[i].value) || 0;
          if (pairs[i].code === 20) vy = parseFloat(pairs[i].value) || 0;
          i++;
        }
        points.push({ x: vx, y: vy });
      }
      if (points.length >= 2) {
        entities.push({
          type: 'LWPOLYLINE',
          points,
          closed: (flags & 1) === 1,
          layer,
        });
      }
    } else if (entityType === 'CIRCLE') {
      const r = getNum(40);
      if (r > 0) {
        entities.push({
          type: 'CIRCLE',
          cx: getNum(10),
          cy: getNum(20),
          r,
          layer,
        });
      }
    } else if (entityType === 'ARC') {
      const r = getNum(40);
      if (r > 0) {
        entities.push({
          type: 'ARC',
          cx: getNum(10),
          cy: getNum(20),
          r,
          startAngle: getNum(50, 0),
          endAngle: getNum(51, 360),
          layer,
        });
      }
    } else if (entityType === 'ELLIPSE') {
      entities.push({
        type: 'ELLIPSE',
        cx: getNum(10),
        cy: getNum(20),
        mx: getNum(11, 1),
        my: getNum(21, 0),
        ratio: getNum(40, 1),
        startParam: getNum(41, 0),
        endParam: getNum(42, Math.PI * 2),
        layer,
      });
    } else if (entityType === 'SPLINE') {
      const points: DxfPoint[] = [];
      let curX: number | null = null;
      for (const p of props) {
        if (p.code === 10) curX = parseFloat(p.value);
        if (p.code === 20 && curX !== null) {
          const y = parseFloat(p.value);
          if (Number.isFinite(curX) && Number.isFinite(y)) {
            points.push({ x: curX, y });
          }
          curX = null;
        }
      }
      if (points.length >= 2) {
        entities.push({ type: 'LWPOLYLINE', points, closed: false, layer });
      }
    } else if (entityType === 'SOLID' || entityType === '3DFACE') {
      const pts: DxfPoint[] = [
        { x: getNum(10), y: getNum(20) },
        { x: getNum(11), y: getNum(21) },
        { x: getNum(12), y: getNum(22) },
        { x: getNum(13, getNum(12)), y: getNum(23, getNum(22)) },
      ];
      entities.push({ type: 'LWPOLYLINE', points: pts, closed: true, layer });
    } else if (entityType === 'TEXT' || entityType === 'ATTRIB' || entityType === 'ATTDEF') {
      const text = cleanDxfText(getStr(1));
      if (text) {
        entities.push({
          type: 'TEXT',
          x: getNum(10),
          y: getNum(20),
          text,
          height: getNum(40, 3.5),
          rotation: getNum(50, 0),
          layer,
        });
      }
    } else if (entityType === 'MTEXT') {
      // Combine code 3 chunks + code 1 chunk
      const chunks = props.filter((p) => p.code === 3 || p.code === 1).map((p) => p.value);
      const text = cleanDxfText(chunks.join(''));
      if (text) {
        entities.push({
          type: 'MTEXT',
          x: getNum(10),
          y: getNum(20),
          text,
          height: getNum(40, 3.5),
          layer,
        });
      }
    } else if (entityType === 'DIMENSION') {
      const overrideText = cleanDxfText(getStr(1));
      const measured = getNum(42, NaN);
      const text =
        overrideText && overrideText !== '<>'
          ? overrideText.replace('<>', Number.isFinite(measured) ? measured.toFixed(2).replace(/\.00$/, '') : '')
          : Number.isFinite(measured)
          ? measured.toFixed(2).replace(/\.00$/, '')
          : '';
      entities.push({
        type: 'DIMENSION',
        x: getNum(11, getNum(10)),
        y: getNum(21, getNum(20)),
        x1: props.some((p) => p.code === 13) ? getNum(13) : undefined,
        y1: props.some((p) => p.code === 23) ? getNum(23) : undefined,
        x2: props.some((p) => p.code === 14) ? getNum(14) : undefined,
        y2: props.some((p) => p.code === 24) ? getNum(24) : undefined,
        text,
        layer,
      });
    } else if (entityType === 'INSERT') {
      const blockName = getStr(2);
      if (blockName) {
        entities.push({
          type: 'INSERT',
          blockName,
          x: getNum(10),
          y: getNum(20),
          sx: getNum(41, 1),
          sy: getNum(42, 1),
          rotation: getNum(50, 0),
          layer,
        });
      }
    }
  }

  return entities;
}

function parseDxf(content: string): {
  entities: DxfEntity[];
  blocks: Map<string, DxfEntity[]>;
} {
  const pairs = tokenizeDxf(content);
  const blocks = new Map<string, DxfEntity[]>();
  let entities: DxfEntity[] = [];

  let i = 0;
  while (i < pairs.length) {
    if (pairs[i].code === 0 && pairs[i].value.toUpperCase() === 'SECTION') {
      const namePair = pairs[i + 1];
      const secName = namePair && namePair.code === 2 ? namePair.value.toUpperCase() : '';
      let endIdx = i + 2;
      while (endIdx < pairs.length && !(pairs[endIdx].code === 0 && pairs[endIdx].value.toUpperCase() === 'ENDSEC')) {
        endIdx++;
      }

      if (secName === 'ENTITIES') {
        entities = parseEntitiesSlice(pairs, i + 2, endIdx);
      } else if (secName === 'BLOCKS') {
        let b = i + 2;
        while (b < endIdx) {
          if (pairs[b].code === 0 && pairs[b].value.toUpperCase() === 'BLOCK') {
            b++;
            let blockName = '';
            while (b < endIdx && pairs[b].code !== 0) {
              if (pairs[b].code === 2) blockName = pairs[b].value;
              b++;
            }
            const bStart = b;
            while (b < endIdx && !(pairs[b].code === 0 && pairs[b].value.toUpperCase() === 'ENDBLK')) {
              b++;
            }
            if (blockName && !blockName.startsWith('*Paper_Space')) {
              blocks.set(blockName, parseEntitiesSlice(pairs, bStart, b));
            }
          }
          b++;
        }
      }

      i = endIdx + 1;
    } else {
      i++;
    }
  }

  return { entities, blocks };
}

function transformPoint(pt: DxfPoint, ox: number, oy: number, sx: number, sy: number, rotDeg: number): DxfPoint {
  const rad = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const x = pt.x * sx;
  const y = pt.y * sy;
  return {
    x: ox + x * cos - y * sin,
    y: oy + x * sin + y * cos,
  };
}

function flattenEntities(
  entities: DxfEntity[],
  blocks: Map<string, DxfEntity[]>,
  depth = 0
): DxfEntity[] {
  if (depth > 4) return [];
  const result: DxfEntity[] = [];

  for (const e of entities) {
    if (e.type !== 'INSERT') {
      result.push(e);
      continue;
    }
    const blockEnts = blocks.get(e.blockName);
    if (!blockEnts) continue;
    const expanded = flattenEntities(blockEnts, blocks, depth + 1);
    for (const sub of expanded) {
      if (sub.type === 'LINE') {
        const p1 = transformPoint({ x: sub.x1, y: sub.y1 }, e.x, e.y, e.sx, e.sy, e.rotation);
        const p2 = transformPoint({ x: sub.x2, y: sub.y2 }, e.x, e.y, e.sx, e.sy, e.rotation);
        result.push({ ...sub, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
      } else if (sub.type === 'LWPOLYLINE') {
        result.push({
          ...sub,
          points: sub.points.map((pt) => transformPoint(pt, e.x, e.y, e.sx, e.sy, e.rotation)),
        });
      } else if (sub.type === 'CIRCLE') {
        const c = transformPoint({ x: sub.cx, y: sub.cy }, e.x, e.y, e.sx, e.sy, e.rotation);
        result.push({ ...sub, cx: c.x, cy: c.y, r: sub.r * Math.max(Math.abs(e.sx), Math.abs(e.sy)) });
      } else if (sub.type === 'ARC') {
        const c = transformPoint({ x: sub.cx, y: sub.cy }, e.x, e.y, e.sx, e.sy, e.rotation);
        result.push({
          ...sub,
          cx: c.x,
          cy: c.y,
          r: sub.r * Math.max(Math.abs(e.sx), Math.abs(e.sy)),
          startAngle: sub.startAngle + e.rotation,
          endAngle: sub.endAngle + e.rotation,
        });
      } else if (sub.type === 'TEXT' || sub.type === 'MTEXT' || sub.type === 'DIMENSION') {
        const p = transformPoint({ x: sub.x, y: sub.y }, e.x, e.y, e.sx, e.sy, e.rotation);
        result.push({ ...sub, x: p.x, y: p.y });
      }
    }
  }

  return result;
}

/**
 * Parses a DXF file, extracts TEXT/MTEXT/DIMENSION entities as AI context,
 * renders vector CAD geometry + crisp text into a standardized PDF Blob via jsPDF.
 */
export async function convertDxfToPdf(
  file: File,
  makeCanvas = () => document.createElement('canvas')
): Promise<DxfConversionResult> {
  const buffer = await file.arrayBuffer();
  const content = decodeDxfBuffer(buffer);
  const { entities: rawEntities, blocks } = parseDxf(content);
  const entities = flattenEntities(rawEntities, blocks);

  // Extract TEXT / MTEXT / DIMENSION entities for model context
  const textLines: string[] = [];
  for (const e of entities) {
    if (e.type === 'TEXT' && e.text) {
      textLines.push(`[TEXT][图层:${e.layer}] ${e.text}`);
    } else if (e.type === 'MTEXT' && e.text) {
      textLines.push(`[MTEXT][图层:${e.layer}] ${e.text}`);
    } else if (e.type === 'DIMENSION' && e.text) {
      textLines.push(`[DIMENSION][图层:${e.layer}] ${e.text}`);
    }
  }
  const dxfTextContext = textLines.join('\n');

  // Compute bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includePt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const e of entities) {
    if (e.type === 'LINE') {
      includePt(e.x1, e.y1);
      includePt(e.x2, e.y2);
    } else if (e.type === 'LWPOLYLINE') {
      for (const pt of e.points) includePt(pt.x, pt.y);
    } else if (e.type === 'CIRCLE' || e.type === 'ARC') {
      includePt(e.cx - e.r, e.cy - e.r);
      includePt(e.cx + e.r, e.cy + e.r);
    } else if (e.type === 'ELLIPSE') {
      const rx = Math.hypot(e.mx, e.my);
      includePt(e.cx - rx, e.cy - rx);
      includePt(e.cx + rx, e.cy + rx);
    } else if (e.type === 'TEXT' || e.type === 'MTEXT' || e.type === 'DIMENSION') {
      includePt(e.x, e.y);
      if (e.type === 'DIMENSION' && e.x1 !== undefined && e.y1 !== undefined && e.x2 !== undefined && e.y2 !== undefined) {
        includePt(e.x1, e.y1);
        includePt(e.x2, e.y2);
      }
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX - minX < 1e-6) {
    minX = 0;
    minY = 0;
    maxX = 420;
    maxY = 297;
  }

  // Render crisp vector + full Chinese text using high-res offscreen canvas + jsPDF vector lines
  // Why combine? jsPDF's built-in Helvetica cannot render CJK glyphs without embedding a 15MB CJK font,
  // whereas drawing vector geometry with jsPDF + rasterizing CJK text overlay OR rendering clean 2400px canvas
  // ensures Chinese engineering labels (标题栏/技术要求/Φ/±) are 100% legible in the generated PDF!
  const pageW = 420; // A3 landscape mm
  const pageH = 297;
  const margin = 14;
  const drawW = pageW - margin * 2;
  const drawH = pageH - margin * 2;

  const spanX = Math.max(maxX - minX, 1);
  const spanY = Math.max(maxY - minY, 1);
  const scale = Math.min(drawW / spanX, drawH / spanY) * 0.94;
  const offsetX = margin + (drawW - spanX * scale) / 2;
  const offsetY = margin + (drawH - spanY * scale) / 2;

  const mapX = (x: number) => offsetX + (x - minX) * scale;
  const mapY = (y: number) => pageH - (offsetY + (y - minY) * scale);

  // Check if any CJK/non-ASCII text exists
  const hasNonAsciiText = textLines.some((t) => /[^\x20-\x7E]/.test(t));

  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a3',
    compress: true,
  });

  if (hasNonAsciiText) {
    // High-resolution crisp rendering (2520 x 1782 px) for full CJK & engineering symbol fidelity inside PDF
    const canvas = makeCanvas();
    const pxPerMm = 6;
    canvas.width = pageW * pxPerMm;
    canvas.height = pageH * pxPerMm;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Outer engineering sheet frame
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2.4;
    ctx.strokeRect(10 * pxPerMm, 10 * pxPerMm, (pageW - 20) * pxPerMm, (pageH - 20) * pxPerMm);

    const cx = (x: number) => mapX(x) * pxPerMm;
    const cy = (y: number) => mapY(y) * pxPerMm;

    for (const e of entities) {
      const layerLower = e.layer.toLowerCase();
      if (layerLower.includes('dim') || layerLower.includes('标注')) {
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 1.1;
      } else if (layerLower.includes('center') || layerLower.includes('中心')) {
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 1.0;
        ctx.setLineDash([14, 5, 3, 5]);
      } else if (layerLower.includes('hidden') || layerLower.includes('虚线')) {
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 1.1;
        ctx.setLineDash([8, 6]);
      } else {
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([]);
      }

      if (e.type === 'LINE') {
        ctx.beginPath();
        ctx.moveTo(cx(e.x1), cy(e.y1));
        ctx.lineTo(cx(e.x2), cy(e.y2));
        ctx.stroke();
      } else if (e.type === 'LWPOLYLINE' && e.points.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(cx(e.points[0].x), cy(e.points[0].y));
        for (let k = 1; k < e.points.length; k++) {
          ctx.lineTo(cx(e.points[k].x), cy(e.points[k].y));
        }
        if (e.closed) ctx.closePath();
        ctx.stroke();
      } else if (e.type === 'CIRCLE') {
        ctx.beginPath();
        ctx.arc(cx(e.cx), cy(e.cy), e.r * scale * pxPerMm, 0, Math.PI * 2);
        ctx.stroke();
      } else if (e.type === 'ARC') {
        const sRad = (-e.startAngle * Math.PI) / 180;
        const eRad = (-e.endAngle * Math.PI) / 180;
        ctx.beginPath();
        ctx.arc(cx(e.cx), cy(e.cy), e.r * scale * pxPerMm, sRad, eRad, true);
        ctx.stroke();
      } else if (e.type === 'ELLIPSE') {
        const major = Math.hypot(e.mx, e.my) * scale * pxPerMm;
        const minor = major * e.ratio;
        const rot = -Math.atan2(e.my, e.mx);
        ctx.beginPath();
        ctx.ellipse(cx(e.cx), cy(e.cy), Math.max(major, 0.5), Math.max(minor, 0.5), rot, 0, Math.PI * 2);
        ctx.stroke();
      } else if (e.type === 'DIMENSION') {
        ctx.setLineDash([]);
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 1.1;
        if (e.x1 !== undefined && e.y1 !== undefined && e.x2 !== undefined && e.y2 !== undefined) {
          ctx.beginPath();
          ctx.moveTo(cx(e.x1), cy(e.y1));
          ctx.lineTo(cx(e.x2), cy(e.y2));
          ctx.stroke();
        }
        if (e.text) {
          ctx.fillStyle = '#1d4ed8';
          ctx.font = '600 18px "Noto Sans SC", "IBM Plex Mono", sans-serif';
          ctx.fillText(e.text, cx(e.x), cy(e.y));
        }
      } else if (e.type === 'TEXT' || e.type === 'MTEXT') {
        ctx.setLineDash([]);
        ctx.fillStyle = '#0f172a';
        const fontPx = Math.max(13, Math.min(34, e.height * scale * pxPerMm * 1.15));
        ctx.font = `500 ${fontPx}px "Noto Sans SC", "IBM Plex Mono", sans-serif`;
        ctx.fillText(e.text, cx(e.x), cy(e.y));
      }
      ctx.setLineDash([]);
    }

    const imgData = canvas.toDataURL('image/png');
    doc.addImage(imgData, 'PNG', 0, 0, pageW, pageH);
  } else {
    // Pure vector jsPDF path drawing for ASCII CAD drawings
    doc.setDrawColor(15, 23, 42);
    doc.setLineWidth(0.45);
    doc.rect(10, 10, pageW - 20, pageH - 20);

    for (const e of entities) {
      const layerLower = e.layer.toLowerCase();
      if (layerLower.includes('dim')) {
        doc.setDrawColor(37, 99, 235);
        doc.setLineWidth(0.22);
      } else if (layerLower.includes('center')) {
        doc.setDrawColor(220, 38, 38);
        doc.setLineWidth(0.2);
      } else {
        doc.setDrawColor(15, 23, 42);
        doc.setLineWidth(0.32);
      }

      if (e.type === 'LINE') {
        doc.line(mapX(e.x1), mapY(e.y1), mapX(e.x2), mapY(e.y2));
      } else if (e.type === 'LWPOLYLINE' && e.points.length >= 2) {
        for (let k = 0; k < e.points.length - 1; k++) {
          doc.line(
            mapX(e.points[k].x),
            mapY(e.points[k].y),
            mapX(e.points[k + 1].x),
            mapY(e.points[k + 1].y)
          );
        }
        if (e.closed && e.points.length > 2) {
          const last = e.points[e.points.length - 1];
          doc.line(mapX(last.x), mapY(last.y), mapX(e.points[0].x), mapY(e.points[0].y));
        }
      } else if (e.type === 'CIRCLE') {
        doc.circle(mapX(e.cx), mapY(e.cy), e.r * scale, 'S');
      } else if (e.type === 'ARC') {
        let start = e.startAngle;
        let end = e.endAngle;
        if (end <= start) end += 360;
        const steps = Math.max(12, Math.round((end - start) / 8));
        let prevX = e.cx + e.r * Math.cos((start * Math.PI) / 180);
        let prevY = e.cy + e.r * Math.sin((start * Math.PI) / 180);
        for (let s = 1; s <= steps; s++) {
          const deg = start + ((end - start) * s) / steps;
          const nx = e.cx + e.r * Math.cos((deg * Math.PI) / 180);
          const ny = e.cy + e.r * Math.sin((deg * Math.PI) / 180);
          doc.line(mapX(prevX), mapY(prevY), mapX(nx), mapY(ny));
          prevX = nx;
          prevY = ny;
        }
      } else if (e.type === 'TEXT' || e.type === 'MTEXT') {
        doc.setTextColor(15, 23, 42);
        doc.setFontSize(Math.max(6, Math.min(16, e.height * scale * 2.6)));
        doc.text(e.text, mapX(e.x), mapY(e.y));
      } else if (e.type === 'DIMENSION') {
        if (e.x1 !== undefined && e.y1 !== undefined && e.x2 !== undefined && e.y2 !== undefined) {
          doc.setDrawColor(37, 99, 235);
          doc.line(mapX(e.x1), mapY(e.y1), mapX(e.x2), mapY(e.y2));
        }
        if (e.text) {
          doc.setTextColor(29, 78, 216);
          doc.setFontSize(8);
          doc.text(e.text, mapX(e.x), mapY(e.y));
        }
      }
    }
  }

  const pdfBlob = doc.output('blob');
  return {
    pdfBlob,
    dxfTextContext,
    entityCount: entities.length,
    textEntityCount: textLines.length,
  };
}

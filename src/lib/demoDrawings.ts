import { jsPDF } from 'jspdf';
import type { DrawingExtractionResult, DrawingRecord } from '../types/drawing';
import { createThumbnailFromDataUrl, uint8ArrayToBase64 } from './pdfPipeline';

// Canvas size: 1800 x 1260 (A3 landscape proportions)
const W = 1800;
const H = 1260;

function drawSheetFrame(
  ctx: CanvasRenderingContext2D,
  tb: DrawingExtractionResult['title_block']
) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = '#94a3b8';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(18, 18, W - 36, H - 36);

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 3;
  ctx.strokeRect(36, 32, W - 64, H - 64);

  ctx.fillStyle = '#64748b';
  ctx.font = '500 13px "IBM Plex Mono", monospace';
  ctx.textAlign = 'center';
  for (let i = 1; i <= 6; i++) {
    const gx = 36 + ((W - 64) * (i - 0.5)) / 6;
    ctx.fillText(String(i), gx, 27);
    ctx.fillText(String(i), gx, H - 18);
  }
  const rows = ['A', 'B', 'C', 'D'];
  for (let r = 0; r < 4; r++) {
    const gy = 32 + ((H - 64) * (r + 0.5)) / 4;
    ctx.fillText(rows[r], 26, gy + 4);
    ctx.fillText(rows[r], W - 18, gy + 4);
  }

  // GB/T Standard Title Block at bottom right (x: 1180..1772, y: 1030..1228)
  const tx = 1180;
  const ty = 1030;
  const tw = 592;
  const th = 198;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(tx, ty, tw, th);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.6;
  ctx.strokeRect(tx, ty, tw, th);

  ctx.lineWidth = 1.4;
  for (const dy of [48, 98, 148]) {
    ctx.beginPath();
    ctx.moveTo(tx, ty + dy);
    ctx.lineTo(tx + tw, ty + dy);
    ctx.stroke();
  }
  for (const dx of [100, 220, 320, 445]) {
    ctx.beginPath();
    ctx.moveTo(tx + dx, ty);
    ctx.lineTo(tx + dx, ty + th);
    ctx.stroke();
  }

  ctx.textAlign = 'left';
  const cell = (x: number, y: number, label: string, val: string, bold = false) => {
    ctx.fillStyle = '#64748b';
    ctx.font = '500 12px "Noto Sans SC", sans-serif';
    ctx.fillText(label, tx + x + 8, ty + y + 17);
    ctx.fillStyle = '#0f172a';
    ctx.font = bold
      ? '700 17px "IBM Plex Mono", "Noto Sans SC", sans-serif'
      : '600 15px "Noto Sans SC", "IBM Plex Mono", sans-serif';
    ctx.fillText(val, tx + x + 8, ty + y + 38);
  };

  cell(0, 0, '设计', tb.designer);
  cell(100, 0, '审核', '王建国');
  cell(220, 0, '比例', tb.scale);
  cell(320, 0, '图幅', tb.sheet_size);
  cell(445, 0, '版本', tb.version);

  cell(0, 48, '材料', tb.material, true);
  cell(220, 48, '图号', tb.part_number, true);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(tx + 2, ty + 100, tw - 4, 96);
  ctx.strokeStyle = '#0f172a';
  ctx.beginPath();
  ctx.moveTo(tx, ty + 148);
  ctx.lineTo(tx + tw, ty + 148);
  ctx.stroke();

  ctx.fillStyle = '#64748b';
  ctx.font = '500 13px "Noto Sans SC", sans-serif';
  ctx.fillText('图纸 / 对象名称', tx + 10, ty + 118);
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 22px "Noto Sans SC", sans-serif';
  ctx.fillText(tb.part_name, tx + 10, ty + 142);

  ctx.fillStyle = '#475569';
  ctx.font = '500 14px "Noto Sans SC", sans-serif';
  ctx.fillText('工业装备设计研究院  ·  第一角画法 (GB/T 14692)', tx + 10, ty + 180);
}

function drawCenterLine(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number) {
  ctx.save();
  ctx.strokeStyle = '#dc2626';
  ctx.lineWidth = 1.4;
  ctx.setLineDash([22, 6, 4, 6]);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.restore();
}

function drawDimH(
  ctx: CanvasRenderingContext2D,
  x1: number,
  x2: number,
  yObj: number,
  yLine: number,
  text: string
) {
  ctx.save();
  ctx.strokeStyle = '#1d4ed8';
  ctx.fillStyle = '#1d4ed8';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(x1, yObj);
  ctx.lineTo(x1, yLine + (yLine > yObj ? 8 : -8));
  ctx.moveTo(x2, yObj);
  ctx.lineTo(x2, yLine + (yLine > yObj ? 8 : -8));
  ctx.moveTo(x1, yLine);
  ctx.lineTo(x2, yLine);
  ctx.stroke();
  const arrow = (x: number, dir: number) => {
    ctx.beginPath();
    ctx.moveTo(x, yLine);
    ctx.lineTo(x + dir * 10, yLine - 3.5);
    ctx.lineTo(x + dir * 10, yLine + 3.5);
    ctx.closePath();
    ctx.fill();
  };
  arrow(x1, 1);
  arrow(x2, -1);
  ctx.font = '600 18px "IBM Plex Mono", "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(text, (x1 + x2) / 2, yLine - 7);
  ctx.restore();
}

function drawDimV(
  ctx: CanvasRenderingContext2D,
  y1: number,
  y2: number,
  xObj: number,
  xLine: number,
  text: string
) {
  ctx.save();
  ctx.strokeStyle = '#1d4ed8';
  ctx.fillStyle = '#1d4ed8';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(xObj, y1);
  ctx.lineTo(xLine + (xLine > xObj ? 8 : -8), y1);
  ctx.moveTo(xObj, y2);
  ctx.lineTo(xLine + (xLine > xObj ? 8 : -8), y2);
  ctx.moveTo(xLine, y1);
  ctx.lineTo(xLine, y2);
  ctx.stroke();
  const arrow = (y: number, dir: number) => {
    ctx.beginPath();
    ctx.moveTo(xLine, y);
    ctx.lineTo(xLine - 3.5, y + dir * 10);
    ctx.lineTo(xLine + 3.5, y + dir * 10);
    ctx.closePath();
    ctx.fill();
  };
  arrow(y1, 1);
  arrow(y2, -1);
  ctx.font = '600 18px "IBM Plex Mono", "Noto Sans SC", sans-serif';
  ctx.textAlign = xLine < xObj ? 'right' : 'left';
  ctx.fillText(text, xLine + (xLine < xObj ? -8 : 8), (y1 + y2) / 2 + 6);
  ctx.restore();
}

function drawGdtBox(ctx: CanvasRenderingContext2D, x: number, y: number, cells: string[]) {
  ctx.save();
  ctx.strokeStyle = '#0f172a';
  ctx.fillStyle = '#ffffff';
  ctx.lineWidth = 1.6;
  const h = 30;
  const widths = cells.map((c, idx) => (idx === 0 ? 34 : Math.max(36, c.length * 13 + 16)));
  const totalW = widths.reduce((a, b) => a + b, 0);
  ctx.fillRect(x, y, totalW, h);
  ctx.strokeRect(x, y, totalW, h);
  let cur = x;
  ctx.fillStyle = '#0f172a';
  ctx.font = '600 16px "IBM Plex Mono", sans-serif';
  ctx.textAlign = 'center';
  cells.forEach((c, idx) => {
    if (idx > 0) {
      ctx.beginPath();
      ctx.moveTo(cur, y);
      ctx.lineTo(cur, y + h);
      ctx.stroke();
    }
    ctx.fillText(c, cur + widths[idx] / 2, y + 21);
    cur += widths[idx];
  });
  ctx.restore();
}

function drawRoughness(ctx: CanvasRenderingContext2D, x: number, y: number, label: string) {
  ctx.save();
  ctx.strokeStyle = '#0f172a';
  ctx.fillStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(x - 10, y - 14);
  ctx.lineTo(x, y);
  ctx.lineTo(x + 14, y - 28);
  ctx.lineTo(x + 56, y - 28);
  ctx.stroke();
  ctx.font = '600 15px "IBM Plex Mono", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(label, x + 15, y - 33);
  ctx.restore();
}

function drawHatchRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, step = 12) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.strokeStyle = '#64748b';
  ctx.lineWidth = 1;
  for (let d = -h; d < w + h; d += step) {
    ctx.beginPath();
    ctx.moveTo(x + d, y + h);
    ctx.lineTo(x + d + h, y);
    ctx.stroke();
  }
  ctx.restore();
}

function drawTechReqs(ctx: CanvasRenderingContext2D, x: number, y: number, reqs: string[]) {
  ctx.save();
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 18px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('技术要求：', x, y);
  ctx.font = '500 15px "Noto Sans SC", "IBM Plex Mono", sans-serif';
  ctx.fillStyle = '#1e293b';
  reqs.forEach((line, i) => {
    ctx.fillText(line, x, y + 28 + i * 25);
  });
  ctx.restore();
}

function drawEngineeringTable(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  colWidths: number[],
  title: string,
  headers: string[],
  rows: string[][],
  rowH = 30
) {
  const totalW = colWidths.reduce((a, b) => a + b, 0);
  const totalH = (rows.length + 2) * rowH;

  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x, y, totalW, totalH);

  // Title header row
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(x, y, totalW, rowH);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, totalW, totalH);

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 15px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(title, x + totalW / 2, y + 21);

  // Column headers
  const hy = y + rowH;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(x, hy, totalW, rowH);
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(x, hy);
  ctx.lineTo(x + totalW, hy);
  ctx.moveTo(x, hy + rowH);
  ctx.lineTo(x + totalW, hy + rowH);
  ctx.stroke();

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 13px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'left';
  let cx = x;
  headers.forEach((h, i) => {
    ctx.fillText(h, cx + 6, hy + 20);
    if (i > 0) {
      ctx.beginPath();
      ctx.moveTo(cx, hy);
      ctx.lineTo(cx, y + totalH);
      ctx.stroke();
    }
    cx += colWidths[i];
  });

  // Rows
  ctx.font = '500 12.5px "IBM Plex Mono", "Noto Sans SC", sans-serif';
  rows.forEach((row, rIdx) => {
    const ry = hy + (rIdx + 1) * rowH;
    ctx.beginPath();
    ctx.moveTo(x, ry);
    ctx.lineTo(x + totalW, ry);
    ctx.stroke();
    let rx = x;
    row.forEach((val, cIdx) => {
      ctx.fillStyle = '#1e293b';
      ctx.fillText(String(val ?? '').slice(0, 22), rx + 6, ry + 20);
      rx += colWidths[cIdx] || 80;
    });
  });

  ctx.restore();
}

function canvasToPdfBase64(canvas: HTMLCanvasElement): string {
  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a3',
    compress: true,
  });
  const dataUrl = canvas.toDataURL('image/png');
  doc.addImage(dataUrl, 'PNG', 0, 0, 420, 297);
  const arrayBuffer = doc.output('arraybuffer');
  return uint8ArrayToBase64(new Uint8Array(arrayBuffer));
}

// ---------- DRAWING 1: Mechanical Filter Pressure Vessel General Drawing (GL-2026-301) ----------
function renderMechanicalFilterCanvas(extraction: DrawingExtractionResult): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  drawSheetFrame(ctx, extraction.title_block);

  // 1. Top-left Weld Joint Detail Views
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 17px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('法兰、接管焊接接头详图', 250, 82);
  ctx.fillText('接管类焊接接头详图', 655, 82);

  // Detail 1 flange + nozzle sketch
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.2;
  drawHatchRect(ctx, 145, 118, 95, 32, 10);
  ctx.strokeRect(145, 118, 95, 32);
  drawHatchRect(ctx, 180, 150, 26, 85, 10);
  ctx.strokeRect(180, 150, 26, 85);
  drawDimV(ctx, 118, 235, 145, 112, '150');
  drawDimH(ctx, 145, 240, 118, 102, 'Φ159×4');

  // Detail 2 bevel angle 50°±5°
  ctx.beginPath();
  ctx.moveTo(575, 145);
  ctx.lineTo(635, 145);
  ctx.lineTo(648, 205);
  ctx.lineTo(575, 205);
  ctx.closePath();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(735, 145);
  ctx.lineTo(675, 145);
  ctx.lineTo(662, 205);
  ctx.lineTo(735, 205);
  ctx.closePath();
  ctx.stroke();
  ctx.fillStyle = '#1d4ed8';
  ctx.font = '600 16px "IBM Plex Mono", sans-serif';
  ctx.fillText('50°±5°', 655, 132);
  ctx.fillText('R2', 655, 226);

  // 2. Main Vessel Front Elevation (left middle, cx = 310, cy = 530)
  const vx = 310;
  const vy = 525;
  drawCenterLine(ctx, vx, 305, vx, 765);
  drawCenterLine(ctx, 130, vy, 490, vy);

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.8;
  // Elliptical top & bottom heads + cylindrical shell
  ctx.beginPath();
  ctx.moveTo(vx - 120, vy - 125);
  ctx.quadraticCurveTo(vx, vy - 210, vx + 120, vy - 125);
  ctx.lineTo(vx + 120, vy + 125);
  ctx.quadraticCurveTo(vx, vy + 210, vx - 120, vy + 125);
  ctx.closePath();
  ctx.fillStyle = '#f8fafc';
  ctx.fill();
  ctx.stroke();

  // Internal filter distribution plate dashed
  ctx.setLineDash([8, 6]);
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(vx - 118, vy + 78);
  ctx.lineTo(vx + 118, vy + 78);
  ctx.stroke();
  ctx.setLineDash([]);

  // Nozzles N-1 (top inlet), N-4 (bottom outlet), N-5 (side), N-6 (manhole)
  ctx.lineWidth = 2.4;
  ctx.strokeRect(vx - 18, vy - 208, 36, 42); // N-1
  ctx.strokeRect(vx - 18, vy + 166, 36, 42); // N-4
  ctx.strokeRect(vx + 120, vy - 78, 42, 34); // N-5
  ctx.strokeRect(vx - 162, vy - 26, 42, 52); // N-6

  // Nozzle callout tags
  ctx.fillStyle = '#1d4ed8';
  ctx.font = '700 15px "IBM Plex Mono", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('N-1', vx + 26, vy - 185);
  ctx.fillText('N-5', vx + 170, vy - 56);
  ctx.fillText('N-4', vx + 26, vy + 195);
  ctx.textAlign = 'right';
  ctx.fillText('N-6', vx - 170, vy + 5);

  drawDimH(ctx, vx - 120, vx + 120, vy + 125, 760, 'Φ1820');
  drawDimV(ctx, vy - 125, vy + 125, vx + 120, 505, '1500');

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 18px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('主视图（筒体立面）', vx, 286);

  // 3. Nozzle Orientation Plan View (bottom-left, cx = 715, cy = 530)
  const ox = 715;
  const oy = 525;
  drawCenterLine(ctx, ox - 140, oy, ox + 140, oy);
  drawCenterLine(ctx, ox, oy - 140, ox, oy + 140);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.arc(ox, oy, 108, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#475569';
  ctx.font = '600 14px "IBM Plex Mono", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('180°', ox, oy - 122);
  ctx.fillText('0°', ox, oy + 136);
  ctx.fillText('270°', ox - 135, oy + 5);
  ctx.fillText('90°', ox + 135, oy + 5);
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 18px "Noto Sans SC", sans-serif';
  ctx.fillText('管口方位图', ox, 345);

  // 4. Right Top: 设计数据表 (x: 925..1755, y: 60..360)
  const designTable = extraction.other_tables[0];
  if (designTable) {
    drawEngineeringTable(
      ctx,
      925,
      60,
      [215, 195, 420],
      designTable.table_name,
      designTable.headers,
      designTable.rows,
      32
    );
  }

  // 5. Right Middle: 管口表 (x: 925..1755, y: 390..660)
  const nozzleTable = extraction.other_tables[1];
  if (nozzleTable) {
    drawEngineeringTable(
      ctx,
      925,
      390,
      [75, 85, 255, 110, 175, 130],
      nozzleTable.table_name,
      nozzleTable.headers,
      nozzleTable.rows,
      31
    );
  }

  // 6. Right Lower: Compact BOM table above Title Block
  const bomRows = extraction.bom_items.map((b) => [
    b.seq,
    b.part_number,
    b.name,
    b.material,
    String(b.quantity),
    b.notes,
  ]);
  drawEngineeringTable(
    ctx,
    1180,
    705,
    [48, 172, 140, 88, 52, 92],
    '明细栏 (BOM)',
    ['序号', '代号/标准', '名称', '材料', '数量', '备注'],
    bomRows,
    30
  );

  // 7. Bottom Left: Technical Requirements
  drawTechReqs(ctx, 76, 865, extraction.technical_requirements);

  return canvas;
}

// ---------- DRAWING 2: Precision Transmission Main Shaft (ZX-2026-001) ----------
function renderShaftMainCanvas(extraction: DrawingExtractionResult): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  drawSheetFrame(ctx, extraction.title_block);

  const cy = 470;
  drawCenterLine(ctx, 160, cy, 1140, cy);

  const segs = [
    { x1: 230, x2: 325, r: 44 },
    { x1: 325, x2: 515, r: 78 },
    { x1: 515, x2: 720, r: 108 },
    { x1: 720, x2: 920, r: 78 },
    { x1: 920, x2: 1080, r: 66 },
  ];

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.8;
  for (const s of segs) {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(s.x1, cy - s.r, s.x2 - s.x1, s.r * 2);
    ctx.strokeRect(s.x1, cy - s.r, s.x2 - s.x1, s.r * 2);
  }

  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(230, cy - 35);
  ctx.lineTo(315, cy - 35);
  ctx.moveTo(230, cy + 35);
  ctx.lineTo(315, cy + 35);
  ctx.stroke();

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(942, cy - 18, 110, 36, 16);
  ctx.stroke();

  ctx.save();
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.moveTo(995, cy - 120);
  ctx.lineTo(995, cy - 82);
  ctx.moveTo(995, cy + 82);
  ctx.lineTo(995, cy + 120);
  ctx.stroke();
  ctx.font = '700 20px "IBM Plex Mono", sans-serif';
  ctx.fillStyle = '#0f172a';
  ctx.fillText('A', 1005, cy - 102);
  ctx.fillText('A', 1005, cy + 115);
  ctx.restore();

  // Section View A-A
  const sx = 1430;
  const sy = 430;
  drawCenterLine(ctx, sx - 130, sy, sx + 130, sy);
  drawCenterLine(ctx, sx, sy - 130, sx, sy + 130);
  ctx.save();
  ctx.beginPath();
  ctx.arc(sx, sy, 86, 0, Math.PI * 2);
  ctx.fillStyle = '#f8fafc';
  ctx.fill();
  ctx.clip();
  drawHatchRect(ctx, sx - 90, sy - 90, 180, 180, 14);
  ctx.restore();
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.8;
  ctx.beginPath();
  ctx.arc(sx, sy, 86, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(sx - 20, sy - 92, 40, 34);
  ctx.strokeRect(sx - 20, sy - 86, 40, 28);

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 22px "Noto Sans SC", "IBM Plex Mono", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('A-A 剖视', sx, sy - 140);
  drawDimH(ctx, sx - 20, sx + 20, sy - 86, sy - 112, '12N9');

  // Detail I
  ctx.strokeStyle = '#2563eb';
  ctx.lineWidth = 1.6;
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  ctx.arc(515, cy - 78, 34, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 18px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('I (2:1)', 490, cy - 122);

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 20px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('局部放大 I (2:1)', 1440, 685);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(1330, 825);
  ctx.lineTo(1430, 825);
  ctx.quadraticCurveTo(1442, 838, 1456, 825);
  ctx.lineTo(1456, 720);
  ctx.lineTo(1545, 720);
  ctx.stroke();
  ctx.fillStyle = '#1d4ed8';
  ctx.font = '600 17px "IBM Plex Mono", sans-serif';
  ctx.fillText('R1.5 越程槽', 1470, 855);

  drawDimV(ctx, cy - 44, cy + 44, 230, 175, 'M24×1.5-6g');
  drawDimV(ctx, cy - 78, cy + 78, 380, 345, 'Φ45k6');
  drawDimV(ctx, cy - 108, cy + 108, 620, 585, 'Φ62±0.05');
  drawDimV(ctx, cy - 66, cy + 66, 1080, 1135, 'Φ40h6');
  drawDimH(ctx, 230, 1080, cy + 108, 675, '285±0.15');
  drawDimH(ctx, 325, 920, cy + 78, 622, '148±0.08');

  drawRoughness(ctx, 415, cy - 78, 'Ra0.8');
  drawRoughness(ctx, 975, cy - 66, 'Ra1.6');

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(815, cy - 78);
  ctx.lineTo(815, cy - 165);
  ctx.lineTo(845, cy - 165);
  ctx.stroke();
  drawGdtBox(ctx, 845, cy - 180, ['◎', 'Φ0.015', 'A']);

  ctx.strokeStyle = '#0f172a';
  ctx.fillStyle = '#0f172a';
  ctx.beginPath();
  ctx.moveTo(610, cy + 108);
  ctx.lineTo(610, cy + 150);
  ctx.stroke();
  ctx.fillRect(594, cy + 150, 32, 30);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 18px "IBM Plex Mono", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('A', 610, cy + 171);

  drawTechReqs(ctx, 76, 865, extraction.technical_requirements);
  return canvas;
}

// ---------- DRAWING 3: Planetary Reducer Output Assembly (ZP-2026-100) ----------
function renderAssemblyCanvas(extraction: DrawingExtractionResult): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  drawSheetFrame(ctx, extraction.title_block);

  const cy = 540;
  drawCenterLine(ctx, 130, cy, 1080, cy);

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.6;
  drawHatchRect(ctx, 270, cy - 220, 420, 95, 13);
  ctx.strokeRect(270, cy - 220, 420, 95);
  drawHatchRect(ctx, 270, cy + 125, 420, 95, 13);
  ctx.strokeRect(270, cy + 125, 420, 95);

  drawHatchRect(ctx, 690, cy - 255, 58, 130, 11);
  ctx.strokeRect(690, cy - 255, 58, 130);
  drawHatchRect(ctx, 690, cy + 125, 58, 130, 11);
  ctx.strokeRect(690, cy + 125, 58, 130);

  drawHatchRect(ctx, 748, cy - 190, 52, 115, 16);
  ctx.strokeRect(748, cy - 190, 52, 115);
  drawHatchRect(ctx, 748, cy + 75, 52, 115, 16);
  ctx.strokeRect(748, cy + 75, 52, 115);

  const drawBearing = (bx: number) => {
    for (const sign of [-1, 1]) {
      const yTop = sign === -1 ? cy - 125 : cy + 68;
      ctx.fillStyle = '#e2e8f0';
      ctx.fillRect(bx, yTop, 56, 57);
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 2.2;
      ctx.strokeRect(bx, yTop, 56, 57);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(bx, yTop);
      ctx.lineTo(bx + 56, yTop + 57);
      ctx.moveTo(bx + 56, yTop);
      ctx.lineTo(bx, yTop + 57);
      ctx.stroke();
    }
  };
  drawBearing(335);
  drawBearing(620);

  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.8;
  ctx.fillRect(230, cy - 68, 725, 136);
  ctx.strokeRect(230, cy - 68, 725, 136);
  ctx.fillRect(425, cy - 84, 160, 168);
  ctx.strokeRect(425, cy - 84, 160, 168);

  ctx.fillStyle = '#334155';
  ctx.fillRect(762, cy - 75, 22, 14);
  ctx.fillRect(762, cy + 61, 22, 14);

  drawDimH(ctx, 230, 955, cy + 255, 862, '342±0.5');
  drawDimV(ctx, cy - 255, cy + 255, 270, 190, 'Φ180h7');
  drawDimV(ctx, cy - 125, cy + 125, 335, 245, 'Φ85H7/k6');
  drawDimV(ctx, cy - 190, cy + 190, 800, 900, 'Φ150±0.15');

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(915, cy - 68);
  ctx.lineTo(915, cy - 160);
  ctx.lineTo(945, cy - 160);
  ctx.stroke();
  drawGdtBox(ctx, 945, cy - 175, ['↗', '0.02', 'A']);

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 22px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('主视图（全剖视）', 590, 165);

  // Extra Performance Table top right
  const perfTable = extraction.other_tables[0];
  if (perfTable) {
    drawEngineeringTable(
      ctx,
      1180,
      78,
      [220, 180, 192],
      perfTable.table_name,
      perfTable.headers,
      perfTable.rows,
      32
    );
  }

  // BOM Table right above Title Block
  const bomRows = extraction.bom_items.map((b) => [
    b.seq,
    b.part_number,
    b.name,
    b.material,
    String(b.quantity),
    b.notes,
  ]);
  drawEngineeringTable(
    ctx,
    1180,
    780,
    [48, 164, 143, 90, 50, 97],
    '明细栏 (BOM)',
    ['序号', '代号/图号', '名称', '材料', '数量', '备注'],
    bomRows,
    34
  );

  drawTechReqs(ctx, 76, 940, extraction.technical_requirements);
  return canvas;
}

// ---------- DRAWING 4: Servo Input Spline Shaft (ZX-2026-002) ----------
function renderSplineShaftCanvas(extraction: DrawingExtractionResult): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  drawSheetFrame(ctx, extraction.title_block);

  const cy = 465;
  drawCenterLine(ctx, 180, cy, 1140, cy);

  const segs = [
    { x1: 250, x2: 430, r: 58 },
    { x1: 430, x2: 640, r: 74 },
    { x1: 640, x2: 810, r: 96 },
    { x1: 810, x2: 1035, r: 74 },
  ];

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.8;
  for (const s of segs) {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(s.x1, cy - s.r, s.x2 - s.x1, s.r * 2);
    ctx.strokeRect(s.x1, cy - s.r, s.x2 - s.x1, s.r * 2);
  }

  ctx.lineWidth = 1.4;
  for (const dy of [-38, -20, 0, 20, 38]) {
    ctx.beginPath();
    ctx.moveTo(250, cy + dy);
    ctx.lineTo(415, cy + dy);
    ctx.stroke();
  }

  const sx = 1435;
  const sy = 450;
  drawCenterLine(ctx, sx - 125, sy, sx + 125, sy);
  drawCenterLine(ctx, sx, sy - 125, sx, sy + 125);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(sx, sy, 82, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([7, 5]);
  ctx.beginPath();
  ctx.arc(sx, sy, 66, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 22px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('B-B 花键截面', sx, sy - 140);

  drawDimV(ctx, cy - 58, cy + 58, 250, 185, '6×28×32h7');
  drawDimV(ctx, cy - 74, cy + 74, 520, 480, 'Φ35k6');
  drawDimV(ctx, cy - 96, cy + 96, 725, 690, 'Φ52±0.05');
  drawDimH(ctx, 250, 1035, cy + 96, 655, '215±0.1');
  drawRoughness(ctx, 540, cy - 74, 'Ra0.4');
  drawRoughness(ctx, 880, cy - 74, 'Ra0.8');

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(915, cy - 74);
  ctx.lineTo(915, cy - 155);
  ctx.lineTo(945, cy - 155);
  ctx.stroke();
  drawGdtBox(ctx, 945, cy - 170, ['◎', 'Φ0.01', 'A']);

  drawTechReqs(ctx, 76, 865, extraction.technical_requirements);
  return canvas;
}

// ---------- DRAWING 5: Bearing Sealing End Cap (GD-2026-004) ----------
function renderEndCapCanvas(extraction: DrawingExtractionResult): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  drawSheetFrame(ctx, extraction.title_block);

  const cx = 490;
  const cy = 480;
  drawCenterLine(ctx, cx - 230, cy, cx + 230, cy);
  drawCenterLine(ctx, cx, cy - 230, cx, cy + 230);

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.8;
  ctx.beginPath();
  ctx.arc(cx, cy, 185, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, 98, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, 62, 0, Math.PI * 2);
  ctx.stroke();

  ctx.save();
  ctx.strokeStyle = '#dc2626';
  ctx.lineWidth = 1.3;
  ctx.setLineDash([14, 6, 3, 6]);
  ctx.beginPath();
  ctx.arc(cx, cy, 145, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  for (let i = 0; i < 6; i++) {
    const rad = (i * Math.PI) / 3;
    const hx = cx + 145 * Math.cos(rad);
    const hy = cy + 145 * Math.sin(rad);
    ctx.beginPath();
    ctx.arc(hx, hy, 14, 0, Math.PI * 2);
    ctx.stroke();
  }

  const rx = 1140;
  drawCenterLine(ctx, rx - 140, cy, rx + 140, cy);
  drawHatchRect(ctx, rx - 45, cy - 185, 65, 123, 12);
  ctx.strokeRect(rx - 45, cy - 185, 65, 123);
  drawHatchRect(ctx, rx - 45, cy + 62, 65, 123, 12);
  ctx.strokeRect(rx - 45, cy + 62, 65, 123);
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 22px "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('A-A 全剖视', rx, cy - 220);

  drawDimV(ctx, cy - 185, cy + 185, cx - 185, 215, 'Φ180h7');
  drawDimV(ctx, cy - 62, cy + 62, rx + 20, rx + 95, 'Φ65H8');
  drawDimH(ctx, rx - 45, rx + 20, cy + 185, cy + 235, '32±0.1');
  drawDimH(ctx, cx - 145, cx + 145, cy + 185, cy + 235, 'Φ150±0.15');
  drawRoughness(ctx, rx - 30, cy - 62, 'Ra1.6');

  ctx.fillStyle = '#1d4ed8';
  ctx.font = '600 18px "IBM Plex Mono", "Noto Sans SC", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('6×Φ11 均布', cx + 165, cy - 145);

  drawTechReqs(ctx, 76, 875, extraction.technical_requirements);
  return canvas;
}

export interface DemoSpec {
  id: string;
  fileName: string;
  extraction: DrawingExtractionResult;
  render: (extraction: DrawingExtractionResult) => HTMLCanvasElement;
}

export const DEMO_SPECS: DemoSpec[] = [
  {
    id: 'demo-gl-2026-301',
    fileName: 'GL-2026-301_机械过滤器设备总图.pdf',
    render: renderMechanicalFilterCanvas,
    extraction: {
      layout_regions: [
        { id: 'lay-501', label: '焊接接头详图视图区', region_type: '视图区', box_2d: [42, 32, 200, 445] },
        { id: 'lay-502', label: '主视图（筒体立面）', region_type: '视图区', box_2d: [215, 32, 622, 335] },
        { id: 'lay-503', label: '管口方位图', region_type: '视图区', box_2d: [248, 342, 560, 488] },
        { id: 'lay-504', label: '设计数据表', region_type: '工程附表', box_2d: [46, 512, 290, 976] },
        { id: 'lay-505', label: '管口表', region_type: '工程附表', box_2d: [308, 512, 536, 976] },
        { id: 'lay-506', label: '明细栏 (BOM)', region_type: '明细栏', box_2d: [558, 654, 706, 986] },
        { id: 'lay-507', label: '标题栏', region_type: '标题栏', box_2d: [816, 654, 976, 986] },
        { id: 'lay-508', label: '技术要求区', region_type: '技术要求区', box_2d: [665, 34, 835, 620] },
      ],
      title_block: {
        part_number: 'GL-2026-301',
        part_name: '机械过滤器设备总图',
        material: '304不锈钢',
        version: 'V1.0',
        scale: '1:20',
        designer: '张工',
        sheet_size: 'A1',
      },
      bom_items: [
        {
          id: 'bom-501',
          seq: '1',
          part_number: 'GB/T 25198-2010',
          name: '椭圆形封头 EHA1800×8',
          material: '304',
          quantity: 2,
          unit_weight: '168kg',
          notes: '外购成型件',
        },
        {
          id: 'bom-502',
          seq: '2',
          part_number: 'GL-2026-301-02',
          name: '过滤器筒体 Φ1820×8',
          material: '304',
          quantity: 1,
          unit_weight: '540kg',
          notes: '卷制焊接',
        },
        {
          id: 'bom-503',
          seq: '3',
          part_number: 'HG/T 20592-2009',
          name: '板式平焊法兰 DN125 PN10',
          material: '304',
          quantity: 2,
          unit_weight: '6.8kg',
          notes: 'PL-RF',
        },
        {
          id: 'bom-504',
          seq: '4',
          part_number: 'GB/T 14976-2012',
          name: '无缝不锈钢接管 Φ159×4',
          material: '304',
          quantity: 2,
          unit_weight: '4.5kg',
          notes: 'L=150',
        },
      ],
      other_tables: [
        {
          id: 'tbl-501',
          table_name: '设计数据表',
          table_type: '设计数据表',
          headers: ['项目参数', '筒内指标', '设计、制造与检验标准'],
          rows: [
            ['工作压力 (MPa)', '常压', 'NB/T47003.1-2009（钢制焊接常压容器）'],
            ['设计压力 (MPa)', '常压 / 0.1', 'GB50128-2014（立式圆筒形钢制焊接储罐）'],
            ['工作温度 (°C)', '-19 ~ 60', 'HG/T20583-2011 钢制化工容器结构设计'],
            ['设计温度 (°C)', '-30 ~ 80', '无损检测按 NB/T47013.2-2015 执行'],
            ['主体材质 / 介质', '304 / 无毒不易燃', '100% 渗透检测 (PT)，I 级合格'],
            ['设备净重 / 充水重', '1280 kg / 5120 kg', '充水试压检验，保压 30min 无渗漏'],
          ],
          box_2d: [48, 514, 290, 975],
        },
        {
          id: 'tbl-502',
          table_name: '管口表',
          table_type: '管口表',
          headers: ['符号', '公称尺寸', '连接法兰标准', '密封面形式', '用途或名称', '接管伸出长度'],
          rows: [
            ['N-1', '125', 'DN125 PN10 HG/T20592-2009', 'PL-RF', '进水口', '150'],
            ['N-2', '40', 'DN40 PN10 HG/T20592-2009', 'PL-RF', '蒸汽进口', '150'],
            ['N-3', '40', 'DN40 PN10 HG/T20592-2009', 'PL-RF', '排气口', '150'],
            ['N-4', '125', 'DN125 PN10 HG/T20592-2009', 'PL-RF', '出水口', '100'],
            ['N-5', '300', 'DN300 PN10 HG/T20592-2009', 'PL-RF', '装料口', '200'],
            ['N-6', '450', '常压快开人孔', '平面', '上人孔', '200'],
          ],
          box_2d: [310, 514, 535, 975],
        },
      ],
      technical_requirements: [
        '1. 本设备按 NB/T47003.1-2009《钢制焊接常压容器》进行制造、试验和验收。',
        '2. 所有不锈钢焊缝均采用氩弧焊打底，焊后进行酸洗钝化处理，焊缝表面不得有裂纹、气孔与咬边。',
        '3. 接管法兰密封面粗糙度不大于 Ra0.8，螺栓孔跨中均布，法兰面应与接管中心线垂直。',
        '4. 设备组装完毕后进行盛水试验，试验水温不低于 5°C，保压 30min 无渗漏变形为合格。',
      ],
      standalone_texts: [
        {
          id: 'st-501',
          text: '工业装备设计研究院 · 第一角画法 (GB/T 14692)',
          type: '标准声明',
          box_2d: [935, 655, 975, 980],
        },
      ],
      semantic_dimensions: [
        {
          id: 'sd-501',
          semantic_key: '机械过滤器主筒体外径',
          value: 'Φ1820',
          numeric_value: 1820,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.97,
          box_2d: [576, 130, 610, 215],
        },
        {
          id: 'sd-502',
          semantic_key: '过滤器圆柱筒体直段高度',
          value: '1500',
          numeric_value: 1500,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.96,
          box_2d: [400, 282, 434, 326],
        },
        {
          id: 'sd-503',
          semantic_key: '接管焊接接头坡口角度',
          value: '50°±5°',
          numeric_value: 50,
          unit: '°',
          category: '公差',
          confidence: 0.93,
          box_2d: [88, 342, 118, 392],
        },
        {
          id: 'sd-504',
          semantic_key: '进水接管无缝钢管规格',
          value: 'Φ159×4',
          numeric_value: 159,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.94,
          box_2d: [64, 82, 92, 138],
        },
        {
          id: 'sd-505',
          semantic_key: '法兰接管焊接接头详图伸出高度',
          value: '150',
          numeric_value: 150,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.91,
          box_2d: [125, 38, 158, 65],
        },
        {
          id: 'sd-506',
          semantic_key: '顶部进水口法兰管口标识',
          value: 'N-1',
          numeric_value: null,
          unit: '',
          category: '引线注释',
          confidence: 0.96,
          box_2d: [255, 185, 285, 216],
        },
        {
          id: 'sd-507',
          semantic_key: '侧面上人孔管口标识',
          value: 'N-6',
          numeric_value: null,
          unit: '',
          category: '引线注释',
          confidence: 0.95,
          box_2d: [402, 56, 432, 86],
        },
        {
          id: 'sd-508',
          semantic_key: '法兰与接管焊接接头详图标题',
          value: '法兰、接管焊接接头详图',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.98,
          box_2d: [48, 76, 78, 204],
        },
        {
          id: 'sd-509',
          semantic_key: '接管类焊接接头详图标题',
          value: '接管类焊接接头详图',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.97,
          box_2d: [48, 305, 78, 422],
        },
        {
          id: 'sd-510',
          semantic_key: '过滤器管口方位俯视图标题',
          value: '管口方位图',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.97,
          box_2d: [256, 360, 288, 435],
        },
      ],
      flags: {
        drawing_category: ['设备总图', '化工压力容器图', '过滤设备'],
        material_tags: ['304不锈钢'],
        process_and_precision_flags: ['NB/T47003.1常压容器', '100%渗透检测PT', '酸洗钝化', '需盛水试压'],
        summary: '304不锈钢立式机械过滤器设备总图（Φ1820×1500），包含设计数据表与N-1~N-6管口表，按NB/T47003.1制造，要求氩弧焊打底、酸洗钝化及盛水试压。',
      },
    },
  },
  {
    id: 'demo-zx-2026-001',
    fileName: 'ZX-2026-001_精密传动主轴.pdf',
    render: renderShaftMainCanvas,
    extraction: {
      layout_regions: [
        { id: 'lay-101', label: '主视图（阶梯主轴）', region_type: '视图区', box_2d: [195, 28, 560, 688] },
        { id: 'lay-102', label: 'A-A 剖视图', region_type: '视图区', box_2d: [204, 702, 468, 886] },
        { id: 'lay-103', label: '局部放大 I (2:1)', region_type: '视图区', box_2d: [512, 718, 706, 882] },
        { id: 'lay-104', label: '技术要求区', region_type: '技术要求区', box_2d: [665, 34, 835, 635] },
        { id: 'lay-105', label: '标题栏', region_type: '标题栏', box_2d: [816, 654, 976, 986] },
      ],
      title_block: {
        part_number: 'ZX-2026-001',
        part_name: '精密传动主轴',
        material: '45号钢',
        version: 'V2.1',
        scale: '1:2',
        designer: '陈工',
        sheet_size: 'A3',
      },
      bom_items: [],
      other_tables: [],
      technical_requirements: [
        '1. 调质处理，硬度 28~32 HRC；Φ45k6 两处轴承轴颈高频表面淬火，硬度 50~55 HRC，淬硬层深度 1.5~2.0mm。',
        '2. 未注线性尺寸公差按 GB/T 1804-m 执行，未注形位公差按 GB/T 1184-K 执行。',
        '3. 精磨后进行磁粉探伤检验，不得有裂纹、夹渣等缺陷。',
        '4. 未注倒角均为 C1.5，锐边倒钝，去毛刺。',
      ],
      standalone_texts: [
        {
          id: 'st-101',
          text: '工业装备设计研究院 · 第一角画法 (GB/T 14692)',
          type: '标准声明',
          box_2d: [935, 655, 975, 980],
        },
      ],
      semantic_dimensions: [
        {
          id: 'sd-101',
          semantic_key: '主轴左端轴承配合段外径',
          value: 'Φ45k6',
          numeric_value: 45,
          unit: 'mm',
          category: '公差',
          confidence: 0.96,
          box_2d: [358, 146, 392, 194],
        },
        {
          id: 'sd-102',
          semantic_key: '主轴中部定位轴肩外径',
          value: 'Φ62±0.05',
          numeric_value: 62,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.94,
          box_2d: [358, 268, 392, 326],
        },
        {
          id: 'sd-103',
          semantic_key: '主轴右端输出配合段外径',
          value: 'Φ40h6',
          numeric_value: 40,
          unit: 'mm',
          category: '公差',
          confidence: 0.95,
          box_2d: [358, 632, 392, 680],
        },
        {
          id: 'sd-104',
          semantic_key: '主轴总长',
          value: '285±0.15',
          numeric_value: 285,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.98,
          box_2d: [512, 330, 542, 405],
        },
        {
          id: 'sd-105',
          semantic_key: '两处轴承安装位跨距长度',
          value: '148±0.08',
          numeric_value: 148,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.93,
          box_2d: [470, 312, 500, 385],
        },
        {
          id: 'sd-106',
          semantic_key: '主轴左端轴承配合段表面粗糙度',
          value: 'Ra0.8',
          numeric_value: 0.8,
          unit: 'μm',
          category: '粗糙度',
          confidence: 0.93,
          box_2d: [272, 232, 305, 275],
        },
        {
          id: 'sd-107',
          semantic_key: '主轴右端输出轴段表面粗糙度',
          value: 'Ra1.6',
          numeric_value: 1.6,
          unit: 'μm',
          category: '粗糙度',
          confidence: 0.91,
          box_2d: [282, 544, 315, 588],
        },
        {
          id: 'sd-108',
          semantic_key: '右端输出键槽宽度（A-A剖视）',
          value: '12N9',
          numeric_value: 12,
          unit: 'mm',
          category: '公差',
          confidence: 0.92,
          box_2d: [236, 774, 266, 816],
        },
        {
          id: 'sd-109',
          semantic_key: '右端轴承轴颈对A基准同轴度',
          value: '◎ Φ0.015 A',
          numeric_value: 0.015,
          unit: 'mm',
          category: '形位公差',
          confidence: 0.89,
          box_2d: [226, 466, 260, 562],
        },
        {
          id: 'sd-110',
          semantic_key: '主轴左端锁紧外螺纹规格',
          value: 'M24×1.5-6g',
          numeric_value: 24,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.68,
          box_2d: [358, 30, 392, 97],
        },
        {
          id: 'sd-111',
          semantic_key: '主轴回转中心轴线基准',
          value: 'A',
          numeric_value: null,
          unit: '',
          category: '基准',
          confidence: 0.97,
          box_2d: [488, 326, 524, 354],
        },
        {
          id: 'sd-112',
          semantic_key: '输出轴键槽断面剖视图标题',
          value: 'A-A 剖视',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.98,
          box_2d: [212, 748, 248, 842],
        },
        {
          id: 'sd-113',
          semantic_key: '左端轴肩退刀槽局部放大详图标题',
          value: '局部放大 I (2:1)',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.96,
          box_2d: [518, 742, 555, 862],
        },
        {
          id: 'sd-114',
          semantic_key: '局部放大 I 轴肩越程槽引线注释',
          value: 'R1.5 越程槽',
          numeric_value: 1.5,
          unit: 'mm',
          category: '引线注释',
          confidence: 0.95,
          box_2d: [656, 775, 690, 860],
        },
      ],
      flags: {
        drawing_category: ['零件图', '机械传动 · 轴类'],
        material_tags: ['45号钢'],
        process_and_precision_flags: ['IT6高精度', '需表面淬火', '调质处理', '含形位公差严控', '需磁粉探伤'],
        summary: '行星减速器核心精密传动主轴零件图，采用45号钢调质+轴颈高频淬火，关键轴承段外径Φ45k6、粗糙度Ra0.8，同轴度严控Φ0.015，精磨后需磁粉探伤。',
      },
    },
  },
  {
    id: 'demo-zp-2026-100',
    fileName: 'ZP-2026-100_行星减速器输出端组件.pdf',
    render: renderAssemblyCanvas,
    extraction: {
      layout_regions: [
        { id: 'lay-201', label: '主视图（全剖视）', region_type: '视图区', box_2d: [104, 48, 706, 616] },
        { id: 'lay-202', label: '技术特性与试验参数表', region_type: '工程附表', box_2d: [60, 654, 226, 986] },
        { id: 'lay-203', label: '明细栏 (BOM)', region_type: '明细栏', box_2d: [616, 654, 814, 986] },
        { id: 'lay-204', label: '标题栏', region_type: '标题栏', box_2d: [816, 654, 976, 986] },
        { id: 'lay-205', label: '技术要求区', region_type: '技术要求区', box_2d: [722, 34, 885, 625] },
      ],
      title_block: {
        part_number: 'ZP-2026-100',
        part_name: '行星减速器输出端组件',
        material: '装配组件',
        version: 'V1.4',
        scale: '1:2',
        designer: '林工',
        sheet_size: 'A2',
      },
      bom_items: [
        {
          id: 'bom-201',
          seq: '1',
          part_number: 'ZX-2026-001',
          name: '精密传动主轴',
          material: '45号钢',
          quantity: 1,
          unit_weight: '4.8kg',
          notes: '自制核心件',
        },
        {
          id: 'bom-202',
          seq: '2',
          part_number: 'GB/T 276-6209',
          name: '深沟球轴承 6209',
          material: 'GCr15',
          quantity: 2,
          unit_weight: '0.41kg',
          notes: '外购标准件',
        },
        {
          id: 'bom-203',
          seq: '3',
          part_number: 'GD-2026-004',
          name: '轴承密封端盖',
          material: 'HT250',
          quantity: 1,
          unit_weight: '1.65kg',
          notes: '自制铸件',
        },
        {
          id: 'bom-204',
          seq: '4',
          part_number: 'GB/T 13871-45×65×8',
          name: '骨架油封 FB45×65×8',
          material: 'FKM氟橡胶',
          quantity: 1,
          unit_weight: '0.06kg',
          notes: '外购密封件',
        },
        {
          id: 'bom-205',
          seq: '5',
          part_number: 'GB/T 5783-M10×30',
          name: '六角头螺栓 M10×30',
          material: '8.8级碳钢',
          quantity: 6,
          unit_weight: '0.03kg',
          notes: '外购标准件',
        },
      ],
      other_tables: [
        {
          id: 'tbl-201',
          table_name: '技术特性与试验参数表',
          table_type: '技术特性表',
          headers: ['性能项目', '设计指标', '检验方式'],
          rows: [
            ['额定输出扭矩', '850 N·m', '台架加载试验'],
            ['额定输出转速', '120 r/min', '空载跑合 30min'],
            ['允许最高温升', '≤ 40 °C', '红外测温记录'],
            ['气密性试验压力', '0.05 MPa', '保压 10min 无气泡'],
          ],
          box_2d: [62, 655, 224, 985],
        },
      ],
      technical_requirements: [
        '1. 装配前所有零件须清洗干净，轴承腔内注入 3# 锂基润滑脂，填充量为腔体容积的 1/2。',
        '2. 轴承 6209 采用热装法装入主轴，加热温度控制在 90~110°C，严禁锤击外圈。',
        '3. 装配完成后手动盘车应灵活无卡滞，输出轴伸端径向圆跳动不大于 0.02mm。',
        '4. 端盖连接螺栓对角均匀紧固，拧紧力矩 45±3 N·m，并进行 0.05MPa 气密性检漏测试。',
      ],
      standalone_texts: [
        {
          id: 'st-201',
          text: '工业装备设计研究院 · 第一角画法 (GB/T 14692)',
          type: '标准声明',
          box_2d: [935, 655, 975, 980],
        },
      ],
      semantic_dimensions: [
        {
          id: 'sd-201',
          semantic_key: '输出端装配体总轴向安装长度',
          value: '342±0.5',
          numeric_value: 342,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.97,
          box_2d: [662, 295, 692, 368],
        },
        {
          id: 'sd-202',
          semantic_key: '输出法兰安装定位止口外径',
          value: 'Φ180h7',
          numeric_value: 180,
          unit: 'mm',
          category: '公差',
          confidence: 0.95,
          box_2d: [414, 52, 448, 105],
        },
        {
          id: 'sd-203',
          semantic_key: '箱体轴承座孔与6209外圈配合尺寸',
          value: 'Φ85H7/k6',
          numeric_value: 85,
          unit: 'mm',
          category: '公差',
          confidence: 0.93,
          box_2d: [414, 128, 448, 185],
        },
        {
          id: 'sd-204',
          semantic_key: '端盖法兰联接螺栓分布圆直径',
          value: 'Φ150±0.15',
          numeric_value: 150,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.94,
          box_2d: [414, 502, 448, 566],
        },
        {
          id: 'sd-205',
          semantic_key: '输出轴伸端对A基准径向圆跳动',
          value: '↗ 0.02 A',
          numeric_value: 0.02,
          unit: 'mm',
          category: '形位公差',
          confidence: 0.91,
          box_2d: [286, 522, 320, 608],
        },
        {
          id: 'sd-206',
          semantic_key: '装配体全剖主视图标题',
          value: '主视图（全剖视）',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.98,
          box_2d: [108, 265, 144, 392],
        },
      ],
      flags: {
        drawing_category: ['装配图', '行星减速器总成'],
        material_tags: ['45号钢', 'HT250', 'GCr15'],
        process_and_precision_flags: ['IT7级定位配合', '含形位公差严控', '需气密性检漏', '热装轴承工艺'],
        summary: '行星减速器输出端总成装配图，含技术特性参数表与5项BOM物料（关联主轴ZX-2026-001与端盖GD-2026-004），要求输出端跳动≤0.02mm并做0.05MPa气密试验。',
      },
    },
  },
  {
    id: 'demo-zx-2026-002',
    fileName: 'ZX-2026-002_伺服输入花键轴.pdf',
    render: renderSplineShaftCanvas,
    extraction: {
      layout_regions: [
        { id: 'lay-301', label: '主视图（花键轴）', region_type: '视图区', box_2d: [215, 32, 550, 620] },
        { id: 'lay-302', label: 'B-B 花键截面视图', region_type: '视图区', box_2d: [218, 706, 485, 886] },
        { id: 'lay-303', label: '技术要求区', region_type: '技术要求区', box_2d: [665, 34, 810, 610] },
        { id: 'lay-304', label: '标题栏', region_type: '标题栏', box_2d: [816, 654, 976, 986] },
      ],
      title_block: {
        part_number: 'ZX-2026-002',
        part_name: '伺服输入花键轴',
        material: '45号钢',
        version: 'V1.2',
        scale: '1:1',
        designer: '陈工',
        sheet_size: 'A3',
      },
      bom_items: [],
      other_tables: [],
      technical_requirements: [
        '1. 整体调质处理 HRC 28~32；花键齿面及 Φ35k6 轴承段感应淬火 HRC 52~56。',
        '2. 花键按 GB/T 1144 加工，齿侧表面粗糙度不大于 Ra0.8。',
        '3. 精磨后 100% 磁粉探伤，不允许有磨削裂纹。',
      ],
      standalone_texts: [
        {
          id: 'st-301',
          text: '工业装备设计研究院 · 第一角画法 (GB/T 14692)',
          type: '标准声明',
          box_2d: [935, 655, 975, 980],
        },
      ],
      semantic_dimensions: [
        {
          id: 'sd-301',
          semantic_key: '花键轴左端矩形花键公称规格',
          value: '6×28×32h7',
          numeric_value: 32,
          unit: 'mm',
          category: '公差',
          confidence: 0.92,
          box_2d: [352, 36, 386, 104],
        },
        {
          id: 'sd-302',
          semantic_key: '花键轴主支撑轴承配合段外径',
          value: 'Φ35k6',
          numeric_value: 35,
          unit: 'mm',
          category: '公差',
          confidence: 0.96,
          box_2d: [352, 224, 386, 268],
        },
        {
          id: 'sd-303',
          semantic_key: '花键轴中部齿轮定位台肩外径',
          value: 'Φ52±0.05',
          numeric_value: 52,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.95,
          box_2d: [352, 328, 386, 384],
        },
        {
          id: 'sd-304',
          semantic_key: '伺服输入花键轴总长度',
          value: '215±0.1',
          numeric_value: 215,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.97,
          box_2d: [498, 326, 528, 392],
        },
        {
          id: 'sd-305',
          semantic_key: '左端轴承配合段表面粗糙度',
          value: 'Ra0.4',
          numeric_value: 0.4,
          unit: 'μm',
          category: '粗糙度',
          confidence: 0.94,
          box_2d: [272, 300, 305, 344],
        },
        {
          id: 'sd-306',
          semantic_key: '右端轴承配合段表面粗糙度',
          value: 'Ra0.8',
          numeric_value: 0.8,
          unit: 'μm',
          category: '粗糙度',
          confidence: 0.93,
          box_2d: [272, 488, 305, 532],
        },
        {
          id: 'sd-307',
          semantic_key: '右端轴承轴颈对A基准同轴度',
          value: '◎ Φ0.01 A',
          numeric_value: 0.01,
          unit: 'mm',
          category: '形位公差',
          confidence: 0.71,
          box_2d: [232, 522, 266, 610],
        },
        {
          id: 'sd-308',
          semantic_key: '矩形花键横截面剖视图标题',
          value: 'B-B 花键截面',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.97,
          box_2d: [224, 742, 260, 852],
        },
      ],
      flags: {
        drawing_category: ['零件图', '机械传动 · 花键轴'],
        material_tags: ['45号钢'],
        process_and_precision_flags: ['IT6高精度', '需表面淬火', '含形位公差严控', '需磁粉探伤', '超精磨削Ra0.4'],
        summary: '伺服减速机高速输入花键轴零件图，采用45号钢调质+感应淬火，轴承配合段Φ35k6粗糙度达Ra0.4，同轴度严控Φ0.01，需100%磁粉探伤。',
      },
    },
  },
  {
    id: 'demo-gd-2026-004',
    fileName: 'GD-2026-004_轴承密封端盖.pdf',
    render: renderEndCapCanvas,
    extraction: {
      layout_regions: [
        { id: 'lay-401', label: '左视图（法兰端面）', region_type: '视图区', box_2d: [185, 58, 595, 445] },
        { id: 'lay-402', label: 'A-A 全剖视图', region_type: '视图区', box_2d: [182, 540, 595, 745] },
        { id: 'lay-403', label: '技术要求区', region_type: '技术要求区', box_2d: [672, 34, 810, 610] },
        { id: 'lay-404', label: '标题栏', region_type: '标题栏', box_2d: [816, 654, 976, 986] },
      ],
      title_block: {
        part_number: 'GD-2026-004',
        part_name: '轴承密封端盖',
        material: 'HT250',
        version: 'V1.0',
        scale: '1:1',
        designer: '林工',
        sheet_size: 'A4',
      },
      bom_items: [],
      other_tables: [],
      technical_requirements: [
        '1. 铸件应进行时效处理以消除内应力，不允许有缩松、气孔和砂眼。',
        '2. 未注铸造圆角 R3~R5，非加工表面涂铁红色防锈底漆。',
        '3. 密封唇口配合孔 Φ65H8 严禁划伤，倒角 15° 以便油封压装。',
      ],
      standalone_texts: [
        {
          id: 'st-401',
          text: '工业装备设计研究院 · 第一角画法 (GB/T 14692)',
          type: '标准声明',
          box_2d: [935, 655, 975, 980],
        },
      ],
      semantic_dimensions: [
        {
          id: 'sd-401',
          semantic_key: '端盖外圆定位止口直径',
          value: 'Φ180h7',
          numeric_value: 180,
          unit: 'mm',
          category: '公差',
          confidence: 0.96,
          box_2d: [364, 66, 398, 120],
        },
        {
          id: 'sd-402',
          semantic_key: '骨架油封压装内孔直径',
          value: 'Φ65H8',
          numeric_value: 65,
          unit: 'mm',
          category: '公差',
          confidence: 0.95,
          box_2d: [364, 684, 398, 738],
        },
        {
          id: 'sd-403',
          semantic_key: '端盖法兰总厚度',
          value: '32±0.1',
          numeric_value: 32,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.94,
          box_2d: [544, 608, 574, 668],
        },
        {
          id: 'sd-404',
          semantic_key: '法兰6个联接螺栓孔分布圆直径',
          value: 'Φ150±0.15',
          numeric_value: 150,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.95,
          box_2d: [544, 240, 574, 308],
        },
        {
          id: 'sd-405',
          semantic_key: '端盖法兰联接通孔规格与数量',
          value: '6×Φ11 均布',
          numeric_value: 11,
          unit: 'mm',
          category: '尺寸',
          confidence: 0.93,
          box_2d: [248, 360, 280, 428],
        },
        {
          id: 'sd-406',
          semantic_key: '油封压装内孔表面粗糙度',
          value: 'Ra1.6',
          numeric_value: 1.6,
          unit: 'μm',
          category: '粗糙度',
          confidence: 0.92,
          box_2d: [286, 616, 320, 660],
        },
        {
          id: 'sd-407',
          semantic_key: '端盖剖切断面全剖视图标题',
          value: 'A-A 全剖视',
          numeric_value: null,
          unit: '',
          category: '视图标识',
          confidence: 0.98,
          box_2d: [188, 590, 224, 682],
        },
      ],
      flags: {
        drawing_category: ['零件图', '铸件 · 端盖'],
        material_tags: ['HT250', '灰铸铁'],
        process_and_precision_flags: ['需时效处理', 'IT7级定位配合', '密封配合面'],
        summary: '行星减速器输出端轴承密封端盖零件图，采用HT250灰铸铁经时效处理，外圆止口Φ180h7，油封孔Φ65H8粗糙度Ra1.6，6×Φ11均布螺栓孔。',
      },
    },
  },
];

export async function buildDemoDrawingRecord(spec: DemoSpec): Promise<DrawingRecord> {
  const canvas = spec.render(spec.extraction);
  const imageDataUrl = canvas.toDataURL('image/png');
  const thumbnailDataUrl = await createThumbnailFromDataUrl(imageDataUrl, 480);
  const pdfBase64 = canvasToPdfBase64(canvas);
  const now = new Date().toISOString();

  return {
    id: spec.id,
    fileName: spec.fileName,
    sourceFormat: 'pdf',
    createdAt: now,
    updatedAt: now,
    thumbnailDataUrl,
    imageDataUrl,
    pdfBase64,
    pageCount: 1,
    extraction: structuredClone(spec.extraction),
    isDemo: true,
  };
}

export async function buildAllDemoRecords(): Promise<DrawingRecord[]> {
  const results: DrawingRecord[] = [];
  for (const spec of DEMO_SPECS) {
    results.push(await buildDemoDrawingRecord(spec));
  }
  return results;
}

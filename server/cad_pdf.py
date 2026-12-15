"""Read a LibreDWG DXF stream, write a single, searchable vector PDF to stdout."""
import io
import json
import math
import os
import random
import re
import sys
from pathlib import Path

import ezdxf
from ezdxf.addons import acadctb
from ezdxf.addons.drawing import Frontend, RenderContext, config
from ezdxf.addons.drawing.backend import Backend
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas

FONT = "DrawingSC"
PAPER_WIDTH = {"A0": 1189, "A1": 841, "A2": 594, "A3": 420, "A4": 210}


def load_font():
    candidates = [
        os.environ.get("DWG_FONT_PATH"),
        Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts/NotoSansSC-VF.ttf",
        "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf",
        "/usr/local/share/fonts/NotoSansSC-Regular.ttf",
    ]
    for path in candidates:
        if path and Path(path).is_file():
            font = TTFont(FONT, str(path))
            if ord("图") not in font.face.charToGlyph:
                raise ValueError("DWG_FONT_PATH must point to a Chinese TrueType font")
            pdfmetrics.registerFont(font)
            return
    raise FileNotFoundError("Set DWG_FONT_PATH to Noto Sans SC (TrueType)")


class Plotter(Backend):
    """ezdxf expands blocks, line patterns, hatches and dimensions into primitives."""

    def __init__(self, canvas):
        super().__init__()
        self.pdf = canvas
        self.has_content = False

    def set_background(self, color):
        pass  # White paper.

    def clear(self):
        pass

    def finalize(self):
        if not self.has_content:
            raise ValueError("No printable entities in model space")

    def draw_image(self, image_data, properties):
        pass  # Never resolve external references from an upload.

    def draw_point(self, pos, properties):
        # Dimension definition points are construction aids.
        if self.current_entity is not None and self.current_entity.dxftype() == "POINT":
            return
        self.draw_line(pos, pos, properties)

    def draw_line(self, start, end, properties):
        self.pdf.line(start.x, start.y, end.x, end.y)
        self.has_content = True

    def polyline(self, path, vertices):
        points = iter(vertices)
        first = next(points, None)
        if first is None:
            return
        path.moveTo(first.x, first.y)
        for point in points:
            path.lineTo(point.x, point.y)
        self.has_content = True

    def draw_path(self, path, properties):
        outline = self.pdf.beginPath()
        for part in path.sub_paths():
            self.polyline(outline, part.flattening(self.config.max_flattening_distance))
        self.pdf.drawPath(outline)

    def draw_filled_polygon(self, points, properties):
        area = self.pdf.beginPath()
        self.polyline(area, points.vertices())
        self.pdf.drawPath(area, stroke=0, fill=1)

    def draw_filled_paths(self, paths, properties):
        area = self.pdf.beginPath()
        for path in paths:
            for part in path.sub_paths():
                self.polyline(area, part.flattening(self.config.max_flattening_distance))
        self.pdf.drawPath(area, stroke=0, fill=1, fillMode=0)


class Drawing(Frontend):
    """Use a CJK TrueType subset for selectable text, independent of DWG SHX files."""

    def __init__(self, doc, plotter, scale, frame):
        self.plotter = plotter
        self.frame = frame
        super().__init__(RenderContext(doc, ctb=acadctb.new_ctb()), plotter, config=config.Configuration(
            color_policy=config.ColorPolicy.BLACK,
            background_policy=config.BackgroundPolicy.WHITE,
            image_policy=config.ImagePolicy.IGNORE,
            proxy_graphic_policy=config.ProxyGraphicPolicy.IGNORE,
            max_flattening_distance=0.025 * mm / scale,
            hatching_timeout=2.0,
        ))

    def label(self, content, origin, angle, height, width_factor, align, dy, fit=0.0):
        # Some MTEXT attributes retain DXF Unicode escapes after plain_text().
        content = re.sub(r"\\U\+([0-9A-Fa-f]{4})", lambda m: chr(int(m[1], 16)), content)
        content = content.replace("∅", "Φ").replace("%%c", "Φ").replace("%%C", "Φ").strip("\x00")
        if not content.strip() or height <= 0:
            return
        x = origin.x - self.frame["origin"]["x"]
        y = origin.y - self.frame["origin"]["y"]
        if not (0 <= x <= self.frame["w"] and 0 <= y <= self.frame["h"]):
            return
        pdf = self.plotter.pdf
        size = height * 1.12
        width = pdfmetrics.stringWidth(content, FONT, size)
        if width <= 0:
            return
        # Some SHX strings have both their left baseline and their centre stored.
        # Use the actual span in those cases to keep text inside table cells.
        if 0.3 < fit / width < 2.0:
            width_factor = fit / width
        # Long centred identifiers in SHX often extend outside the sheet.
        if align == 0.5 and angle % 180 == 0 and self.frame["sheet"]:
            available = 2 * (min(x, self.frame["w"] - x) - 0.009 * self.frame["w"])
            if available > height:
                width_factor = min(width_factor, available / width)
        pdf.saveState()
        pdf.translate(origin.x, origin.y)
        pdf.rotate(angle)
        pdf.scale(width_factor, 1)
        pdf.setFont(FONT, size)
        pdf.setLineWidth(0.026 * height)
        pdf.drawString(-width * align, dy + height * 0.08, content, mode=2)
        pdf.restoreState()
        self.plotter.has_content = True

    def draw_text_entity_2d(self, entity, properties):
        d = entity.dxf
        if entity.dxftype() == "ATTDEF":
            if self.parent_stack:
                return
            content = d.tag
        else:
            content = entity.plain_text()
        if entity.dxftype() == "ATTRIB" and d.flags & 1:
            return
        angle = d.rotation
        point = d.insert
        align = {1: 0.5, 2: 1, 4: 0.5}.get(d.halign, 0)
        dy = -d.height * (0.5 if d.halign == 4 else {2: 0.5, 3: 1}.get(d.valign, 0))
        fit = 0
        if d.hasattr("align_point") and (d.halign or d.valign):
            delta = d.align_point - point
            if d.halign in (3, 5):  # ALIGNED / FIT
                angle = delta.angle_deg
                fit = delta.magnitude
            else:
                point = d.align_point
                r = math.radians(angle)
                if align:
                    fit = abs(delta.x * math.cos(r) + delta.y * math.sin(r)) / align
        self.label(content, point, angle, d.height, d.width * 0.84, align, dy, fit)

    def draw_mtext_entity(self, entity, properties):
        d = entity.dxf
        lines = entity.plain_text().splitlines()
        h = d.char_height
        spacing = 1.667 * h * d.line_spacing_factor
        row, col = divmod(d.attachment_point - 1, 3)
        dy = (h + (len(lines) - 1) * spacing) * row / 2 - h
        width = re.search(r"\\W([\d.]+);", entity.text)
        factor = float(width.group(1)) * 0.74 if width else 0.86
        for i, content in enumerate(lines):
            self.label(content, d.insert, entity.get_rotation(), h, factor, col / 2, dy - i * spacing)


def render(data, frame):
    # LibreDWG writes UTF-8 for modern drawings. For pre-2007 DXF, use the
    # header's code page when the stream isn't UTF-8.
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        code = re.search(rb"\$DWGCODEPAGE\s+3\s+ANSI_(\d+)", data[:8192])
        text = data.decode("cp" + code[1].decode() if code else "gbk", errors="replace")
    doc = ezdxf.read(io.StringIO(text, newline=None))
    w, h = frame["w"], frame["h"]
    x, y = frame["origin"]["x"], frame["origin"]["y"]
    if not all(math.isfinite(v) for v in (x, y, w, h)) or min(w, h) <= 0:
        raise ValueError("Invalid drawing bounds")
    scale = PAPER_WIDTH[frame["sheet"]] * mm / w if frame["sheet"] else 594 * mm / max(w, h)
    out = io.BytesIO()
    pdf = Canvas(out, pagesize=(w * scale, h * scale), pageCompression=1, invariant=1)
    pdf.setTitle("DrawingAI")
    pdf.setCreator("DrawingAI / LibreDWG / ezdxf / ReportLab")
    pdf.scale(scale, scale)
    pdf.translate(-x, -y)
    pdf.setLineWidth(0.19 * mm / scale)
    pdf.setLineCap(1)
    pdf.setLineJoin(1)
    # ezdxf offsets hatch lines slightly to avoid coincident intersections.
    # Keep the offset reproducible between conversions of the same DWG.
    random.seed(0)
    Drawing(doc, Plotter(pdf), scale, frame).draw_layout(doc.modelspace())
    pdf.showPage()
    pdf.save()
    return out.getvalue()


if __name__ == "__main__":
    load_font()
    if sys.argv[1] == "--check":
        print("ready")
    else:
        frame = json.loads(sys.argv[1])
        sys.stdout.buffer.write(render(sys.stdin.buffer.read(), frame))

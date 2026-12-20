"""
Makes the PDF report using ReportLab.

All numbers come from the current filtered result. If something can't be
calculated it shows "Not available" with the reason.
The browser only sends chart images (PNG), which are checked first.
"""
import os
import re
import io
import base64
import datetime as dt
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import (BaseDocTemplate, CondPageBreak, Frame, Image, KeepTogether, PageTemplate,
                                Paragraph, Spacer, Table, TableStyle)

from analyzer import AnalysisError

PROJECT_TITLE = "Smart Sales Data Analytics and Business Recommendation System"
CHART_KEYS = ("trend", "category", "products", "regions", "profit", "comparison", "anomaly")
CHART_TITLES = {
    "trend": "Revenue trend", "category": "Sales by category", "products": "Top products by revenue",
    "regions": "Regional sales", "profit": "Profit analysis", "comparison": "Sales comparison (earlier vs current period)",
    "anomaly": "Daily revenue and anomaly limits",
}
MAX_IMAGE_BYTES = 3 * 1024 * 1024
MAX_IMAGE_SIDE = 4000

INK = colors.HexColor("#1f2a44")
MUTED = colors.HexColor("#6b7590")
ACCENT = colors.HexColor("#3b5bdb")
TINT = colors.HexColor("#eef1fb")
LINE = colors.HexColor("#d9deec")
OK = colors.HexColor("#2b8a3e")
ERR = colors.HexColor("#c92a2a")
WARN = colors.HexColor("#c77700")


# Fonts (a Unicode TrueType font when one is installed, otherwise built-in Helvetica)
def _find_font():
    candidates = [
        ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        ("C:\\Windows\\Fonts\\arial.ttf", "C:\\Windows\\Fonts\\arialbd.ttf"),
        ("/Library/Fonts/Arial.ttf", "/Library/Fonts/Arial Bold.ttf"),
        ("/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
    ]
    try:
        import matplotlib
        base = os.path.join(os.path.dirname(matplotlib.__file__), "mpl-data", "fonts", "ttf")
        candidates.append((os.path.join(base, "DejaVuSans.ttf"), os.path.join(base, "DejaVuSans-Bold.ttf")))
    except Exception:
        pass
    for reg, bold in candidates:
        if os.path.isfile(reg) and os.path.isfile(bold):
            return reg, bold
    return None


FONT, FONT_BOLD, UNICODE_OK = "Helvetica", "Helvetica-Bold", False
_f = _find_font()
if _f:
    try:
        pdfmetrics.registerFont(TTFont("SSA", _f[0]))
        pdfmetrics.registerFont(TTFont("SSA-Bold", _f[1]))
        FONT, FONT_BOLD, UNICODE_OK = "SSA", "SSA-Bold", True
    except Exception:
        pass


def T(value):
    """Safe text for a Paragraph: escaped, and limited to characters the font can print."""
    s = "" if value is None else str(value)
    if not UNICODE_OK:
        s = s.encode("cp1252", "replace").decode("cp1252")
    return escape(s)


def num(v, d=0):
    return "N/A" if v is None else f"{v:,.{d}f}"


def pct(v, d=1, sign=True):
    return "N/A" if v is None else (f"{v:+,.{d}f}%" if sign else f"{v:,.{d}f}%")


# Chart pictures sent by the browser
def decode_charts(raw):
    """Validate the chart pictures. Returns {key: (png_bytes, width_px, height_px)}."""
    if raw in (None, ""):
        return {}
    if not isinstance(raw, dict):
        raise AnalysisError("Chart images must be an object.")
    from PIL import Image as PILImage
    out = {}
    for key, value in raw.items():
        if key not in CHART_KEYS:
            raise AnalysisError("Unknown chart image: " + str(key)[:40])
        if value in (None, ""):
            continue
        if not isinstance(value, str) or not value.startswith("data:image/png;base64,"):
            raise AnalysisError(f"The '{key}' chart image is not a PNG.")
        try:
            data = base64.b64decode(value.split(",", 1)[1], validate=True)
        except Exception:
            raise AnalysisError(f"The '{key}' chart image is damaged.")
        if len(data) > MAX_IMAGE_BYTES:
            raise AnalysisError(f"The '{key}' chart image is too large.")
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise AnalysisError(f"The '{key}' chart image is not a PNG.")
        try:
            im = PILImage.open(io.BytesIO(data))
            im.verify()
            w, h = im.size
        except Exception:
            raise AnalysisError(f"The '{key}' chart image could not be read.")
        if not (0 < w <= MAX_IMAGE_SIDE and 0 < h <= MAX_IMAGE_SIDE):
            raise AnalysisError(f"The '{key}' chart image has an unsupported size.")
        out[key] = (data, w, h)
    return out


# Styles
def _styles():
    base = ParagraphStyle("base", fontName=FONT, fontSize=9, leading=12.5, textColor=INK, alignment=TA_LEFT)
    return {
        "base": base,
        "small": ParagraphStyle("small", parent=base, fontSize=7.8, leading=10.5, textColor=MUTED),
        "h1": ParagraphStyle("h1", parent=base, fontName=FONT_BOLD, fontSize=13.5, leading=17, spaceBefore=12, spaceAfter=5, textColor=ACCENT),
        "h2": ParagraphStyle("h2", parent=base, fontName=FONT_BOLD, fontSize=10, leading=13, spaceBefore=7, spaceAfter=3),
        "cell": ParagraphStyle("cell", parent=base, fontSize=8, leading=10),
        "cellr": ParagraphStyle("cellr", parent=base, fontSize=8, leading=10, alignment=2),
        "head": ParagraphStyle("head", parent=base, fontName=FONT_BOLD, fontSize=8, leading=10, textColor=colors.white),
        "headr": ParagraphStyle("headr", parent=base, fontName=FONT_BOLD, fontSize=8, leading=10, textColor=colors.white, alignment=2),
        "bullet": ParagraphStyle("bullet", parent=base, leftIndent=11, bulletIndent=0, spaceAfter=3),
        "na": ParagraphStyle("na", parent=base, textColor=MUTED, fontSize=8.5, backColor=TINT, borderPadding=(5, 6, 5, 6), spaceBefore=4, spaceAfter=6),
        "kv": ParagraphStyle("kv", parent=base, fontSize=8.5, leading=11),
        "kpiv": ParagraphStyle("kpiv", parent=base, fontName=FONT_BOLD, fontSize=15, leading=18),
        "kpil": ParagraphStyle("kpil", parent=base, fontSize=7.8, leading=10, textColor=MUTED),
        "kpin": ParagraphStyle("kpin", parent=base, fontSize=7.5, leading=9.5, textColor=MUTED),
    }


def _table(head, rows, widths, right_cols=(), st=None, zebra=True):
    """Header row + data rows. Cells are plain text (escaped) wrapped in Paragraphs so long text wraps."""
    data = [[Paragraph(T(h), st["headr"] if i in right_cols else st["head"]) for i, h in enumerate(head)]]
    for r in rows:
        data.append([c if not isinstance(c, (str, int, float, type(None))) else
                     Paragraph(T(c), st["cellr"] if i in right_cols else st["cell"]) for i, c in enumerate(r)])
    t = Table(data, colWidths=widths, repeatRows=1)
    style = [("BACKGROUND", (0, 0), (-1, 0), ACCENT), ("VALIGN", (0, 0), (-1, -1), "TOP"),
             ("LINEBELOW", (0, 1), (-1, -1), 0.25, LINE), ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
             ("LEFTPADDING", (0, 0), (-1, -1), 4), ("RIGHTPADDING", (0, 0), (-1, -1), 4)]
    if zebra:
        style += [("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, TINT])]
    t.setStyle(TableStyle(style))
    return t


# Page furniture: header line and "Page X of Y" footer
class _NumberedCanvas(rl_canvas.Canvas):
    footer_text = ""

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self._saved = []

    def showPage(self):
        self._saved.append(dict(self.__dict__))
        self._startPage()

    def save(self):
        total = len(self._saved)
        for state in self._saved:
            self.__dict__.update(state)
            self._decorate(total)
            super().showPage()
        super().save()

    def _decorate(self, total):
        w, h = A4
        self.setStrokeColor(LINE)
        self.setLineWidth(0.5)
        self.line(18 * mm, 14 * mm, w - 18 * mm, 14 * mm)
        self.setFont(FONT, 7.5)
        self.setFillColor(MUTED)
        self.drawString(18 * mm, 9.5 * mm, self.footer_text[:110])
        self.drawRightString(w - 18 * mm, 9.5 * mm, f"Page {self._pageNumber} of {total}")
        if self._pageNumber > 1:
            self.drawString(18 * mm, h - 10 * mm, "Sales Business Report")
        self.setFillColor(ACCENT)
        self.rect(0, h - 3 * mm, w, 3 * mm, stroke=0, fill=1)


# The report
def build_pdf(result, charts, meta, out_path):
    st = _styles()
    W, H = A4
    margin = 18 * mm
    cw = W - 2 * margin  # content width
    k = result["kpis"]
    caps = result["capabilities"]
    story = []
    now = dt.datetime.now()

    class Canvas(_NumberedCanvas):
        footer_text = f"{meta['dataset_name']}  |  generated {now:%Y-%m-%d %H:%M}"

    doc = BaseDocTemplate(out_path, pagesize=A4, leftMargin=margin, rightMargin=margin, topMargin=17 * mm, bottomMargin=19 * mm,
                          title="Sales Business Report - " + meta["dataset_name"], author="SALES ANALYTICS AND BUSINESS INTELLIGENCE",
                          subject="Business report generated from the uploaded sales data")
    doc.addPageTemplates([PageTemplate(id="p", frames=[Frame(margin, 19 * mm, cw, H - 36 * mm, id="f", leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)])])

    def h1(text):
        story.append(CondPageBreak(60 * mm))
        story.append(Paragraph(T(text), st["h1"]))

    def h2(text):
        story.append(CondPageBreak(38 * mm))  # never leave a sub-heading alone at the bottom of a page
        story.append(Paragraph(T(text), st["h2"]))

    def na(text):
        story.append(Paragraph("Not available: " + T(text), st["na"]))

    def para(text, style="base"):
        story.append(Paragraph(T(text), st[style]))

    def chart(key, note_if_missing=True):
        """Insert the picture of a chart, or say why it is missing."""
        title = CHART_TITLES[key]
        if key not in charts:
            if note_if_missing:
                story.append(Paragraph(f"Chart '{T(title)}' was not included (the chart was not on screen or has no data for this selection).", st["small"]))
            return
        data, w, h = charts[key]
        width = cw
        height = width * h / w
        if height > 78 * mm:  # keep tall pictures on the page
            height = 78 * mm
            width = height * w / h
        img = Image(io.BytesIO(data), width=width, height=height)
        img.hAlign = "CENTER"
        story.append(KeepTogether([Paragraph(T(title), st["h2"]), img, Spacer(1, 4)]))

    # Title block
    band = Table([[Paragraph("Sales Business Report", ParagraphStyle("t", fontName=FONT_BOLD, fontSize=22, leading=26, textColor=colors.white))],
                  [Paragraph(T(PROJECT_TITLE), ParagraphStyle("t2", fontName=FONT, fontSize=9, leading=12, textColor=colors.HexColor("#dbe4ff")))]],
                 colWidths=[cw])
    band.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), ACCENT), ("LEFTPADDING", (0, 0), (-1, -1), 12), ("TOPPADDING", (0, 0), (0, 0), 14),
                              ("BOTTOMPADDING", (0, 1), (-1, 1), 12), ("TOPPADDING", (0, 1), (-1, 1), 0), ("BOTTOMPADDING", (0, 0), (0, 0), 2)]))
    story += [band, Spacer(1, 8)]

    filt_lines = meta["filter_lines"]
    scope = [("Dataset", meta["dataset_name"]), ("Report generated", f"{now:%d %B %Y, %H:%M}"),
             ("Rows in this report", f"{meta['rows_filtered']:,} of {meta['rows_total']:,} analysed rows"
              + ("" if filt_lines else " (no filters applied: full dataset)")),
             ("Data period in this report", f"{k['date_from']} to {k['date_to']}" if k.get("date_from") else "Not available (no valid date column)")]
    for i, line in enumerate(filt_lines):
        scope.append(("Filter applied" if i == 0 else "", line))
    sc = Table([[Paragraph(T(a), ParagraphStyle("k", parent=st["kv"], fontName=FONT_BOLD)), Paragraph(T(b), st["kv"])] for a, b in scope],
               colWidths=[38 * mm, cw - 38 * mm])
    sc.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.5, LINE), ("BACKGROUND", (0, 0), (-1, -1), TINT), ("VALIGN", (0, 0), (-1, -1), "TOP"),
                            ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]))
    story.append(sc)

    # 1. Dataset summary
    q = meta["quality_full"]
    h1("1. Dataset summary")
    names = {"order_id": "Order ID", "date": "Date", "product": "Product", "category": "Category", "region": "Region", "customer": "Customer",
             "quantity": "Quantity", "unit_price": "Unit price", "revenue": "Revenue", "cost": "Cost", "profit": "Profit", "discount": "Discount"}
    mapped = ", ".join(f"{names.get(f, f)} = '{c}'" for f, c in meta["mapping"].items())
    rows = [("Rows in the uploaded file", f"{q['rows_uploaded']:,}"), ("Rows analysed after cleaning", f"{q['rows_analyzed']:,}"),
            ("Duplicate rows found", f"{q['duplicates_found']:,}"), ("Revenue source", q.get("revenue_source") or "N/A"),
            ("Profit source", q.get("profit_source") or "Not available (no profit or cost column)"),
            ("Columns used", mapped)]
    if k.get("unique_products") is not None:
        rows.append(("Distinct products in this report", f"{k['unique_products']:,}"))
    if k.get("unique_customers") is not None:
        rows.append(("Distinct customers in this report", f"{k['unique_customers']:,}"))
    if k.get("total_quantity") is not None:
        rows.append(("Units sold in this report", f"{k['total_quantity']:,.0f}"))
    story.append(_table(["Item", "Value"], rows, [55 * mm, cw - 55 * mm], st=st))
    missing = [v["note"] for key, v in caps.items() if not v["available"] and key not in ("orders",)]
    if missing:
        story.append(Spacer(1, 3))
        para("Analyses not possible with this data: " + " ".join(missing), "small")

    # 2. KPIs
    h1("2. Main KPIs")
    cmp_m = (result.get("comparison") or {}).get("month") or {}
    dq = result.get("data_quality") or {}
    dq_after = (dq.get("after") or {})

    def tile(label, value, note="", color=INK):
        return [Paragraph(T(label), st["kpil"]),
                Paragraph(T(value), ParagraphStyle("v", parent=st["kpiv"], textColor=color)),
                Paragraph(T(note), st["kpin"])]

    if cmp_m.get("available") and cmp_m["growth"].get("revenue_pct") is not None:
        g = cmp_m["growth"]["revenue_pct"]
        growth = tile("Revenue growth", pct(g), f"{cmp_m['current_label']} vs {cmp_m['previous_label']}", OK if g > 1 else ERR if g < -1 else INK)
    else:
        reason = cmp_m.get("reason") or "needs a prior period with revenue"
        growth = tile("Revenue growth", "N/A", "Not available: " + reason)
    profit = (tile("Total profit", num(k["total_profit"]), f"Margin {pct(k['profit_margin_pct'], 1, False)}") if k.get("total_profit") is not None
              else tile("Total profit", "N/A", "Not available: no profit or cost data"))
    score = dq_after.get("score")
    quality_tile = (tile("Data quality score", f"{score:.1f} / 100", (dq_after.get("band") or "") + " (whole file)") if score is not None
                    else tile("Data quality score", "N/A", "Could not be calculated"))
    tiles = [tile("Total revenue", num(k["total_revenue"])), tile("Total orders", num(k["total_orders"]), k.get("orders_note", "")),
             tile("Average order value", num(k["average_order_value"], 2)), profit, growth, quality_tile]
    grid = Table([tiles[:3], tiles[3:]], colWidths=[cw / 3] * 3)
    grid.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.5, LINE), ("INNERGRID", (0, 0), (-1, -1), 0.5, LINE), ("BACKGROUND", (0, 0), (-1, -1), TINT),
                              ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 6), ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
                              ("LEFTPADDING", (0, 0), (-1, -1), 8)]))
    story.append(grid)

    # 3. Data quality
    h1("3. Data quality")
    if dq_after.get("score") is not None:
        b = dq["before"]
        para(f"Score before cleaning: {b['score']:.1f}/100 ({b['band']}).  Score after cleaning: {dq_after['score']:.1f}/100 ({dq_after['band']}).  "
             "The score describes the whole uploaded file and does not change with the dashboard filters.")
        rows = []
        for cb, ca in zip(b["checks"], dq_after["checks"]):
            cell = lambda c: (f"{c['points']:.1f} / {c['max_points']}" if c["applicable"] else "n/a")
            rows.append((cb["name"], cell(cb), cell(ca), cb["reason"] if cb["applicable"] else (cb.get("detail") or "No column to check.")))
        story.append(Spacer(1, 3))
        story.append(_table(["Check", "Before", "After", "What was found"], rows, [38 * mm, 18 * mm, 18 * mm, cw - 74 * mm], right_cols=(1, 2), st=st))
        sug = (dq.get("suggestions") or [])[:4]
        if sug:
            h2("Suggestions to improve data quality")
            for s in sug:
                story.append(Paragraph(f"<b>{T(s['check'])}:</b> {T(s['text'])}", st["bullet"], bulletText="\u2022" if UNICODE_OK else "-"))
    else:
        na("the data quality score could not be calculated for this file.")

    # 4. Sales comparison & trend
    h1("4. Sales trend and comparison")
    chart("trend")
    comp = result.get("comparison")
    if comp:
        for key, title in (("month", "Latest complete month vs previous month"), ("year", "Latest year vs previous year")):
            c = comp.get(key) or {}
            h2(title)
            if not c.get("available"):
                na(c.get("reason") or "not enough data for this comparison.")
                continue
            rows = []
            for label, mk, d in (("Revenue", "revenue", 0), ("Orders", "orders", 0), ("Profit", "profit", 0), ("Average order value", "aov", 2)):
                if c["current"].get(mk) is None:
                    continue
                trend = {"positive": "Up", "negative": "Down", "flat": "Flat"}.get(c["trend"].get(mk), "N/A")
                rows.append((label, num(c["previous"][mk], d), num(c["current"][mk], d), pct(c["growth"].get(mk + "_pct")), trend))
            story.append(_table(["Metric", c["previous_label"], c["current_label"], "Growth", "Trend"], rows,
                                [38 * mm, 36 * mm, 36 * mm, 28 * mm, cw - 138 * mm], right_cols=(1, 2, 3), st=st))
            for n in c.get("notes", [])[:2]:
                para(n, "small")
        chart("comparison")
        for n in comp.get("notes", [])[:1]:
            para(n, "small")
    else:
        na("sales comparison needs a valid date column.")

    # 5. Top products
    h1("5. Top products")
    pa = result.get("product_analysis")
    if pa and pa.get("available"):
        chart("products")
        hasp = pa["top"][0].get("profit") is not None
        head = ["#", "Product", "Revenue", "Share %", "Cum. %"] + (["Profit", "Margin %"] if hasp else [])
        rows = [[str(p["rank"]), p["name"], num(p["revenue"]), num(p["share_pct"], 1), num(p["cumulative_pct"], 1)] +
                ([num(p["profit"]), num(p["margin_pct"], 1)] if hasp else []) for p in pa["top"]]
        widths = [8 * mm, 56 * mm, 25 * mm, 18 * mm, 18 * mm] + ([25 * mm, 20 * mm] if hasp else [])
        widths[1] += cw - sum(widths)
        story.append(_table(head, rows, widths, right_cols=tuple(i for i in range(len(head)) if i != 1), st=st))
        c = pa.get("concentration") or {}
        if c.get("explanation"):
            para(c["explanation"], "small")
        if pa.get("bottom"):
            h2("Lowest revenue products")
            rows = [[str(p["rank"]), p["name"], num(p["revenue"]), num(p["share_pct"], 1)] for p in pa["bottom"][:5]]
            story.append(_table(["#", "Product", "Revenue", "Share %"], rows, [8 * mm, cw - 62 * mm, 28 * mm, 26 * mm], right_cols=(0, 2, 3), st=st))
    else:
        na((pa or {}).get("reason") or caps["products"]["note"])

    # 6. Category performance
    h1("6. Category performance")
    ca = result.get("category_analysis")
    if ca and ca.get("available"):
        chart("category")
        hasm = any(x.get("margin_pct") is not None for x in ca["items"])
        hasc = any(x.get("recent_change_pct") is not None for x in ca["items"])
        band = {"best": "Best", "low": "Low", "middle": "Middle"}
        head = ["#", "Category", "Revenue", "Share %"] + (["Margin %"] if hasm else []) + (["Recent change"] if hasc else []) + ["Band"]
        rows = [[str(x["rank"]), x["name"], num(x["revenue"]), num(x["share_pct"], 1)] + ([num(x.get("margin_pct"), 1)] if hasm else []) +
                ([pct(x.get("recent_change_pct"))] if hasc else []) + [band.get(x["band"], x["band"])] for x in ca["items"][:15]]
        widths = [8 * mm, 0, 25 * mm, 18 * mm] + ([20 * mm] if hasm else []) + ([24 * mm] if hasc else []) + [18 * mm]
        widths[1] = cw - sum(widths)
        story.append(_table(head, rows, widths, right_cols=tuple(i for i in range(2, len(head) - 1)), st=st))
        if len(ca["items"]) > 15:
            para(f"Showing the top 15 of {len(ca['items'])} categories.", "small")
        attn = [f"{x['name']}: {'; '.join(x['needs_attention'])}" for x in ca["items"] if x.get("needs_attention")][:4]
        for a in attn:
            para(a, "small")
        if hasm:
            chart("profit", note_if_missing=False)
    else:
        na((ca or {}).get("reason") or caps["categories"]["note"])
    if not caps["profit"]["available"]:
        h2("Profit analysis")
        na(caps["profit"]["note"])

    # 7. Regional performance
    h1("7. Regional performance")
    if result.get("regions"):
        chart("regions")
        hasp = result["regions"][0].get("profit") is not None
        head = ["#", "Region", "Revenue", "Share %"] + (["Profit", "Margin %"] if hasp else [])
        rows = [[str(i + 1), r["name"], num(r["revenue"]), num(r["share_pct"], 1)] + ([num(r.get("profit")), num(r.get("margin_pct"), 1)] if hasp else [])
                for i, r in enumerate(result["regions"][:15])]
        widths = [8 * mm, 0, 28 * mm, 20 * mm] + ([28 * mm, 22 * mm] if hasp else [])
        widths[1] = cw - sum(widths)
        story.append(_table(head, rows, widths, right_cols=tuple(i for i in range(2, len(head))), st=st))
        if len(result["regions"]) > 15:
            para(f"Showing the top 15 of {len(result['regions'])} regions.", "small")
    else:
        na(caps["regions"]["note"])

    # 8. Anomalies
    h1("8. Anomalies")
    an = result.get("anomalies")
    if an and an.get("available") is not False:
        counts = an.get("counts") or {}
        para("Flagged: " + ", ".join(f"{n} x {t}" for t, n in counts.items()) + "." if counts else "No unusual values were found by the rules used.")
        chart("anomaly")
        items = (an.get("items") or [])[:12]
        if items:
            rows = [[x["type"], x["when"], x["item"], num(x["actual"]),
                     (f"{num(x['expected_low'])} to {num(x['expected_high'])}" if x.get("expected_low") is not None else f"Baseline {num(x.get('baseline'))}")]
                    for x in items]
            story.append(_table(["Type", "When", "Related to", "Actual", "Expected"], rows, [40 * mm, 26 * mm, 40 * mm, 24 * mm, cw - 130 * mm],
                                right_cols=(3,), st=st))
            if len(an["items"]) > 12:
                para(f"Showing 12 of {len(an['items'])} flagged items. The Excel export lists all of them.", "small")
        para("A flag only means 'unusual compared with the rest of this data'. It can be caused by a promotion, season, bulk order or a data-entry "
             "mistake. Verify with business records before acting.", "small")
    else:
        na((an or {}).get("reason") or "anomaly detection could not run for this selection.")

    # 9. Insights
    h1("9. Business insights")
    bullet = "\u2022" if UNICODE_OK else "-"
    for t in result.get("insights") or []:
        story.append(Paragraph(T(t), st["bullet"], bulletText=bullet))
    if not result.get("insights"):
        na("no insights could be generated for this selection.")

    # 10. Recommendations
    h1("10. Recommendations")
    smart = result.get("smart_recommendations") or []
    if smart:
        for x in smart[:12]:
            colour = {"High": "#c92a2a", "Medium": "#c77700", "Low": "#2b8a3e"}.get(x["priority"], "#6b7590")
            story.append(KeepTogether([Paragraph(
                f"<font color='{colour}'><b>[{T(x['priority'])}]</b></font> <b>{T(x['title'])}</b> <font color='#6b7590'>({T(x['area'])})</font><br/>"
                f"{T(x['recommendation'])}<br/><font color='#6b7590' size='8'>Why: {T(x['reason'])}</font>", st["bullet"], bulletText=bullet)]))
    elif result.get("recommendations"):
        for t in result["recommendations"]:
            story.append(Paragraph(T(t), st["bullet"], bulletText=bullet))
    else:
        na("no recommendations could be generated from the available columns.")

    # 11. Deep dive
    dp = result.get("deep") or {}
    if dp:
        h1("11. Deep dive")
        sm = dp.get("summary") or {}
        if sm.get("health"):
            h = sm["health"]
            para(f"Business health score: {num(h['score'])} / 100 (" + ", ".join(f"{p['name']} {num(p['score'])}" for p in h["parts"]) + "). " + h["method"], "small")
        for l in sm.get("lines") or []:
            story.append(Paragraph(T(l["text"]), st["bullet"], bulletText=bullet))
        cu = dp.get("customers") or {}
        if cu.get("available"):
            h2("Customer segments (RFM)")
            para(f"{num(cu['total_customers'])} customers; {num(cu['repeat_rate_pct'], 1)}% bought more than once; the top 10% of customers bring {num(cu['top10pct_share'], 1)}% of revenue.", "small")
            rows = [[x["segment"], num(x["customers"]), num(x["revenue_pct"], 1) + "%", num(x["avg_recency_days"]), x["advice"]] for x in cu["segments"]]
            story.append(_table(["Segment", "Customers", "Revenue", "Days since", "What to do"], rows, [32 * mm, 20 * mm, 18 * mm, 18 * mm, cw - 88 * mm], right_cols=(1, 2, 3), st=st))
        fc = dp.get("forecast") or {}
        if fc.get("available"):
            h2("Revenue forecast (next 3 months)")
            rows = [[x["label"], num(x["revenue"]), num(x["low"]) + " - " + num(x["high"])] for x in fc["forecast"]]
            story.append(_table(["Month", "Forecast revenue", "Likely range (~80%)"], rows, [30 * mm, 45 * mm, cw - 75 * mm], right_cols=(1,), st=st))
            para(fc["method"] + (f" Back-test error on the last 3 known months: about {num(fc['backtest_mape_pct'], 1)}%." if fc.get("backtest_mape_pct") is not None else ""), "small")
        ab = dp.get("abc") or {}
        if ab.get("available"):
            h2("ABC product classes")
            rows = [[x["class"], num(x["products"]), num(x["revenue_pct"], 1) + "%", ", ".join(x["examples"][:3])] for x in ab["classes"]]
            story.append(_table(["Class", "Products", "Revenue", "Examples"], rows, [16 * mm, 24 * mm, 24 * mm, cw - 64 * mm], right_cols=(1, 2), st=st))
        di = dp.get("discounts") or {}
        if di.get("available"):
            h2("Discount impact")
            has_m = any(b.get("margin_pct") is not None for b in di["bands"])
            rows = [[b["band"], num(b["revenue_pct"], 1) + "%"] + ([num(b.get("margin_pct"), 1) + "%"] if has_m else []) for b in di["bands"]]
            story.append(_table(["Discount", "Revenue"] + (["Margin"] if has_m else []), rows, [40 * mm, 30 * mm] + ([30 * mm] if has_m else []), right_cols=(1, 2), st=st))
            if di.get("finding"):
                para(di["finding"], "small")

    story.append(Spacer(1, 10))
    para("About this report: every figure is calculated from the uploaded file for the filters listed on the first page, using fixed, documented "
         "rules. Recommendations are rule-based first-pass aids, not final business decisions. Amounts are in the currency used in the uploaded file.", "small")

    doc.build(story, canvasmaker=Canvas)
    return out_path

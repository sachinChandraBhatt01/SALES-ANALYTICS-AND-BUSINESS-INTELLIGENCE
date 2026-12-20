"""Generates the ER diagram (public/img/er-diagram.svg and docs/er-diagram.svg).   python docs/make_er_diagram.py"""
import os
W = 210
T = {  # name: (x, y, color, [(column, tag)])
 "sessions":     (20, 20, "acc", [("session_hash", "PK"), ("user_id", "FK"), ("remember_me", ""), ("last_seen_at", "")]),
 "activity_log": (260, 20, "acc", [("log_id", "PK"), ("user_id", "FK"), ("action_type", ""), ("created_at", "")]),
 "file_access":  (500, 20, "acc", [("file_name", "PK"), ("user_id", "FK"), ("created_at", "")]),
 "users":        (260, 175, "acc", [("user_id", "PK"), ("full_name", ""), ("email", "UQ"), ("password_hash", ""), ("created_at", "")]),
 "datasets":     (260, 340, "core", [("dataset_id", "PK"), ("user_id", "FK"), ("name", ""), ("rows_analyzed", ""), ("column_mapping", "JSONB"), ("quality_report", "JSONB"), ("run_count", "")]),
 "analysis_runs": (20, 340, "save", [("run_id", "PK"), ("dataset_id", "FK"), ("user_id", "FK"), ("run_type", ""), ("filters", "JSONB"), ("total_revenue", ""), ("health_score", "")]),
 "run_insights": (20, 545, "save", [("insight_id", "PK"), ("run_id", "FK"), ("kind", ""), ("body", "")]),
 "reports":      (500, 340, "save", [("report_id", "PK"), ("dataset_id", "FK"), ("user_id", "FK"), ("file_type", ""), ("file_size", "")]),
 "report_files": (500, 510, "save", [("report_id", "PK/FK"), ("content", "BYTEA")]),
 "deleted_datasets_log": (740, 175, "acc", [("log_id", "PK"), ("dataset_id", ""), ("name", ""), ("deleted_at", "")]),
 "sales":        (260, 545, "fact", [("sale_id", "PK"), ("dataset_id", "FK"), ("order_ref", ""), ("order_date", ""), ("product_id", "FK"), ("category_id", "FK"), ("region_id", "FK"), ("customer_id", "FK"), ("quantity", ""), ("unit_price", ""), ("revenue", ""), ("profit", ""), ("is_return", "GEN")]),
 "products":     (20, 885, "dim", [("product_id", "PK"), ("dataset_id", "FK"), ("name", "")]),
 "categories":   (260, 885, "dim", [("category_id", "PK"), ("dataset_id", "FK"), ("name", "")]),
 "regions":      (500, 885, "dim", [("region_id", "PK"), ("dataset_id", "FK"), ("name", "")]),
 "customers":    (740, 885, "dim", [("customer_id", "PK"), ("dataset_id", "FK"), ("name", "")]),
}
COL = {"acc": ("#e0e7ff", "#4338ca"), "core": ("#fde68a", "#92400e"), "save": ("#d1fae5", "#047857"), "fact": ("#fecaca", "#b91c1c"), "dim": ("#e0f2fe", "#0369a1")}
RH, HH = 18, 28
def h(n): return HH + RH * len(T[n][3]) + 6
def top(n): x, y = T[n][:2]; return (x + W / 2, y)
def bot(n): x, y = T[n][:2]; return (x + W / 2, y + h(n))
def left(n): x, y = T[n][:2]; return (x, y + h(n) / 2)
def right(n): x, y = T[n][:2]; return (x + W, y + h(n) / 2)
out = []
def line(a, b, parent, child, dashed=False, mid=None):
    (x1, y1), (x2, y2) = a, b
    my = mid if mid is not None else (y1 + y2) / 2
    d = f"M{x1:.0f},{y1:.0f} L{x1:.0f},{my:.0f} L{x2:.0f},{my:.0f} L{x2:.0f},{y2:.0f}" if abs(x1 - x2) > 1 and abs(y1 - y2) > 1 else f"M{x1:.0f},{y1:.0f} L{x2:.0f},{y2:.0f}"
    out.append(f'<path d="{d}" fill="none" stroke="#64748b" stroke-width="1.6"{" stroke-dasharray=\"5 4\"" if dashed else ""}/>')
    out.append(f'<text x="{x1 + 5:.0f}" y="{y1 + (14 if y2 > y1 else -6):.0f}" font-size="11" fill="#334155" font-weight="700">1</text>')
    out.append(f'<text x="{x2 + 5:.0f}" y="{y2 + (-6 if y2 > y1 else 14):.0f}" font-size="11" fill="#334155" font-weight="700">N</text>')
for n in ("sessions", "activity_log", "file_access"): line(top("users"), bot(n), "users", n, mid=150) if False else None
# users 1:N sessions / activity_log / file_access  (parents are below, so draw from users top up to the box bottoms)
for n in ("sessions", "activity_log", "file_access"):
    (x1, y1), (x2, y2) = top("users"), bot(n)
    my = 152
    out.append(f'<path d="M{x1:.0f},{y1:.0f} L{x1:.0f},{my} L{x2:.0f},{my} L{x2:.0f},{y2:.0f}" fill="none" stroke="#64748b" stroke-width="1.6"/>')
    out.append(f'<text x="{x1 + 5:.0f}" y="{y1 - 5:.0f}" font-size="11" fill="#334155" font-weight="700">1</text><text x="{x2 + 5:.0f}" y="{y2 + 14:.0f}" font-size="11" fill="#334155" font-weight="700">N</text>')
line(bot("users"), top("datasets"), "users", "datasets")
line(left("datasets"), right("analysis_runs"), "datasets", "analysis_runs")
line(bot("analysis_runs"), top("run_insights"), "analysis_runs", "run_insights")
line(right("datasets"), left("reports"), "datasets", "reports")
line(bot("reports"), top("report_files"), "reports", "report_files")
line(bot("datasets"), top("sales"), "datasets", "sales")
for n in ("products", "categories", "regions", "customers"):
    (x1, y1), (x2, y2) = bot("sales"), top(n)
    my = y1 + 32
    out.append(f'<path d="M{x1:.0f},{y1:.0f} L{x1:.0f},{my:.0f} L{x2:.0f},{my:.0f} L{x2:.0f},{y2:.0f}" fill="none" stroke="#64748b" stroke-width="1.6"/>')
    out.append(f'<text x="{x2 + 5:.0f}" y="{y2 - 6:.0f}" font-size="11" fill="#334155" font-weight="700">1</text>')
out.append(f'<text x="{bot("sales")[0] + 6:.0f}" y="{bot("sales")[1] + 22:.0f}" font-size="11" fill="#334155" font-weight="700">1 per dimension row, N sales</text>')
# dashed: deleted_datasets_log is an audit trail without foreign keys
(x1, y1) = (T["datasets"][0] + W, T["datasets"][1] + 8); (x2, y2) = left("deleted_datasets_log")
out.append(f'<path d="M{x1:.0f},{y1:.0f} L{x1 + 20:.0f},{y1:.0f} L{x1 + 20:.0f},{y2:.0f} L{x2:.0f},{y2:.0f}" fill="none" stroke="#94a3b8" stroke-width="1.4" stroke-dasharray="5 4"/>')
out.append(f'<text x="{x2 - 118:.0f}" y="{y2 - 6:.0f}" font-size="10" fill="#64748b">written by a trigger</text>')

for n, (x, y, c, cols) in T.items():
    fill, stroke = COL[c]
    out.append(f'<g><rect x="{x}" y="{y}" width="{W}" height="{h(n)}" rx="8" fill="#ffffff" stroke="{stroke}" stroke-width="1.6"/>')
    out.append(f'<path d="M{x},{y + 8} a8,8 0 0 1 8,-8 h{W - 16} a8,8 0 0 1 8,8 v{HH - 8} h-{W} z" fill="{fill}"/>')
    out.append(f'<text x="{x + 10}" y="{y + 19}" font-size="13" font-weight="700" fill="{stroke}">{n}</text>')
    for i, (cn, tag) in enumerate(cols):
        yy = y + HH + RH * i + 14
        out.append(f'<text x="{x + 10}" y="{yy}" font-size="11.5" fill="#1e293b" font-family="ui-monospace,Menlo,Consolas,monospace">{cn}</text>')
        if tag:
            tc = {"PK": "#b45309", "FK": "#0369a1", "UQ": "#047857"}.get(tag.split("/")[0], "#64748b")
            out.append(f'<text x="{x + W - 10}" y="{yy}" font-size="10" font-weight="700" fill="{tc}" text-anchor="end">{tag}</text>')
    out.append("</g>")
legend = [("acc", "Accounts and logs"), ("core", "Dataset"), ("fact", "Fact table"), ("dim", "Dimension tables"), ("save", "Saved analyses and reports")]
lx = 20
for k, label in legend:
    out.append(f'<rect x="{lx}" y="1000" width="14" height="14" rx="3" fill="{COL[k][0]}" stroke="{COL[k][1]}"/><text x="{lx + 20}" y="1012" font-size="11.5" fill="#334155">{label}</text>')
    lx += 30 + 7 * len(label)
out.append('<text x="20" y="1038" font-size="11" fill="#64748b">1 = one, N = many.  PK primary key, FK foreign key, UQ unique, GEN generated column.</text>')
out.append('<text x="20" y="1054" font-size="11" fill="#64748b">The dimension tables and sales also carry dataset_id. Deleting a dataset cascades to every child table.</text>')
svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 980 1070" width="980" height="1070" font-family="Inter,Segoe UI,Arial,sans-serif" role="img" aria-label="Entity relationship diagram"><rect width="980" height="1070" fill="#f8fafc" rx="14"/><text x="20" y="14" font-size="0">ER diagram</text>' + "".join(out) + "</svg>"
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for p in ("public/img/er-diagram.svg", "docs/er-diagram.svg"):
    open(os.path.join(root, p), "w", encoding="utf-8").write(svg)
print("ER diagram written")

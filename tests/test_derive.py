"""Tests for calculated fields and extra metrics (analytics/derive.py)."""
import os, sys, tempfile
import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "analytics"))
from analyzer import analyze, analyze_clean, export_excel, suggest_mapping, AnalysisError

passed = failed = 0


def check(name, ok):
    global passed, failed
    passed += bool(ok)
    failed += not ok
    print(("PASS  " if ok else "FAIL  ") + name)


def run(data):
    df = pd.DataFrame(data).astype(object)
    mapping = suggest_mapping(df.astype(str).where(df.notna(), None))
    result, clean = analyze(df, mapping)
    return result, clean, mapping


def status(result):
    return {r["field"]: r["status"] for r in result["quality"]["field_sources"]}


base = {"Order ID": ["A", "B", "C", "D", "E", "F"], "Product": ["Pen", "Pen", "Desk", "Desk", "Pen", "Desk"],
        "Quantity": [2, 3, 1, 4, 5, 2], "Unit Price": [10, 10, 200, 200, 10, 200]}

# 1. cost per unit gives total cost and profit
r, c, m = run({**base, "Unit Cost": [6, 6, 150, 150, 6, 150]})
rev = np.array(base["Quantity"]) * np.array(base["Unit Price"])
cost = np.array(base["Quantity"]) * np.array([6, 6, 150, 150, 6, 150])
check("unit cost column is detected (not mistaken for unit price)", m["unit_cost"] == "Unit Cost" and m["unit_price"] == "Unit Price")
check("revenue = quantity x price", r["kpis"]["total_revenue"] == rev.sum())
check("total cost = unit cost x quantity", np.allclose(c["cost"], cost))
check("profit = revenue - cost", r["kpis"]["total_profit"] == (rev - cost).sum())
check("fields are marked as calculated", status(r)["profit"] == "calculated" and status(r)["cost"] == "calculated" and status(r)["quantity"] == "file")
extra = {x["label"]: x["value"] for x in r["extra_metrics"]}
check("average selling price matches", extra["Average selling price"] == round(rev.sum() / sum(base["Quantity"]), 2))
check("markup on cost matches", extra["Markup on cost"] == round((rev - cost).sum() / cost.sum() * 100, 2))

# 2. revenue from cost + profit
r, c, _ = run({"Product": list("abc"), "Total Cost": [5, 6, 7], "Profit": [1, 2, 3]})
check("revenue = cost + profit", r["kpis"]["total_revenue"] == 24)

# 3. discount: net revenue is detected and used to fill the gap
disc = [0, 10, 10, 20, 0, 5]
net = [float(v) for v in rev * (1 - np.array(disc) / 100)]
gappy = list(net); gappy[3] = None
r, c, _ = run({**base, "Discount": disc, "Sales": gappy})
check("missing revenue filled after discount", np.isclose(c["revenue"].iloc[3], net[3]))
check("discount style detected", r["quality"]["discount_style"] == "net")
amount = {x["label"]: x["value"] for x in r["extra_metrics"]}["Discount amount given"]
check("discount amount matches", np.isclose(amount, (rev - np.array(net)).sum(), atol=0.01))

# 4. discount: file where revenue does not take the discount off
gappy = [float(v) for v in rev]; gappy[3] = None
r, c, _ = run({**base, "Discount": disc, "Sales": gappy})
check("gross style: gap filled without discount", c["revenue"].iloc[3] == rev[3])

# 5. do not guess when the formula doesn't match the file (for example tax is included)
taxed = [float(v) * f for v, f in zip(rev, [1.18, 1.05, 1.28, 1.12, 1.18, 1.05])]; taxed[0] = None
r, c, _ = run({**base, "Sales": taxed})
check("formula not matching: row is not invented", len(c) == 5 and np.isclose(c["revenue"].sum(), sum(taxed[1:])))

# 6. file values are never overwritten
r, c, _ = run({**base, "Sales": list(rev), "Total Cost": [1] * 6, "Profit": [0] * 6})
check("existing profit is kept, and the mismatch is reported", c["profit"].sum() == 0 and any("not equal to revenue - cost" in s for s in r["quality"]["steps"]))

# 7. quantity only when it gives whole numbers
r, c, _ = run({"Product": list("abcd"), "Unit Price": [10, 10, 10, 10], "Sales": [20, 30, 10, 50]})
check("quantity calculated from revenue / price", c["quantity"].tolist() == [2, 3, 1, 5])
r, c, _ = run({"Product": list("abcd"), "Unit Price": [10, 10, 10, 10], "Sales": [23.5, 31.7, 14.2, 55.1]})
check("quantity not made up when results are not whole", "quantity" not in c and status(r)["quantity"] == "missing")

# 8. unit price, including zero quantity
r, c, _ = run({"Product": list("abc"), "Quantity": [2, 0, 4], "Sales": [20, 5, 40]})
check("unit price = revenue / quantity, zero quantity left empty", c["unit_price"].iloc[0] == 10 and pd.isna(c["unit_price"].iloc[1]))

# 9. category from the same product, only when it is clear
r, c, _ = run({"Product": ["Pen", "Pen", "Box", "Box", "Box"], "Category": ["Stationery", None, "A", "B", None], "Sales": [1, 2, 3, 4, 5]})
check("clear category is filled", c["category"].iloc[1] == "Stationery")
check("unclear category stays empty", pd.isna(c["category"].iloc[4]))

# 10. only revenue: works, and nothing extra is invented
r, c, _ = run({"Sales": [5, 6, 7]})
check("revenue-only file works", r["kpis"]["total_revenue"] == 18 and r["kpis"]["total_profit"] is None)
check("no profit or quantity metrics without data", not [x for x in r["extra_metrics"] if "rofit" in x["label"] or "Units" in x["label"]])
try:
    run({"Product": ["a"], "Quantity": [1]}); ok = False
except AnalysisError:
    ok = True
check("clear error when revenue cannot be found", ok)

# 11. what is saved (rounded to 4 decimals, like the database) gives the same result again
r, c, m = run({"Product": list("abcd"), "Quantity": [3, 7, 9, 6], "Sales": [10, 20, 40, 50], "Total Cost": [4, 9, 11, 13]})
keep = set(k for k, v in m.items() if v) | {"revenue"} | set(r["quality"]["derived_fields"])
again = c[[x for x in c.columns if x in keep]].copy()
check("all calculated columns are kept when a dataset is re-opened", set(again.columns) == set(c.columns))
r2 = analyze_clean(again.round(4), r["quality"], m, data_quality=r["data_quality"])
check("re-opened data gives the same KPIs and metrics", r2["kpis"] == r["kpis"] and r2["extra_metrics"] == r["extra_metrics"])

out = os.path.join(tempfile.mkdtemp(), "x.xlsx")
export_excel(r, c, out)
check("Excel has the new sheets", {"Extra Metrics", "Field Sources"} <= set(pd.ExcelFile(out).sheet_names))

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)

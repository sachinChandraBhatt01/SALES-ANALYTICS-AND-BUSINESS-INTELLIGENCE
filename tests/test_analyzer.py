"""Run with:  python tests/test_analyzer.py   (no extra libraries needed)"""
import os, sys, json, tempfile
import pandas as pd
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "analytics"))
from analyzer import load_dataset, profile_dataset, analyze, export_excel, AnalysisError

passed = 0
def check(name, cond):
    global passed
    print(("PASS  " if cond else "FAIL  ") + name)
    if not cond:
        sys.exit(1)
    passed += 1

S = os.path.join(ROOT, "sample_data")

# 1. Full synthetic file: auto-mapping and numbers verified independently with raw pandas
df = load_dataset(os.path.join(S, "sample_sales_synthetic.csv"))
prof = profile_dataset(df)
m = prof["suggested_mapping"]
check("auto-mapping finds all 12 fields in the sample (it has no cost-per-unit column)", all(m[k] for k in m if k != "unit_cost") and m["unit_cost"] is None)
res, clean = analyze(df, m)
raw = pd.read_csv(os.path.join(S, "sample_sales_synthetic.csv")).drop_duplicates()
check("duplicates detected (25 injected)", res["quality"]["duplicates_found"] == 25)
check("total revenue matches independent pandas sum", abs(res["kpis"]["total_revenue"] - raw["Sales Amount"].sum()) < 0.5)
check("total profit matches", abs(res["kpis"]["total_profit"] - raw["Profit"].sum()) < 0.5)
check("order count matches unique IDs", res["kpis"]["total_orders"] == raw["Order ID"].nunique())
check("AOV = revenue / orders", abs(res["kpis"]["average_order_value"] - res["kpis"]["total_revenue"] / res["kpis"]["total_orders"]) < 0.01)
top = raw.groupby("Product Name")["Sales Amount"].sum().idxmax()
check("top product matches", res["products"][0]["name"] == top)
check("monthly series has 24 months", len(res["monthly"]) == 24)
check("yearly series has 2 years", len(res["yearly"]) == 2)
check("insights and recommendations generated", len(res["insights"]) >= 8 and len(res["recommendations"]) >= 5)
check("result is JSON serializable", bool(json.dumps({k: v for k, v in res.items() if not k.startswith('_')})))
out = os.path.join(tempfile.gettempdir(), "t_report.xlsx"); export_excel(res, clean, out)
check("excel export has expected sheets", {"Summary", "Insights", "Products", "Monthly", "Cleaned Data"} <= set(pd.ExcelFile(out).sheet_names))

# 2. Different column names and no profit / region / customer / order id
df2 = load_dataset(os.path.join(S, "sample_sales_alt_columns.csv"))
m2 = profile_dataset(df2)["suggested_mapping"]
check("alt file: date/product/category/qty/price detected", all(m2[k] for k in ("date", "product", "category", "quantity", "unit_price")))
res2, _ = analyze(df2, m2)
check("alt file: revenue derived from qty x price", res2["quality"]["revenue_source"].startswith("calculated"))
check("alt file: profit marked unavailable", not res2["capabilities"]["profit"]["available"] and res2["kpis"]["total_profit"] is None)
check("alt file: region/customer unavailable, not invented", res2["regions"] is None and res2["customers"] is None)
raw2 = pd.read_csv(os.path.join(S, "sample_sales_alt_columns.csv"))
check("alt file: dd/mm/yyyy dates parsed correctly", res2["kpis"]["date_to"] == pd.to_datetime(raw2["Sale Date"], format="%d/%m/%Y").max().strftime("%Y-%m-%d"))
check("alt file: partial last month not reported as a trend", not any("downward trend" in t for t in res2["insights"]) and any("incomplete" in t for t in res2["insights"]))
check("ID text column is not typed as number", {c["name"]: c["type"] for c in prof["columns"]}["Customer ID"] == "text")
check("'12kg' is not silently turned into 12", pd.isna(__import__("analyzer")._to_number(pd.Series(["12kg", "(500)", "Rs. 1,000"]))[0]) and __import__("analyzer")._to_number(pd.Series(["(500)"]))[0] == -500)

# 2b. Month-first file (mm/dd/yyyy) must also be read correctly
pm = os.path.join(tempfile.gettempdir(), "mdy.csv")
open(pm, "w").write("Date,Amount\n12/25/2023,100\n01/02/2024,200\n03/04/2024,50\n")
rm, _ = analyze(load_dataset(pm), {"date": "Date", "revenue": "Amount"})
check("mm/dd/yyyy detected as month-first (12/25/2023 is Dec 25)", rm["kpis"]["date_from"] == "2023-12-25" and rm["kpis"]["date_to"] == "2024-03-04")

# 3. Messy values: currency symbols, bad numbers, bad dates, blank rows
p = os.path.join(tempfile.gettempdir(), "messy.csv")
open(p, "w").write("Date,Item,Amount\n2024-01-05,A,\"$1,200.50\"\n2024-01-06,B,abc\n,A,300\nnot a date,B,50\n\n")
d3 = load_dataset(p)
r3, _ = analyze(d3, {"date": "Date", "product": "Item", "revenue": "Amount"})
check("messy: currency parsed and invalid number dropped", abs(r3["kpis"]["total_revenue"] - 1550.5) < 0.01)
check("messy: bad dates reported", any("date" in s.lower() for s in r3["quality"]["steps"]))

# 4. Error handling
for name, content, mapping in (
    ("no revenue", "A,B\n1,2\n", {"product": "A"}),
    ("same column twice", "A,B\n1,2\n", {"revenue": "A", "quantity": "A"}),
    ("unknown column", "A,B\n1,2\n", {"revenue": "Z"}),
):
    q = os.path.join(tempfile.gettempdir(), "e.csv"); open(q, "w").write(content)
    try:
        analyze(load_dataset(q), mapping); ok = False
    except AnalysisError:
        ok = True
    check("error handled: " + name, ok)
q = os.path.join(tempfile.gettempdir(), "empty.csv"); open(q, "w").write("")
try:
    load_dataset(q); ok = False
except AnalysisError:
    ok = True
check("error handled: empty file", ok)

# 6. Spelling variants that differ only by capital letters are merged (one product, not two)
tmp = pd.DataFrame({"Product": ["Laptop", "Laptop", "laptop", "LAPTOP", "Mouse"], "Region": ["north", "North", "North", " North ", "South"],
                    "Sales": [100, 200, 300, 400, 50]})
r2, c2 = analyze(tmp, {"product": "Product", "region": "Region", "revenue": "Sales"})
check("case variants merged: 2 products", sorted(c2["product"].unique()) == ["Laptop", "Mouse"])
check("case variants merged: regions North/South", sorted(c2["region"].unique()) == ["North", "South"])
check("merged product revenue is the sum of all spellings", float(c2.loc[c2["product"] == "Laptop", "revenue"].sum()) == 1000.0)

print(f"\nAll {passed} checks passed.")

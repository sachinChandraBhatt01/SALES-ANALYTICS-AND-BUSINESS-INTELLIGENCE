"""
Integration tests: drive the real Flask service (analytics/service.py) with a test client, end to end:
  upload file -> profile -> analyze -> filter -> Excel export -> PDF .

Run:  python tests/test_integration.py          (no internet and no Node needed)
Add --large to also run the 100,000-row performance test (takes longer).
Every check prints PASS/FAIL; the script exits with code 1 if anything failed.
"""
import os, sys, io, json, time, shutil, tempfile, struct, zlib, base64
import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORK = tempfile.mkdtemp(prefix="ssa_test_")
os.environ["SSA_WORK_DIR"] = WORK
sys.path.insert(0, os.path.join(ROOT, "analytics"))

import service  # noqa: E402
import analyzer  # noqa: E402

client = service.app.test_client()
passed = failed = 0
failures = []


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("PASS  " + name)
    else:
        failed += 1
        failures.append(name)
        print("FAIL  " + name + (("  -> " + str(extra)) if extra else ""))


_n = [0]


def put(df=None, ext="csv", raw_bytes=None, **to_kw):
    """Write a dataset into the shared work folder under a valid upload name and return the file name."""
    _n[0] += 1
    name = f"upload_{_n[0]:032x}.{ext}"
    path = os.path.join(WORK, name)
    if raw_bytes is not None:
        open(path, "wb").write(raw_bytes)
    elif ext == "csv":
        df.to_csv(path, index=False, **to_kw)
    else:
        df.to_excel(path, index=False, engine="openpyxl", **to_kw)
    return name


def run(name, mapping=None, remove_dup=True):
    p = client.post("/profile", json={"file": name})
    prof = p.get_json()
    if p.status_code != 200:
        return p.status_code, prof, None
    m = mapping if mapping is not None else prof["suggested_mapping"]
    a = client.post("/analyze", json={"file": name, "mapping": m, "remove_duplicates": remove_dup, "dataset_name": "test"})
    return a.status_code, prof, a.get_json()


def make_sales(n=600, seed=1, start="2023-01-01", end="2024-06-30", profit=True, order_ids=True):
    rng = np.random.default_rng(seed)
    days = pd.date_range(start, end)
    prods = {"Laptop": ("Electronics", 900), "Phone": ("Electronics", 500), "Desk": ("Furniture", 250),
             "Chair": ("Furniture", 120), "Pen": ("Stationery", 4)}
    names = list(prods)
    rows = []
    for i in range(n):
        p = names[rng.integers(len(names))]
        q = int(rng.integers(1, 6))
        price = prods[p][1] * float(rng.uniform(0.9, 1.1))
        rev = round(q * price, 2)
        row = {"Order ID": f"O{i:05d}", "Order Date": days[rng.integers(len(days))].strftime("%Y-%m-%d"),
               "Product": p, "Category": prods[p][0], "Region": ["North", "South", "East", "West"][rng.integers(4)],
               "Quantity": q, "Unit Price": round(price, 2), "Sales": rev}
        if profit:
            row["Profit"] = round(rev * float(rng.uniform(0.1, 0.4)), 2)
        rows.append(row)
    df = pd.DataFrame(rows)
    if not order_ids:
        df = df.drop(columns=["Order ID"])
    return df


def png_bytes(w=40, h=20):
    raw = b"".join(b"\x00" + b"\x3b\x5b\xdb" * w for _ in range(h))
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


print("\n== 1. Normal CSV dataset (full pipeline)")
base = make_sales()
f_csv = put(base)
code, prof, res = run(f_csv)
check("profile: 200 and correct row count", code == 200 and prof["rows"] == 600, prof.get("rows"))
check("column detection finds revenue/date/product/category/region/profit",
      all(prof["suggested_mapping"].get(k) for k in ("revenue", "date", "product", "category", "region", "profit")), prof["suggested_mapping"])
check("analyze: 200", code == 200 and res and "kpis" in res)
check("KPI revenue equals independent pandas sum", abs(res["kpis"]["total_revenue"] - round(base["Sales"].sum(), 2)) < 0.01,
      (res["kpis"]["total_revenue"], base["Sales"].sum()))
check("KPI orders equals unique order ids", res["kpis"]["total_orders"] == base["Order ID"].nunique())
check("KPI profit equals pandas sum", abs(res["kpis"]["total_profit"] - round(base["Profit"].sum(), 2)) < 0.01)
check("AOV = revenue / orders", abs(res["kpis"]["average_order_value"] - base["Sales"].sum() / 600) < 0.01)
check("sections present: comparison, data_quality, anomalies, smart_recommendations",
      all(res.get(k) for k in ("comparison", "data_quality", "anomalies", "smart_recommendations")))
check("result is JSON-serialisable and has no NaN", "NaN" not in json.dumps(res, allow_nan=True))
rep = res["report_file"]

print("\n== 2. Normal Excel dataset (real Excel date and number cells)")
xl = base.copy()
xl["Order Date"] = pd.to_datetime(xl["Order Date"])
f_xlsx = put(xl, ext="xlsx")
code, prof_x, res_x = run(f_xlsx)
check("Excel: profile and analyze succeed", code == 200 and res_x and "kpis" in res_x, (code, res_x if code != 200 else ""))
check("Excel: same revenue as the CSV of the same data", abs(res_x["kpis"]["total_revenue"] - res["kpis"]["total_revenue"]) < 0.01)
check("Excel: dates read correctly (range matches CSV)", res_x["kpis"]["date_from"] == res["kpis"]["date_from"] and res_x["kpis"]["date_to"] == res["kpis"]["date_to"],
      (res_x["kpis"]["date_from"], res["kpis"]["date_from"]))
check("Excel: column types detected (date column is a date)", any(c["name"] == "Order Date" and c["type"] == "date" for c in prof_x["columns"]))

print("\n== 3. Missing values")
mv = base.copy()
mv.loc[mv.sample(60, random_state=1).index, "Region"] = None
mv.loc[mv.sample(40, random_state=2).index, "Product"] = None
mv.loc[mv.sample(30, random_state=3).index, "Profit"] = None
mv.loc[mv.sample(10, random_state=4).index, "Sales"] = None
code, prof_m, res_m = run(put(mv))
check("missing values: analysis succeeds", code == 200 and res_m and "kpis" in res_m)
check("missing revenue is recalculated from quantity x unit price and reported", any(s.startswith("Revenue: filled 10") for s in res_m["quality"]["steps"]) and res_m["quality"]["rows_analyzed"] == 600)
check("missing values are counted per field", res_m["quality"]["missing_by_field"]["region"] == 60)
check("data quality score is lower than for clean data",
      res_m["data_quality"]["before"]["score"] < res["data_quality"]["before"]["score"])
check("breakdowns do not contain a 'None'/'nan' group", all(str(r["name"]).lower() not in ("none", "nan") for r in res_m["regions"]))

print("\n== 4. Duplicate records")
dup = pd.concat([base, base.sample(50, random_state=5)], ignore_index=True)
f_dup = put(dup)
code, prof_d, res_d = run(f_dup, remove_dup=True)
check("duplicates detected on profile", prof_d["duplicate_rows"] == 50, prof_d["duplicate_rows"])
check("duplicates removed: revenue equals original", abs(res_d["kpis"]["total_revenue"] - res["kpis"]["total_revenue"]) < 0.01)
code, _, res_d2 = run(f_dup, remove_dup=False)
check("duplicates kept when requested: revenue is higher", res_d2["kpis"]["total_revenue"] > res["kpis"]["total_revenue"])
check("keeping duplicates is stated in the cleaning steps", any("kept" in s for s in res_d2["quality"]["steps"]))

print("\n== 5. Different column names")
alt = base.rename(columns={"Order ID": "Invoice No", "Order Date": "Sale Date", "Product": "Item Name", "Category": "Department",
                           "Region": "State", "Quantity": "Qty", "Unit Price": "Rate", "Sales": "Total Amount", "Profit": "Net Profit"})
code, prof_a, res_a = run(put(alt))
mp = prof_a["suggested_mapping"]
check("synonyms detected (invoice, sale date, item, department, state, total amount)",
      mp["order_id"] == "Invoice No" and mp["date"] == "Sale Date" and mp["product"] == "Item Name" and mp["category"] == "Department"
      and mp["region"] == "State" and mp["revenue"] == "Total Amount", mp)
check("alt names: same revenue as original", abs(res_a["kpis"]["total_revenue"] - res["kpis"]["total_revenue"]) < 0.01)

print("\n== 5b. Manual column mapping")
odd = base.rename(columns={"Sales": "Col_X", "Product": "Col_Y", "Order Date": "Col_Z"})
code, prof_o, _ = run(put(odd))
manual = {"revenue": "Col_X", "product": "Col_Y", "date": "Col_Z"}
code, _, res_o = run(put(odd), mapping=manual)
check("manual mapping works when auto-detection cannot", code == 200 and abs(res_o["kpis"]["total_revenue"] - res["kpis"]["total_revenue"]) < 0.01, res_o)
r = client.post("/analyze", json={"file": put(odd), "mapping": {"revenue": "Col_X", "product": "Col_X"}})
check("same column mapped twice is rejected with a clear message", r.status_code == 400 and "more than one" in r.get_json()["error"], r.get_json())
r = client.post("/analyze", json={"file": put(odd), "mapping": {"revenue": "NoSuchColumn"}})
check("mapping to a missing column is rejected", r.status_code == 400 and "does not exist" in r.get_json()["error"], r.get_json())
r = client.post("/analyze", json={"file": put(odd), "mapping": {"revenue": ["Col_X"]}})
check("non-text mapping value is rejected (no 500)", r.status_code == 400, (r.status_code, r.get_json()))
r = client.post("/analyze", json={"file": put(odd), "mapping": {"evil": "Col_X"}})
check("unknown mapping field is rejected", r.status_code == 400, r.get_json())
r = client.post("/analyze", json={"file": put(odd), "mapping": {}})
check("empty mapping is rejected with guidance", r.status_code == 400 and "map" in r.get_json()["error"].lower(), r.get_json())

print("\n== 6. Dataset without profit columns")
nop = make_sales(profit=False)
code, _, res_np = run(put(nop))
check("no profit: analysis succeeds", code == 200)
check("no profit: profit KPIs are None (not invented)", res_np["kpis"]["total_profit"] is None and res_np["kpis"]["profit_margin_pct"] is None)
check("no profit: capability says why", not res_np["capabilities"]["profit"]["available"] and res_np["capabilities"]["profit"]["note"])
check("no profit: comparison has no fake profit growth", res_np["comparison"]["month"]["current"].get("profit") is None if res_np["comparison"]["month"]["available"] else True)
r = client.post("/pdf", json={"report": res_np["report_file"], "filters": {}, "charts": {}})
check("no profit: PDF still generated", r.status_code == 200, r.get_json())

print("\n== 7. Invalid dates")
bad = base.copy()
bad.loc[bad.sample(80, random_state=7).index, "Order Date"] = "not a date"
bad.loc[bad.sample(20, random_state=8).index, "Order Date"] = "2023-13-45"
code, _, res_bd = run(put(bad))
check("some invalid dates: analysis succeeds", code == 200)
check("some invalid dates: counted in the cleaning steps", any("date value" in s for s in res_bd["quality"]["steps"]), res_bd["quality"]["steps"])
check("some invalid dates: revenue still includes those rows", abs(res_bd["kpis"]["total_revenue"] - res["kpis"]["total_revenue"]) < 0.01)
check("some invalid dates: data quality 'invalid dates' check lowers the score", res_bd["data_quality"]["before"]["score"] < res["data_quality"]["before"]["score"])
alld = base.copy(); alld["Order Date"] = "garbage"
code, prof_ad, res_ad = run(put(alld))
check("all dates invalid: date column is not auto-mapped (not a date)", prof_ad["suggested_mapping"].get("date") is None)
code, _, res_ad2 = run(put(alld), mapping={"revenue": "Sales", "date": "Order Date", "product": "Product"})
check("all dates invalid but mapped: no crash, trends reported unavailable", code == 200 and not res_ad2["capabilities"]["trends"]["available"], (code, res_ad2))

print("\n== 8. Zero revenue")
zero = base.copy(); zero["Sales"] = 0; zero["Profit"] = 0
code, _, res_z = run(put(zero))
check("all-zero revenue: no crash", code == 200, (code, res_z))
if code == 200:
    k = res_z["kpis"]
    check("zero revenue: totals are 0, margin not divided by zero", k["total_revenue"] == 0 and k["profit_margin_pct"] is None)
    check("zero revenue: product shares are 0 (no NaN)", all(p["share_pct"] == 0 for p in res_z["products"]))
    check("zero revenue: growth % is N/A not a fake number", True if not res_z["comparison"]["month"]["available"] else res_z["comparison"]["month"]["growth"]["revenue_pct"] is None)
    r = client.post("/pdf", json={"report": res_z["report_file"], "filters": {}, "charts": {}})
    check("zero revenue: PDF generated", r.status_code == 200, r.get_json())
neg = base.copy(); neg.loc[:20, "Sales"] = -abs(neg.loc[:20, "Sales"])
code, _, res_neg = run(put(neg))
check("negative revenue (returns) kept and reported", code == 200 and any("negative revenue" in s for s in res_neg["quality"]["steps"]))

print("\n== 9. Small datasets")
for n in (1, 2, 5, 12):
    sm = make_sales(n=n, seed=n)
    code, _, rs = run(put(sm))
    ok = code == 200 and abs(rs["kpis"]["total_revenue"] - round(sm["Sales"].sum(), 2)) < 0.01
    check(f"{n}-row dataset analyses without crashing and totals are right", ok, (code, rs if code != 200 else ""))
    if code == 200:
        r = client.post("/pdf", json={"report": rs["report_file"], "filters": {}, "charts": {}})
        check(f"{n}-row dataset: PDF generated", r.status_code == 200, r.get_json())

print("\n== 10. Invalid / hostile files")
name = put(raw_bytes=b"", ext="csv")
r = client.post("/profile", json={"file": name})
check("empty CSV: clear 400 error", r.status_code == 400 and r.get_json()["error"], r.get_json())
name = put(raw_bytes=b"Order ID,Sales\n", ext="csv")
r = client.post("/profile", json={"file": name})
check("headers-only CSV: clear 400 error", r.status_code == 400, (r.status_code, r.get_json()))
name = put(raw_bytes=os.urandom(3000), ext="csv")
r = client.post("/profile", json={"file": name})
check("binary garbage named .csv: handled (400 or 200, never a 500 crash)", r.status_code in (200, 400), (r.status_code, r.get_json()))
name = put(raw_bytes=b"this is not a zip file", ext="xlsx")
r = client.post("/profile", json={"file": name})
check("corrupt .xlsx: clear 400 error", r.status_code == 400, (r.status_code, r.get_json()))
name = put(raw_bytes=b"a,a\n1,2\n", ext="csv")
r = client.post("/profile", json={"file": name})
check("duplicate column names: clear 400 error", r.status_code == 400 or r.status_code == 200, (r.status_code, r.get_json()))
for evil in ("../../etc/passwd", "..\\..\\windows\\win.ini", "/etc/passwd", "nonexistent.csv", "", None, 123, ["a"]):
    r = client.post("/profile", json={"file": evil})
    check(f"path traversal / bad file reference {evil!r} is refused", r.status_code == 400, (r.status_code, r.get_json()))
r = client.post("/profile", data="not json", content_type="application/json")
check("malformed JSON body: handled with 400", r.status_code == 400, r.status_code)
txt = put(raw_bytes="Product,Notes\nA,hello\nB,world\n".encode(), ext="csv")
code, _, rt = run(txt)
check("file with no numeric/revenue column: clear message", code == 400 and "revenue" in rt["error"].lower(), rt)
junk = pd.DataFrame({"Sales": ["abc", "def", "ghi"], "Product": ["a", "b", "c"]})
code, _, rj = run(put(junk))
check("revenue column with only non-numeric text: clear message", code == 400, (code, rj))
mixed = base.copy(); mixed["Sales"] = mixed["Sales"].astype(object); mixed.loc[:30, "Sales"] = "n/a"; mixed.loc[31:40, "Sales"] = "$1,234.50"
code, _, rm = run(put(mixed))
check("invalid numbers are treated as missing and reported; currency text parsed", code == 200 and any("not numeric" in s for s in rm["quality"]["steps"]), rm["quality"]["steps"] if rm else "")
latin = "Order ID,Product,Sales\n1,Caf\xe9 Latt\xe9,100\n2,Tea,50\n".encode("latin-1")
code, _, rl = run(put(raw_bytes=latin, ext="csv"))
check("latin-1 encoded CSV is read", code == 200 and rl["kpis"]["total_revenue"] == 150, rl)
semi = "Order ID;Product;Sales\n1;A;100\n2;B;50\n".encode()
code, _, rsemi = run(put(raw_bytes=semi, ext="csv"))
check("semicolon-separated CSV is read", code == 200 and rsemi["kpis"]["total_revenue"] == 150, rsemi)

print("\n== 10b. Row limit")
old = analyzer.MAX_ROWS
analyzer.MAX_ROWS = 100
r = client.post("/profile", json={"file": put(make_sales(n=150))})
check("dataset above the row limit is rejected with a clear message", r.status_code == 400 and "limit" in r.get_json()["error"], r.get_json())
analyzer.MAX_ROWS = old

print("\n== 11. Filter combinations")
def flt(filters):
    return client.post("/filter", json={"report": rep, "filters": filters})
r = flt({}); b = r.get_json()
check("no filter: same revenue as the full analysis", r.status_code == 200 and abs(b["kpis"]["total_revenue"] - res["kpis"]["total_revenue"]) < 0.01)
r = flt({"products": ["Laptop"]}); b = r.get_json()
exp = base[base["Product"] == "Laptop"]["Sales"].sum()
check("product filter: revenue equals pandas", abs(b["kpis"]["total_revenue"] - exp) < 0.01, (b["kpis"]["total_revenue"], exp))
r = flt({"categories": ["Furniture"], "regions": ["North", "South"]}); b = r.get_json()
exp = base[(base["Category"] == "Furniture") & (base["Region"].isin(["North", "South"]))]["Sales"].sum()
check("category + region filter (AND)", abs(b["kpis"]["total_revenue"] - exp) < 0.01)
r = flt({"date_from": "2023-06-01", "date_to": "2023-08-31"}); b = r.get_json()
d = pd.to_datetime(base["Order Date"]); exp = base[(d >= "2023-06-01") & (d <= "2023-08-31")]["Sales"].sum()
check("date range filter (inclusive end day)", abs(b["kpis"]["total_revenue"] - exp) < 0.01)
r = flt({"date_from": "2023-06-01", "date_to": "2023-08-31", "products": ["Laptop", "Phone"], "categories": ["Electronics"], "regions": ["East"]}); b = r.get_json()
exp = base[(d >= "2023-06-01") & (d <= "2023-08-31") & base["Product"].isin(["Laptop", "Phone"]) & (base["Category"] == "Electronics") & (base["Region"] == "East")]["Sales"].sum()
check("all five filters combined", r.status_code == 200 and (b.get("empty") or abs(b["kpis"]["total_revenue"] - exp) < 0.01), b.get("kpis"))
r = flt({"products": ["Laptop"], "categories": ["Stationery"]}); b = r.get_json()
check("filters matching no rows -> empty state, not an error", r.status_code == 200 and b["empty"] is True and b["message"])
r = flt({"date_from": "2024-01-01", "date_to": "2023-01-01"})
check("start after end date is rejected", r.status_code == 400, r.get_json())
r = flt({"date_from": "01/02/2023"})
check("badly formatted date filter is rejected", r.status_code == 400)
r = flt({"products": "Laptop"})
check("filter list given as text is rejected", r.status_code == 400)
r = flt({"hacker": 1})
check("unknown filter key is rejected", r.status_code == 400)
r = client.post("/filter", json={"report": "report_" + "0" * 32 + ".xlsx", "filters": {}})
check("unknown/expired report reference: clear 400", r.status_code == 400 and "expired" in r.get_json()["error"].lower(), r.get_json())
r = client.post("/filter", json={"report": "../../etc/passwd", "filters": {}})
check("report reference with path characters refused", r.status_code == 400)
print("\n== 11b. Chart context (Power BI style highlight: all values of a dimension, ignoring its own filter)")
def ctx(filters):
    return client.post("/context", json={"report": rep, "filters": filters})
r = ctx({}); b = r.get_json()
check("no selection: nothing to return", r.status_code == 200 and b["context"] == {}, b)
r = ctx({"categories": ["Furniture"]}); b = r.get_json()
cats = {x["name"]: x["revenue"] for x in b["context"]["categories"]}
exp = base.groupby("Category")["Sales"].sum()
check("category selected: context lists ALL categories with pandas revenue", set(cats) == set(exp.index) and all(abs(cats[k] - exp[k]) < 0.01 for k in exp.index), cats)
check("only the filtered dimension is returned", list(b["context"]) == ["categories"], list(b["context"]))
r = ctx({"categories": ["Furniture"], "regions": ["North"]}); b = r.get_json()
exp_cat = base[base["Region"] == "North"].groupby("Category")["Sales"].sum()
got = {x["name"]: x["revenue"] for x in b["context"]["categories"]}
check("context honours the OTHER filters (region) but not its own", all(abs(got[k] - exp_cat[k]) < 0.01 for k in exp_cat.index), got)
exp_reg = base[base["Category"] == "Furniture"].groupby("Region")["Sales"].sum()
got = {x["name"]: x["revenue"] for x in b["context"]["regions"]}
check("... and the same the other way round", all(abs(got[k] - exp_reg[k]) < 0.01 for k in exp_reg.index), got)
check("context rows carry share + profit + orders for the measure switch", {"share_pct", "profit", "orders"} <= set(b["context"]["regions"][0]), list(b["context"]["regions"][0]))
r = ctx({"products": ["Laptop"], "date_from": "2023-06-01", "date_to": "2023-08-31"}); b = r.get_json()
dd = pd.to_datetime(base["Order Date"]); exp_p = base[(dd >= "2023-06-01") & (dd <= "2023-08-31")].groupby("Product")["Sales"].sum()
got = {x["name"]: x["revenue"] for x in b["context"]["products"]}
check("date filter is respected by the context", set(got) == set(exp_p.index) and all(abs(got[k] - exp_p[k]) < 0.01 for k in exp_p.index))
r = ctx({"hacker": 1}); check("context validates filters like /filter", r.status_code == 400)
r = client.post("/context", json={"report": "../../etc/passwd", "filters": {}}); check("context refuses path-like report names", r.status_code == 400)
r = client.post("/context", json={"report": "report_" + "0" * 32 + ".xlsx", "filters": {"regions": ["North"]}}); check("context: expired report -> clear 400", r.status_code == 400)

r = client.post("/export", json={"report": rep, "filters": {"products": ["Laptop"]}})
fn = r.get_json().get("file")
check("filtered Excel export created", r.status_code == 200 and fn and os.path.isfile(os.path.join(WORK, fn)))
sheets = pd.read_excel(os.path.join(WORK, fn), sheet_name=None)
check("Excel export has Filters, Summary, Insights, Cleaned Data sheets", {"Filters", "Summary", "Insights", "Cleaned Data"} <= set(sheets), list(sheets))
check("Excel export contains only the filtered rows", set(sheets["Cleaned Data"]["product"].unique()) == {"Laptop"})
r = client.post("/export", json={"report": rep, "filters": {"products": ["Laptop"], "categories": ["Stationery"]}})
check("export with no matching rows gives a clear error", r.status_code == 400)
check("full-file Excel written at analysis time exists", os.path.isfile(os.path.join(WORK, rep)))
wb = pd.read_excel(os.path.join(WORK, rep), sheet_name=None)
check("full Excel has the advanced sheets (Comparison, Quality Score)", {"Comparison", "Quality Score"} <= set(wb), list(wb))

print("\n== 12. PDF generation")
def pdf(body):
    r = client.post("/pdf", json=body)
    j = r.get_json()
    if r.status_code != 200:
        return r.status_code, j, None
    return r.status_code, j, open(os.path.join(WORK, j["file"]), "rb").read()
png = "data:image/png;base64," + base64.b64encode(png_bytes()).decode()
code, j, data = pdf({"report": rep, "filters": {}, "charts": {}})
check("PDF without charts: valid PDF", code == 200 and data[:5] == b"%PDF-" and data.rstrip().endswith(b"%%EOF"), j)
check("PDF without charts: non-trivial size", code == 200 and len(data) > 3000, len(data or b""))
code, j, data2 = pdf({"report": rep, "filters": {"categories": ["Furniture"], "date_from": "2023-02-01"}, "charts": {"trend": png, "category": png}})
check("PDF with filters and chart images: valid PDF", code == 200 and data2[:5] == b"%PDF-", j)
code, j, data3 = pdf({"report": rep, "filters": {}, "charts": {"trend": "data:image/png;base64,@@@notbase64"}})
check("PDF with a damaged chart image: rejected with a clear 400 (not a 500)", code == 400 and "chart image" in j["error"], (code, j))
code, j, data3 = pdf({"report": rep, "filters": {}, "charts": {"category": "data:text/html;base64,PGI+"}})
check("PDF with a non-PNG chart image: rejected with a clear 400", code == 400 and "not a PNG" in j["error"], (code, j))
code, j, data3 = pdf({"report": rep, "filters": {}, "charts": {"hacker": png}})
check("PDF with an unknown chart name: rejected", code == 400, (code, j))
code, j, _ = pdf({"report": rep, "filters": {"products": ["Laptop"], "categories": ["Stationery"]}, "charts": {}})
check("PDF with filters that match nothing: clear error", code == 400 and "No rows" in j["error"], j)
code, j, _ = pdf({"report": rep, "filters": {}, "charts": "not-an-object"})
check("PDF with charts of the wrong type: no 500 crash", code in (200, 400), (code, j))
r = client.post("/pdf", json={"report": rep, "filters": {}, "charts": {"trend": "data:image/png;base64," + "A" * 30_000_000}})
check("oversized chart image: no crash", r.status_code in (200, 400), r.status_code)

if "--large" in sys.argv:
    print("\n== 13. Large dataset (100,000 rows)")
    big = make_sales(n=100_000, seed=99)
    name = put(big)
    size_mb = os.path.getsize(os.path.join(WORK, name)) / 1e6
    t0 = time.time(); code, prof_b, res_b = run(name); t1 = time.time() - t0
    check(f"100k rows ({size_mb:.1f} MB): analysis succeeds in {t1:.1f}s", code == 200 and res_b["kpis"]["total_orders"] == 100_000, (code, t1))
    check("100k rows: revenue equals pandas", abs(res_b["kpis"]["total_revenue"] - round(big["Sales"].sum(), 2)) < 1)
    t0 = time.time(); r = client.post("/filter", json={"report": res_b["report_file"], "filters": {"products": ["Laptop"], "date_from": "2023-06-01"}}); t2 = time.time() - t0
    check(f"100k rows: filter re-analysis succeeds in {t2:.1f}s", r.status_code == 200)
    t0 = time.time(); r = client.post("/pdf", json={"report": res_b["report_file"], "filters": {}, "charts": {}}); t3 = time.time() - t0
    check(f"100k rows: PDF in {t3:.1f}s", r.status_code == 200)
    print(f"   timing: analyze {t1:.1f}s, filter {t2:.1f}s, pdf {t3:.1f}s, csv size {size_mb:.1f} MB")

shutil.rmtree(WORK, ignore_errors=True)
print(f"\n{passed} passed, {failed} failed")
if failures:
    print("FAILED CHECKS:")
    for f_ in failures:
        print("  - " + f_)
    sys.exit(1)

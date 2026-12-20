"""Run with:  python tests/test_advanced.py     (no extra libraries needed; same style as test_analyzer.py)

Most tests build a tiny dataset whose answer is known by hand, run the code, and compare.
"""
import os, sys, json, tempfile, shutil
import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "analytics"))
import advanced
from analyzer import load_dataset, profile_dataset, analyze, export_excel, _to_number, _to_date

passed = 0


def check(name, cond):
    global passed
    print(("PASS  " if cond else "FAIL  ") + name)
    if not cond:
        sys.exit(1)
    passed += 1


def close(a, b, tol=0.02):
    return a is not None and abs(a - b) <= tol


S = os.path.join(ROOT, "sample_data")


def daily(start, end, revenue, profit_ratio=None, product=None):
    """One sale per day. `revenue` is a number or a function(date) -> number."""
    days = pd.date_range(start, end, freq="D")
    f = revenue if callable(revenue) else (lambda d: revenue)
    df = pd.DataFrame({"date": days, "revenue": [float(f(d)) for d in days]})
    df["order_id"] = [f"O{i}" for i in range(len(df))]
    if profit_ratio is not None:
        df["profit"] = df["revenue"] * (profit_ratio(df["date"]) if callable(profit_ratio) else profit_ratio)
    if product:
        df["product"] = product
    return df


def monthly(values, start="2023-01-01", products=None):
    """Complete months: a sale on day 1 and on the last day of each month, so every month counts as complete."""
    rows = []
    for i, v in enumerate(values):
        first = pd.Timestamp(start) + pd.DateOffset(months=i)
        last = first + pd.offsets.MonthEnd(0)
        for d in (first, last):
            rows.append({"date": d, "revenue": v / 2.0, "order_id": f"M{i}{d.day}"})
    return pd.DataFrame(rows)


# A. Sales comparison
jan = daily("2024-01-01", "2024-01-31", 100, 0.2)  # 31 days x 100 = 3100, profit 620
feb = daily("2024-02-01", "2024-02-29", 150, 0.1)  # 29 days x 150 = 4350, profit 435
df = pd.concat([jan, feb], ignore_index=True)
c = advanced.sales_comparison(df)["month"]
check("month comparison: labels are latest month and the one before", c["current_label"] == "2024-02" and c["previous_label"] == "2024-01")
check("month comparison: revenue growth = (4350-3100)/3100", close(c["growth"]["revenue_pct"], (4350 - 3100) / 3100 * 100))
check("month comparison: order growth = (29-31)/31", close(c["growth"]["orders_pct"], (29 - 31) / 31 * 100))
check("month comparison: profit growth = (435-620)/620", close(c["growth"]["profit_pct"], (435 - 620) / 620 * 100))
check("month comparison: positive and negative trends identified", c["trend"]["revenue"] == "positive" and c["trend"]["orders"] == "negative" and c["trend"]["profit"] == "negative")

# partial last month is not used
part = pd.concat([jan, feb, daily("2024-03-01", "2024-03-10", 500)], ignore_index=True)
c = advanced.sales_comparison(part)["month"]
check("partial last month is skipped (compares Feb with Jan, not March)", c["current_label"] == "2024-02")

# missing period (no sales in February): zero is used, growth % is N/A not a fake number
gap = pd.concat([jan, daily("2024-03-01", "2024-03-31", 100)], ignore_index=True)
c = advanced.sales_comparison(gap)["month"]
check("missing previous month: treated as zero and noted", c["available"] and c["previous"]["revenue"] == 0 and any("No sales rows" in n for n in c["notes"]))
check("missing previous month: growth is N/A, trend unavailable (no division by zero)", c["growth"]["revenue_pct"] is None and c["trend"]["revenue"] == "unavailable")

# previous month exists but has zero revenue
zero = pd.concat([jan, daily("2024-02-01", "2024-02-29", 0), daily("2024-03-01", "2024-03-31", 100)], ignore_index=True)
c = advanced.sales_comparison(zero)["month"]
check("zero-revenue previous month: growth N/A with explanation", c["growth"]["revenue_pct"] is None and any("no revenue" in n for n in c["notes"]))
# current month falls to zero -> -100 %
drop = pd.concat([jan, daily("2024-02-01", "2024-02-29", 0)], ignore_index=True)
check("current month zero vs positive previous: -100%", close(advanced.sales_comparison(drop)["month"]["growth"]["revenue_pct"], -100.0))

# year vs year, like-for-like months (data ends in August of the current year)
two = daily("2023-01-01", "2024-08-31", lambda d: 100 + d.month + (20 if d.year == 2024 else 0))
y = advanced.sales_comparison(two)["year"]
sub = two[two["date"].dt.month <= 8]
exp_cur, exp_prev = sub[sub["date"].dt.year == 2024]["revenue"].sum(), sub[sub["date"].dt.year == 2023]["revenue"].sum()
check("year comparison uses the same 8 months in both years", y["available"] and "Jan-Aug" in y["current_label"] and "Jan-Aug" in y["previous_label"])
check("year comparison: revenue values match independent pandas sums", close(y["current"]["revenue"], exp_cur) and close(y["previous"]["revenue"], exp_prev))
check("year comparison: growth % correct", close(y["growth"]["revenue_pct"], (exp_cur - exp_prev) / exp_prev * 100))
check("year comparison explains the like-for-like limitation", any("Like-for-like" in n for n in y["notes"]))

# insufficient data
one = daily("2024-01-01", "2024-01-31", 100)
r1 = advanced.sales_comparison(one)
check("one month only: month comparison not available, reason given", not r1["month"]["available"] and "no data for the month before" in r1["month"]["reason"])
check("one year only: year comparison not available, reason given", not r1["year"]["available"] and r1["year"]["reason"] != "")
nodate = advanced.sales_comparison(pd.DataFrame({"revenue": [1.0, 2.0], "date": pd.to_datetime([None, None])}))
check("no valid dates: both comparisons unavailable, no crash", not nodate["month"]["available"] and not nodate["year"]["available"])
nodate2 = advanced.sales_comparison(pd.DataFrame({"revenue": [1.0, 2.0]}))
check("no date column at all: handled", not nodate2["month"]["available"])

# profit not available -> never invented
c = advanced.sales_comparison(pd.concat([jan, feb], ignore_index=True).drop(columns=["profit"]))["month"]
check("no profit column: profit values and growth are None, trend unavailable", c["current"]["profit"] is None and c["growth"]["profit_pct"] is None and c["trend"]["profit"] == "unavailable")

# B. Data quality score
def raw_frame(n=100, bad_dates=0, dup=0, bad_nums=0):
    d = pd.DataFrame({"order_id": [f"A{i}" for i in range(n)],
                      "date": [f"2024-01-{(i % 28) + 1:02d}" for i in range(n)],
                      "product": [f"P{i % 5}" for i in range(n)],
                      "revenue": [str(100 + i) for i in range(n)]})
    for i in range(bad_dates):
        d.loc[i, "date"] = "not a date"
    for i in range(bad_nums):
        d.loc[n - 1 - i, "revenue"] = "abc"
    if dup:
        d = pd.concat([d, d.head(dup)], ignore_index=True)
    return d

perfect = advanced.quality_score(raw_frame(), "before", _to_number, _to_date)
check("perfect data scores 100", perfect["score"] == 100.0 and perfect["band"] == "Good")
check("five checks reported with weights 25/20/20/20/15", [c["max_points"] for c in perfect["checks"]] == [25, 20, 20, 20, 15])

q = advanced.quality_score(raw_frame(bad_dates=10), "before", _to_number, _to_date)
dates = next(c for c in q["checks"] if c["key"] == "dates")
check("10% invalid dates lose all 20 date points (hand calculation)", dates["points"] == 0.0 and dates["bad"] == 10 and close(q["score"], 80.0, 0.05))
check("deduction reason and suggestion are given", "could not be read" in dates["detail"] and dates["suggestion"] != "")

q = advanced.quality_score(raw_frame(dup=5), "before", _to_number, _to_date)  # 5 duplicates in 105 rows
dup = next(c for c in q["checks"] if c["key"] == "duplicates")
check("duplicate check: 5/105 rows -> 20 x (4.76/10) points lost", close(dup["deduction"], 20 * (5 / 105 * 100) / 10, 0.02))

q = advanced.quality_score(raw_frame(bad_nums=3), "before", _to_number, _to_date)
check("invalid numbers are counted ('abc' in revenue)", next(c for c in q["checks"] if c["key"] == "numbers")["bad"] == 3)

# missing values + inconsistent data
m = raw_frame(); m.loc[:9, "product"] = np.nan
q = advanced.quality_score(m, "before", _to_number, _to_date)
miss = next(c for c in q["checks"] if c["key"] == "missing")
check("missing check: 10 of 400 cells -> 25 x (2.5/20) points lost", miss["bad"] == 10 and close(miss["deduction"], 25 * 2.5 / 20))
inc = raw_frame(); inc["quantity"] = "1"; inc["unit_price"] = inc["revenue"]
inc.loc[:4, "quantity"] = "-2"  # 5 negative quantities
inc.loc[5:9, "revenue"] = "1"  # 5 rows where revenue != qty x price
q = advanced.quality_score(inc, "before", _to_number, _to_date)
ic = next(c for c in q["checks"] if c["key"] == "consistency")
check("consistency: negative qty and qty x price mismatch are found (10 rows)", ic["bad"] == 10 and "negative quantity" in ic["reason"])
case = raw_frame(); case.loc[0, "product"] = "p0"  # 'P0' and 'p0' differ only by case
q = advanced.quality_score(case, "before", _to_number, _to_date)
check("inconsistent spelling (P0 / p0) is detected", next(c for c in q["checks"] if c["key"] == "consistency")["bad"] > 0)

# no date column: the date check is skipped and the rest is scaled to 100
q = advanced.quality_score(raw_frame().drop(columns=["date"]), "before", _to_number, _to_date)
check("no date column: date check not applicable, score still out of 100", not next(c for c in q["checks"] if c["key"] == "dates")["applicable"] and q["score"] == 100.0 and q["points_possible"] == 80)

# worst case stays between 0 and 100
awful = pd.DataFrame({"date": ["x"] * 20, "revenue": ["abc"] * 20, "product": [None] * 20})
q = advanced.quality_score(awful, "before", _to_number, _to_date)
check("score of terrible data stays within 0-100", 0 <= q["score"] <= 100)
check("formula text says the score is not an industry standard", "not an industry standard" in advanced.FORMULA_TEXT)

# before vs after cleaning, end to end through analyze(): 10 bad dates, 5 duplicates
raw = raw_frame(bad_dates=10, dup=5)
tmp = tempfile.mkdtemp(); p = os.path.join(tmp, "q.csv"); raw.to_csv(p, index=False)
res, cl = analyze(load_dataset(p), {"order_id": "order_id", "date": "date", "product": "product", "revenue": "revenue"})
dq = res["data_quality"]
check("quality: before-score lower than after-score once duplicates are removed", dq["before"]["score"] < dq["after"]["score"])
check("quality: invalid dates turned into missing are still penalised after cleaning (not hidden)", next(c for c in dq["after"]["checks"] if c["key"] == "missing")["bad"] >= 10)
check("quality: after-cleaning duplicate check is clean", next(c for c in dq["after"]["checks"] if c["key"] == "duplicates")["bad"] == 0)
check("quality: suggestions are produced", len(dq["suggestions"]) >= 1)
res_keep, _ = analyze(load_dataset(p), {"order_id": "order_id", "date": "date", "product": "product", "revenue": "revenue"}, remove_duplicates=False)
check("quality: if duplicates are kept, the after-score still shows them", next(c for c in res_keep["data_quality"]["after"]["checks"] if c["key"] == "duplicates")["bad"] == 5)

# C. Anomaly detection
base = daily("2024-01-01", "2024-03-31", lambda d: 100 + (d.day % 5) * 2)  # steady days, 100-108
spike = base.copy(); spike.loc[spike["date"] == "2024-02-10", "revenue"] = 1000.0
spike.loc[spike["date"] == "2024-03-05", "revenue"] = 1.0
a = advanced.detect_anomalies(spike)
high = [i for i in a["items"] if i["type"] == "Unusually high sales day"]
low = [i for i in a["items"] if i["type"] == "Unusually low sales day"]
check("daily IQR: the 1000 day is flagged as unusually high with date and actual value", len(high) == 1 and high[0]["when"] == "2024-02-10" and high[0]["actual"] == 1000.0)
check("daily IQR: expected range and baseline are given and correct side", high[0]["expected_high"] < 1000 and high[0]["baseline"] is not None and "above the expected range" in high[0]["reason"])
check("daily IQR: the 1-unit day is flagged as unusually low", len(low) == 1 and low[0]["when"] == "2024-03-05")
check("anomaly reasons never say 'fraud'", not any("fraud" in i["reason"].lower() for i in a["items"]))
check("anomaly notes say a flag is not proof of error or fraud", any("not proof" in n.lower() or "proves" in n.lower() for n in a["notes"]))
spk_vals = spike.groupby("date")["revenue"].sum().values
q1, q3 = np.percentile(spk_vals, [25, 75])
check("IQR upper limit matches independent NumPy calculation", close(high[0]["expected_high"], q3 + 1.5 * (q3 - q1), 0.05))
check("daily chart data is returned with flagged days", a["daily_chart"] is not None and sum(a["daily_chart"]["flagged"]) == 2)

flat = advanced.detect_anomalies(daily("2024-01-01", "2024-03-31", 100))
check("constant sales: nothing is flagged (no false alarms, no division by zero)", len([i for i in flat["items"] if "day" in i["type"]]) == 0)
tiny = advanced.detect_anomalies(daily("2024-01-01", "2024-01-05", 100))
check("very small dataset: no crash, checks skipped with a note", tiny["items"] == [] and any("skipped" in n for n in tiny["notes"]))
nod = advanced.detect_anomalies(pd.DataFrame({"revenue": [1.0, 2.0, 3.0], "product": ["a", "b", "c"]}))
check("no date column: no crash, time checks skipped with a note", nod["items"] == [] and any("No valid dates" in n for n in nod["notes"]))

vals = [1000] * 8 + [3000] + [1000] * 3  # one unexpected month
mm = advanced.detect_anomalies(monthly(vals))
chg = [i for i in mm["items"] if i["type"] == "Unexpected monthly revenue change"]
check("monthly change IQR: the jump to 3000 is flagged (+200%)", any(i["when"] == "2023-09" and close(i["change_pct"], 200.0) for i in chg))
check("monthly change: actual and baseline are reported", chg and chg[0]["actual"] is not None and chg[0]["baseline"] is not None)

fall = advanced.detect_anomalies(monthly([1000, 1000, 1000, 900, 800, 700, 600, 500]))
tr = [i for i in fall["items"] if i["type"] == "Abnormal sales trend"]
check("rolling average: a steady 5-month slide is reported as an abnormal downward trend", len(tr) == 1 and tr[0]["direction"] == "low" and "fallen" in tr[0]["reason"])

# product anomaly: product A is steady (small variation) then jumps; product B steady
rows = []
for i in range(9):
    for name, base_v, wiggle in (("A", 600, (i % 3) * 5), ("B", 400, (i % 2) * 5)):
        first = pd.Timestamp("2023-01-01") + pd.DateOffset(months=i)
        v = base_v + wiggle + (2400 if (name == "A" and i == 8) else 0)
        rows.append({"date": first, "product": name, "revenue": v / 2, "order_id": f"{name}{i}a"})
        rows.append({"date": first + pd.offsets.MonthEnd(0), "product": name, "revenue": v / 2, "order_id": f"{name}{i}b"})
pf = pd.DataFrame(rows)
pa = advanced.detect_anomalies(pf)
pr = [i for i in pa["items"] if i["type"] == "Unusual product performance"]
check("product anomaly: product A's final month is flagged, B is not", len(pr) == 1 and pr[0]["item"] == "A" and pr[0]["when"] == "2023-09")
check("product anomaly: actual value, expected range and reason present", pr[0]["actual"] > pr[0]["expected_high"] and "above its recent average" in pr[0]["reason"])
check("product anomaly: item with zero variation is not flagged (std = 0 is skipped)", not any(i["item"] == "C" for i in advanced.detect_anomalies(pf.assign(product="C", revenue=100.0))["items"]))

# D. Product and category analysis
def plist(n):
    items = [{"name": f"P{i}", "revenue": float(1000 - i * 10), "share_pct": 0.0} for i in range(n)]
    tot = sum(p["revenue"] for p in items)
    for p in items:
        p["share_pct"] = p["revenue"] / tot * 100
    return items

for n, exp_bottom in ((25, 10), (15, 5), (10, 0), (3, 0)):
    pa = advanced.product_analysis(plist(n), 1)
    names = [p["name"] for p in pa["top"]] + [p["name"] for p in pa["bottom"]]
    check(f"{n} products: top {len(pa['top'])}, bottom {len(pa['bottom'])}, no product listed twice", len(pa["bottom"]) == exp_bottom and len(names) == len(set(names)))
pa = advanced.product_analysis(plist(25), 1)
check("top list sorted by revenue and bottom list starts with the lowest", pa["top"][0]["name"] == "P0" and pa["bottom"][0]["name"] == "P24" and pa["bottom"][0]["rank"] == 25)
sh = sorted([p["share_pct"] for p in plist(25)], reverse=True)
check("contribution %: cumulative share of top 10 equals independent sum", close(pa["top"][-1]["cumulative_pct"], sum(sh[:10]), 0.02) and close(pa["concentration"]["top3_pct"], sum(sh[:3]), 0.02))
check("concentration: top 20% of products and Herfindahl index calculated", pa["concentration"]["top20pct_products"] == 5 and close(pa["concentration"]["hhi"], sum(s * s for s in sh), 1.0))
check("concentration measures skipped with a note when fewer than 5 products", "hhi" not in advanced.product_analysis(plist(3), 1)["concentration"])
check("no product column: analysis reported as unavailable", not advanced.product_analysis(None, 1)["available"])

cats = [{"name": f"C{i}", "revenue": 100.0 - i, "share_pct": 20.0 - i, "margin_pct": 30.0} for i in range(6)]
ca = advanced.category_analysis(cats, 30.0)
check("categories: 3 best, 3 low, no overlap", [x["band"] for x in ca["items"]] == ["best"] * 3 + ["low"] * 3)
check("categories: 2 categories -> one best, one low", [x["band"] for x in advanced.category_analysis(cats[:2], 30.0)["items"]] == ["best", "low"])
check("categories: a low margin is flagged for attention", advanced.category_analysis([dict(cats[0], margin_pct=10.0), cats[1]], 30.0)["items"][0]["needs_attention"] != [])

# E. Recommendations
rows = []
for i in range(12):
    first = pd.Timestamp("2023-01-01") + pd.DateOffset(months=i)
    for name, v in (("X", 1000 if i < 9 else 500), ("Y", 1000)):
        for d in (first, first + pd.offsets.MonthEnd(0)):
            rows.append({"date": d, "product": name, "category": "Cat", "revenue": v / 2.0, "order_id": f"{name}{i}{d.day}"})
dec = pd.DataFrame(rows)
tmp2 = os.path.join(tempfile.mkdtemp(), "dec.csv"); dec.to_csv(tmp2, index=False)
res, _ = analyze(load_dataset(tmp2), {"date": "date", "product": "product", "category": "category", "revenue": "revenue", "order_id": "order_id"})
rx = [r for r in res["smart_recommendations"] if "'X'" in r["title"] and "declining" in r["title"]]
check("recommendation for a declining product is produced", len(rx) == 1)
check("its reason holds the real numbers (fell 50.0%, 3,000 to 1,500)", "50.0%" in rx[0]["reason"] and "3,000" in rx[0]["reason"] and "1,500" in rx[0]["reason"])
check("product Y (stable) gets no 'declining' recommendation", not any("'Y'" in r["title"] and "declining" in r["title"] for r in res["smart_recommendations"]))
check("every recommendation has a priority, text and a reason", all(r["priority"] in ("High", "Medium", "Low") and r["recommendation"] and r["reason"] for r in res["smart_recommendations"]))
check("no profit data: no profit/margin recommendation is invented", not any(("margin" in (r["reason"] + r["title"]).lower() or r["area"] == "Profit") for r in res["smart_recommendations"]))

# Integration with the existing pipeline and the sample files
full = load_dataset(os.path.join(S, "sample_sales_synthetic.csv"))
mfull = profile_dataset(full)["suggested_mapping"]
rf, cf = analyze(full, mfull)
check("full sample: advanced analytics ran without error", rf["advanced_error"] is None and all(rf[k] for k in ("comparison", "data_quality", "anomalies", "product_analysis", "category_analysis", "smart_recommendations")))
raw = pd.read_csv(os.path.join(S, "sample_sales_synthetic.csv")).drop_duplicates()
raw["d"] = pd.to_datetime(raw["Order Date"])
y24, y23 = raw[raw["d"].dt.year == 2024]["Sales Amount"].sum(), raw[raw["d"].dt.year == 2023]["Sales Amount"].sum()
check("full sample: year growth equals independent pandas calculation", close(rf["comparison"]["year"]["growth"]["revenue_pct"], (y24 - y23) / y23 * 100))
dec24, nov24 = [raw[(raw["d"].dt.year == 2024) & (raw["d"].dt.month == m)]["Sales Amount"].sum() for m in (12, 11)]
check("full sample: December vs November growth equals independent calculation", close(rf["comparison"]["month"]["growth"]["revenue_pct"], (dec24 - nov24) / nov24 * 100))
check("full sample: top product of the new analysis equals the existing analysis", rf["product_analysis"]["top"][0]["name"] == rf["products"][0]["name"])
check("full sample: quality score before < after (25 duplicates removed)", rf["data_quality"]["before"]["score"] < rf["data_quality"]["after"]["score"] <= 100)
check("full sample: result is JSON serialisable", bool(json.dumps({k: v for k, v in rf.items() if not k.startswith("_")})))
check("existing outputs are still present", rf["insights"] and rf["recommendations"] and rf["monthly"] and rf["products"])

alt = load_dataset(os.path.join(S, "sample_sales_alt_columns.csv"))
ra, _ = analyze(alt, profile_dataset(alt)["suggested_mapping"])
check("alt-column sample (no profit): advanced analytics ran", ra["advanced_error"] is None and ra["comparison"]["month"]["available"])
check("alt-column sample: profit not invented anywhere", ra["comparison"]["month"]["current"]["profit"] is None and not any(r["area"] == "Profit" for r in ra["smart_recommendations"]))
check("alt-column sample: year comparison says there is no earlier year", not ra["comparison"]["year"]["available"] and "no earlier year" in ra["comparison"]["year"]["reason"])
check("alt-column sample: partial last month (15 Aug) is not used for comparison", ra["comparison"]["month"]["current_label"] == "2023-07")
json.dumps({k: v for k, v in ra.items() if not k.startswith("_")})

# different column names: rename the full sample's columns and expect identical results
ren = pd.read_csv(os.path.join(S, "sample_sales_synthetic.csv")).rename(columns={
    "Order ID": "Invoice No", "Order Date": "Txn Date", "Product Name": "Item Name", "Category": "Department",
    "Region": "State", "Quantity": "Units Sold", "Unit Price": "Selling Price", "Sales Amount": "Total Sales",
    "Total Cost": "COGS", "Profit": "Net Profit", "Customer ID": "Client", "Discount %": "Disc"})
pr_ = os.path.join(tempfile.mkdtemp(), "renamed.csv"); ren.to_csv(pr_, index=False)
rn = load_dataset(pr_)
rr, _ = analyze(rn, profile_dataset(rn)["suggested_mapping"])
check("renamed columns: same year growth as the original file", close(rr["comparison"]["year"]["growth"]["revenue_pct"], rf["comparison"]["year"]["growth"]["revenue_pct"]))
check("renamed columns: same data quality scores", rr["data_quality"]["after"]["score"] == rf["data_quality"]["after"]["score"])

# messy sample: known injected problems
mess = load_dataset(os.path.join(S, "sample_sales_messy.csv"))
rm, _ = analyze(mess, profile_dataset(mess)["suggested_mapping"])
dq = rm["data_quality"]
check("messy sample: 12 duplicates found", next(c for c in dq["before"]["checks"] if c["key"] == "duplicates")["bad"] == 12)
check("messy sample: invalid dates and numbers found", next(c for c in dq["before"]["checks"] if c["key"] == "dates")["bad"] == 6 and next(c for c in dq["before"]["checks"] if c["key"] == "numbers")["bad"] == 8)
check("messy sample: score is clearly below 100 before cleaning and improves after", dq["before"]["score"] < 90 and dq["after"]["score"] > dq["before"]["score"])
check("messy sample: the injected 14 May 2024 spike is detected", any(i["when"] == "2024-05-14" and i["type"] == "Unusually high sales day" for i in rm["anomalies"]["items"]))
check("messy sample: the collapsing 'Desk Lamp' is recommended for review", any("Desk Lamp" in r["title"] and "declining" in r["title"] for r in rm["smart_recommendations"]))

# Excel export has the new sheets
out = os.path.join(tempfile.mkdtemp(), "r.xlsx"); export_excel(rf, cf, out)
sheets = set(pd.ExcelFile(out).sheet_names)
check("Excel export keeps old sheets and adds the new ones", {"Summary", "Monthly", "Cleaned Data", "Comparison", "Quality Score", "Anomalies", "Top 10 Products", "Categories Ranked", "Smart Recommendations"} <= sheets)
out2 = os.path.join(tempfile.mkdtemp(), "r2.xlsx"); export_excel(ra, analyze(alt, profile_dataset(alt)["suggested_mapping"])[1], out2)
check("Excel export works for the file without profit", "Comparison" in set(pd.ExcelFile(out2).sheet_names))

work = tempfile.mkdtemp(); os.environ["SSA_WORK_DIR"] = work
shutil.copy(os.path.join(S, "sample_sales_messy.csv"), os.path.join(work, "upload_" + "a" * 32 + ".csv"))
import service
cl_ = service.app.test_client()
resp = cl_.post("/analyze", json={"file": "upload_" + "a" * 32 + ".csv", "mapping": profile_dataset(mess)["suggested_mapping"]})
body = resp.get_json()
check("Flask /analyze returns 200 with the new sections", resp.status_code == 200 and body["comparison"] and body["data_quality"]["before"]["score"] is not None and body["anomalies"]["items"])

print(f"\nAll {passed} advanced-analytics checks passed.")

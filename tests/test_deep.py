"""Tests for analytics/deep.py (deep dive). Each check prints PASS/FAIL; exit code 1 if any fails."""
import os, sys, json
import numpy as np, pandas as pd
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "analytics"))
import analyzer as an, deep

fails = 0
def check(name, cond):
    global fails
    print(("PASS " if cond else "FAIL ") + name)
    fails += 0 if cond else 1

df = an.load_dataset(os.path.join(ROOT, "sample_data", "sample_sales_synthetic.csv"))
res, clean = an.analyze(df, an.suggest_mapping(df))
d = res["deep"]
check("deep block present and JSON-safe", d is not None and json.dumps(d))
check("all six parts available on full sample", all(d[k]["available"] for k in ("customers", "forecast", "abc", "seasonality", "discounts", "matrix")))

# RFM: independent check
c = d["customers"]
check("RFM customers add up to unique customers", sum(s["customers"] for s in c["segments"]) == clean["customer"].nunique() == c["total_customers"])
check("RFM revenue shares add up to ~100%", abs(sum(s["revenue_pct"] for s in c["segments"]) - 100) < 0.6)
per = clean.groupby("customer")["order_id"].nunique()
check("repeat rate matches pandas", abs(c["repeat_rate_pct"] - (per >= 2).mean() * 100) < 0.11)

# ABC: classes cover everything and A is ~80%
a = d["abc"]["classes"]
check("ABC products add up", sum(x["products"] for x in a) == clean["product"].nunique())
check("ABC revenue adds up to 100%", abs(sum(x["revenue_pct"] for x in a) - 100) < 0.3)
check("class A holds at least 80% of revenue", a[0]["revenue_pct"] >= 79.9)

# Forecast
f = d["forecast"]
check("forecast has 3 future months after last history month", len(f["forecast"]) == 3 and f["forecast"][0]["label"] > f["history"][-1]["label"])
check("forecast band is ordered low <= value <= high", all(x["low"] <= x["revenue"] <= x["high"] for x in f["forecast"]))
check("forecast values non-negative", all(x["revenue"] >= 0 for x in f["forecast"]))
check("24 months of data -> seasonality used and back-test reported", f["uses_seasonality"] and f["backtest_mape_pct"] is not None)

# Seasonality / discounts / matrix
check("seasonality has 12 months", len(d["seasonality"]["months"]) == 12)
check("seasonality index averages ~100", abs(np.mean([m["index"] for m in d["seasonality"]["months"]]) - 100) < 3)
check("discount revenue shares add up", abs(sum(b["revenue_pct"] for b in d["discounts"]["bands"]) - 100) < 0.3)
check("matrix quadrants cover all products", sum(q["products"] for q in d["matrix"]["summary"]) == clean["product"].nunique())

# Summary and health score
sm = d["summary"]
check("executive summary has lines and a 0-100 health score", len(sm["lines"]) >= 3 and 0 <= sm["health"]["score"] <= 100)
check("no 'None' text in summary lines", not any("None" in l["text"] for l in sm["lines"]))

# Degradation: missing columns / tiny data never crash
tiny = clean.head(5).drop(columns=["customer", "discount", "profit"])
out = deep.run_deep(tiny, {"kpis": {"total_revenue": 1}})
check("tiny data without customer/discount/profit degrades gracefully", all(not out[k]["available"] for k in ("customers", "forecast", "discounts", "matrix", "seasonality")))
check("every unavailable part explains why", all(out[k].get("reason") for k in ("customers", "forecast", "discounts", "matrix")))
no_cust = clean.drop(columns=["customer"])
check("works without customer column", not deep.run_deep(no_cust, res)["customers"]["available"] and deep.run_deep(no_cust, res)["abc"]["available"])
frac = clean.copy(); frac["discount"] = frac["discount"] / 100
check("discount given as fractions (0.1) is understood", deep.discount_impact(frac)["available"])
short = clean[clean["date"] < "2023-09-01"]
check("under 12 months -> seasonality refuses, forecast still works", not deep.seasonality(short)["available"] and deep.forecast(short)["available"])
print(f"\n{'All deep-dive checks passed.' if not fails else str(fails) + ' check(s) FAILED'}")
sys.exit(1 if fails else 0)

"""
Extra analysis: sales comparison, data quality score, anomaly detection,
product/category analysis and recommendations.

If a column is missing, that part just says "not available".
I put all the limit values at the top so they are easy to change.
analyzer.py imports this file, so this file does not import analyzer.py
(otherwise it becomes a circular import).
"""
import math
import numpy as np
import pandas as pd

# CONSTANTS (the only "magic numbers"; all are explained in the output text)
FLAT_PCT = 1.0  # growth between -1% and +1% is called "flat"
IQR_K = 1.5  # standard IQR fence: Q1 - 1.5*IQR and Q3 + 1.5*IQR
MIN_DAYS_FOR_DAILY = 14  # need at least this many selling days for the daily IQR check
MIN_CHANGES_FOR_MOM = 6  # need at least this many month-to-month changes for the IQR check
ROLLING_WINDOW = 6  # product/category baseline = average of up to 6 earlier months
MIN_HISTORY = 4  # ... but at least 4 earlier months are needed
SIGMA = 2.0  # product/category value must be more than 2 standard deviations away
MIN_ENTITY_CHANGE_PCT = 25.0  # ... AND differ from its baseline by at least 25%
MIN_ENTITY_SHARE_PCT = 1.0  # ... AND its baseline must be at least 1% of an average month
TREND_STREAK = 3  # rolling 3-month average moving the same way 3 times in a row
MAX_ANOMALIES_PER_TYPE = 10
DECLINE_PCT = 15.0  # a product/category/region is "declining" if recent period fell 15%+
MATERIAL_SHARE_PCT = 1.0  # ... and it had at least 1% of revenue in the earlier period
MOVE_PCT = 10.0  # month/year growth beyond +-10% triggers a recommendation
MARGIN_GAP_PTS = 5.0  # "low margin" = 5 percentage points below the overall margin
GOOD_QUALITY = 85.0  # score bands used only for colour/label in this project
FAIR_QUALITY = 70.0

NUMERIC_FIELDS = ["quantity", "unit_cost", "unit_price", "revenue", "cost", "profit", "discount"]
TEXT_FIELDS = ["product", "category", "region"]
FIELD_NAMES = {
    "order_id": "Order ID", "date": "Date", "product": "Product", "category": "Category",
    "region": "Region", "customer": "Customer", "quantity": "Quantity", "unit_price": "Unit price",
    "revenue": "Revenue", "cost": "Total cost", "unit_cost": "Cost per unit", "profit": "Profit", "discount": "Discount",
}


# Small helpers
def _n(x, digits=2):
    """Plain Python float (or None) so the result is always JSON-safe."""
    if x is None:
        return None
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    if math.isnan(x) or math.isinf(x):
        return None
    return round(x, digits)


def _money(v):
    return "N/A" if v is None else f"{v:,.0f}"


def _pct(cur, prev):
    """Growth % from prev to cur. None when there is no usable baseline (prev is 0, negative or missing)."""
    if cur is None or prev is None or prev <= 0:
        return None
    return (cur - prev) / prev * 100.0


def _trend(pct):
    if pct is None:
        return "unavailable"
    if pct > FLAT_PCT:
        return "positive"
    if pct < -FLAT_PCT:
        return "negative"
    return "flat"


def _fmt_pct(p):
    return "N/A" if p is None else f"{p:+.1f}%"


def _jsonable(obj):
    """Recursively convert NumPy/Pandas values so json.dumps never fails; NaN becomes None."""
    if isinstance(obj, dict):
        return {str(k): _jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_jsonable(v) for v in obj]
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating, float)):
        return _n(obj, 4)
    if isinstance(obj, (np.bool_,)):
        return bool(obj)
    if isinstance(obj, (pd.Period, pd.Timestamp)):
        return str(obj)
    return obj


def _has(df, field):
    return field in df and df[field].notna().any()


def _month_table(clean):
    """One row per calendar month between the first and last date (months with no sales are kept as zero).
    Column 'complete' is False for a first month that starts after day 1 and for a last month that ends
    before its last day. This is the same rule the existing insights use, so both parts agree."""
    d = clean[clean["date"].notna()]
    if d.empty:
        return None
    month = d["date"].dt.to_period("M")
    t = pd.DataFrame({"revenue": d.groupby(month)["revenue"].sum(), "rows": d.groupby(month).size()})
    full = pd.period_range(t.index.min(), t.index.max(), freq="M")
    t = t.reindex(full)
    t["has_data"] = t["rows"].notna()
    t[["revenue", "rows"]] = t[["revenue", "rows"]].fillna(0.0)
    t["complete"] = True
    first, last = d["date"].min(), d["date"].max()
    if first.day != 1:
        t.loc[full[0], "complete"] = False
    if last != last + pd.offsets.MonthEnd(0):
        t.loc[full[-1], "complete"] = False
    return t


def _metrics(rows, has_profit, has_order):
    """Revenue, orders, profit, average order value for a slice of rows."""
    revenue = float(rows["revenue"].sum())
    orders = int(rows["order_id"].nunique()) if has_order else int(len(rows))
    out = {"revenue": _n(revenue), "orders": orders,
           "profit": _n(rows["profit"].sum()) if has_profit else None,
           "aov": _n(revenue / orders) if orders else None}
    return out


def _compare_metrics(cur, prev):
    growth = {
        "revenue_pct": _n(_pct(cur["revenue"], prev["revenue"])),
        "orders_pct": _n(_pct(cur["orders"], prev["orders"])),
        "profit_pct": _n(_pct(cur["profit"], prev["profit"])) if cur["profit"] is not None else None,
        "aov_pct": _n(_pct(cur["aov"], prev["aov"])),
    }
    trend = {k.replace("_pct", ""): _trend(v) for k, v in growth.items()}
    notes = []
    if prev["revenue"] is not None and prev["revenue"] <= 0:
        notes.append("The earlier period has no revenue, so revenue growth % cannot be calculated (shown as N/A, not 0%).")
    if prev["orders"] == 0:
        notes.append("The earlier period has no orders, so order growth % cannot be calculated.")
    if cur["profit"] is not None and (prev["profit"] is None or prev["profit"] <= 0):
        notes.append("Profit growth % is N/A because the earlier period's profit is zero or negative; compare the amounts instead.")
    return growth, trend, notes


# A. Advanced sales comparison
def sales_comparison(clean):
    """Latest complete month vs the month before it, and latest year vs previous year (like-for-like months)."""
    out = {"month": {"available": False, "reason": ""}, "year": {"available": False, "reason": ""},
           "mom_series": None, "notes": []}
    if not _has(clean, "date"):
        reason = "Sales comparison needs a valid date column."
        out["month"]["reason"] = out["year"]["reason"] = reason
        return out
    has_profit, has_order = _has(clean, "profit"), _has(clean, "order_id")
    t = _month_table(clean)
    d = clean[clean["date"].notna()].copy()
    d["month"] = d["date"].dt.to_period("M")
    complete = t.index[t["complete"]]
    if len(complete) < len(t):
        out["notes"].append("The first and/or last month in the file is incomplete, so it is not used as a comparison month.")

    # month-over-month growth series (for the chart)
    series = []
    for p in t.index:
        prev_p = p - 1
        row = {"label": str(p), "revenue": _n(t.loc[p, "revenue"]), "complete": bool(t.loc[p, "complete"]), "growth_pct": None}
        if t.loc[p, "complete"] and prev_p in t.index and t.loc[prev_p, "complete"]:
            row["growth_pct"] = _n(_pct(float(t.loc[p, "revenue"]), float(t.loc[prev_p, "revenue"])))
        series.append(row)
    out["mom_series"] = series

    # current month vs previous month
    if len(complete) == 0:
        out["month"]["reason"] = "No complete month was found in the data."
    else:
        cur_p = complete[-1]
        prev_p = cur_p - 1
        if prev_p not in t.index:
            out["month"]["reason"] = f"There is no data for the month before {cur_p}, so no month comparison is possible."
        elif not t.loc[prev_p, "complete"]:
            out["month"]["reason"] = f"The month before {cur_p} ({prev_p}) is incomplete in the file, so it cannot be fairly compared."
        else:
            cur = _metrics(d[d["month"] == cur_p], has_profit, has_order)
            prev = _metrics(d[d["month"] == prev_p], has_profit, has_order)
            growth, trend, notes = _compare_metrics(cur, prev)
            for p in (cur_p, prev_p):
                if not t.loc[p, "has_data"]:
                    notes.append(f"No sales rows exist for {p}; it was treated as zero sales.")
            out["month"] = {"available": True, "reason": "", "current_label": str(cur_p), "previous_label": str(prev_p),
                            "current": cur, "previous": prev, "growth": growth, "trend": trend, "notes": notes}

    # current year vs previous year (like-for-like months only)
    last_year = int(t.index[-1].year)
    cur_months = [p for p in complete if p.year == last_year]
    if not cur_months:
        out["year"]["reason"] = f"No complete month was found in {last_year}."
        return out
    if last_year - 1 < int(t.index[0].year):
        out["year"]["reason"] = f"The data starts in {t.index[0].year}, so there is no earlier year to compare with {last_year}."
        return out
    common = []
    for p in cur_months:
        q = pd.Period(year=last_year - 1, month=p.month, freq="M")
        if q in t.index and t.loc[q, "complete"]:
            common.append(p.month)
    if not common:
        out["year"]["reason"] = f"{last_year - 1} has no complete month that matches the complete months of {last_year}."
        return out
    cur_rows = d[(d["month"].dt.year == last_year) & d["month"].dt.month.isin(common)]
    prev_rows = d[(d["month"].dt.year == last_year - 1) & d["month"].dt.month.isin(common)]
    cur, prev = _metrics(cur_rows, has_profit, has_order), _metrics(prev_rows, has_profit, has_order)
    growth, trend, notes = _compare_metrics(cur, prev)
    names = pd.Series(common).map(lambda m: pd.Period(year=2000, month=m, freq="M").strftime("%b")).tolist()
    basis = f"{names[0]}-{names[-1]}" if len(common) > 1 else names[0]
    if len(common) < 12:
        notes.append(f"Like-for-like comparison: only {len(common)} month(s) ({', '.join(names)}) are complete in both years, "
                     "so only those months are compared. A full-year comparison needs all 12 months in both years.")
    for m in common:
        for y in (last_year, last_year - 1):
            p = pd.Period(year=y, month=m, freq="M")
            if not t.loc[p, "has_data"]:
                notes.append(f"No sales rows exist for {p}; it was treated as zero sales.")
    out["year"] = {"available": True, "reason": "", "current_label": f"{last_year} ({basis})",
                   "previous_label": f"{last_year - 1} ({basis})", "current": cur, "previous": prev,
                   "growth": growth, "trend": trend, "notes": notes}
    return out


# B. Data quality score
# (key, display name, maximum points, % of bad values at which ALL points are lost)
QUALITY_CHECKS = [
    ("missing", "Missing values", 25, 20.0),
    ("duplicates", "Duplicate records", 20, 10.0),
    ("dates", "Invalid dates", 20, 10.0),
    ("numbers", "Invalid numerical values", 20, 10.0),
    ("consistency", "Inconsistent data", 15, 10.0),
]

FORMULA_TEXT = (
    "This is a score designed for this project; it is not an industry standard. "
    "Five checks share 100 points: Missing values 25, Duplicate records 20, Invalid dates 20, "
    "Invalid numerical values 20, Inconsistent data 15. For each check we measure the percentage of bad items "
    "(bad cells, rows or values). Points lost = check points x (bad % / full-loss %), never more than the check's points. "
    "Full-loss % is 20% for Missing values and 10% for the other four checks, so for example 5% duplicate rows "
    "loses half of the 20 duplicate points. Score = points kept / points of the applicable checks x 100. "
    "A check that cannot be measured (for example Invalid dates when no date column is mapped) is skipped and the "
    "rest are scaled to 100. Bands used in this project: Good 85+, Fair 70-84, Needs work below 70."
)


def _band(score):
    return "Good" if score >= GOOD_QUALITY else ("Fair" if score >= FAIR_QUALITY else "Needs work")


def _variant_mask(series):
    """True for rows whose text has more than one spelling that differs only by case or spaces
    (e.g. 'Laptop' and 'laptop '). Returns (mask, up to 3 example names)."""
    s = series.dropna().astype(str)
    if s.empty:
        return pd.Series(False, index=series.index), []
    key = s.str.lower().str.replace(r"\s+", " ", regex=True).str.strip()
    spellings = s.groupby(key).nunique()
    bad_keys = spellings[spellings > 1].index
    mask = key.isin(bad_keys).reindex(series.index, fill_value=False)
    return mask, [str(k) for k in list(bad_keys)[:3]]


def quality_score(work, stage, to_number=None, to_date=None):
    """Score one version of the data.
    stage = "before": `work` still holds the raw text from the file (only the mapped columns).
    stage = "after":  `work` is the cleaned data (numbers and dates already converted).
    to_number / to_date are analyzer._to_number / analyzer._to_date (used for the "before" stage only)."""
    n = int(len(work))
    cols = list(work.columns)
    empty = {"stage": stage, "score": None, "band": None, "rows": n, "checks": [], "formula": FORMULA_TEXT}
    if n == 0 or not cols:
        return empty

    # parse values so we can count invalid ones and test consistency
    num, invalid_num, nonblank_num = {}, {}, {}
    for f in [c for c in NUMERIC_FIELDS if c in work]:
        if stage == "before":
            nonblank = work[f].notna()
            parsed = to_number(work[f].dropna()).reindex(work.index)
            invalid_num[f] = int((nonblank & parsed.isna()).sum())
            nonblank_num[f] = int(nonblank.sum())
            num[f] = parsed
        else:
            num[f] = pd.to_numeric(work[f], errors="coerce")
            invalid_num[f], nonblank_num[f] = 0, int(work[f].notna().sum())
    dates, invalid_dates, nonblank_dates = None, 0, 0
    if "date" in work:
        if stage == "before":
            nonblank = work["date"].notna()
            dates = to_date(work["date"].dropna()).reindex(work.index)
            invalid_dates, nonblank_dates = int((nonblank & dates.isna()).sum()), int(nonblank.sum())
        else:
            dates, invalid_dates, nonblank_dates = work["date"], 0, int(work["date"].notna().sum())

    checks = []

    def add(key, bad, total, detail, reason, suggestion, applicable=True):
        name, weight, full = next((c[1], c[2], c[3]) for c in QUALITY_CHECKS if c[0] == key)
        if not applicable or total == 0:
            checks.append({"key": key, "name": name, "max_points": weight, "applicable": False, "points": None,
                           "deduction": None, "bad": 0, "total": 0, "bad_pct": None, "full_loss_pct": full,
                           "detail": detail, "reason": reason, "suggestion": ""})
            return
        bad_pct = bad / total * 100.0
        deduction = weight * min(1.0, bad_pct / full)
        checks.append({"key": key, "name": name, "max_points": weight, "applicable": True,
                       "points": _n(weight - deduction), "deduction": _n(deduction), "bad": int(bad), "total": int(total),
                       "bad_pct": _n(bad_pct), "full_loss_pct": full, "detail": detail,
                       "reason": reason, "suggestion": suggestion if bad else ""})

    # 1. missing values (all mapped columns)
    missing_by = work.isna().sum()
    cells, missing = n * len(cols), int(missing_by.sum())
    worst = [f"{FIELD_NAMES.get(c, c)} ({int(v):,})" for c, v in missing_by.sort_values(ascending=False).items() if v > 0][:3]
    add("missing", missing, cells,
        f"{missing:,} of {cells:,} cells are empty.",
        ("Most missing: " + ", ".join(worst) + ".") if worst else "No missing values.",
        "Make key fields (date, product, amount) mandatory when sales are recorded, and fill or remove blank rows before upload.")

    # 2. duplicates
    dup = int(work.duplicated().sum())
    add("duplicates", dup, n, f"{dup:,} of {n:,} rows exactly repeat an earlier row.",
        "Exact duplicate rows can double-count sales." if dup else "No duplicate rows.",
        "Remove repeated rows (tick 'Remove exact duplicate rows') and add a unique order ID so repeats can be told apart from real repeat sales.")

    # 3. invalid dates
    add("dates", invalid_dates, nonblank_dates,
        f"{invalid_dates:,} of {nonblank_dates:,} filled date values could not be read as dates.",
        "Unreadable dates are left out of trends and comparisons." if invalid_dates else "All filled dates are valid.",
        "Use one date format such as YYYY-MM-DD for the whole column.", applicable="date" in work)

    # 4. invalid numbers
    bad_num, tot_num = sum(invalid_num.values()), sum(nonblank_num.values())
    bad_fields = [f"{FIELD_NAMES.get(f, f)} ({v:,})" for f, v in invalid_num.items() if v]
    add("numbers", bad_num, tot_num, f"{bad_num:,} of {tot_num:,} filled numeric values are not valid numbers.",
        ("Invalid values found in: " + ", ".join(bad_fields) + ".") if bad_fields else "All filled numeric values are valid.",
        "Keep amount, quantity and price columns purely numeric (no text such as 'abc' or '12kg').", applicable=bool(num))

    # 5. inconsistent data (a row is counted once even if it breaks several rules)
    flag = pd.Series(False, index=work.index)
    issues = []

    def mark(mask, text):
        nonlocal flag
        mask = mask.fillna(False)
        if int(mask.sum()):
            flag = flag | mask
            issues.append(f"{int(mask.sum()):,} {text}")

    if "quantity" in num:
        mark(num["quantity"] <= 0, "row(s) with zero or negative quantity")
    if "unit_price" in num:
        mark(num["unit_price"] < 0, "row(s) with negative unit price")
    if "revenue" in num:
        mark(num["revenue"] < 0, "row(s) with negative revenue (may be genuine returns, but need review)")
    if all(f in num for f in ("revenue", "quantity", "unit_price")):
        expected = num["quantity"] * num["unit_price"]
        if "discount" in num and num["discount"].notna().any():
            disc = num["discount"]
            if disc.dropna().le(1).all():  # same rule as the cleaning step: 0.1 means 10%
                disc = disc * 100
            expected = expected * (1 - disc.fillna(0) / 100.0)
        gap = (num["revenue"] - expected).abs() > 0.02 * expected.abs().clip(lower=1e-9)
        mark(gap & num["revenue"].notna() & expected.notna(),
             "row(s) where revenue differs from quantity x unit price (after discount, if given) by more than 2%")
    if "revenue" in num and "profit" in num:
        mark((num["profit"] > num["revenue"]) & (num["revenue"] > 0), "row(s) where profit is larger than revenue")
    for f in TEXT_FIELDS:
        if f in work:
            mask, examples = _variant_mask(work[f])
            mark(mask, f"row(s) where {FIELD_NAMES[f].lower()} is spelled in different ways "
                       f"(for example {', '.join(repr(e) for e in examples)})")
    incons = int(flag.sum())
    add("consistency", incons, n, f"{incons:,} of {n:,} rows break at least one consistency rule.",
        ("; ".join(issues) + ".") if issues else "No inconsistent rows were found by the rules used.",
        "Check negative or zero quantities, make amounts match quantity x price, and use one spelling for each product/category/region name.")

    applicable = [c for c in checks if c["applicable"]]
    max_pts = sum(c["max_points"] for c in applicable)
    kept = sum(c["points"] for c in applicable)
    score = _n(kept / max_pts * 100.0, 1) if max_pts else None
    return {"stage": stage, "score": score, "band": _band(score) if score is not None else None,
            "rows": n, "checks": checks, "points_kept": _n(kept), "points_possible": max_pts, "formula": FORMULA_TEXT}


def quality_before_after(raw_work, clean, to_number, to_date):
    before = quality_score(raw_work, "before", to_number, to_date)
    # score only the columns the user mapped (plus revenue and profit), not the extra calculated ones
    scored = clean if raw_work is None else clean[[c for c in clean.columns if c in raw_work.columns or c in ("revenue", "profit")]]
    after = quality_score(scored, "after")
    out = {"before": before, "after": after, "formula": FORMULA_TEXT, "suggestions": [], "note": (
        "'After cleaning' counts any value that cleaning turned into a missing value under 'Missing values', "
        "so cleaning cannot hide a problem. Rows removed during cleaning are no longer counted.")}
    if after["score"] is not None and before["score"] is not None:
        out["change"] = _n(after["score"] - before["score"], 1)
    seen = set()
    for c in (after["checks"] or []):
        if c["applicable"] and c["suggestion"] and c["key"] not in seen:
            out["suggestions"].append({"check": c["name"], "points_lost": c["deduction"], "text": c["suggestion"]})
            seen.add(c["key"])
    out["suggestions"].sort(key=lambda s: -(s["points_lost"] or 0))
    # issues that cleaning removed (found before, absent after) also deserve a prevention tip
    for c in (before["checks"] or []):
        if c["applicable"] and c["suggestion"] and c["key"] not in seen:
            out["suggestions"].append({"check": c["name"] + " (fixed by cleaning, prevent at source)",
                                       "points_lost": 0.0, "text": c["suggestion"]})
            seen.add(c["key"])
    return out


# Shared helper: change in revenue per product / category / region, recent vs earlier months
def period_change(clean, field):
    """Compare the last N complete months with the N months before them (N = 3, or fewer if data is short).
    Returns {"window": N, "recent_label": ..., "earlier_label": ..., "items": [..]} or None."""
    if not _has(clean, "date") or not _has(clean, field):
        return None
    t = _month_table(clean)
    complete = t.index[t["complete"]]
    if len(complete) == 0:
        return None
    end = complete[-1]
    avail = 0  # how many months in a row, ending at `end`, are complete
    while (end - avail) in t.index and t.loc[end - avail, "complete"]:
        avail += 1
    window = min(3, avail // 2)
    if window < 1:
        return None
    recent = [end - i for i in range(window)]
    earlier = [end - window - i for i in range(window)]
    d = clean[clean["date"].notna() & clean[field].notna()].copy()
    d["month"] = d["date"].dt.to_period("M")
    rec = d[d["month"].isin(recent)].groupby(field)["revenue"].sum()
    ear = d[d["month"].isin(earlier)].groupby(field)["revenue"].sum()
    names = sorted(set(rec.index) | set(ear.index), key=str)
    ear_total = float(ear.sum())
    items = []
    for nm in names:
        r_v, e_v = float(rec.get(nm, 0.0)), float(ear.get(nm, 0.0))
        items.append({"name": str(nm), "recent": _n(r_v), "earlier": _n(e_v), "change_pct": _n(_pct(r_v, e_v)),
                      "change_amount": _n(r_v - e_v), "earlier_share_pct": _n(e_v / ear_total * 100) if ear_total > 0 else None})
    return {"window": window, "recent_label": f"{recent[-1]} to {recent[0]}", "earlier_label": f"{earlier[-1]} to {earlier[0]}",
            "items": items}


def _declining(pc, min_drop=DECLINE_PCT):
    """Entities from period_change() that fell by `min_drop`% or more and were material in the earlier period."""
    if not pc:
        return []
    out = [i for i in pc["items"] if i["change_pct"] is not None and i["change_pct"] <= -min_drop
           and (i["earlier_share_pct"] or 0) >= MATERIAL_SHARE_PCT]
    return sorted(out, key=lambda i: i["change_amount"])


# C. Anomaly detection
def _fences(values, k=IQR_K):
    q1, q3 = np.percentile(values, [25, 75])
    iqr = q3 - q1
    return float(q1 - k * iqr), float(q3 + k * iqr), float(iqr)


def _entity_anomalies(clean, field, kind_label):
    """Unusual monthly revenue for a product/category compared with its own recent months (rolling baseline)."""
    d = clean[clean["date"].notna() & clean[field].notna()].copy()
    t = _month_table(clean)
    complete = t.index[t["complete"]]
    if len(complete) < MIN_HISTORY + 1 or d.empty:
        return []
    d["month"] = d["date"].dt.to_period("M")
    d = d[d["month"].isin(complete)]
    pivot = d.pivot_table(index="month", columns=field, values="revenue", aggfunc="sum").reindex(complete).fillna(0.0)
    avg_month_total = float(pivot.sum(axis=1).mean())
    pivot = pivot[pivot.sum().sort_values(ascending=False).head(150).index]  # only the biggest items can pass the 1% rule
    active = (pivot > 0).cummax()
    pv = pivot.where(active)  # months before an item's first sale are ignored, not counted as zero
    hist = pv.shift(1).rolling(ROLLING_WINDOW, min_periods=MIN_HISTORY)
    mean, std = hist.mean(), hist.std()
    found = []
    for item in pv.columns:
        for p in pv.index:
            actual, m, s = pv.at[p, item], mean.at[p, item], std.at[p, item]
            if pd.isna(actual) or pd.isna(m) or pd.isna(s) or s <= 0 or m <= 0:
                continue
            low, high = m - SIGMA * s, m + SIGMA * s
            change = (actual - m) / m * 100
            if (actual > high or actual < low) and abs(change) >= MIN_ENTITY_CHANGE_PCT \
                    and m / avg_month_total * 100 >= MIN_ENTITY_SHARE_PCT:
                direction = "high" if actual > high else "low"
                found.append({
                    "type": f"Unusual {kind_label} performance", "when": str(p), "item": str(item),
                    "actual": _n(actual), "expected_low": _n(max(low, 0.0)), "expected_high": _n(high), "baseline": _n(m),
                    "direction": direction, "method": f"Rolling average of the previous {ROLLING_WINDOW} months +/- {SIGMA:g} standard deviations",
                    "reason": (f"{kind_label.capitalize()} '{item}' had revenue of {_money(actual)} in {p}, which is "
                               f"{abs(change):.0f}% {'above' if direction == 'high' else 'below'} its recent average of {_money(m)} "
                               f"and outside the expected range {_money(max(low, 0.0))} to {_money(high)}."),
                    "_rank": abs(actual - m)})
    # If the same item was also unusual exactly 12 months earlier, the pattern may simply be seasonal.
    seen = {(f["item"], f["when"]) for f in found}
    for f in found:
        year_ago = str(pd.Period(f["when"], freq="M") - 12)
        if (f["item"], year_ago) in seen:
            f["seasonal_hint"] = True
            f["reason"] += f" The same item was also unusual in {year_ago}, so this may be a regular seasonal pattern."
    found.sort(key=lambda a: -a["_rank"])
    return found[:MAX_ANOMALIES_PER_TYPE]


def detect_anomalies(clean, products_total=None):
    """Explainable statistical flags. A flag means 'unusual compared with the rest of this file',
    NOT 'wrong' and NOT 'fraud'. products_total = list of {name, revenue} for the product-level IQR check."""
    out = {"available": True, "items": [], "counts": {}, "methods": [], "notes": [], "daily_chart": None}
    items = []
    d = clean[clean["date"].notna()] if "date" in clean else clean.iloc[0:0]

    # 1. unusually high / low sales days (IQR on daily revenue)
    if len(d):
        daily = d.groupby(d["date"].dt.normalize())["revenue"].sum().sort_index()
        if len(daily) >= MIN_DAYS_FOR_DAILY:
            lo, hi, iqr = _fences(daily.values)
            med = float(daily.median())
            out["methods"].append(f"Daily revenue IQR rule: a day is unusual if its revenue is above Q3 + {IQR_K:g} x IQR "
                                  f"({_money(hi)}) or below Q1 - {IQR_K:g} x IQR ({_money(lo)}). Typical (median) day: {_money(med)}.")
            if lo <= 0:
                out["notes"].append("The lower daily limit is zero or below, so no day can be flagged as unusually low. "
                                    "Days with no sales at all are not treated as anomalies (they may be holidays).")
            flagged = daily[(daily > hi) | (daily < lo)]
            ranked = (flagged - med).abs().sort_values(ascending=False).head(MAX_ANOMALIES_PER_TYPE)
            for day in ranked.index:
                v = float(daily[day])
                high_side = v > hi
                items.append({
                    "type": "Unusually high sales day" if high_side else "Unusually low sales day",
                    "when": day.strftime("%Y-%m-%d"), "item": "All sales", "actual": _n(v),
                    "expected_low": _n(max(lo, 0.0)), "expected_high": _n(hi), "baseline": _n(med),
                    "direction": "high" if high_side else "low", "method": f"IQR rule on daily revenue ({len(daily):,} selling days)",
                    "reason": (f"Revenue on {day.strftime('%Y-%m-%d')} was {_money(v)}, {'above' if high_side else 'below'} the expected range "
                               f"{_money(max(lo, 0.0))} to {_money(hi)}. A typical day is about {_money(med)}."),
                    "_rank": abs(v - med)})
            out["counts_total_days_flagged"] = int(len(flagged))
            tail = daily.tail(365)
            out["daily_chart"] = {"labels": [x.strftime("%Y-%m-%d") for x in tail.index], "values": [_n(v) for v in tail.values],
                                  "upper": _n(hi), "lower": _n(max(lo, 0.0)),
                                  "flagged": [bool(v > hi or v < lo) for v in tail.values]}
        else:
            out["notes"].append(f"Fewer than {MIN_DAYS_FOR_DAILY} selling days, so the daily IQR check was skipped.")

        # 2. unexpected month-to-month revenue changes (IQR on % change)
        t = _month_table(clean)
        comp = t[t["complete"]]
        changes = []
        for p in comp.index:
            if (p - 1) in comp.index and comp.loc[p - 1, "revenue"] > 0:
                changes.append((p, float(comp.loc[p, "revenue"]), float(comp.loc[p - 1, "revenue"]),
                                (comp.loc[p, "revenue"] - comp.loc[p - 1, "revenue"]) / comp.loc[p - 1, "revenue"] * 100))
        if len(changes) >= MIN_CHANGES_FOR_MOM:
            vals = np.array([c[3] for c in changes])
            lo, hi, _ = _fences(vals)
            out["methods"].append(f"Month-to-month change IQR rule: a monthly % change outside {lo:+.1f}% to {hi:+.1f}% is unusual compared with this file's other months.")
            mom = []
            for p, cur, prev, ch in changes:
                if ch > hi or ch < lo:
                    mom.append({"type": "Unexpected monthly revenue change", "when": str(p), "item": "All sales",
                                "actual": _n(cur), "expected_low": None, "expected_high": None, "baseline": _n(prev),
                                "direction": "high" if ch > hi else "low", "change_pct": _n(ch),
                                "expected_change_low_pct": _n(lo), "expected_change_high_pct": _n(hi),
                                "method": "IQR rule on month-to-month % change",
                                "reason": (f"Revenue moved {ch:+.1f}% from {_money(prev)} in {p - 1} to {_money(cur)} in {p}. "
                                           f"Most months in this file change between {lo:+.1f}% and {hi:+.1f}%."),
                                "_rank": abs(ch)})
            mom.sort(key=lambda a: -a["_rank"])
            items += mom[:MAX_ANOMALIES_PER_TYPE]
        else:
            out["notes"].append(f"Fewer than {MIN_CHANGES_FOR_MOM + 1} complete consecutive months, so the monthly-change check was skipped.")

        # 3. abnormal sales trend (rolling 3-month average keeps moving the same way)
        if len(comp) >= 3 + TREND_STREAK:
            ma = comp["revenue"].rolling(3).mean().dropna()
            steps = ma.diff().dropna()
            direction = np.sign(steps.iloc[-1])
            streak = 0
            for s in reversed(steps.tolist()):
                if np.sign(s) == direction and s != 0:
                    streak += 1
                else:
                    break
            if direction != 0 and streak >= TREND_STREAK:
                first_ma, last_ma = float(ma.iloc[-streak - 1]), float(ma.iloc[-1])
                ch = (last_ma - first_ma) / first_ma * 100 if first_ma > 0 else None
                word = "fallen" if direction < 0 else "risen"
                items.append({"type": "Abnormal sales trend", "when": f"{ma.index[-streak]} to {ma.index[-1]}", "item": "All sales",
                              "actual": _n(last_ma), "expected_low": None, "expected_high": None, "baseline": _n(first_ma),
                              "direction": "low" if direction < 0 else "high", "change_pct": _n(ch),
                              "method": f"Rolling 3-month average, {streak} consecutive moves in the same direction",
                              "reason": (f"The rolling 3-month average revenue has {word} for {streak} months in a row, from {_money(first_ma)} "
                                         f"to {_money(last_ma)}" + (f" ({ch:+.1f}%)." if ch is not None else ".")),
                              "_rank": abs(ch or 0)})
            out["methods"].append(f"Trend rule: the rolling 3-month average moving in one direction for {TREND_STREAK} or more consecutive months.")
        else:
            out["notes"].append("Fewer than 6 complete months, so the sustained-trend check was skipped.")

        # 4. unusual product / category performance (rolling baseline per item)
        for field, label in (("product", "product"), ("category", "category")):
            if _has(clean, field):
                items += _entity_anomalies(clean, field, label)
        if _has(clean, "product") or _has(clean, "category"):
            out["methods"].append(f"Product/category rule: monthly revenue is compared with the average of its previous {ROLLING_WINDOW} months "
                                  f"(at least {MIN_HISTORY} needed). It is flagged if it is more than {SIGMA:g} standard deviations away, "
                                  f"differs by at least {MIN_ENTITY_CHANGE_PCT:.0f}%, and the item is at least {MIN_ENTITY_SHARE_PCT:g}% of an average month.")
    else:
        out["notes"].append("No valid dates, so time-based anomaly checks (daily, monthly, trend, product over time) were skipped.")

    # 5. unusual product contribution (IQR across product totals; needs no dates)
    if products_total and len(products_total) >= 8:
        revs = np.array([p["revenue"] for p in products_total], dtype=float)
        lo, hi, _ = _fences(revs)
        total = revs.sum()
        for p in products_total:
            if p["revenue"] > hi or p["revenue"] < lo:
                side = "above" if p["revenue"] > hi else "below"
                items.append({"type": "Unusual product contribution", "when": "Whole period", "item": str(p["name"]),
                              "actual": _n(p["revenue"]), "expected_low": _n(max(lo, 0.0)), "expected_high": _n(hi),
                              "baseline": _n(float(np.median(revs))), "direction": "high" if side == "above" else "low",
                              "method": "IQR rule on total revenue per product",
                              "reason": (f"Product '{p['name']}' earned {_money(p['revenue'])} ({p['revenue'] / total * 100:.1f}% of revenue), {side} the range "
                                         f"{_money(max(lo, 0.0))} to {_money(hi)} that covers most products. Median product: {_money(float(np.median(revs)))}."),
                              "_rank": abs(p["revenue"] - float(np.median(revs)))})
        out["methods"].append("Product contribution IQR rule: total revenue per product outside Q1 - 1.5 x IQR / Q3 + 1.5 x IQR.")
    elif products_total:
        out["notes"].append("Fewer than 8 products, so the product-contribution IQR check was skipped.")

    for it in items:
        it.pop("_rank", None)
    order = {"Unexpected monthly revenue change": 0, "Abnormal sales trend": 1, "Unusual product performance": 2,
             "Unusual category performance": 3, "Unusual product contribution": 4,
             "Unusually high sales day": 5, "Unusually low sales day": 6}
    items.sort(key=lambda a: order.get(a["type"], 9))
    out["items"] = items
    for it in items:
        out["counts"][it["type"]] = out["counts"].get(it["type"], 0) + 1
    if any(i["type"] in ("Unusual product performance", "Unusual category performance", "Abnormal sales trend") for i in items):
        out["notes"].append("Regular seasonal peaks (for example every December) can also be flagged, because the baseline is the previous few months, "
                            "not the same month last year. Check whether a flagged peak or trend is simply seasonal.")
    out["notes"].append("A flag only means 'unusual compared with the rest of this file'. It can be caused by a promotion, season, "
                        "bulk order, holiday, stock change or a data-entry mistake. Nothing here proves an error or fraud: please verify with the business records.")
    return out


# D. Advanced product and category analysis
def product_analysis(allp, total_revenue, pc=None):
    """Top 10, bottom 10, contribution % and concentration. allp = analyzer's sorted product list."""
    if not allp:
        return {"available": False, "reason": "Product analysis needs a product column."}
    n = len(allp)
    pchg = {i["name"]: i for i in (pc["items"] if pc else [])}

    def row(rank, p, cum=None):
        r = {"rank": rank, "name": p["name"], "revenue": p["revenue"], "share_pct": _n(p["share_pct"]),
             "profit": p.get("profit"), "margin_pct": p.get("margin_pct"), "quantity": p.get("quantity")}
        if cum is not None:
            r["cumulative_pct"] = _n(cum)
        if p["name"] in pchg:
            r["recent_change_pct"] = pchg[p["name"]]["change_pct"]
        return r

    cum, top = 0.0, []
    for i, p in enumerate(allp[:10], 1):
        cum += p["share_pct"] or 0
        top.append(row(i, p, cum))
    n_bottom = min(10, max(0, n - len(top)))  # never repeat a product already in the top list
    bottom = [row(n - j, allp[n - 1 - j]) for j in range(n_bottom)]
    out = {"available": True, "product_count": n, "top": top, "bottom": bottom,
           "bottom_note": ("" if n >= 20 else f"Only {n} products exist, so the top and bottom lists share no products; "
                           "the bottom list holds the remaining lowest-revenue products." if n > 10 else
                           "Only 10 or fewer products exist, so every product is already in the top list.")}
    shares = np.array([p["share_pct"] or 0 for p in allp], dtype=float)
    conc = {"top1_pct": _n(shares[:1].sum()), "top3_pct": _n(shares[:3].sum()), "top5_pct": _n(shares[:5].sum()),
            "top10_pct": _n(shares[:10].sum())}
    if n >= 5 and float((shares ** 2).sum()) <= 0:
        # Total revenue is zero, so shares are all 0 and concentration has no meaning.
        conc.update({"top20pct_products": None, "top20pct_share": None, "hhi": None, "effective_products": None, "level": None})
        conc["explanation"] = "Total revenue in the selected rows is zero, so revenue concentration cannot be measured."
    elif n >= 5:
        k = max(1, math.ceil(n * 0.2))
        top20 = float(shares[:k].sum())
        hhi = float((shares ** 2).sum())
        conc.update({"top20pct_products": k, "top20pct_share": _n(top20),
                     "hhi": _n(hhi, 0), "effective_products": _n(10000 / hhi, 1),
                     "level": "high" if top20 >= 80 else ("moderate" if top20 >= 60 else "low")})
        conc["explanation"] = (f"The top 20% of products ({k} of {n}) bring {top20:.1f}% of revenue. The Herfindahl index (sum of squared "
                               f"shares, 0-10,000) is {hhi:,.0f}, as if revenue came from about {10000 / hhi:.1f} equal-sized products. "
                               "Simple guide used here: top 20% above 80% = high, 60-80% = moderate, below 60% = low concentration (not an official standard).")
    else:
        conc["explanation"] = "Fewer than 5 products, so the 'top 20%' and Herfindahl concentration measures are not shown."
    out["concentration"] = conc
    return out


def category_analysis(categories, overall_margin, pc=None):
    """Rank categories, mark best/low performers, and attach margin and recent change where available."""
    if not categories:
        return {"available": False, "reason": "Category analysis needs a category column."}
    n = len(categories)
    k = min(3, n // 2)
    pchg = {i["name"]: i for i in (pc["items"] if pc else [])}
    rows = []
    for i, c in enumerate(categories, 1):
        band = "best" if i <= k else ("low" if i > n - k else "middle")
        flags = []
        m = c.get("margin_pct")
        if m is not None and overall_margin is not None and m <= overall_margin - MARGIN_GAP_PTS:
            flags.append(f"margin {m:.1f}% is {overall_margin - m:.1f} points below the overall {overall_margin:.1f}%")
        ch = pchg.get(c["name"])
        if ch and ch["change_pct"] is not None and ch["change_pct"] <= -DECLINE_PCT:
            flags.append(f"revenue fell {abs(ch['change_pct']):.1f}% in the latest {pc['window']} month(s) vs the {pc['window']} before")
        rows.append({"rank": i, "name": c["name"], "revenue": c["revenue"], "share_pct": _n(c["share_pct"]),
                     "profit": c.get("profit"), "margin_pct": _n(m), "band": band,
                     "recent_change_pct": ch["change_pct"] if ch else None, "needs_attention": flags})
    return {"available": True, "items": rows, "best_count": k,
            "window_note": (f"Recent change compares {pc['recent_label']} with {pc['earlier_label']}." if pc else
                            "Recent change is not shown: it needs a date column and at least 2 complete months.")}


# E. Smart recommendations (each with a reason taken from the data)
def build_recommendations(r, clean, comparison, anomalies, dq, pc_products, pc_categories, pc_regions):
    recs = []

    def add(priority, area, title, text, reason):
        recs.append({"priority": priority, "area": area, "title": title, "recommendation": text, "reason": reason})

    k = r["kpis"]
    # overall momentum
    m = comparison.get("month", {})
    if m.get("available") and m["growth"]["revenue_pct"] is not None:
        g = m["growth"]["revenue_pct"]
        reason = (f"Revenue was {_money(m['current']['revenue'])} in {m['current_label']} versus {_money(m['previous']['revenue'])} "
                  f"in {m['previous_label']} ({_fmt_pct(g)}); orders changed {_fmt_pct(m['growth']['orders_pct'])}.")
        if g <= -MOVE_PCT:
            add("High", "Overall sales", "Investigate the latest monthly revenue drop",
                "Compare the two months by product, region and order count to find where the drop came from, and check for stock-outs, price changes or fewer orders.", reason)
        elif g >= MOVE_PCT:
            add("Low", "Overall sales", "Prepare to sustain the latest monthly growth",
                "Check that stock and staffing can support the higher demand and find out which products drove the increase.", reason)
    y = comparison.get("year", {})
    if y.get("available") and y["growth"]["revenue_pct"] is not None and abs(y["growth"]["revenue_pct"]) >= MOVE_PCT:
        g = y["growth"]["revenue_pct"]
        add("Medium" if g < 0 else "Low", "Overall sales",
            "Review the year-on-year decline" if g < 0 else "Understand what drove year-on-year growth",
            "Look at which products, categories or regions changed most between the two years before planning next year's targets.",
            f"Revenue was {_money(y['current']['revenue'])} in {y['current_label']} versus {_money(y['previous']['revenue'])} in {y['previous_label']} ({_fmt_pct(g)}).")
    if m.get("available") and m["growth"]["profit_pct"] is not None and m["growth"]["revenue_pct"] is not None \
            and m["growth"]["profit_pct"] <= -MOVE_PCT and m["growth"]["profit_pct"] < m["growth"]["revenue_pct"] - 5:
        add("High", "Profit", "Profit is falling faster than revenue",
            "Review discounts, cost prices and product mix for the latest month.",
            f"Profit changed {_fmt_pct(m['growth']['profit_pct'])} while revenue changed {_fmt_pct(m['growth']['revenue_pct'])} between {m['previous_label']} and {m['current_label']}.")

    # products: declining and high-revenue
    for p in _declining(pc_products)[:3]:
        w = pc_products["window"]
        add("High" if (p["earlier_share_pct"] or 0) >= 5 else "Medium", "Products", f"Product '{p['name']}' is declining",
            "Check price, availability, competition and promotion for this product, and decide whether to refresh, bundle or discount it.",
            f"Its revenue fell {abs(p['change_pct']):.1f}% (from {_money(p['earlier'])} to {_money(p['recent'])}) in {pc_products['recent_label']} "
            f"compared with {pc_products['earlier_label']} ({w} month window); it had {p['earlier_share_pct']:.1f}% of revenue in the earlier period.")
    allp = r.get("_all_products")
    if allp and len(allp) >= 3:
        top3 = allp[:3]
        s3 = sum(p["share_pct"] for p in top3)
        names = ", ".join(f"'{p['name']}'" for p in top3)
        add("Medium" if s3 >= 50 else "Low", "Products", "Protect the highest-revenue products",
            "Keep these products in stock, avoid price mistakes on them and track their sales every week.",
            f"{names} together bring {s3:.1f}% of total revenue ({_money(sum(p['revenue'] for p in top3))}).")
    if allp and len(allp) >= 5:
        k20 = max(1, math.ceil(len(allp) * 0.2))
        s20 = sum(p["share_pct"] for p in allp[:k20])
        if s20 >= 80:
            add("Medium", "Products", "Revenue is highly concentrated in a few products",
                "Test promotions or bundles to grow mid-ranking products so one product problem does not hurt the whole business.",
                f"The top 20% of products ({k20} of {len(allp)}) produce {s20:.1f}% of revenue.")
        loss = [p for p in allp if p.get("profit") is not None and p["profit"] < 0]
        if loss:
            add("High", "Products", "Some products lose money",
                "Review prices, discounts and costs of loss-making products before promoting them further.",
                f"{len(loss)} product(s) have negative total profit (combined {_money(sum(p['profit'] for p in loss))}), for example '{loss[0]['name']}'.")

    # categories
    cats = r.get("categories")
    overall_margin = k.get("profit_margin_pct")
    for c in _declining(pc_categories)[:2]:
        add("Medium", "Categories", f"Category '{c['name']}' needs attention",
            "Find out whether fewer customers, lower prices or lost products explain the fall.",
            f"Its revenue fell {abs(c['change_pct']):.1f}% (from {_money(c['earlier'])} to {_money(c['recent'])}) in {pc_categories['recent_label']} "
            f"versus {pc_categories['earlier_label']}.")
    if cats and overall_margin is not None:
        for c in cats:
            mg = c.get("margin_pct")
            if mg is not None and mg <= overall_margin - MARGIN_GAP_PTS and c["share_pct"] >= 10:
                add("Medium", "Categories", f"Low margin in the large category '{c['name']}'",
                    "Review costs, supplier prices or discounts for this category because it carries many sales at a thinner margin.",
                    f"Its margin is {mg:.1f}% against {overall_margin:.1f}% overall, and it has {c['share_pct']:.1f}% of revenue.")
        if len(cats) >= 3:
            equal = 100.0 / len(cats)
            gem = [c for c in cats if c.get("margin_pct") is not None and c["margin_pct"] >= overall_margin + MARGIN_GAP_PTS and c["share_pct"] < equal]
            if gem:
                c = max(gem, key=lambda x: x["margin_pct"])
                add("Low", "Opportunity", f"Grow the high-margin category '{c['name']}'",
                    "Give it more visibility, promotions or stock, because each sale earns more profit than average.",
                    f"Margin {c['margin_pct']:.1f}% vs {overall_margin:.1f}% overall, but only {c['share_pct']:.1f}% of revenue (an equal share would be {equal:.1f}%).")

    # regions
    regs = r.get("regions")
    if regs and len(regs) >= 3:
        equal = 100.0 / len(regs)
        for g in [x for x in regs if x["share_pct"] < 0.5 * equal][:2]:
            add("Medium", "Regions", f"Low-performing region: '{g['name']}'",
                "Study what works in the strongest region and test similar marketing or distribution here.",
                f"It has {g['share_pct']:.1f}% of revenue, less than half of an equal share ({equal:.1f}%) across {len(regs)} regions.")
        for g in _declining(pc_regions)[:2]:
            add("Medium", "Regions", f"Region '{g['name']}' is declining",
                "Check local stock, staffing and competition.",
                f"Revenue fell {abs(g['change_pct']):.1f}% (from {_money(g['earlier'])} to {_money(g['recent'])}) in {pc_regions['recent_label']} versus {pc_regions['earlier_label']}.")
        if overall_margin is not None:
            for g in regs:
                if g.get("margin_pct") is not None and g["margin_pct"] <= overall_margin - MARGIN_GAP_PTS and g["share_pct"] >= equal:
                    add("Low", "Regions", f"Thin margin in region '{g['name']}'",
                        "Review discounting and delivery cost in this region.",
                        f"Margin {g['margin_pct']:.1f}% vs {overall_margin:.1f}% overall, with {g['share_pct']:.1f}% of revenue.")

    # weekday opportunity
    wd = r.get("weekday")
    if wd and sum(x["revenue"] for x in wd) > 0:
        avg = sum(x["revenue"] for x in wd) / 7
        weak = min(wd, key=lambda x: x["revenue"])
        if avg > 0 and weak["revenue"] < 0.7 * avg:
            add("Low", "Opportunity", f"Lift sales on {weak['label']}",
                "Try a weekday offer or targeted promotion on this day.",
                f"{weak['label']} brings {_money(weak['revenue'])}, which is {(1 - weak['revenue'] / avg) * 100:.0f}% below the average weekday ({_money(avg)}).")

    # unusual changes
    for a in [x for x in anomalies.get("items", []) if x["type"] in ("Unexpected monthly revenue change", "Abnormal sales trend", "Unusual product performance",
                                                                       "Unusual category performance")][:3]:
        add("Medium", "Unusual changes", f"Review: {a['type'].lower()} ({a['item']}, {a['when']})",
            "Check business records for a promotion, stock problem, price change or data-entry issue. This is a statistical flag, not proof of a problem.", a["reason"])

    # data quality
    after = (dq or {}).get("after") or {}
    if after.get("score") is not None and after["score"] < GOOD_QUALITY:
        worst = max((c for c in after["checks"] if c["applicable"]), key=lambda c: c["deduction"] or 0)
        add("Medium", "Data quality", "Improve data quality before relying on the numbers",
            worst["suggestion"] or "Fix the issues listed in the data quality section.",
            f"The cleaned data scores {after['score']:.1f}/100 ({after['band']}); the largest deduction is '{worst['name']}' (-{worst['deduction']:.1f} points: {worst['detail']}).")

    order = {"High": 0, "Medium": 1, "Low": 2}
    recs.sort(key=lambda x: order[x["priority"]])
    return recs


# Entry point used by analyzer.analyze()
def run_advanced(clean, raw_work, result, to_number, to_date, dq=None):
    """Compute all advanced sections and return them as a JSON-safe dict.
    dq: optional ready-made data-quality result (used by the dashboard filters, see analyzer.analyze_clean)."""
    out = {}
    out["comparison"] = sales_comparison(clean)
    out["data_quality"] = dq if dq is not None else quality_before_after(raw_work, clean, to_number, to_date)
    allp = result.get("_all_products")
    out["anomalies"] = detect_anomalies(clean, allp)
    pc_p = period_change(clean, "product")
    pc_c = period_change(clean, "category")
    pc_r = period_change(clean, "region")
    out["product_analysis"] = product_analysis(allp, result["kpis"]["total_revenue"], pc_p)
    out["category_analysis"] = category_analysis(result.get("categories"), result["kpis"].get("profit_margin_pct"), pc_c)
    out["smart_recommendations"] = build_recommendations(result, clean, out["comparison"], out["anomalies"], out["data_quality"], pc_p, pc_c, pc_r)
    return _jsonable(out)

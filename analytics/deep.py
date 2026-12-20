"""
Deep dive analysis (pandas and numpy):
RFM customer segments, 3 month forecast with back-test, ABC classes, seasonality,
discount impact, product matrix and the summary with health score.

If the data is not enough, a part returns available=False with the reason.
"""
import numpy as np
import pandas as pd

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def _has(df, f):
    return f in df and df[f].notna().any()


def _na(reason):
    return {"available": False, "reason": reason}


def _r(x, d=2):
    return None if x is None or (isinstance(x, float) and (np.isnan(x) or np.isinf(x))) else round(float(x), d)


# ------------------------------------------------------------------ 1. RFM
SEGMENT_HELP = {
    "Champions": "Bought recently, buy often, spend the most. Reward them.",
    "Loyal": "Buy regularly. Offer loyalty perks and upsell.",
    "Potential loyalists": "Recent buyers with moderate frequency. Nudge towards a repeat purchase.",
    "New customers": "Bought very recently, only a few times. Welcome and onboard them.",
    "At risk": "Used to buy often but have gone quiet. Send a win-back offer.",
    "Hibernating": "Low value and not seen for a while. Low-cost reminders only.",
}


def _score(series, ascending=True):
    """1-5 quintile score (5 = best). Works with many ties."""
    ranks = series.rank(method="first", ascending=ascending)
    return pd.qcut(ranks, 5, labels=[1, 2, 3, 4, 5]).astype(int)


def customer_segments(clean):
    if not (_has(clean, "customer") and _has(clean, "date")):
        return _na("Customer segmentation needs a customer column and a valid date column.")
    d = clean[clean["customer"].notna() & clean["date"].notna()]
    if d["customer"].nunique() < 10:
        return _na("At least 10 different customers are needed for segmentation.")
    order_col = "order_id" if _has(d, "order_id") else None
    snap = d["date"].max() + pd.Timedelta(days=1)
    g = d.groupby("customer")
    t = pd.DataFrame({
        "recency": (snap - g["date"].max()).dt.days,
        "frequency": g[order_col].nunique() if order_col else g.size(),
        "monetary": g["revenue"].sum(),
    })
    t["R"] = _score(t["recency"], ascending=False)
    t["F"] = _score(t["frequency"])
    t["M"] = _score(t["monetary"])

    def seg(row):
        r, f = row["R"], (row["F"] + row["M"]) / 2
        if r >= 4 and f >= 4:
            return "Champions"
        if r >= 3 and f >= 3.5:
            return "Loyal"
        if r >= 4 and row["F"] <= 2:
            return "New customers"
        if r >= 3:
            return "Potential loyalists"
        if f >= 3:
            return "At risk"
        return "Hibernating"

    t["segment"] = t.apply(seg, axis=1)
    total = t["monetary"].sum()
    rows = []
    for name in SEGMENT_HELP:
        s = t[t["segment"] == name]
        if s.empty:
            continue
        rows.append({"segment": name, "customers": int(len(s)), "customers_pct": _r(len(s) / len(t) * 100, 1),
                     "revenue": _r(s["monetary"].sum()), "revenue_pct": _r(s["monetary"].sum() / total * 100, 1) if total else None,
                     "avg_recency_days": _r(s["recency"].mean(), 0), "avg_orders": _r(s["frequency"].mean(), 1),
                     "avg_spend": _r(s["monetary"].mean()), "advice": SEGMENT_HELP[name]})
    top = t.sort_values("monetary", ascending=False)
    k = max(1, int(round(len(t) * 0.10)))
    return {
        "available": True, "segments": rows, "snapshot_date": str((snap - pd.Timedelta(days=1)).date()),
        "total_customers": int(len(t)),
        "repeat_rate_pct": _r((t["frequency"] >= 2).mean() * 100, 1),
        "avg_orders_per_customer": _r(t["frequency"].mean(), 2),
        "avg_revenue_per_customer": _r(t["monetary"].mean()),
        "top10pct_share": _r(top["monetary"].head(k).sum() / total * 100, 1) if total else None,
        "top_customers": [{"customer": str(i), "revenue": _r(r["monetary"]), "orders": int(r["frequency"]),
                           "days_since_last": int(r["recency"]), "segment": r["segment"]} for i, r in top.head(8).iterrows()],
        "method": "RFM: each customer is scored 1-5 on Recency (days since last order), Frequency (orders) and Monetary (revenue) "
                  "using quintiles of THIS file, then grouped by simple rules. Segments are relative to your own customers.",
    }


# ------------------------------------------------------------------ 2. Forecast
def forecast(clean, horizon=3):
    if not _has(clean, "date"):
        return _na("Forecasting needs a valid date column.")
    d = clean[clean["date"].notna()]
    m = d.groupby(d["date"].dt.to_period("M"))["revenue"].sum().sort_index()
    if len(m) >= 2:  # drop an incomplete last month (data ends before month end)
        last_day = d["date"].max()
        if last_day.day < last_day.days_in_month - 2:
            m = m.iloc[:-1]
    if len(m) < 6:
        return _na("At least 6 complete months of data are needed for a forecast.")
    y = m.values.astype(float)
    n = len(y)
    x = np.arange(n)
    use_season = n >= 24
    season = np.ones(12)
    if use_season:
        ratio = y / np.maximum(np.polyval(np.polyfit(x, y, 1), x), 1e-9)
        months = np.array([p.month for p in m.index])
        for mo in range(1, 13):
            sel = ratio[months == mo]
            if len(sel):
                season[mo - 1] = sel.mean()
        season = season / season.mean()

    def fit_predict(xs, ys, months_tr, xp, months_p):
        adj = ys / (season[months_tr - 1] if use_season else 1)
        a, b = np.polyfit(xs, adj, 1)
        fitted = (a * xs + b) * (season[months_tr - 1] if use_season else 1)
        pred = (a * xp + b) * (season[months_p - 1] if use_season else 1)
        return fitted, pred

    months_all = np.array([p.month for p in m.index])
    fitted, _ = fit_predict(x, y, months_all, x[:1], months_all[:1])
    resid = y - fitted
    sd = float(np.std(resid, ddof=min(2, n - 1)))
    future_idx = pd.period_range(m.index[-1] + 1, periods=horizon, freq="M")
    fx = np.arange(n, n + horizon)
    fm = np.array([p.month for p in future_idx])
    _, pred = fit_predict(x, y, months_all, fx, fm)
    pred = np.maximum(pred, 0)

    # honest back-test: train on all but the last 3 months, predict those 3
    mape = None
    if n >= 9:
        k = 3
        _, bt = fit_predict(x[:-k], y[:-k], months_all[:-k], x[-k:], months_all[-k:])
        actual = y[-k:]
        mape = float(np.mean(np.abs((actual - bt) / np.maximum(actual, 1e-9))) * 100)
    last3 = y[-3:].mean()
    return {
        "available": True,
        "history": [{"label": str(p), "revenue": _r(v)} for p, v in zip(m.index, y)],
        "forecast": [{"label": str(p), "revenue": _r(v), "low": _r(max(v - 1.28 * sd, 0)), "high": _r(v + 1.28 * sd)}
                     for p, v in zip(future_idx, pred)],
        "next_total": _r(pred.sum()),
        "vs_last3_pct": _r((pred.mean() / last3 - 1) * 100, 1) if last3 else None,
        "trend_per_month": _r(np.polyfit(x, y, 1)[0]),
        "backtest_mape_pct": _r(mape, 1),
        "uses_seasonality": bool(use_season),
        "method": ("Linear trend" + (" x monthly seasonal index" if use_season else " (no seasonality: fewer than 24 months)") +
                   " fitted on complete months. The shaded band is an ~80% range based on past errors. "
                   "It is a simple statistical projection, not a promise; promotions, prices and market changes are not known to it."),
    }


# ------------------------------------------------------------------ 3. ABC
def abc_analysis(clean):
    if not _has(clean, "product"):
        return _na("ABC analysis needs a product column.")
    p = clean.groupby("product")["revenue"].sum().sort_values(ascending=False)
    p = p[p > 0]
    if len(p) < 5:
        return _na("At least 5 products are needed for ABC analysis.")
    cum = p.cumsum() / p.sum() * 100
    cls = np.where(cum.shift(fill_value=0) < 80, "A", np.where(cum.shift(fill_value=0) < 95, "B", "C"))
    out = []
    for c in "ABC":
        names = list(p.index[cls == c])
        out.append({"class": c, "products": len(names), "products_pct": _r(len(names) / len(p) * 100, 1),
                    "revenue": _r(p[cls == c].sum()), "revenue_pct": _r(p[cls == c].sum() / p.sum() * 100, 1), "examples": names[:5]})
    return {"available": True, "classes": out,
            "method": "A = products that together make the first 80% of revenue, B = the next 15%, C = the last 5%. "
                      "Protect stock and quality of A, review B, and consider trimming or bundling C."}


# ------------------------------------------------------------------ 4. Seasonality
def seasonality(clean):
    if not _has(clean, "date"):
        return _na("Seasonality needs a valid date column.")
    d = clean[clean["date"].notna()]
    m = d.groupby(d["date"].dt.to_period("M"))["revenue"].sum()
    if len(m) < 12:
        return _na("Seasonality needs at least 12 months of data.")
    df = pd.DataFrame({"rev": m.values, "mo": [p.month for p in m.index], "yr": [p.year for p in m.index]})
    # normalise each year by its own average so growth does not look like seasonality
    df["idx"] = df["rev"] / df.groupby("yr")["rev"].transform("mean") * 100
    idx = df.groupby("mo")["idx"].mean()
    rows = [{"month": MONTHS[i - 1], "index": _r(idx.get(i)), "years": int((df["mo"] == i).sum())} for i in range(1, 13) if i in idx.index]
    best = idx.idxmax()
    worst = idx.idxmin()
    spread = idx.max() - idx.min()
    return {"available": True, "months": rows, "best_month": MONTHS[best - 1], "best_index": _r(idx.max(), 0),
            "worst_month": MONTHS[worst - 1], "worst_index": _r(idx.min(), 0), "spread": _r(spread, 0),
            "strength": "strong" if spread >= 40 else "moderate" if spread >= 20 else "weak",
            "method": "Index 100 = an average month of that year. 120 means the month is usually 20% above its year's average."}


# ------------------------------------------------------------------ 5. Discounts
def discount_impact(clean):
    if not _has(clean, "discount"):
        return _na("Discount analysis needs a discount column.")
    d = clean[clean["discount"].notna()].copy()
    if d["discount"].max() <= 1:  # 0.1 style -> percent
        d["discount"] = d["discount"] * 100
    bins = [-0.01, 0, 5, 10, 20, 1000]
    labels = ["No discount", "1-5%", "6-10%", "11-20%", "Over 20%"]
    d["band"] = pd.cut(d["discount"], bins=bins, labels=labels)
    has_profit = _has(d, "profit")
    rows = []
    for lab in labels:
        s = d[d["band"] == lab]
        if s.empty:
            continue
        row = {"band": lab, "lines": int(len(s)), "revenue": _r(s["revenue"].sum()),
               "revenue_pct": _r(s["revenue"].sum() / d["revenue"].sum() * 100, 1),
               "avg_line_value": _r(s["revenue"].mean())}
        if has_profit and s["revenue"].sum():
            row["margin_pct"] = _r(s["profit"].sum() / s["revenue"].sum() * 100, 1)
        rows.append(row)
    if len(rows) < 2:
        return _na("Only one discount level was found, so there is nothing to compare.")
    msg = None
    base = next((r for r in rows if r["band"] == "No discount"), None)
    heavy = [r for r in rows if r["band"] in ("11-20%", "Over 20%") and r.get("margin_pct") is not None]
    if base and base.get("margin_pct") is not None and heavy:
        h = min(heavy, key=lambda r: r["margin_pct"])
        gap = base["margin_pct"] - h["margin_pct"]
        if gap >= 3:
            msg = (f"Sales with a {h['band']} discount earn a {h['margin_pct']}% margin versus {base['margin_pct']}% with no discount "
                   f"({gap:.1f} points less). Check whether the extra volume justifies it.")
    disc_share = d.loc[d["discount"] > 0, "revenue"].sum() / d["revenue"].sum() * 100 if d["revenue"].sum() else 0
    return {"available": True, "bands": rows, "discounted_revenue_pct": _r(disc_share, 1), "finding": msg,
            "method": "Each order line is placed in a discount band. Margin = profit / revenue of that band (only if profit exists)."}


# ------------------------------------------------------------------ 6. Product matrix
def product_matrix(clean):
    if not (_has(clean, "product") and _has(clean, "profit")):
        return _na("The product matrix needs product and profit data.")
    g = clean.groupby("product").agg(revenue=("revenue", "sum"), profit=("profit", "sum"))
    g = g[g["revenue"] > 0]
    if len(g) < 4:
        return _na("At least 4 products are needed for the product matrix.")
    g["margin"] = g["profit"] / g["revenue"] * 100
    rev_cut, mar_cut = g["revenue"].median(), g["profit"].sum() / g["revenue"].sum() * 100

    def q(r):
        hi_r, hi_m = r["revenue"] >= rev_cut, r["margin"] >= mar_cut
        return "Star" if hi_r and hi_m else "Cash cow" if hi_r else "Question mark" if hi_m else "Dog"

    g["quadrant"] = g.apply(q, axis=1)
    pts = [{"product": str(i), "revenue": _r(r["revenue"]), "margin": _r(r["margin"], 1), "profit": _r(r["profit"]), "quadrant": r["quadrant"]}
           for i, r in g.sort_values("revenue", ascending=False).iterrows()]
    help_ = {"Star": "High sales and high margin: protect and promote.",
             "Cash cow": "High sales but below-average margin: look at price, cost or discounts.",
             "Question mark": "High margin but modest sales: promote more, they pay well.",
             "Dog": "Low sales and low margin: fix, bundle or drop."}
    summary = [{"quadrant": k, "products": int((g["quadrant"] == k).sum()), "advice": v,
                "names": list(g.index[g["quadrant"] == k][:6])} for k, v in help_.items()]
    return {"available": True, "points": pts, "summary": summary, "revenue_cut": _r(rev_cut), "margin_cut": _r(mar_cut, 1),
            "method": "Revenue is split at the median product; margin at the overall margin of the selected rows."}


# ------------------------------------------------------------------ 7. Executive summary + health score
def executive_summary(result, deep, clean):
    k = result["kpis"]
    lines = []
    cmpd = result.get("comparison") or {}
    mon = (cmpd.get("month") or {})
    if mon.get("available"):
        g = (mon.get("growth") or {}).get("revenue_pct")
        if g is not None:
            lines.append({"tone": "good" if g > 1 else "bad" if g < -1 else "neutral",
                          "text": f"Revenue in {mon['current_label']} was {abs(g):.1f}% {'higher' if g >= 0 else 'lower'} than {mon['previous_label']}."})
    pa = result.get("product_analysis") or {}
    c = pa.get("concentration") or {}
    if c.get("top3_pct") is not None:
        lines.append({"tone": "bad" if c["top3_pct"] > 60 else "neutral",
                      "text": f"The top 3 products bring {c['top3_pct']:.0f}% of revenue" + (" - a concentration risk." if c["top3_pct"] > 60 else ".")})
    rg = result.get("regions") or []
    if len(rg) >= 2 and k.get("total_revenue"):
        r0 = rg[0]
        lines.append({"tone": "neutral", "text": f"{r0.get('name')} is the strongest region with {r0['revenue'] / k['total_revenue'] * 100:.0f}% of revenue."})
    seg = (deep.get("customers") or {})
    if seg.get("available"):
        ch = next((s for s in seg["segments"] if s["segment"] == "Champions"), None)
        ar = next((s for s in seg["segments"] if s["segment"] == "At risk"), None)
        if ch:
            lines.append({"tone": "good", "text": f"{ch['customers']} Champion customers ({ch['customers_pct']}% of customers) generate {ch['revenue_pct']}% of revenue."})
        if ar and ar["revenue_pct"] and ar["revenue_pct"] >= 10:
            lines.append({"tone": "bad", "text": f"{ar['customers']} 'At risk' customers hold {ar['revenue_pct']}% of revenue - a win-back campaign is worth testing."})
    fc = deep.get("forecast") or {}
    if fc.get("available") and fc.get("vs_last3_pct") is not None:
        v = fc["vs_last3_pct"]
        lines.append({"tone": "good" if v > 2 else "bad" if v < -2 else "neutral",
                      "text": f"Forecast: the next 3 months average {abs(v):.1f}% {'above' if v >= 0 else 'below'} the last 3 months."})
    di = deep.get("discounts") or {}
    if di.get("finding"):
        lines.append({"tone": "bad", "text": di["finding"]})

    # Business health score: four transparent parts, only those that can be calculated
    parts = []
    g = ((mon.get("growth") or {}).get("revenue_pct")) if mon.get("available") else None
    if g is not None:
        parts.append(("Growth", float(np.clip(50 + g * 2.5, 0, 100)), 30))
    if k.get("profit_margin_pct") is not None:
        parts.append(("Profitability", float(np.clip(k["profit_margin_pct"] * 2.5, 0, 100)), 30))
    if c.get("top3_pct") is not None:
        parts.append(("Diversification", float(np.clip(100 - max(c["top3_pct"] - 20, 0) * 1.25, 0, 100)), 20))
    if seg.get("available") and seg.get("repeat_rate_pct") is not None:
        parts.append(("Customer loyalty", float(np.clip(seg["repeat_rate_pct"], 0, 100)), 20))
    health = None
    if len(parts) >= 2:
        w = sum(p[2] for p in parts)
        health = {"score": _r(sum(p[1] * p[2] for p in parts) / w, 0),
                  "parts": [{"name": n, "score": _r(s, 0), "weight": wt} for n, s, wt in parts],
                  "method": "Weighted average of the parts that could be calculated: Growth (month vs previous month), Profitability (margin), "
                            "Diversification (top-3 product share) and Customer loyalty (repeat-customer rate). A project-specific indicator, not an industry standard."}
    return {"lines": lines[:7], "health": health}


def run_deep(clean, result):
    out = {}
    for key, fn in (("customers", customer_segments), ("forecast", forecast), ("abc", abc_analysis), ("seasonality", seasonality),
                    ("discounts", discount_impact), ("matrix", product_matrix)):
        try:
            out[key] = fn(clean)
        except Exception as exc:  # one broken part must never break the dashboard
            out[key] = _na(f"Could not be calculated: {exc}")
    try:
        out["summary"] = executive_summary(result, out, clean)
    except Exception as exc:
        out["summary"] = {"lines": [], "health": None, "error": str(exc)}
    return out

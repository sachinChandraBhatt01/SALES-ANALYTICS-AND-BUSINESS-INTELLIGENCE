"""
Main analysis code: load the file, clean it and calculate everything.

It works with whatever columns the user mapped. If a column is not there,
that analysis is skipped and the reason is added in "capabilities".
"""
import re
import math
import numpy as np
import pandas as pd

import derive
import advanced  # advanced analytics (comparison, quality score, anomalies ...)
import deep  # deep dive: (RFM, forecast, ABC, seasonality, discounts, matrix)

# Fields the application understands, with common column-name synonyms.
FIELD_SYNONYMS = {
    "order_id":   ["order id", "orderid", "order no", "order number", "invoice", "invoice no", "transaction id", "txn id", "bill no"],
    "date":       ["order date", "date", "sale date", "sales date", "invoice date", "transaction date", "purchase date", "day"],
    "product":    ["product name", "product", "item name", "item", "sku", "description", "product title"],
    "category":   ["category", "product category", "department", "segment", "item category", "type", "class"],
    "region":     ["region", "state", "city", "zone", "area", "location", "territory", "country", "market", "branch", "store"],
    "customer":   ["customer id", "customer name", "customer", "client", "buyer", "cust id", "client name"],
    "quantity":   ["quantity", "qty", "units", "units sold", "unit sold", "no of items", "count"],
    "unit_cost":  ["unit cost", "cost price", "cost per unit", "purchase price", "buying price"],
    "unit_price": ["unit price", "price", "selling price", "rate", "price per unit", "mrp"],
    "revenue":    ["revenue", "sales", "sales amount", "total sales", "total amount", "amount", "total price", "net sales", "line total", "turnover", "total", "order value", "sales value", "total value"],
    "cost":       ["total cost", "cost", "cogs", "cost of goods sold", "expense"],
    "profit":     ["profit", "net profit", "gross profit", "margin amount", "earnings"],
    "discount":   ["discount", "discount %", "discount percent", "discount rate", "disc"],
}

FIELD_LABELS = {
    "order_id": "Order / invoice ID", "date": "Date", "product": "Product",
    "category": "Category", "region": "Region", "customer": "Customer",
    "quantity": "Quantity", "unit_price": "Unit price", "revenue": "Revenue / sales amount",
    "cost": "Total cost", "unit_cost": "Cost per unit", "profit": "Profit", "discount": "Discount",
}

MAX_ROWS = 1_500_000


class AnalysisError(Exception):
    """Raised for problems that should be shown to the user as a clear message."""


# Loading and profiling
def load_dataset(path):
    """Read a CSV or XLSX file into a DataFrame (everything is read as text first)."""
    lower = path.lower()
    try:
        if lower.endswith(".csv"):
            df = None
            for enc in ("utf-8-sig", "utf-8", "latin-1"):
                try:
                    df = pd.read_csv(path, sep=None, engine="python", encoding=enc, dtype=str, keep_default_na=False)
                    break
                except UnicodeDecodeError:
                    continue
            if df is None:
                raise AnalysisError("The CSV file encoding could not be read.")
        elif lower.endswith(".xlsx"):
            df = pd.read_excel(path, sheet_name=0, dtype=str, keep_default_na=False, engine="openpyxl")
        else:
            raise AnalysisError("Unsupported file type. Please upload a .csv or .xlsx file.")
    except AnalysisError:
        raise
    except pd.errors.EmptyDataError:
        raise AnalysisError("The file is empty.")
    except Exception as exc:
        raise AnalysisError(f"The file could not be read: {exc}")

    df.columns = [str(c).strip() for c in df.columns]
    df = df.loc[:, [c for c in df.columns if c and not c.lower().startswith("unnamed:")]]
    # Treat blank strings as missing values.
    df = df.replace(r"^\s*$", np.nan, regex=True)
    df = df.dropna(how="all")
    if df.empty or len(df.columns) == 0:
        raise AnalysisError("The file contains no usable data.")
    if len(df) > MAX_ROWS:
        raise AnalysisError(f"The file has more than {MAX_ROWS:,} rows, which is above this application's limit.")
    if len(set(df.columns)) != len(df.columns):
        raise AnalysisError("Duplicate column names were found. Please make each column name unique.")
    return df.reset_index(drop=True)


def _norm(name):
    return re.sub(r"[^a-z0-9% ]", " ", str(name).lower().replace("_", " ")).strip()


def _to_number(series):
    """Convert text such as '$1,234.50', '12%' or '(500)' to numbers; anything else becomes NaN."""
    s = series.astype(str).str.strip()
    negative = s.str.match(r"^\(.*\)$")
    s = s.str.replace(r"(?i)\b(rs\.?|inr|usd|eur)\b", "", regex=True)
    s = s.str.replace(r"[,$\u20ac\u00a3\u20b9%()\s]", "", regex=True)
    out = pd.to_numeric(s, errors="coerce")
    return out.where(~negative, -out)


def _to_date(series):
    """Parse dates. For dd/mm/yyyy vs mm/dd/yyyy the order is decided ONCE for the whole column:
    a first part above 12 means day-first, a second part above 12 means month-first, and if the
    data cannot tell, day-first is assumed (common in India). ISO dates (yyyy-mm-dd) are unaffected."""
    s = series.astype(str).str.strip()
    parts = s.str.extract(r"^(\d{1,2})[/\-.](\d{1,2})[/\-.]\d{2,4}")
    if parts.notna().all(axis=1).mean() > 0.5:
        first, second = pd.to_numeric(parts[0]), pd.to_numeric(parts[1])
        dayfirst = True if (first > 12).any() else (False if (second > 12).any() else True)
        return pd.to_datetime(s, errors="coerce", format="mixed", dayfirst=dayfirst)
    return pd.to_datetime(s, errors="coerce", format="mixed")


def suggest_mapping(df):
    """Guess which uploaded column matches each field. Returns {field: column or None}."""
    columns = list(df.columns)
    normed = {c: _norm(c) for c in columns}
    mapping, used = {}, set()
    # first give every field its exact column name, then try partial matches.
    # (otherwise "Total Cost" could be taken as revenue because it contains "total")
    for exact_only in (True, False):
        for field, synonyms in FIELD_SYNONYMS.items():
            if mapping.get(field):
                continue
            best, best_score = None, 0
            for col in columns:
                if col in used:
                    continue
                n = normed[col]
                score = 0
                for i, syn in enumerate(synonyms):
                    weight = len(synonyms) - i
                    if n == syn:
                        score = max(score, 100 + weight)
                    elif not exact_only and (syn in n.split() or (len(syn) > 3 and syn in n)):
                        score = max(score, 40 + weight)
                if score > best_score:
                    best, best_score = col, score
            # Type sanity check so that a text column is not mapped to a numeric field.
            if best is not None and field in ("quantity", "unit_cost", "unit_price", "revenue", "cost", "profit", "discount"):
                if _to_number(df[best].dropna()).notna().mean() < 0.6:
                    best = None
            if best is not None and field == "date":
                if _to_date(df[best].dropna()).notna().mean() < 0.6:
                    best = None
            mapping[field] = best
            if best:
                used.add(best)
    return mapping


def profile_dataset(df):
    """Summary used by the upload screen: preview, column types, missing values, duplicates."""
    cols = []
    for c in df.columns:
        s = df[c]
        non_null = s.dropna()
        num_ratio = _to_number(non_null).notna().mean() if len(non_null) else 0
        date_ratio = _to_date(non_null.head(500)).notna().mean() if len(non_null) else 0
        if num_ratio > 0.9:
            kind = "number"
        elif date_ratio > 0.9:
            kind = "date"
        else:
            kind = "text"
        cols.append({"name": c, "type": kind, "missing": int(s.isna().sum()),
                     "unique": int(s.nunique(dropna=True))})
    return {
        "rows": int(len(df)),
        "columns": cols,
        "duplicate_rows": int(df.duplicated().sum()),
        "preview": _records(df.head(10)),
        "suggested_mapping": suggest_mapping(df),
        "fields": [{"key": k, "label": v} for k, v in FIELD_LABELS.items()],
    }


# Cleaning
def clean_dataset(df, mapping, remove_duplicates=True):
    """Rename mapped columns, convert types, remove duplicates. Returns (clean_df, quality_report)."""
    mapping = {k: v for k, v in mapping.items() if v and k in FIELD_LABELS}
    for field, col in mapping.items():
        if col not in df.columns:
            raise AnalysisError(f"Mapped column '{col}' for '{FIELD_LABELS.get(field, field)}' does not exist in the file.")
    if len(set(mapping.values())) != len(mapping.values()):
        raise AnalysisError("The same column was mapped to more than one field. Please map each column once.")
    if not mapping:
        raise AnalysisError("No columns were mapped. Map at least a revenue column.")

    work = pd.DataFrame({field: df[col] for field, col in mapping.items()})
    quality = {"rows_uploaded": int(len(work)), "steps": []}
    quality["missing_by_field"] = {f: int(work[f].isna().sum()) for f in work.columns}

    dup = int(work.duplicated().sum())
    quality["duplicates_found"] = dup
    if remove_duplicates and dup:
        work = work.drop_duplicates().reset_index(drop=True)
        quality["steps"].append(f"Removed {dup} exact duplicate row(s).")
    elif dup:
        quality["steps"].append(f"{dup} duplicate row(s) were found but kept, as requested.")

    for f in ("quantity", "unit_cost", "unit_price", "revenue", "cost", "profit", "discount"):
        if f in work:
            before = work[f].notna().sum()
            work[f] = _to_number(work[f])
            bad = int(before - work[f].notna().sum())
            if bad:
                quality["steps"].append(f"{bad} value(s) in '{FIELD_LABELS[f]}' were not numeric and were treated as missing.")
    if "date" in work:
        before = work["date"].notna().sum()
        work["date"] = _to_date(work["date"].dropna()).reindex(work.index)
        bad = int(before - work["date"].notna().sum())
        if bad:
            quality["steps"].append(f"{bad} date value(s) could not be read and were treated as missing.")
    for f in ("order_id", "product", "category", "region", "customer"):
        if f in work:
            work[f] = work[f].astype("object").where(work[f].notna(), None)
            work[f] = work[f].map(lambda v: re.sub(r"\s+", " ", v.strip()) if isinstance(v, str) else v)
    # Spelling variants of the same name ("laptop" / "Laptop" / "LAPTOP") are merged so one product, category or
    # region is not counted as several. The most common spelling in the file is kept.
    for f in ("product", "category", "region"):
        if f in work and work[f].notna().any():
            counts = work[f].dropna().value_counts()
            groups = {}
            for val, n in counts.items():  # value_counts is sorted by frequency, so first = most common
                groups.setdefault(str(val).casefold(), []).append(val)
            remap = {v: vs[0] for vs in groups.values() if len(vs) > 1 for v in vs[1:]}
            if remap:
                work[f] = work[f].map(lambda v: remap.get(v, v))
                quality["steps"].append(f"Merged {len(remap)} spelling variant(s) in '{FIELD_LABELS[f]}' that differed only by capital letters (for example '{next(iter(remap))}' -> '{remap[next(iter(remap))]}').")

    # Discounts written as 0.1 are converted to 10 so both styles look the same.
    if "discount" in work and work["discount"].notna().any() and work["discount"].dropna().le(1).all():
        work["discount"] = work["discount"] * 100

    # fill whatever can be calculated from other columns (rules are in derive.py)
    had = {f: f in work and bool(work[f].notna().any()) for f in ("revenue", "profit")}
    filled = derive.fill_missing_values(work, quality)
    for f in ("revenue", "profit"):
        key = f + "_source"
        quality[key] = None
        if had[f]:
            quality[key] = "mapped column"
        elif f in filled:
            quality[key] = "calculated as " + filled[f]["how"]
    quality["field_sources"] = derive.field_sources(work, mapping, filled, FIELD_LABELS)
    quality["derived_fields"] = [f for f in filled]
    work = work.drop(columns=["unit_cost"], errors="ignore")  # already used to get total cost

    if "revenue" not in work or work["revenue"].notna().sum() == 0:
        raise AnalysisError(
            "No revenue could be determined. Map a revenue column, or quantity and unit price, or total cost and profit."
        )
    missing_rev = int(work["revenue"].isna().sum())
    if missing_rev:
        work = work[work["revenue"].notna()].reset_index(drop=True)
        quality["steps"].append(f"Dropped {missing_rev} row(s) with no revenue value.")
    negatives = int((work["revenue"] < 0).sum())
    if negatives:
        quality["steps"].append(f"{negatives} row(s) have negative revenue (possible returns); they were kept.")
    if "date" in work:
        no_date = int(work["date"].isna().sum())
        if no_date:
            quality["steps"].append(f"{no_date} row(s) have no valid date and are excluded from time-trend charts only.")
    quality["rows_analyzed"] = int(len(work))
    if work.empty:
        raise AnalysisError("No valid rows remained after cleaning.")
    return work, quality


# Analysis
def _num(x, digits=2):
    if x is None or (isinstance(x, float) and (math.isnan(x) or math.isinf(x))):
        return None
    return round(float(x), digits)


def _records(df):
    out = df.copy()
    for c in out.columns:
        if str(out[c].dtype).startswith("datetime"):
            out[c] = out[c].dt.strftime("%Y-%m-%d")
    out = out.astype(object).where(out.notna(), None)
    return [{str(k): (v if isinstance(v, (int, float, str, type(None))) else str(v)) for k, v in row.items()}
            for row in out.to_dict("records")]


def _group(df, field, top=None):
    """Revenue (and profit, quantity, orders) grouped by one field."""
    if field not in df:
        return None
    d = df[df[field].notna()]
    if d.empty:
        return None
    agg = {"revenue": ("revenue", "sum"), "rows": ("revenue", "size")}
    if "profit" in d:
        agg["profit"] = ("profit", "sum")
    if "quantity" in d:
        agg["quantity"] = ("quantity", "sum")
    if "order_id" in d:
        agg["orders"] = ("order_id", "nunique")
    g = d.groupby(field).agg(**agg).sort_values("revenue", ascending=False)
    total = g["revenue"].sum()
    g["share_pct"] = g["revenue"] / total * 100 if total else 0
    if "profit" in g:
        g["margin_pct"] = np.where(g["revenue"] != 0, g["profit"] / g["revenue"] * 100, np.nan)
    if top:
        g = g.head(top)
    g = g.reset_index().rename(columns={field: "name"})
    return [{k: (v if isinstance(v, str) else _num(v)) for k, v in r.items()} for r in g.to_dict("records")]


def _time_series(df, freq):
    d = df[df["date"].notna()]
    if d.empty:
        return None
    s = d.set_index("date")
    cols = {"revenue": "sum"}
    if "profit" in s:
        cols["profit"] = "sum"
    ts = s.resample(freq).agg(cols)
    ts["orders"] = (s["order_id"].resample(freq).nunique() if "order_id" in s else s["revenue"].resample(freq).size())
    labels = {"D": "%Y-%m-%d", "MS": "%Y-%m", "YS": "%Y"}[freq]
    ts = ts.reset_index()
    ts["label"] = ts["date"].dt.strftime(labels)
    out = []
    for r in ts.to_dict("records"):
        item = {"label": r["label"], "revenue": _num(r["revenue"]), "orders": int(r["orders"])}
        if "profit" in r:
            item["profit"] = _num(r["profit"])
        out.append(item)
    return out


def analyze(df, mapping, remove_duplicates=True):
    """Run the full pipeline. Returns (result dict, cleaned DataFrame)."""
    clean, quality = clean_dataset(df, mapping, remove_duplicates)
    raw_cols = {k: v for k, v in mapping.items() if v and k in FIELD_LABELS}
    raw_work = pd.DataFrame({field: df[col] for field, col in raw_cols.items()})  # mapped columns, before cleaning
    result = analyze_clean(clean, quality, mapping, raw_work=raw_work)
    return result, clean


def analyze_clean(clean, quality, mapping, raw_work=None, data_quality=None):
    """Analyse an already cleaned DataFrame (the whole file, or a filtered subset of it).

    raw_work     mapped columns before cleaning; needed to score data quality "before cleaning".
    data_quality a ready-made data-quality result. The dashboard filters pass the score of the WHOLE file here,
                 because data quality describes the uploaded file, not the rows currently selected.
    """
    has = lambda f: f in clean and clean[f].notna().any()

    capabilities = {}

    def cap(name, ok, reason_if_not):
        capabilities[name] = {"available": bool(ok), "note": "" if ok else reason_if_not}

    cap("revenue", True, "")
    cap("profit", has("profit"), "Profit analysis needs a profit column, or revenue plus a total cost column.")
    cap("products", has("product"), "Product analysis needs a product column.")
    cap("categories", has("category"), "Category analysis needs a category column.")
    cap("regions", has("region"), "Region analysis needs a region, state, or city column.")
    cap("customers", has("customer"), "Customer analysis needs a customer column.")
    cap("trends", has("date"), "Trend analysis needs a valid date column.")
    cap("orders", has("order_id"), "No order ID column was mapped, so each row is counted as one order.")
    cap("discount", has("discount") and has("profit"), "Discount impact needs both discount and profit data.")

    revenue = float(clean["revenue"].sum())
    orders = int(clean["order_id"].nunique()) if has("order_id") else int(len(clean))
    kpis = {
        "total_revenue": _num(revenue),
        "total_orders": orders,
        "orders_note": "unique order IDs" if has("order_id") else "rows counted as orders (no order ID mapped)",
        "average_order_value": _num(revenue / orders) if orders else None,
        "total_quantity": _num(clean["quantity"].sum(), 0) if has("quantity") else None,
        "total_profit": _num(clean["profit"].sum()) if has("profit") else None,
        "profit_margin_pct": _num(clean["profit"].sum() / revenue * 100) if has("profit") and revenue else None,
        "unique_customers": int(clean["customer"].nunique()) if has("customer") else None,
        "unique_products": int(clean["product"].nunique()) if has("product") else None,
        "date_from": clean["date"].min().strftime("%Y-%m-%d") if has("date") else None,
        "date_to": clean["date"].max().strftime("%Y-%m-%d") if has("date") else None,
    }

    result = {
        "kpis": kpis,
        "capabilities": capabilities,
        "quality": quality,
        "mapping_used": {k: v for k, v in mapping.items() if v},
        "products": None, "products_bottom": None, "categories": None, "regions": None, "customers": None,
        "daily": None, "monthly": None, "yearly": None, "weekday": None,
    }
    if capabilities["products"]["available"]:
        allp = _group(clean, "product")
        result["_all_products"] = allp
        result["products"] = allp[:10]
        result["products_bottom"] = list(reversed(allp[-5:])) if len(allp) > 10 else None
    if capabilities["categories"]["available"]:
        result["categories"] = _group(clean, "category")
    if capabilities["regions"]["available"]:
        result["regions"] = _group(clean, "region")
    if capabilities["customers"]["available"]:
        result["customers"] = _group(clean, "customer", top=10)
    if capabilities["trends"]["available"]:
        daily = _time_series(clean, "D")
        result["daily"] = daily[-90:] if daily else None
        result["monthly"] = _time_series(clean, "MS")
        result["yearly"] = _time_series(clean, "YS")
        d = clean[clean["date"].notna()]
        wk = d.groupby(d["date"].dt.day_name())["revenue"].sum()
        order = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
        result["weekday"] = [{"label": day, "revenue": _num(wk.get(day, 0))} for day in order]

    result["extra_metrics"] = derive.extra_metrics(clean, quality.get("discount_style"))

    result["insights"], result["recommendations"] = generate_insights(clean, result)

    # Advanced analytics. If anything unexpected goes wrong here, the original analysis is still returned.
    try:
        result.update(advanced.run_advanced(clean, raw_work, result, _to_number, _to_date, dq=data_quality))
        result["advanced_error"] = None
        try:  # deep dive: segments, forecast, ABC, seasonality, discounts, matrix, executive summary
            result["deep"] = advanced._jsonable(deep.run_deep(clean, result))
        except Exception as exc:    # pragma: no cover
            result["deep"] = None
            result["deep_error"] = str(exc)
    except Exception as exc:    # pragma: no cover
        for key in ("comparison", "data_quality", "anomalies", "product_analysis", "category_analysis", "smart_recommendations"):
            result[key] = None
        result["advanced_error"] = f"Advanced analytics could not be completed: {exc}"
    return result


# Insights and recommendations (rule-based, computed from the real numbers)
def generate_insights(clean, r):
    ins, rec = [], []
    k = r["kpis"]
    money = lambda v: f"{v:,.0f}"

    ins.append(f"The dataset contains {k['total_orders']:,} orders with total revenue of {money(k['total_revenue'])} "
               f"and an average order value of {money(k['average_order_value'])}.")

    allp = r.get("_all_products")
    if allp:
        top = allp[0]
        ins.append(f"'{top['name']}' is the best-selling product by revenue, contributing {top['share_pct']:.1f}% of total revenue.")
        n = len(allp)
        if n >= 5:
            k20 = max(1, math.ceil(n * 0.2))
            share = sum(p["revenue"] for p in allp[:k20]) / k["total_revenue"] * 100 if k["total_revenue"] else 0
            ins.append(f"The top 20% of products ({k20} of {n}) generate {share:.1f}% of revenue.")
            if share >= 60:
                rec.append("Revenue is concentrated in a few products. Keep these products well stocked and protect them from stock-outs, "
                           "while testing promotions to grow the middle-performing products.")
            else:
                rec.append("Revenue is spread fairly evenly across products, so the business is not heavily dependent on a few items. "
                           "Review slow sellers individually before removing any.")
        if n > 1:
            weak = allp[-1]
            ins.append(f"'{weak['name']}' is the weakest product by revenue ({weak['share_pct']:.1f}% of total).")
            rec.append(f"Review pricing, visibility, and demand for '{weak['name']}' and the other lowest-revenue products; consider bundling or clearance offers.")

    if r.get("categories"):
        c = r["categories"][0]
        ins.append(f"The '{c['name']}' category leads with {c['share_pct']:.1f}% of revenue.")
        if "margin_pct" in c and len(r["categories"]) > 1:
            valid = [x for x in r["categories"] if x.get("margin_pct") is not None]
            if len(valid) > 1:
                best = max(valid, key=lambda x: x["margin_pct"])
                worst = min(valid, key=lambda x: x["margin_pct"])
                ins.append(f"Profit margin is highest in '{best['name']}' ({best['margin_pct']:.1f}%) and lowest in '{worst['name']}' ({worst['margin_pct']:.1f}%).")
                rec.append(f"Promote the higher-margin '{best['name']}' category and review costs or prices in '{worst['name']}'.")

    if r.get("regions") and len(r["regions"]) > 1:
        top, bot = r["regions"][0], r["regions"][-1]
        ins.append(f"'{top['name']}' is the strongest region ({top['share_pct']:.1f}% of revenue) and '{bot['name']}' is the weakest ({bot['share_pct']:.1f}%).")
        rec.append(f"Study what works in '{top['name']}' and test similar marketing or distribution approaches in '{bot['name']}'.")

    if k["total_profit"] is not None:
        if k["profit_margin_pct"] is not None:
            ins.append(f"Overall profit is {money(k['total_profit'])}, a margin of {k['profit_margin_pct']:.1f}%.")
        else:
            ins.append(f"Overall profit is {money(k['total_profit'])}. A profit margin cannot be calculated because total revenue is zero.")
        if allp and "profit" in allp[0]:
            losers = [p for p in allp if p.get("profit") is not None and p["profit"] < 0]
            if losers:
                names = ", ".join(f"'{p['name']}'" for p in losers[:3])
                ins.append(f"{len(losers)} product(s) made a loss, including {names}.")
                rec.append("Products with negative profit should have their prices, discounts, or costs reviewed before further promotion.")

    if r["capabilities"]["discount"]["available"]:
        d = clean[clean["discount"].notna() & clean["profit"].notna() & (clean["revenue"] != 0)]
        if len(d) > 30 and d["discount"].nunique() > 1:
            margin = d["profit"] / d["revenue"]
            corr = np.corrcoef(d["discount"], margin)[0, 1]
            if not np.isnan(corr):
                if corr < -0.3:
                    ins.append(f"Higher discounts are associated with lower profit margins (correlation {corr:.2f}).")
                    rec.append("Set a maximum discount level and monitor discounted orders, because deeper discounts reduce margin in this data.")
                else:
                    ins.append(f"The correlation between discount and profit margin is {corr:.2f}, which is weak in this data.")

    m = r.get("monthly")
    if m and k["date_from"]:
        # Ignore incomplete first/last months, otherwise a partial month looks like a sales drop.
        full = list(m)
        if pd.Timestamp(k["date_from"]).day != 1 and full:
            full = full[1:]
        end = pd.Timestamp(k["date_to"])
        if end != end + pd.offsets.MonthEnd(0) and full:
            full = full[:-1]
        if len(full) < len(m):
            ins.append("The first and/or last month in the file is incomplete, so it was left out of the best-month, weakest-month and trend calculations.")
        m = full
    if m and len(m) >= 2:
        best = max(m, key=lambda x: x["revenue"])
        worst = min(m, key=lambda x: x["revenue"])
        ins.append(f"The best month was {best['label']} ({money(best['revenue'])}) and the weakest was {worst['label']} ({money(worst['revenue'])}).")
        if len(m) >= 4:
            y = np.array([x["revenue"] for x in m], dtype=float)
            slope = np.polyfit(np.arange(len(y)), y, 1)[0]
            pct = slope / y.mean() * 100 if y.mean() else 0
            if pct > 1:
                ins.append(f"Monthly revenue shows an upward trend of about {pct:.1f}% of the average month per month.")
                rec.append("Sales are trending upward; make sure inventory and staffing capacity can support continued growth.")
            elif pct < -1:
                ins.append(f"Monthly revenue shows a downward trend of about {abs(pct):.1f}% of the average month per month.")
                rec.append("Sales are trending downward; investigate pricing, competition, and customer retention for recent months.")
            else:
                ins.append("Monthly revenue is broadly flat over the period.")
            rec.append(f"Plan stock and campaigns around the peak month ({best['label']}) and run promotions to lift the weakest month ({worst['label']}).")
    if r.get("weekday"):
        wd = max(r["weekday"], key=lambda x: x["revenue"])
        if wd["revenue"]:
            ins.append(f"{wd['label']} is the strongest weekday for revenue.")

    if r.get("customers"):
        top = r["customers"][0]
        ins.append(f"The top customer ('{top['name']}') accounts for {top['share_pct']:.1f}% of revenue.")
        if sum(c["share_pct"] for c in r["customers"]) > 50:
            rec.append("A small number of customers produce most revenue; introduce loyalty or retention offers for them.")

    ov = clean.groupby("order_id")["revenue"].sum() if "order_id" in clean and clean["order_id"].notna().any() else clean["revenue"]
    if len(ov) >= 20:
        q1, q3 = ov.quantile([0.25, 0.75])
        hi = q3 + 1.5 * (q3 - q1)
        out = int((ov > hi).sum())
        if out:
            ins.append(f"{out} unusually large order(s) were found (above {money(hi)} by the IQR rule); check whether they are bulk orders or data-entry errors.")

    q = r["quality"]
    if q["duplicates_found"]:
        rec.append("Duplicate rows were found in the upload; fix the data-entry or export process to keep reports reliable.")
    if any(v for v in q["missing_by_field"].values()):
        rec.append("Some fields have missing values; make key fields mandatory when recording sales.")
    return ins, rec


# Export
def export_excel(result, clean, out_path, filter_lines=None):
    """Write the results to a multi-sheet Excel workbook. filter_lines (optional) lists the dashboard filters in force."""
    k = result["kpis"]
    with pd.ExcelWriter(out_path, engine="openpyxl") as xw:
        if filter_lines is not None:
            pd.DataFrame({"Applied filters": filter_lines or ["No filters (all rows)"]}).to_excel(xw, sheet_name="Filters", index=False)
        pd.DataFrame(list(k.items()), columns=["Metric", "Value"]).to_excel(xw, sheet_name="Summary", index=False)
        pd.DataFrame({"Insight": result["insights"]}).to_excel(xw, sheet_name="Insights", index=False)
        pd.DataFrame({"Recommendation": result["recommendations"]}).to_excel(xw, sheet_name="Recommendations", index=False)
        for key, sheet in (("_all_products", "Products"), ("categories", "Categories"), ("regions", "Regions"),
                           ("customers", "Top Customers"), ("monthly", "Monthly"), ("yearly", "Yearly"),
                           ("daily", "Daily (last 90)")):
            if result.get(key):
                pd.DataFrame(result[key]).to_excel(xw, sheet_name=sheet, index=False)
        q = result["quality"]
        rows = [("Rows uploaded", q["rows_uploaded"]), ("Duplicates found", q["duplicates_found"]),
                ("Rows analyzed", q["rows_analyzed"]), ("Revenue source", q["revenue_source"]),
                ("Profit source", q["profit_source"])]
        rows += [(f"Missing in {f}", v) for f, v in q["missing_by_field"].items()]
        rows += [("Step", s) for s in q["steps"]]
        pd.DataFrame(rows, columns=["Item", "Value"]).to_excel(xw, sheet_name="Data Quality", index=False)
        cleaned = clean.copy()
        if "date" in cleaned:
            cleaned["date"] = cleaned["date"].dt.strftime("%Y-%m-%d")
        cleaned.to_excel(xw, sheet_name="Cleaned Data", index=False)
        if result.get("extra_metrics"):
            pd.DataFrame(result["extra_metrics"])[["label", "value", "how"]].to_excel(xw, sheet_name="Extra Metrics", index=False)
        if q.get("field_sources"):
            pd.DataFrame(q["field_sources"])[["label", "status", "detail"]].to_excel(xw, sheet_name="Field Sources", index=False)
        _export_advanced(result, xw)


def _export_advanced(result, xw):
    """Extra Excel sheets for the advanced analytics (only the parts that exist)."""
    cmp_ = result.get("comparison")
    if cmp_:
        rows = []
        for key, title in (("month", "Month vs previous month"), ("year", "Year vs previous year")):
            c = cmp_.get(key) or {}
            if not c.get("available"):
                rows.append((title, "Not available", c.get("reason", ""), "", "", "", ""))
                continue
            for metric, label in (("revenue", "Revenue"), ("orders", "Orders"), ("profit", "Profit"), ("aov", "Average order value")):
                cur, prev = c["current"][metric], c["previous"][metric]
                if cur is None:
                    continue
                g = c["growth"].get(metric + "_pct")
                rows.append((title, label, c["previous_label"], prev, c["current_label"], cur, "N/A" if g is None else g))
        pd.DataFrame(rows, columns=["Comparison", "Metric", "Earlier period", "Earlier value", "Current period", "Current value", "Growth %"]
                     ).to_excel(xw, sheet_name="Comparison", index=False)
    dq = result.get("data_quality")
    if dq:
        rows = []
        for stage in ("before", "after"):
            q = dq[stage]
            rows.append((stage, "OVERALL SCORE", q["score"], 100, q["band"], ""))
            for c in q["checks"]:
                rows.append((stage, c["name"], c["points"], c["max_points"], c["detail"], c["reason"]))
        rows.append(("formula", "How the score is calculated", "", "", dq["formula"], ""))
        pd.DataFrame(rows, columns=["Stage", "Check", "Points kept", "Max points", "Detail", "Reason"]).to_excel(xw, sheet_name="Quality Score", index=False)
    an = result.get("anomalies")
    if an and an.get("items"):
        keep = ["type", "when", "item", "actual", "expected_low", "expected_high", "baseline", "method", "reason"]
        pd.DataFrame(an["items"])[keep].to_excel(xw, sheet_name="Anomalies", index=False)
    pa = result.get("product_analysis")
    if pa and pa.get("available"):
        pd.DataFrame(pa["top"]).assign(list="Top 10").to_excel(xw, sheet_name="Top 10 Products", index=False)
        if pa["bottom"]:
            pd.DataFrame(pa["bottom"]).to_excel(xw, sheet_name="Bottom 10 Products", index=False)
        pd.DataFrame(list((pa["concentration"] or {}).items()), columns=["Measure", "Value"]).to_excel(xw, sheet_name="Concentration", index=False)
    ca = result.get("category_analysis")
    if ca and ca.get("available"):
        df = pd.DataFrame(ca["items"])
        df["needs_attention"] = df["needs_attention"].map(lambda v: "; ".join(v))
        df.to_excel(xw, sheet_name="Categories Ranked", index=False)
    sr = result.get("smart_recommendations")
    if sr:
        pd.DataFrame(sr).to_excel(xw, sheet_name="Smart Recommendations", index=False)

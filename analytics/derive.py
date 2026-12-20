"""
Fill in values that can be calculated from other columns, and extra metrics.

The main rule: don't guess.
- A value from the uploaded file is never overwritten, only empty cells are filled.
- If the file already has some values for a column, a formula is used only when it
  matches at least 90% of those rows (so we know it is right for this file).
"""
import numpy as np
import pandas as pd

MIN_MATCH = 0.90      # formula must match this share of the rows we can check
MIN_CHECK_ROWS = 3    # and we need at least this many rows to check it

NAMES = {"revenue": "Revenue", "quantity": "Quantity", "unit_price": "Unit price",
         "cost": "Total cost", "profit": "Profit", "category": "Category"}


def _col(df, name):
    return df[name] if name in df else pd.Series(np.nan, index=df.index)


def _close(a, b):
    # small differences are normal because of rounding in the file
    return (a - b).abs() <= np.maximum(0.05, b.abs() * 0.005)


def _matches(actual, expected):
    """True / False if the formula can be checked, None if there are not enough rows."""
    both = actual.notna() & expected.notna()
    if both.sum() < MIN_CHECK_ROWS:
        return None
    return bool(_close(actual[both], expected[both]).mean() >= MIN_MATCH)


def _factor(df):
    """1 - discount. An empty discount cell means no discount."""
    return 1 - _col(df, "discount").fillna(0) / 100


def _discount_style(df):
    """How does the discount relate to revenue in this file?
    'net'   : revenue = quantity x price x (1 - discount)
    'gross' : revenue = quantity x price  (price is already after discount, or discount not taken off)
    None    : cannot tell
    """
    if "discount" not in df or not (df["discount"].fillna(0) != 0).any():
        return None
    rows = df["discount"].fillna(0) != 0
    base = _col(df, "quantity") * _col(df, "unit_price")
    rev = _col(df, "revenue")
    if _matches(rev[rows], (base * _factor(df))[rows]):
        return "net"
    if _matches(rev[rows], base[rows]):
        return "gross"
    return None


def _fill(df, field, values, how, log):
    """Put calculated values into the empty cells of one column."""
    values = values.replace([np.inf, -np.inf], np.nan).round(4)
    old = _col(df, field)
    gaps = old.isna() & values.notna()
    if not gaps.any():
        return
    # check the formula against the values the file already has
    if old.notna().any() and _matches(old, values) is not True:
        return
    df[field] = old.where(~gaps, values)
    info = log.setdefault(field, {"filled": 0, "how": []})
    info["filled"] += int(gaps.sum())
    info["how"].append(how)


def fill_missing_values(df, quality):
    """Changes df in place. Adds notes to quality['steps'] and returns what was filled."""
    log = {}
    had_discount = "discount" in df and df["discount"].notna().any()
    style = _discount_style(df)

    # total cost from unit cost
    if "unit_cost" in df and "quantity" in df:
        _fill(df, "cost", df["unit_cost"] * df["quantity"], "unit cost x quantity", log)

    # a second pass is needed because one filled value can unlock another one
    for _ in range(2):
        qty, price = _col(df, "quantity"), _col(df, "unit_price")

        # revenue
        if style == "gross" or not had_discount:
            _fill(df, "revenue", qty * price, "quantity x unit price", log)
        elif style == "net" or _col(df, "revenue").isna().all():
            _fill(df, "revenue", qty * price * _factor(df), "quantity x unit price, after discount", log)
        _fill(df, "revenue", _col(df, "cost") + _col(df, "profit"), "total cost + profit", log)

        rev = _col(df, "revenue")
        # profit and cost
        _fill(df, "profit", rev - _col(df, "cost"), "revenue - total cost", log)
        _fill(df, "cost", rev - _col(df, "profit"), "revenue - profit", log)

        # quantity: only accepted when the answers are whole numbers
        price = _col(df, "unit_price")
        if price.notna().any():
            factor = _factor(df) if style == "net" else 1
            q = (rev / (price * factor)).replace([np.inf, -np.inf], np.nan)
            known = q.dropna()
            if len(known) and ((known - known.round()).abs() <= 0.01).mean() >= 0.95:
                whole = q.round().where((q - q.round()).abs() <= 0.01)
                _fill(df, "quantity", whole, "revenue / unit price", log)

        # unit price
        qty = _col(df, "quantity").replace(0, np.nan)
        if style == "net":
            _fill(df, "unit_price", rev / (qty * _factor(df).replace(0, np.nan)), "revenue / quantity, before discount", log)
        else:
            _fill(df, "unit_price", rev / qty, "revenue / quantity (average selling price)", log)

    # category: if a product always has one category in this file, use it for the empty rows
    if "product" in df and "category" in df:
        known = df[df["product"].notna() & df["category"].notna()]
        per_product = known.groupby("product")["category"].agg(["nunique", "first"])
        lookup = per_product[per_product["nunique"] == 1]["first"].to_dict()
        found = df["product"].map(lookup)
        gaps = df["category"].isna() & found.notna()
        if gaps.any():
            df.loc[gaps, "category"] = found[gaps]
            log["category"] = {"filled": int(gaps.sum()), "how": ["same category as other rows of that product"]}

    for field, info in log.items():
        info["how"] = " / ".join(dict.fromkeys(info["how"]))
        quality["steps"].append(f"{NAMES[field]}: filled {info['filled']} empty value(s) using {info['how']}.")

    # warn when the file's own numbers don't add up (we keep the file's values)
    gap = _col(df, "revenue") - _col(df, "cost")
    both = _col(df, "profit").notna() & gap.notna()
    wrong = int((~_close(df.loc[both, "profit"], gap[both])).sum()) if both.any() else 0
    if wrong:
        quality["steps"].append(f"{wrong} row(s) have a profit that is not equal to revenue - cost. The values from your file were kept.")

    quality["discount_style"] = style
    return log


HINTS = {
    "order_id": "add an order or invoice number (without it each row counts as one order)",
    "date": "add a date column to get trends, comparison and forecast",
    "product": "add a product column to get product analysis",
    "category": "add a category column to get category analysis",
    "region": "add a region, state or city column to get region analysis",
    "customer": "add a customer column to get customer segments",
    "quantity": "add quantity, or unit price along with revenue",
    "unit_price": "add unit price, or quantity along with revenue",
    "revenue": "add revenue, or quantity and unit price",
    "cost": "add total cost, unit cost with quantity, or profit",
    "profit": "add profit, total cost, or unit cost with quantity",
    "discount": "add a discount % column to see discount impact",
}


def field_sources(df, raw_mapping, log, labels):
    """One line per field: came from the file, calculated, or not available."""
    rows = []
    for field, hint in HINTS.items():
        has = field in df and df[field].notna().any()
        filled = log.get(field, {}).get("filled", 0)
        if not has:
            status, detail = "missing", "To get it, " + hint + "."
        elif field in raw_mapping and filled:
            status, detail = "filled", f"From column '{raw_mapping[field]}'. {filled} empty value(s) calculated using {log[field]['how']}."
        elif field in raw_mapping:
            status, detail = "file", f"From column '{raw_mapping[field]}'."
        else:
            status, detail = "calculated", f"Calculated using {log.get(field, {}).get('how', 'other columns')}."
        rows.append({"field": field, "label": labels[field], "status": status, "detail": detail})
    return rows


def extra_metrics(df, discount_style=None):
    """Extra numbers, shown only when the data supports them. Used for filtered rows too."""
    out = []

    def add(label, value, how, kind="number"):
        if value is not None and np.isfinite(value):
            out.append({"label": label, "value": round(float(value), 2), "how": how, "kind": kind})

    def has(*cols):
        return all(c in df and df[c].notna().any() for c in cols)

    def rows_with(*cols):
        return df.dropna(subset=list(cols))

    def divide(a, b):
        return a / b if b else None

    revenue = df["revenue"].sum()
    if has("cost"):
        add("Total cost", df["cost"].sum(), f"sum of cost ({df['cost'].notna().sum():,} rows)")
    if has("quantity"):
        d = rows_with("quantity")
        add("Average selling price", divide(d["revenue"].sum(), d["quantity"].sum()), "revenue / units sold")
        orders = d["order_id"].nunique() if has("order_id") else len(d)
        add("Units per order", divide(d["quantity"].sum(), orders), "units sold / orders")
    if has("profit"):
        orders = df["order_id"].nunique() if has("order_id") else len(df)
        add("Profit per order", divide(df.dropna(subset=["profit"])["profit"].sum(), orders), "total profit / orders")
        add("Loss-making rows", (df["profit"] < 0).sum(), "rows where profit is below zero", "count")
    if has("profit", "quantity"):
        d = rows_with("profit", "quantity")
        add("Profit per unit", divide(d["profit"].sum(), d["quantity"].sum()), "profit / units sold")
    if has("cost", "profit"):
        d = rows_with("cost", "profit")
        add("Markup on cost", divide(d["profit"].sum() * 100, d["cost"].sum()), "profit / cost x 100", "percent")
    if has("customer"):
        d = rows_with("customer")
        people = d["customer"].nunique()
        add("Revenue per customer", divide(d["revenue"].sum(), people), "revenue of known customers / customers")
        if has("order_id"):
            per = d.groupby("customer")["order_id"].nunique()
            add("Orders per customer", per.mean(), "average number of orders")
            add("Repeat customers", (per > 1).mean() * 100, "customers with more than one order", "percent")
    if has("date"):
        d = rows_with("date")
        add("Average revenue per selling day", divide(d["revenue"].sum(), d["date"].dt.normalize().nunique()), "revenue / days that had sales")
    if has("discount"):
        add("Average discount", df["discount"].mean(), "simple average of discount %", "percent")
        add("Rows with discount", (df["discount"] > 0).mean() * 100, "share of rows", "percent")
        if discount_style == "net":
            d = df[(df["discount"] > 0) & (df["discount"] < 100)]
            add("Discount amount given", (d["revenue"] * d["discount"] / (100 - d["discount"])).sum(),
                "worked out from revenue and discount %")
    returns = df[df["revenue"] < 0]
    if len(returns):
        add("Return rows", len(returns), "rows with negative revenue", "count")
        add("Return value", -returns["revenue"].sum(), "total of negative revenue")
    if has("product") and revenue > 0:
        top5 = df.groupby("product")["revenue"].sum().nlargest(5).sum()
        add("Top 5 products share", top5 / revenue * 100, "share of revenue", "percent")
    return out

"""
Dashboard filters: date range, product, category and region.

Filtering is done here on the cleaned data, then everything is recalculated.
- all active filters are applied together (AND)
- empty list means all values
- with a date filter, rows without a date are left out
- wrong input raises AnalysisError
"""
import re
import pandas as pd

MAX_SELECTED = 200  # most values a user may pick in one filter
MAX_VALUE_LEN = 200  # longest allowed text value
MAX_OPTIONS = 2000  # most choices offered per filter list (the list says when it was cut)

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
LIST_FIELDS = (("products", "product", "Product"), ("categories", "category", "Category"), ("regions", "region", "Region"))


class FilterError(ValueError):
    """Invalid filter input."""


def _clean_date(value, label):
    if value in (None, ""):
        return None
    if not isinstance(value, str) or not _DATE_RE.match(value):
        raise FilterError(f"{label} must be a date written as YYYY-MM-DD.")
    try:
        return str(pd.Timestamp(value).date())
    except (ValueError, TypeError):
        raise FilterError(f"{label} is not a valid calendar date.")


def parse_filters(raw):
    """Validate and normalise the filter dict sent by the browser."""
    if raw in (None, ""):
        raw = {}
    if not isinstance(raw, dict):
        raise FilterError("Filters must be an object.")
    unknown = set(raw) - {"date_from", "date_to", "products", "categories", "regions"}
    if unknown:
        raise FilterError("Unknown filter: " + ", ".join(sorted(map(str, unknown)))[:80])
    out = {"date_from": _clean_date(raw.get("date_from"), "Start date"),
           "date_to": _clean_date(raw.get("date_to"), "End date")}
    if out["date_from"] and out["date_to"] and out["date_from"] > out["date_to"]:
        raise FilterError("The start date is after the end date.")
    for key, _, label in LIST_FIELDS:
        vals = raw.get(key) or []
        if not isinstance(vals, list):
            raise FilterError(f"{label} filter must be a list.")
        if len(vals) > MAX_SELECTED:
            raise FilterError(f"Too many {label.lower()} values selected (maximum {MAX_SELECTED}).")
        cleaned = []
        for v in vals:
            if not isinstance(v, str):
                raise FilterError(f"{label} filter values must be text.")
            if len(v) > MAX_VALUE_LEN:
                raise FilterError(f"A {label.lower()} value is too long.")
            if v not in cleaned:
                cleaned.append(v)
        out[key] = cleaned
    return out


def is_active(f):
    return bool(f["date_from"] or f["date_to"] or f["products"] or f["categories"] or f["regions"])


def apply_filters(clean, f):
    """Return the rows of `clean` that match every active filter."""
    mask = pd.Series(True, index=clean.index)
    if f["date_from"] or f["date_to"]:
        if "date" not in clean or clean["date"].notna().sum() == 0:
            raise FilterError("The date filter is not available: this dataset has no valid date column.")
        if f["date_from"]:
            mask &= clean["date"] >= pd.Timestamp(f["date_from"])
        if f["date_to"]:
            mask &= clean["date"] < pd.Timestamp(f["date_to"]) + pd.Timedelta(days=1)  # include the whole end day
    for key, col, label in LIST_FIELDS:
        if f[key]:
            if col not in clean or clean[col].notna().sum() == 0:
                raise FilterError(f"The {label.lower()} filter is not available: no {label.lower()} column was mapped.")
            mask &= clean[col].isin(f[key])
    return clean[mask].reset_index(drop=True)


def filter_options(clean):
    """What the filter controls can offer for this dataset."""
    opts = {"date": {"available": False, "min": None, "max": None}}
    if "date" in clean and clean["date"].notna().any():
        opts["date"] = {"available": True, "min": clean["date"].min().strftime("%Y-%m-%d"),
                        "max": clean["date"].max().strftime("%Y-%m-%d")}
    for key, col, _ in LIST_FIELDS:
        if col in clean and clean[col].notna().any():
            vals = sorted({str(v) for v in clean[col].dropna()}, key=lambda s: s.lower())
            opts[key] = {"available": True, "count": len(vals), "values": vals[:MAX_OPTIONS], "truncated": len(vals) > MAX_OPTIONS}
        else:
            opts[key] = {"available": False, "count": 0, "values": [], "truncated": False}
    return opts


def describe(f):
    """Human-readable lines describing the active filters (used in the PDF and Excel export)."""
    lines = []
    if f["date_from"] or f["date_to"]:
        lines.append(f"Date range: {f['date_from'] or 'start of data'} to {f['date_to'] or 'end of data'}")
    for key, _, label in LIST_FIELDS:
        if f[key]:
            shown = ", ".join(f[key][:8]) + (f" and {len(f[key]) - 8} more" if len(f[key]) > 8 else "")
            lines.append(f"{label}: {shown}")
    return lines

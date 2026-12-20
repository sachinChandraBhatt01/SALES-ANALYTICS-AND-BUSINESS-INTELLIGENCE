"""
service.py - small Flask REST API that the Node.js server calls.
Run:  python analytics/service.py      (listens on 127.0.0.1:5001 only)
"""
import os
import sys
import re
import json
import uuid
import pickle
import threading
import tempfile
from collections import OrderedDict
from flask import Flask, request, jsonify

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from analyzer import load_dataset, profile_dataset, analyze, analyze_clean, export_excel, AnalysisError, FIELD_LABELS, _group  # noqa: E402
import filters as flt  # noqa: E402
import db as ssadb  # noqa: E402   (PostgreSQL storage: datasets, saved analyses)

app = Flask(__name__)
# Node and Python both use this folder: Node drops the uploads here, Python puts the reports here.
WORK_DIR = os.environ.get("SSA_WORK_DIR") or os.path.join(tempfile.gettempdir(), "smart_sales_analytics")
os.makedirs(WORK_DIR, exist_ok=True)


def safe_path(file_name):
    """Only allow files that live directly inside WORK_DIR (prevents path traversal)."""
    if not isinstance(file_name, str) or not file_name.strip():
        raise AnalysisError("No file was specified. Please upload the file again.")
    name = os.path.basename(file_name.replace("\\", "/"))
    full = os.path.realpath(os.path.join(WORK_DIR, name))
    if not full.startswith(os.path.realpath(WORK_DIR) + os.sep) or not os.path.isfile(full):
        raise AnalysisError("The uploaded file was not found. Please upload it again.")
    return full


REPORT_XLSX_RE = re.compile(r"report_[a-f0-9]{32}\.xlsx")


def validate_mapping(mapping):
    """The column mapping comes from the browser: accept only known field names mapped to text column names."""
    if mapping is None:
        mapping = {}
    if not isinstance(mapping, dict):
        raise AnalysisError("Invalid column mapping.")
    out = {}
    for field, col in mapping.items():
        if field not in FIELD_LABELS:
            raise AnalysisError(f"Unknown field in the column mapping: {str(field)[:40]}")
        if col in (None, ""):
            continue
        if not isinstance(col, str) or len(col) > 300:
            raise AnalysisError("Column names in the mapping must be text.")
        out[field] = col
    return out


def _text(value, limit, default=""):
    """Plain, length-limited text (used for the dataset name shown in the report)."""
    if not isinstance(value, str):
        return default
    return re.sub(r"[\x00-\x1f]", " ", value).strip()[:limit] or default


# Cleaned data of an analysis is kept next to its report so dashboard filters can re-run the analysis
_BUNDLES = OrderedDict()  # small in-memory cache: report name -> bundle
_BUNDLE_LOCK = threading.Lock()
_BUNDLE_CACHE_SIZE = 6


def save_bundle(report_name, bundle):
    """Written only by this service (never from user input), so reading it back with pickle is safe."""
    with open(os.path.join(WORK_DIR, report_name.replace(".xlsx", ".pkl")), "wb") as fh:
        pickle.dump(bundle, fh, protocol=pickle.HIGHEST_PROTOCOL)
    with _BUNDLE_LOCK:
        _BUNDLES[report_name] = bundle
        while len(_BUNDLES) > _BUNDLE_CACHE_SIZE:
            _BUNDLES.popitem(last=False)


def load_bundle(report_name):
    if not REPORT_XLSX_RE.fullmatch(str(report_name or "")):
        raise AnalysisError("Invalid report reference.")
    with _BUNDLE_LOCK:
        if report_name in _BUNDLES:
            _BUNDLES.move_to_end(report_name)
            return _BUNDLES[report_name]
    path = os.path.join(WORK_DIR, report_name.replace(".xlsx", ".pkl"))
    if not os.path.isfile(path):
        raise AnalysisError("The analysis has expired. Please run the analysis again.")
    with open(path, "rb") as fh:
        bundle = pickle.load(fh)
    with _BUNDLE_LOCK:
        _BUNDLES[report_name] = bundle
        while len(_BUNDLES) > _BUNDLE_CACHE_SIZE:
            _BUNDLES.popitem(last=False)
    return bundle


def filtered_analysis(report_name, raw_filters):
    """Re-run the analysis on the rows that match the filters.
    Returns (result, filtered_clean, normalised_filters, bundle). result is None when no rows match."""
    bundle = load_bundle(report_name)
    f = flt.parse_filters(raw_filters)
    clean = bundle["clean"]
    sub = flt.apply_filters(clean, f) if flt.is_active(f) else clean
    if sub.empty:
        return None, sub, f, bundle
    quality = dict(bundle["quality"])
    quality["rows_in_view"] = int(len(sub))
    result = analyze_clean(sub, quality, bundle["mapping"], data_quality=bundle["data_quality"])
    return result, sub, f, bundle


def filter_info(f, total, shown):
    return {"rows_total": int(total), "rows_filtered": int(shown), "active": flt.is_active(f), "lines": flt.describe(f)}


@app.get("/health")
def health():
    return jsonify({"status": "ok", "database": "up" if ssadb.ping() else "down"})


def db_error(e):
    """A database problem as a JSON error: 404 when the saved item does not exist, 503 when PostgreSQL is not reachable."""
    msg = str(e)
    return jsonify({"error": msg}), (404 if "not found" in msg or "has no rows" in msg else 503)


@app.post("/profile")
def profile():
    try:
        body = request.get_json(force=True, silent=True) or {}
        df = load_dataset(safe_path(body.get("file")))
        return jsonify(profile_dataset(df))
    except AnalysisError as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:  # unexpected problem
        app.logger.exception("profile failed")
        return jsonify({"error": f"Unexpected error while reading the file: {e}"}), 500


def finish_analysis(result, clean, dataset_name, dataset_id=None):
    """The last steps that /analyze and /library/open have in common: write the Excel report, keep the cleaned
    data around for the dashboard filters, and add the fields the browser needs."""
    report_name = f"report_{uuid.uuid4().hex}.xlsx"
    export_excel(result, clean, os.path.join(WORK_DIR, report_name))
    result.pop("_all_products", None)
    result["report_file"] = report_name
    result["dataset_name"] = dataset_name
    result["filter_options"] = flt.filter_options(clean)
    result["filter_info"] = filter_info(flt.parse_filters({}), len(clean), len(clean))
    save_bundle(report_name, {"clean": clean, "quality": result["quality"], "mapping": result["mapping_used"],
                              "data_quality": result.get("data_quality"), "dataset_name": dataset_name, "dataset_id": dataset_id})
    return result


@app.post("/analyze")
def analyze_route():
    """Analyse an uploaded file. When the request carries {"save": {"user_id": ..., "source_type": ...}} the cleaned data and
    the findings are also stored in PostgreSQL; if storing fails, the analysis is still returned (with saved=false and the reason)."""
    try:
        body = request.get_json(force=True, silent=True) or {}
        df = load_dataset(safe_path(body.get("file")))
        mapping = validate_mapping(body.get("mapping"))
        result, clean = analyze(df, mapping, bool(body.get("remove_duplicates", True)))
        name = _text(body.get("dataset_name"), 150, "Uploaded dataset")
        save = body.get("save") if isinstance(body.get("save"), dict) else None
        stored = {}
        if save and save.get("user_id"):
            try:
                stored = ssadb.persist_analysis(str(save["user_id"]), name, save.get("source_type"), clean, result,
                                                result["quality"], result["mapping_used"], result.get("data_quality"))
            except ssadb.DbError as e:
                app.logger.error("saving analysis failed: %s", e)
                stored = {"error": str(e)}
        result = finish_analysis(result, clean, name, stored.get("dataset_id"))
        if save:
            result["saved"] = "dataset_id" in stored
            if "dataset_id" in stored:
                result["dataset_id"], result["run_id"] = stored["dataset_id"], stored["run_id"]
            else:
                result["save_error"] = stored.get("error", "The analysis could not be saved.")
        return jsonify(result)
    except AnalysisError as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:
        app.logger.exception("analysis failed")
        return jsonify({"error": f"Unexpected error during analysis: {e}"}), 500


@app.post("/library/open")
def library_open():
    """Re-open a saved dataset: rebuild the cleaned data from the PostgreSQL sales rows and run the analysis again."""
    try:
        body = request.get_json(force=True, silent=True) or {}
        user_id, dataset_id = str(body.get("user_id") or ""), body.get("dataset_id")
        if not user_id or not isinstance(dataset_id, int):
            raise AnalysisError("A saved dataset must be chosen.")
        ds = ssadb.load_dataset(user_id, dataset_id)
        result = analyze_clean(ds["clean"], ds["quality"], ds["mapping"], data_quality=ds["data_quality"])
        result = finish_analysis(result, ds["clean"], ds["dataset_name"], ds["dataset_id"])
        result["dataset_id"] = ds["dataset_id"]
        result["reopened"] = True
        try:
            ssadb.touch_opened(ds["dataset_id"])
        except ssadb.DbError:
            pass
        return jsonify(result)
    except AnalysisError as e:
        return jsonify({"error": str(e)}), 400
    except ssadb.DbError as e:
        return db_error(e)
    except Exception as e:
        app.logger.exception("reopen failed")
        return jsonify({"error": f"Unexpected error while opening the saved dataset: {e}"}), 500


@app.post("/runs/save")
def runs_save():
    """Store the current dashboard view (filters + KPI snapshot + insights) as a saved analysis."""
    try:
        body = request.get_json(force=True, silent=True) or {}
        user_id = str(body.get("user_id") or "")
        result, sub, f, bundle = filtered_analysis(body.get("report"), body.get("filters"))
        if bundle.get("dataset_id") is None:
            raise AnalysisError("This analysis is not stored in the database, so a view cannot be saved. Run the analysis again.")
        if result is None:
            raise AnalysisError("No rows match the selected filters, so there is nothing to save.")
        title = _text(body.get("title"), 150, "Saved view")
        notes = _text(body.get("notes"), 1000, "")
        run_id = ssadb.save_view(user_id, bundle["dataset_id"], title, notes, f, result, len(sub))
        return jsonify({"run_id": run_id, "dataset_id": bundle["dataset_id"], "rows_in_view": int(len(sub))})
    except (AnalysisError, flt.FilterError) as e:
        return jsonify({"error": str(e)}), 400
    except ssadb.DbError as e:
        return db_error(e)
    except Exception as e:
        app.logger.exception("save view failed")
        return jsonify({"error": f"Unexpected error while saving the view: {e}"}), 500


@app.post("/filter")
def filter_route():
    """Re-calculate the whole dashboard for the selected filters (no file is read again)."""
    try:
        body = request.get_json(force=True, silent=True) or {}
        result, sub, f, bundle = filtered_analysis(body.get("report"), body.get("filters"))
        total = len(bundle["clean"])
        info = filter_info(f, total, len(sub))
        if result is None:
            return jsonify({"empty": True, "filter_info": info,
                            "message": "No rows match the selected filters. Widen the date range or remove a filter."})
        result.pop("_all_products", None)
        result["empty"] = False
        result["filter_info"] = info
        result["dataset_name"] = bundle.get("dataset_name")
        result["dataset_id"] = bundle.get("dataset_id")
        return jsonify(result)
    except (AnalysisError, flt.FilterError) as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:
        app.logger.exception("filter failed")
        return jsonify({"error": f"Unexpected error while applying filters: {e}"}), 500


CONTEXT_MAX_ROWS = 300


@app.post("/context")
def context_route():
    """Context for cross-filtering (the way Power BI highlights things).

    When a product / category / region filter is active, the charts of THAT dimension should still show the other
    values (dimmed) next to the selected ones. This returns, for every dimension that has a selection, the grouped
    totals calculated with all the OTHER filters applied but not that dimension's own filter. It is a light group-by,
    not a full re-analysis. Dimensions without a selection are not returned (the dashboard view already has them)."""
    try:
        body = request.get_json(force=True, silent=True) or {}
        bundle = load_bundle(body.get("report"))
        f = flt.parse_filters(body.get("filters"))
        clean = bundle["clean"]
        out = {}
        for key, col, _ in flt.LIST_FIELDS:
            if not f[key] or col not in clean:
                continue
            other = dict(f)
            other[key] = []
            sub = flt.apply_filters(clean, other) if flt.is_active(other) else clean
            rows = _group(sub, col) if not sub.empty else None
            if rows and len(rows) > CONTEXT_MAX_ROWS:
                keep = set(f[key])
                rows = rows[:CONTEXT_MAX_ROWS] + [r for r in rows[CONTEXT_MAX_ROWS:] if r["name"] in keep]
            out[key] = rows
        return jsonify({"context": out})
    except (AnalysisError, flt.FilterError) as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:
        app.logger.exception("context failed")
        return jsonify({"error": f"Unexpected error while preparing chart context: {e}"}), 500


@app.post("/export")
def export_route():
    """Excel workbook for the currently filtered rows. Returns the file name; Node serves the download."""
    try:
        body = request.get_json(force=True, silent=True) or {}
        result, sub, f, bundle = filtered_analysis(body.get("report"), body.get("filters"))
        if result is None:
            raise AnalysisError("No rows match the selected filters, so there is nothing to export.")
        name = f"report_{uuid.uuid4().hex}.xlsx"
        export_excel(result, sub, os.path.join(WORK_DIR, name), filter_lines=flt.describe(f))
        return jsonify({"file": name, "dataset_id": bundle.get("dataset_id"), "filters_text": "; ".join(flt.describe(f))})
    except (AnalysisError, flt.FilterError) as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:
        app.logger.exception("export failed")
        return jsonify({"error": f"Unexpected error while exporting: {e}"}), 500


@app.post("/pdf")
def pdf_route():
    """PDF business report for the currently filtered rows. All numbers are recalculated here;
    the browser only supplies PNG pictures of the charts it is showing."""
    try:
        body = request.get_json(force=True, silent=True) or {}
        try:
            import report_pdf
        except ImportError:
            raise AnalysisError("PDF export needs the 'reportlab' package. Run: pip install reportlab   (then restart the Python service).")
        result, sub, f, bundle = filtered_analysis(body.get("report"), body.get("filters"))
        if result is None:
            raise AnalysisError("No rows match the selected filters, so there is nothing to put in a report.")
        charts = report_pdf.decode_charts(body.get("charts"))
        name = f"pdf_{uuid.uuid4().hex}.pdf"
        meta = {"dataset_name": bundle.get("dataset_name") or "Uploaded dataset",
                "filter_lines": flt.describe(f), "rows_total": int(len(bundle["clean"])), "rows_filtered": int(len(sub)),
                "mapping": bundle["mapping"], "quality_full": bundle["quality"]}
        report_pdf.build_pdf(result, charts, meta, os.path.join(WORK_DIR, name))
        return jsonify({"file": name, "dataset_id": bundle.get("dataset_id"), "filters_text": "; ".join(flt.describe(f))})
    except (AnalysisError, flt.FilterError) as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:
        app.logger.exception("pdf failed")
        return jsonify({"error": f"Unexpected error while creating the PDF: {e}"}), 500


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.environ.get("PY_PORT", 5001)), debug=False)

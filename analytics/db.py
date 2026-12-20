"""
Python side of the database.

persist_analysis()  saves the cleaned data, KPIs and insights (one transaction)
load_dataset()      builds the dataframe again from the sales table
save_view()         saves filters + KPIs as a view
save_report()       used by the demo data script and tests

Uses the same DB_ settings from .env as the Node server.
"""
import json
import math
import os

import numpy as np
import pandas as pd

try:
    import psycopg2
    import psycopg2.extensions
    from psycopg2.extras import execute_values
except ImportError:  # pragma: no cover - shown to the user as a clear message
    psycopg2 = None
else:
    # NUMERIC columns come back as Decimal by default; the analysis works with plain floats.
    psycopg2.extensions.register_type(psycopg2.extensions.new_type(
        psycopg2.extensions.DECIMAL.values, "DEC2FLOAT", lambda v, cur: float(v) if v is not None else None))

BATCH = 5000  # rows per INSERT statement
NAME_MAX = 255  # length of the name columns in the dimension tables


class DbError(Exception):
    """A database problem with a message that can be shown to the user."""


# ---------------------------------------------------------------- settings
def _load_env_file():
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
    try:
        with open(path, encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key, val = key.strip(), val.strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                    val = val[1:-1]
                else:
                    val = val.split("  #")[0].strip()
                os.environ.setdefault(key, val)  # real environment variables win
    except OSError:
        pass


_load_env_file()


def config():
    return {
        "host": os.environ.get("DB_HOST") or "127.0.0.1",
        "port": int(os.environ.get("DB_PORT") or 5432),
        "user": os.environ.get("DB_USER") or "postgres",
        "password": os.environ.get("DB_PASSWORD") or "",
        "database": os.environ.get("DB_NAME") or "smart_sales_db",
    }


def connect():
    """Open a connection, or raise DbError with a human explanation."""
    if psycopg2 is None:
        raise DbError("The 'psycopg2' package is missing. Run: pip install -r requirements.txt   (then restart the Python service).")
    c = config()
    try:
        # options="-c timezone=UTC": every connection talks UTC (same as the Node server)
        return psycopg2.connect(host=c["host"], port=c["port"], user=c["user"], password=c["password"] or None,
                                dbname=c["database"], connect_timeout=5, options="-c timezone=UTC", sslmode="require" if os.environ.get("DB_SSL") == "1" else "prefer")
    except psycopg2.OperationalError as e:
        msg = str(e)
        if "password authentication failed" in msg or "no password supplied" in msg:
            raise DbError(f"PostgreSQL refused the user '{c['user']}'. Check DB_USER and DB_PASSWORD in the .env file.")
        if "does not exist" in msg and "database" in msg:
            raise DbError(f"The database '{c['database']}' does not exist. Create it with: npm run db:setup")
        if "could not connect" in msg or "Connection refused" in msg or "timeout expired" in msg or "could not translate host name" in msg:
            raise DbError(f"Cannot connect to PostgreSQL at {c['host']}:{c['port']}. Start PostgreSQL first.")
        raise DbError(f"Database connection problem: {msg.strip()}")
    except Exception as e:  # pragma: no cover
        raise DbError(f"Database connection problem: {e}")


def ping():
    try:
        conn = connect()
        conn.close()
        return True
    except DbError:
        return False


# ---------------------------------------------------------------- small helpers
def _json_default(o):
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return None if not math.isfinite(float(o)) else float(o)
    if isinstance(o, (np.bool_,)):
        return bool(o)
    if isinstance(o, (pd.Timestamp,)):
        return o.isoformat()
    return str(o)


def _dumps(obj):
    return json.dumps(obj, default=_json_default, ensure_ascii=False)


def _loads(v, fallback=None):
    if v is None:
        return fallback
    if isinstance(v, (bytes, bytearray)):
        v = v.decode("utf-8")
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return fallback
    return v


def _num_or_none(x):
    try:
        if x is None:
            return None
        f = float(x)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _int_or_none(x):
    f = _num_or_none(x)
    return None if f is None else int(f)


def _num_list(series, n):
    """Column -> list of floats with None for missing / infinite values."""
    if series is None:
        return [None] * n
    arr = pd.to_numeric(series, errors="coerce").astype("float64").to_numpy()
    ok = np.isfinite(arr)
    return [float(v) if g else None for v, g in zip(arr.tolist(), ok.tolist())]


def _str_list(series, n):
    if series is None:
        return [None] * n
    return [None if pd.isna(v) else str(v)[:NAME_MAX] for v in series.tolist()]


def _id_list(series, mapping, n):
    if series is None:
        return [None] * n
    return [None if pd.isna(v) else mapping.get(str(v)[:NAME_MAX]) for v in series.tolist()]


def _insert_dimension(cur, table, id_col, dataset_id, series):
    """Insert the distinct names of one column and return {name: id}."""
    if series is None:
        return {}
    names = sorted({str(v)[:NAME_MAX] for v in series.dropna().tolist()})
    if names:
        execute_values(cur, f"INSERT INTO {table} (dataset_id, name) VALUES %s", [(dataset_id, n) for n in names], page_size=BATCH)
    cur.execute(f"SELECT {id_col}, name FROM {table} WHERE dataset_id = %s", (dataset_id,))
    return {name: i for i, name in cur.fetchall()}


def _kpi_values(result):
    k = result.get("kpis") or {}
    health = (((result.get("deep") or {}).get("summary") or {}).get("health") or {}).get("score")
    return {
        "total_revenue": _num_or_none(k.get("total_revenue")), "total_orders": _int_or_none(k.get("total_orders")),
        "avg_order_value": _num_or_none(k.get("average_order_value")), "total_profit": _num_or_none(k.get("total_profit")),
        "profit_margin_pct": _num_or_none(k.get("profit_margin_pct")), "unique_customers": _int_or_none(k.get("unique_customers")),
        "unique_products": _int_or_none(k.get("unique_products")), "health_score": _num_or_none(health),
    }


def _insert_run(cur, dataset_id, user_id, title, notes, run_type, filters, rows_in_view, result):
    kv = _kpi_values(result)
    cur.execute(
        "INSERT INTO analysis_runs (dataset_id, user_id, title, notes, run_type, filters, rows_in_view, total_revenue, total_orders, "
        "avg_order_value, total_profit, profit_margin_pct, unique_customers, unique_products, health_score) "
        "VALUES (%s,%s,%s,%s,%s,%s::jsonb,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING run_id",
        (dataset_id, user_id, title[:150], notes[:1000], run_type, _dumps(filters or {}), int(rows_in_view), kv["total_revenue"],
         kv["total_orders"], kv["avg_order_value"], kv["total_profit"], kv["profit_margin_pct"], kv["unique_customers"],
         kv["unique_products"], kv["health_score"]))
    run_id = cur.fetchone()[0]
    rows = []
    for i, line in enumerate(((result.get("deep") or {}).get("summary") or {}).get("lines") or []):
        if isinstance(line, dict) and line.get("text"):
            rows.append((run_id, "headline", i, str(line["text"])))
    for i, text in enumerate(result.get("insights") or []):
        rows.append((run_id, "insight", i, str(text)))
    recs = [str(t) for t in (result.get("recommendations") or [])]
    for sr in result.get("smart_recommendations") or []:
        if isinstance(sr, dict) and sr.get("title"):
            recs.append(f"[{sr.get('priority', '')}] {sr['title']}: {sr.get('recommendation', '')}".replace("[] ", ""))
    for i, text in enumerate(recs[:40]):
        rows.append((run_id, "recommendation", i, text))
    if rows:
        execute_values(cur, "INSERT INTO run_insights (run_id, kind, position, body) VALUES %s", rows)
    return run_id


# ---------------------------------------------------------------- store an analysis
def persist_analysis(user_id, dataset_name, source_type, clean, result, quality, mapping, data_quality):
    """Store one analysed file. Returns {"dataset_id": ..., "run_id": ...}. Everything happens in ONE transaction."""
    conn = connect()
    try:
        cur = conn.cursor()
        n = int(len(clean))
        kp = result.get("kpis") or {}
        name = (dataset_name or "Uploaded dataset")[:150]
        cur.execute(
            "INSERT INTO datasets (user_id, name, source_type, original_filename, rows_uploaded, rows_analyzed, date_from, date_to, "
            "column_mapping, quality_report, data_quality) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s::jsonb) RETURNING dataset_id",
            (user_id, name, "sample" if source_type == "sample" else "upload", name[:255],
             int(quality.get("rows_uploaded", n)), n, kp.get("date_from"), kp.get("date_to"),
             _dumps(mapping or {}), _dumps(quality or {}), _dumps(data_quality) if data_quality is not None else None))
        dataset_id = cur.fetchone()[0]

        col = lambda f: clean[f] if f in clean else None  # noqa: E731
        products = _insert_dimension(cur, "products", "product_id", dataset_id, col("product"))
        categories = _insert_dimension(cur, "categories", "category_id", dataset_id, col("category"))
        regions = _insert_dimension(cur, "regions", "region_id", dataset_id, col("region"))
        customers = _insert_dimension(cur, "customers", "customer_id", dataset_id, col("customer"))

        dates = [None] * n
        if "date" in clean:
            dates = clean["date"].dt.strftime("%Y-%m-%d").where(clean["date"].notna(), None).tolist()
            dates = [None if (d is None or pd.isna(d)) else d for d in dates]
        rows = list(zip(
            [dataset_id] * n, _str_list(col("order_id"), n), dates,
            _id_list(col("product"), products, n), _id_list(col("category"), categories, n),
            _id_list(col("region"), regions, n), _id_list(col("customer"), customers, n),
            _num_list(col("quantity"), n), _num_list(col("unit_price"), n), _num_list(col("revenue"), n),
            _num_list(col("cost"), n), _num_list(col("profit"), n), _num_list(col("discount"), n)))
        sql = ("INSERT INTO sales (dataset_id, order_ref, order_date, product_id, category_id, region_id, customer_id, quantity, "
               "unit_price, revenue, cost, profit, discount_pct) VALUES %s")
        for i in range(0, n, BATCH):
            execute_values(cur, sql, rows[i:i + BATCH], page_size=BATCH)  # one INSERT per BATCH rows (fast)

        run_id = _insert_run(cur, dataset_id, user_id, "Full dataset (first analysis)", "", "initial", {}, n, result)
        conn.commit()
        return {"dataset_id": int(dataset_id), "run_id": int(run_id), "rows_saved": n}
    except DbError:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise DbError(f"The analysis could not be saved to the database: {e}")
    finally:
        conn.close()


# ---------------------------------------------------------------- read it back
_FIELD_ORDER = ["order_id", "date", "product", "category", "region", "customer", "quantity", "unit_price", "revenue", "cost", "profit", "discount"]


def load_dataset(user_id, dataset_id):
    """Rebuild the cleaned DataFrame of a stored dataset. Raises DbError when it does not exist or belongs to someone else."""
    conn = connect()
    try:
        cur = conn.cursor()
        cur.execute("SELECT name, column_mapping, quality_report, data_quality FROM datasets WHERE dataset_id = %s AND user_id = %s",
                    (int(dataset_id), user_id))
        meta = cur.fetchone()
        if not meta:
            raise DbError("That saved dataset was not found.")
        name, mapping, quality, dq = meta[0], _loads(meta[1], {}), _loads(meta[2], {}), _loads(meta[3])
        cur.execute(
            "SELECT s.order_ref, s.order_date, p.name, c.name, r.name, cu.name, s.quantity, s.unit_price, s.revenue, s.cost, s.profit, s.discount_pct "
            "FROM sales s "
            "LEFT JOIN products p ON p.product_id = s.product_id LEFT JOIN categories c ON c.category_id = s.category_id "
            "LEFT JOIN regions r ON r.region_id = s.region_id LEFT JOIN customers cu ON cu.customer_id = s.customer_id "
            "WHERE s.dataset_id = %s ORDER BY s.sale_id", (int(dataset_id),))
        recs = cur.fetchall()
    finally:
        conn.close()
    if not recs:
        raise DbError("That saved dataset has no rows.")
    df = pd.DataFrame.from_records(recs, columns=_FIELD_ORDER)
    for f in ("order_id", "product", "category", "region", "customer"):
        df[f] = df[f].astype("object").where(df[f].notna(), None)
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    for f in ("quantity", "unit_price", "revenue", "cost", "profit", "discount"):
        df[f] = pd.to_numeric(df[f], errors="coerce").astype("float64")
    keep = set((mapping or {}).keys()) | {"revenue"} | set((quality or {}).get("derived_fields") or [])
    if df["profit"].notna().any():
        keep.add("profit")
    clean = df[[f for f in _FIELD_ORDER if f in keep]].reset_index(drop=True)
    return {"clean": clean, "quality": quality or {}, "mapping": mapping or {}, "data_quality": dq, "dataset_name": name, "dataset_id": int(dataset_id)}


def touch_opened(dataset_id):
    conn = connect()
    try:
        conn.cursor().execute("UPDATE datasets SET last_opened_at = NOW() WHERE dataset_id = %s", (int(dataset_id),))
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------- saved views and reports
def save_view(user_id, dataset_id, title, notes, filters, result, rows_in_view):
    """Store a saved view (filters + KPI snapshot + insights). The dataset must belong to the user."""
    conn = connect()
    try:
        cur = conn.cursor()
        cur.execute("SELECT 1 FROM datasets WHERE dataset_id = %s AND user_id = %s", (int(dataset_id), user_id))
        if not cur.fetchone():
            raise DbError("That saved dataset was not found.")
        run_id = _insert_run(cur, int(dataset_id), user_id, title or "Saved view", notes or "", "saved_view", filters or {}, rows_in_view, result)
        conn.commit()
        return int(run_id)
    except DbError:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise DbError(f"The view could not be saved: {e}")
    finally:
        conn.close()


def save_report(user_id, dataset_id, file_type, file_name, content, filters_text=""):
    conn = connect()
    try:
        cur = conn.cursor()
        cur.execute("INSERT INTO reports (dataset_id, user_id, file_type, file_name, file_size, filters_text) VALUES (%s,%s,%s,%s,%s,%s) RETURNING report_id",
                    (int(dataset_id), user_id, file_type, file_name[:150], len(content), (filters_text or "")[:500]))
        rid = cur.fetchone()[0]
        cur.execute("INSERT INTO report_files (report_id, content) VALUES (%s,%s)", (rid, psycopg2.Binary(content)))
        conn.commit()
        return int(rid)
    finally:
        conn.close()


def dataset_belongs_to(user_id, dataset_id):
    conn = connect()
    try:
        cur = conn.cursor()
        cur.execute("SELECT 1 FROM datasets WHERE dataset_id = %s AND user_id = %s", (int(dataset_id), user_id))
        return cur.fetchone() is not None
    finally:
        conn.close()

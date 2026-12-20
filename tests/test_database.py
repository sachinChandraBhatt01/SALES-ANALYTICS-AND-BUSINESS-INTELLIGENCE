"""
Database tests (PostgreSQL).      python tests/test_database.py            add --large for a 100,000-row speed test

Uses a separate database (smart_sales_test) that is dropped and re-created at the start, so the real
application data is never touched. Prints PASS / FAIL lines like the other suites; exit code 1 on any FAIL.
If PostgreSQL is not reachable the suite prints SKIP and exits with code 77 (run_all.py shows it as skipped).
"""
import json
import os
import subprocess
import sys
import time
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "analytics"))
os.environ["DB_NAME"] = os.environ.get("DB_NAME") if (os.environ.get("DB_NAME") or "").endswith("_test") else "smart_sales_test"

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
import db  # noqa: E402
import analyzer as A  # noqa: E402
import filters as flt  # noqa: E402

passed = failed = 0


def check(name, ok, extra=""):
    global passed, failed
    if ok:
        passed += 1
        print("PASS ", name)
    else:
        failed += 1
        print("FAIL ", name, "->", str(extra)[:300])


def node(*args):
    return subprocess.run(["node", *args], cwd=ROOT, capture_output=True, text=True, env=os.environ.copy())


def sql(query, params=()):
    conn = db.connect()
    try:
        cur = conn.cursor()
        cur.execute(query, params)
        rows = cur.fetchall() if cur.description else []  # INSERT / DELETE return no rows
        conn.commit()
        return rows
    finally:
        conn.close()


def qsql(text, dataset_id):
    """The catalog queries use :dataset_id (a psql variable). Here the number is written into the text."""
    return text.replace(":dataset_id", str(int(dataset_id)))


def sql_fails(query, params=()):
    try:
        sql(query, params)
        return False
    except Exception:
        return True


def new_user(email=None):
    uid = str(uuid.uuid4())
    sql("INSERT INTO users (user_id, full_name, email, password_hash) VALUES (%s,%s,%s,%s)", (uid, "Test", email or f"{uid}@t.co", "x"))
    return uid


def analyse(file="sample_sales_synthetic.csv"):
    df = A.load_dataset(os.path.join(ROOT, "sample_data", file))
    res, clean = A.analyze(df, A.suggest_mapping(df))
    res.pop("_all_products", None)
    return res, clean


def store(uid, name, res, clean):
    return db.persist_analysis(uid, name, "sample", clean, res, res["quality"], res["mapping_used"], res.get("data_quality"))


def norm(r):
    r = json.loads(json.dumps(r, default=str))
    r.pop("report_file", None)
    return r


def main():
    if not db.ping() and not os.environ.get("SSA_TEST_DB_CREATED"):
        # the test database may simply not exist yet: try to create it
        pass
    p = node("server/db-cli.js", "reset", "--yes")
    if p.returncode != 0:
        print("SKIP  PostgreSQL is not reachable or not configured:", (p.stdout + p.stderr).strip()[:300])
        sys.exit(77)
    print("== Schema objects")
    rows = {r[0] for r in sql("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")}
    want = {"users", "sessions", "activity_log", "file_access", "datasets", "categories", "products", "regions", "customers", "sales",
            "analysis_runs", "run_insights", "reports", "report_files", "deleted_datasets_log"}
    check("all 15 tables exist", rows == want, rows ^ want)
    views = {r[0] for r in sql("SELECT table_name FROM information_schema.views WHERE table_schema = 'public'")}
    check("9 views exist", len(views) == 9 and "v_product_performance" in views, views)
    routines = {r[0] for r in sql("SELECT routine_name FROM information_schema.routines WHERE routine_schema = 'public'")}
    check("5 stored functions exist", {"fn_pct_change", "fn_top_products", "fn_monthly_growth", "fn_compare_periods", "fn_delete_dataset"} <= routines, routines)
    trig = {r[0] for r in sql("SELECT DISTINCT trigger_name FROM information_schema.triggers WHERE trigger_schema = 'public'")}
    check("5 triggers exist", len(trig) == 5, trig)
    check("setup is repeatable (idempotent)", node("server/db-cli.js", "setup").returncode == 0)
    fks = sql("SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema = 'public'")[0][0]
    check("foreign keys are defined (>= 19)", fks >= 19, fks)

    print("\n== Triggers, functions, constraints")
    uid = new_user("  MiXed@Case.COM ")
    check("trigger lower-cases and trims the email", sql("SELECT email FROM users WHERE user_id = %s", (uid,))[0][0] == "mixed@case.com")
    check("UNIQUE key rejects a duplicate email (any case)", sql_fails("INSERT INTO users (user_id, full_name, email, password_hash) VALUES (gen_random_uuid(),'x','MIXED@case.com','x')"))
    check("fn_pct_change(120,100) = 20", float(sql("SELECT fn_pct_change(120,100)")[0][0]) == 20.0)
    check("fn_pct_change(5,0) = NULL (no division by zero)", sql("SELECT fn_pct_change(5,0)")[0][0] is None)
    check("CHECK: rows_analyzed cannot exceed rows_uploaded", sql_fails(
        "INSERT INTO datasets (user_id,name,original_filename,rows_uploaded,rows_analyzed,column_mapping,quality_report) VALUES (%s,'x','f',1,5,'{}','{}')", (uid,)))
    sql("INSERT INTO datasets (user_id,name,original_filename,rows_uploaded,rows_analyzed,column_mapping,quality_report) VALUES (%s,'','report.csv',5,5,'{}','{}')", (uid,))
    check("trigger names an unnamed dataset after its file", sql("SELECT name FROM datasets WHERE user_id = %s", (uid,))[0][0] == "report.csv")
    check("sales needs revenue (NOT NULL)", sql_fails("INSERT INTO sales (dataset_id) SELECT dataset_id FROM datasets WHERE user_id = %s", (uid,)))
    sql("DELETE FROM users WHERE user_id = %s", (uid,))
    check("deleting a user cascades to the user's datasets", sql("SELECT COUNT(*) FROM datasets WHERE user_id = %s", (uid,))[0][0] == 0)

    print("\n== Store and re-open: identical analysis for every sample file")
    uid = new_user()
    stored = {}
    for f in ("sample_sales_synthetic.csv", "sample_sales_messy.csv", "sample_sales_alt_columns.csv"):
        res, clean = analyse(f)
        t0 = time.time()
        out = store(uid, f, res, clean)
        stored[f] = (out, res, clean)
        ds = db.load_dataset(uid, out["dataset_id"])
        r2 = A.analyze_clean(ds["clean"], ds["quality"], ds["mapping"], data_quality=ds["data_quality"])
        r2.pop("_all_products", None)
        a, b = norm(res), norm(r2)
        diff = [k for k in a if a[k] != b.get(k)]
        check(f"{f}: re-opened analysis is identical in every section ({len(a)} keys)", not diff, diff)
        check(f"{f}: row count stored = rows analysed", sql("SELECT COUNT(*) FROM sales WHERE dataset_id = %s", (out["dataset_id"],))[0][0] == len(clean) == out["rows_saved"])
        check(f"{f}: stored in {time.time() - t0:.2f}s", time.time() - t0 < 15)

    out, res, clean = stored["sample_sales_synthetic.csv"]
    did = out["dataset_id"]
    print("\n== Data fidelity")
    k = res["kpis"]
    live = sql("SELECT total_revenue, total_orders, avg_order_value, total_profit, profit_margin_pct, unique_customers, unique_products FROM v_dataset_live_kpis WHERE dataset_id = %s", (did,))[0]
    py = (k["total_revenue"], k["total_orders"], k["average_order_value"], k["total_profit"], k["profit_margin_pct"], k["unique_customers"], k["unique_products"])
    check("SQL view KPIs equal the Python KPIs (revenue, orders, AOV, profit, margin, customers, products)", all(abs(float(x) - float(y)) <= 0.011 for x, y in zip(live, py)), (live, py))
    run = sql("SELECT total_revenue, total_orders, health_score, run_type, rows_in_view FROM analysis_runs WHERE dataset_id = %s", (did,))
    check("first analysis run stored with KPIs and health score", len(run) == 1 and run[0][3] == "initial" and float(run[0][0]) == k["total_revenue"] and run[0][2] is not None, run)
    check("datasets.run_count maintained by trigger = 1", sql("SELECT run_count FROM datasets WHERE dataset_id = %s", (did,))[0][0] == 1)
    ins = dict(sql("SELECT kind, COUNT(*) FROM run_insights WHERE run_id = (SELECT run_id FROM analysis_runs WHERE dataset_id = %s) GROUP BY kind", (did,)))
    check("headlines, insights and recommendations stored", ins.get("headline", 0) > 0 and ins.get("insight", 0) > 0 and ins.get("recommendation", 0) > 0, ins)
    check("dimension tables hold each name once", sql("SELECT COUNT(*) FROM products WHERE dataset_id = %s", (did,))[0][0] == clean["product"].nunique())
    check("generated columns (year / month / is_return) are filled by PostgreSQL",
          sql("SELECT COUNT(*) FROM sales WHERE dataset_id = %s AND (order_year IS NULL OR order_month IS NULL)", (did,))[0][0] == 0)

    print("\n== Awkward data survives the round trip")
    df = pd.DataFrame({
        "Order ID": ["A1", "A2", "A3", "A4", None],
        "Order Date": ["2024-01-05", "2024-01-06", None, "2024-02-01", "2024-02-02"],
        "Product": ["Café", "Cafe", "Tea <b>x</b>", "O'Brien \"quoted\"", "日本語"],
        "Category": ["Drinks", "Drinks", None, "Drinks", "Drinks"],
        "Region": ["North", "North", "South", None, "South"],
        "Customer": ["C1", "C1", "C2", "C3", "C3"],
        "Revenue": [100.5, -20.25, 0.1 + 0.2, 1e6, 7],
    })
    r3, c3 = A.analyze(df, {"order_id": "Order ID", "date": "Order Date", "product": "Product", "category": "Category", "region": "Region", "customer": "Customer", "revenue": "Revenue"})
    r3.pop("_all_products", None)
    o3 = store(uid, "awkward.csv", r3, c3)
    d3 = db.load_dataset(uid, o3["dataset_id"])
    check("accent / quote / HTML / Japanese product names are kept exactly", set(d3["clean"]["product"].dropna()) == set(c3["product"].dropna()), set(d3["clean"]["product"].dropna()))
    check("'Café' and 'Cafe' stay two different products (text is case- and accent-sensitive)", sql("SELECT COUNT(*) FROM products WHERE dataset_id = %s AND name IN ('Café','Cafe')", (o3["dataset_id"],))[0][0] == 2)
    check("missing values are stored as NULL and come back as missing", d3["clean"]["category"].isna().sum() == c3["category"].isna().sum())
    check("negative revenue (return) is flagged by the generated column", int(sql("SELECT COUNT(*) FILTER (WHERE is_return) FROM sales WHERE dataset_id = %s", (o3["dataset_id"],))[0][0]) == int((c3["revenue"] < 0).sum()))
    r3b = A.analyze_clean(d3["clean"], d3["quality"], d3["mapping"], data_quality=d3["data_quality"])
    r3b.pop("_all_products", None)
    check("awkward data: re-opened KPIs identical", norm(r3)["kpis"] == norm(r3b)["kpis"], (norm(r3)["kpis"], norm(r3b)["kpis"]))

    print("\n== Saved views")
    res_c, clean_c = stored["sample_sales_synthetic.csv"][1], stored["sample_sales_synthetic.csv"][2]
    f = flt.parse_filters({"regions": [str(clean_c["region"].dropna().iloc[0])]})
    sub = flt.apply_filters(clean_c, f)
    sres = A.analyze_clean(sub, dict(res_c["quality"], rows_in_view=len(sub)), res_c["mapping_used"], data_quality=res_c.get("data_quality"))
    rid = db.save_view(uid, did, "One region", "notes here", f, sres, len(sub))
    row = sql("SELECT run_type, rows_in_view, filters, total_revenue FROM analysis_runs WHERE run_id = %s", (rid,))[0]
    check("saved view stores filters, row count and KPIs", row[0] == "saved_view" and row[1] == len(sub) and row[2]["regions"] == f["regions"] and abs(float(row[3]) - sres["kpis"]["total_revenue"]) < 0.01, row)
    check("trigger raised run_count to 2", sql("SELECT run_count FROM datasets WHERE dataset_id = %s", (did,))[0][0] == 2)
    other = new_user()
    try:
        db.save_view(other, did, "steal", "", {}, sres, 1)
        check("another user cannot save a view on my dataset", False)
    except db.DbError:
        check("another user cannot save a view on my dataset", True)

    print("\n== Isolation between users")
    try:
        db.load_dataset(other, did)
        check("another user cannot load my dataset", False)
    except db.DbError as e:
        check("another user cannot load my dataset ('not found', no leak)", "not found" in str(e))
    check("load_dataset with a missing id raises a clear error", _raises(lambda: db.load_dataset(uid, 999999)))

    print("\n== Reports")
    rep = db.save_report(uid, did, "pdf", "r.pdf", b"%PDF-1.4 fake" + bytes(range(256)), "North")
    got = sql("SELECT r.file_size, f.content FROM reports r JOIN report_files f USING (report_id) WHERE r.report_id = %s", (rep,))[0]
    check("binary report content survives byte-for-byte", bytes(got[1]) == b"%PDF-1.4 fake" + bytes(range(256)) and got[0] == len(got[1]))

    print("\n== Ready-made SQL queries (server/sql-catalog.js)")
    cat = json.loads(node("-e", "console.log(JSON.stringify(require('./server/sql-catalog').QUERIES))").stdout)
    check(f"catalog has {len(cat)} queries with title, explanation and SQL", len(cat) >= 25 and all(q["title"] and q["explain"] and q["sql"] and q["concepts"] for q in cat))
    check("query ids are unique", len({q["id"] for q in cat}) == len(cat))
    conn = db.connect()
    try:
        cur = conn.cursor()
        for q in cat:
            for ds_id in (did, stored["sample_sales_messy.csv"][0]["dataset_id"], stored["sample_sales_alt_columns.csv"][0]["dataset_id"], o3["dataset_id"]):
                try:
                    cur.execute(qsql(q["sql"], ds_id))
                    cur.fetchall()
                    err = None
                except Exception as e:
                    conn.rollback()
                    err = e
                if err:
                    check(f"query '{q['id']}' runs on dataset {ds_id}", False, err)
                    break
            else:
                check(f"query '{q['id']}' runs on 4 different datasets", True)
        cur.execute(qsql(next(q["sql"] for q in cat if q["id"] == "kpis"), did))
        kp = cur.fetchone()
        check("catalog query 'kpis' = Python KPIs", abs(float(kp[1]) - k["total_revenue"]) < 0.01 and kp[2] == k["total_orders"])
        cur.execute("SELECT SUM(revenue) FROM (" + qsql(next(q["sql"] for q in cat if q["id"] == "monthly"), did).rstrip(";") + ") m")
        check("monthly revenue adds up to the total", abs(float(cur.fetchone()[0]) - k["total_revenue"]) < 0.05)
        cur.execute(qsql(next(q["sql"] for q in cat if q["id"] == "top_products"), did))
        top = cur.fetchall()
        py_top = res["products"][0]
        check("SQL top product = dashboard top product", top[0][0] == py_top["name"] and abs(float(top[0][1]) - py_top["revenue"]) < 0.01, (top[0], py_top))
        cur.execute(qsql(next(q["sql"] for q in cat if q["id"] == "abc_pareto"), did))
        abc = cur.fetchall()
        sql_classes = {c: sum(1 for r in abc if r[3] == c) for c in "ABC"}
        py_classes = {c["class"]: c["products"] for c in res["deep"]["abc"]["classes"]}
        check("SQL ABC class sizes = dashboard ABC class sizes", all(sql_classes[c] == py_classes.get(c, 0) for c in "ABC"), (sql_classes, py_classes))
        cur.execute("SELECT * FROM fn_top_products(%s, 3)", (did,))
        check("stored function fn_top_products returns 3 rows", len(cur.fetchall()) == 3)
        cur.execute("SELECT * FROM fn_monthly_growth(%s)", (did,))
        g = cur.fetchall()
        check("stored function fn_monthly_growth: first month has NULL growth", g[0][3] is None and g[1][3] is not None)
        cur.execute("SELECT * FROM fn_compare_periods(%s,'2023-01-01','2023-12-31','2024-01-01','2024-12-31')", (did,))
        cmp_ = cur.fetchone()
        check("stored function fn_compare_periods compares two years", cmp_ is not None and float(cmp_[0]) > 0 and float(cmp_[1]) > 0)
    finally:
        conn.close()

    print("\n== Delete = stored function + cascade + audit trigger")
    before = {t: sql(f"SELECT COUNT(*) FROM {t} WHERE dataset_id = %s", (did,))[0][0] for t in ("sales", "products", "customers", "analysis_runs", "reports")}
    check("dataset has child rows before delete", all(v > 0 for v in before.values()), before)
    check("another user cannot delete my dataset (function refuses)", sql_fails("SELECT fn_delete_dataset(%s, %s)", (other, did)))
    sql("SELECT fn_delete_dataset(%s, %s)", (uid, did))
    after = {t: sql(f"SELECT COUNT(*) FROM {t} WHERE dataset_id = %s", (did,))[0][0] for t in before}
    check("cascade removed every child row (sales, dimensions, runs, reports)", all(v == 0 for v in after.values()), after)
    check("report_files rows cascaded too", sql("SELECT COUNT(*) FROM report_files WHERE report_id = %s", (rep,))[0][0] == 0)
    aud = sql("SELECT user_id, rows_analyzed FROM deleted_datasets_log WHERE dataset_id = %s", (did,))
    check("audit trigger recorded the deletion", len(aud) == 1 and aud[0][0] == uid and aud[0][1] == before["sales"], aud)
    check("no orphan rows remain in dimension tables", sql("SELECT COUNT(*) FROM products p LEFT JOIN datasets d ON d.dataset_id = p.dataset_id WHERE d.dataset_id IS NULL")[0][0] == 0)

    print("\n== Failure behaviour")
    bad = clean_c.copy()
    bad.loc[bad.index[0], "revenue"] = 1e30
    before_n = sql("SELECT COUNT(*) FROM datasets")[0][0]
    try:
        store(uid, "too-big", res_c, bad)
        check("an impossible value makes the whole save fail", False)
    except db.DbError:
        check("an impossible value makes the whole save fail", True)
    check("failed save is rolled back completely (no half-saved dataset)", sql("SELECT COUNT(*) FROM datasets")[0][0] == before_n)

    if "--large" in sys.argv:
        print("\n== 100,000 rows")
        rng = np.random.default_rng(1)
        n = 100_000
        big = pd.DataFrame({"id": [f"O{i}" for i in range(n)], "d": pd.to_datetime("2023-01-01") + pd.to_timedelta(rng.integers(0, 700, n), unit="D"),
                            "p": [f"P{i % 500}" for i in range(n)], "c": [f"C{i % 12}" for i in range(n)], "r": [f"R{i % 8}" for i in range(n)],
                            "u": [f"U{i % 4000}" for i in range(n)], "v": rng.uniform(5, 900, n).round(2)})
        rb, cb = A.analyze(big, {"order_id": "id", "date": "d", "product": "p", "category": "c", "region": "r", "customer": "u", "revenue": "v"})
        rb.pop("_all_products", None)
        t0 = time.time()
        ob = store(uid, "big", rb, cb)
        t_store = time.time() - t0
        t0 = time.time()
        dsb = db.load_dataset(uid, ob["dataset_id"])
        t_load = time.time() - t0
        check(f"100k rows stored in {t_store:.1f}s and re-loaded in {t_load:.1f}s", ob["rows_saved"] == n and len(dsb["clean"]) == n and t_store < 60 and t_load < 30)
        check("100k rows: total revenue identical after the round trip", abs(dsb["clean"]["revenue"].sum() - cb["revenue"].sum()) < 0.5)

    print(f"\n{passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)


def _raises(fn):
    try:
        fn()
        return False
    except db.DbError:
        return True


if __name__ == "__main__":
    main()

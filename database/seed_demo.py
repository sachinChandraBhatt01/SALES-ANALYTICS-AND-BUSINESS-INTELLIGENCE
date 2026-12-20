"""
seed_demo.py - fill the database with a ready-to-explore demo.        Run:  npm run db:seed

Creates (or refreshes) the demo account and runs the SAME pipeline the website uses:
  demo@smartsales.demo   /   password: DemoPass123
    - 3 analysed datasets (full, different column names with no profit, messy data)
    - 3 saved views of the main dataset (a year, one region, one category)
    - a PDF business report and an Excel workbook stored inside the database

Run it again at any time: the old demo datasets are replaced (the account is kept).
Needs: the database to exist (npm run db:setup) and  pip install -r requirements.txt
"""
import base64
import hashlib
import os
import sys
import tempfile
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "analytics"))

import db as ssadb  # noqa: E402
import analyzer as A  # noqa: E402
import filters as flt  # noqa: E402

DEMO_EMAIL, DEMO_PASSWORD, DEMO_NAME = "demo@smartsales.demo", "DemoPass123", "Demo User"


def scrypt_hash(password):
    """Same format as server/auth.js:  scrypt$N$r$p$salt(base64)$key(base64)"""
    n, r, p = 16384, 8, 1
    salt = os.urandom(16)
    key = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=64, maxmem=64 * 1024 * 1024)
    return "$".join(["scrypt", str(n), str(r), str(p), base64.b64encode(salt).decode(), base64.b64encode(key).decode()])


def ensure_user(conn):
    cur = conn.cursor()
    cur.execute("SELECT user_id FROM users WHERE email = %s", (DEMO_EMAIL,))
    row = cur.fetchone()
    if row:
        cur.execute("UPDATE users SET password_hash = %s, full_name = %s WHERE user_id = %s", (scrypt_hash(DEMO_PASSWORD), DEMO_NAME, row[0]))
        cur.execute("DELETE FROM datasets WHERE user_id = %s", (row[0],))  # refresh: cascades to everything below
        conn.commit()
        return row[0]
    uid = str(uuid.uuid4())
    cur.execute("INSERT INTO users (user_id, full_name, email, password_hash) VALUES (%s,%s,%s,%s)", (uid, DEMO_NAME, DEMO_EMAIL, scrypt_hash(DEMO_PASSWORD)))
    conn.commit()
    return uid


def analyse_and_store(uid, file_name, label):
    df = A.load_dataset(os.path.join(ROOT, "sample_data", file_name))
    result, clean = A.analyze(df, A.suggest_mapping(df))
    result.pop("_all_products", None)
    out = ssadb.persist_analysis(uid, label, "sample", clean, result, result["quality"], result["mapping_used"], result.get("data_quality"))
    print(f"  stored '{label}': dataset {out['dataset_id']}, {out['rows_saved']:,} rows")
    return out["dataset_id"], result, clean


def main():
    try:
        conn = ssadb.connect()
    except ssadb.DbError as e:
        print("Database error:", e)
        sys.exit(1)
    print("Creating the demo account and datasets ...")
    uid = ensure_user(conn)
    conn.close()

    main_id, res, clean = analyse_and_store(uid, "sample_sales_synthetic.csv", "Demo - Retail sales 2023-2024")
    analyse_and_store(uid, "sample_sales_alt_columns.csv", "Demo - Different column names (no profit)")
    analyse_and_store(uid, "sample_sales_messy.csv", "Demo - Messy data (quality + anomalies)")

    # saved views: same dataset, different filters
    quality, mapping, dq = res["quality"], res["mapping_used"], res.get("data_quality")
    options = flt.filter_options(clean)
    views = [("Latest year only", "Everything that happened in the most recent year.", {"date_from": f"{options['date']['max'][:4]}-01-01"})]
    if options["regions"].get("values"):
        views.append((f"{options['regions']['values'][0]} region", "Focus on one region to compare with the rest.", {"regions": [options["regions"]["values"][0]]}))
    if options["categories"].get("values"):
        views.append((f"{options['categories']['values'][0]} category", "One product category on its own.", {"categories": [options["categories"]["values"][0]]}))
    for title, notes, raw in views:
        f = flt.parse_filters(raw)
        sub = flt.apply_filters(clean, f)
        sub_res = A.analyze_clean(sub, dict(quality, rows_in_view=len(sub)), mapping, data_quality=dq)
        ssadb.save_view(uid, main_id, title, notes, f, sub_res, len(sub))
        print(f"  saved view '{title}' ({len(sub):,} rows)")

    # reports kept inside the database
    tmp = tempfile.mkdtemp(prefix="ssa_seed_")
    try:
        xlsx = os.path.join(tmp, "r.xlsx")
        A.export_excel(res, clean, xlsx)
        with open(xlsx, "rb") as fh:
            ssadb.save_report(uid, main_id, "xlsx", "sales_analysis_results.xlsx", fh.read(), "")
        try:
            import report_pdf
            pdf = os.path.join(tmp, "r.pdf")
            meta = {"dataset_name": "Demo - Retail sales 2023-2024", "filter_lines": [], "rows_total": len(clean), "rows_filtered": len(clean), "mapping": mapping, "quality_full": quality}
            report_pdf.build_pdf(res, report_pdf.decode_charts({}), meta, pdf)
            with open(pdf, "rb") as fh:
                ssadb.save_report(uid, main_id, "pdf", "sales_business_report.pdf", fh.read(), "")
            print("  stored an Excel workbook and a PDF report")
        except Exception as e:  # PDF needs reportlab; the rest of the demo still works
            print("  stored an Excel workbook (PDF skipped:", e, ")")
    finally:
        for f in os.listdir(tmp):
            os.remove(os.path.join(tmp, f))
        os.rmdir(tmp)

    print(f"\nDone. Start the app (npm start) and sign in with\n   email:    {DEMO_EMAIL}\n   password: {DEMO_PASSWORD}\nthen open  My Library  in the sidebar.")


if __name__ == "__main__":
    main()

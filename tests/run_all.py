"""
Run every automated test with one command:   python tests/run_all.py
Add --large to include the 100,000-row performance test.   Add --skip-node to run only the Python tests.
Database suites need PostgreSQL running (see README). They use their own database, smart_sales_test, which is dropped and
re-created each run - your real data in smart_sales_db is never touched. Without PostgreSQL they are reported as SKIPPED.
Prints a summary table. Exit code 0 only if everything that was run passed.
"""
import os, re, subprocess, sys, shutil, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
args = sys.argv[1:]
os.environ["DB_NAME"] = os.environ["DB_NAME"] if os.environ.get("DB_NAME", "").endswith("_test") else "smart_sales_test"  # never the real database
suites = [
    ("Analysis engine",            [sys.executable, "tests/test_analyzer.py"]),
    ("Calculated fields",          [sys.executable, "tests/test_derive.py"]),
    ("Advanced analytics",         [sys.executable, "tests/test_advanced.py"]),
    ("Deep dive (RFM, forecast, ABC ...)", [sys.executable, "tests/test_deep.py"]),
    ("Integration (Flask service)", [sys.executable, "tests/test_integration.py"] + (["--large"] if "--large" in args else [])),
    ("PostgreSQL database (schema, SQL, triggers)", [sys.executable, "tests/test_database.py"] + (["--large"] if "--large" in args else [])),
]
# PostgreSQL available? (the Node suites create / reset the test database themselves)
_probe = subprocess.run(["node", "server/db-cli.js", "reset", "--yes"], cwd=ROOT, capture_output=True, text=True) if shutil.which("node") and os.path.isdir(os.path.join(ROOT, "node_modules")) else None
DB_OK = bool(_probe and _probe.returncode == 0)
if not DB_OK:
    # _probe is None when node or node_modules is missing, so don't read its output in that case
    _why = ((_probe.stdout + _probe.stderr).strip().splitlines() or ["no output"])[-1][:160] if _probe else "node or node_modules missing, run `npm install`"
    print("NOTE: PostgreSQL is not reachable (" + _why + "). Database suites will be skipped.")
if "--skip-node" not in args:
    if shutil.which("node") and os.path.isdir(os.path.join(ROOT, "node_modules")) and DB_OK:
        suites += [("Accounts, login, sessions (PostgreSQL)", ["node", "tests/test_auth.js"])]
        suites += [("My Library + SQL Explorer API (PostgreSQL)", ["node", "tests/test_library_api.js"])]
        suites += [("Node API (full stack)", ["node", "tests/test_node_api.js"])]
        if os.path.isdir(os.path.join(ROOT, "node_modules", "jsdom")):
            suites += [("UI logic (jsdom)", ["node", "tests/ui_jsdom_test.js"])]
            suites += [("UI: My Library + SQL Explorer (jsdom)", ["node", "tests/ui_library_test.js"])]
        else:
            print("NOTE: jsdom not installed (run `npm install`), UI logic test skipped.")
    elif not DB_OK:
        print("NOTE: Node/UI suites need PostgreSQL (they sign in through the database) - skipped.")
    else:
        print("NOTE: Node.js or node_modules missing (run `npm install`), Node/UI tests skipped.")

rows, ok_all = [], True
for name, cmd in suites:
    t0 = time.time()
    p = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
    out = p.stdout + p.stderr
    n_pass = len(re.findall(r"^PASS", out, re.M))
    n_fail = len(re.findall(r"^FAIL", out, re.M))
    skipped = p.returncode == 77 or "SKIP  PostgreSQL" in out
    status = "SKIPPED" if skipped else ("OK" if p.returncode == 0 else "FAILED")
    if skipped:
        print(f"\n--- {name}: SKIPPED (PostgreSQL not reachable) ---\n" + "\n".join(l for l in out.splitlines() if l.startswith("SKIP")))
    ok_all &= p.returncode == 0 or skipped
    rows.append((name, n_pass, n_fail, status, time.time() - t0))
    if p.returncode != 0 and not skipped:
        print(f"\n--- {name}: output of failing checks ---")
        print("\n".join(l for l in out.splitlines() if l.startswith("FAIL") or "Traceback" in l or "Error" in l)[:3000])
print("\n{:<38} {:>6} {:>6} {:>8} {:>7}".format("Suite", "passed", "failed", "status", "secs"))
for r in rows:
    print("{:<38} {:>6} {:>6} {:>8} {:>7.1f}".format(*r))
print("\nTOTAL passed checks:", sum(r[1] for r in rows), "| failed:", sum(r[2] for r in rows))
sys.exit(0 if ok_all else 1)

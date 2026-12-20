/**
 * My Library + SQL Explorer API tests (full stack: Node + Python + PostgreSQL).     node tests/test_library_api.js
 * Uses the separate database smart_sales_test (see tests/dbhelper.js) - never the real data.
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const H = require("./dbhelper");

const ROOT = path.join(__dirname, "..");
const PY = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const NODE_PORT = 3481, PY_PORT = 5481, B = "http://127.0.0.1:" + NODE_PORT;
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "ssa_lib_test_"));
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => { if (ok) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (extra ? "  -> " + String(extra).slice(0, 300) : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
const start = (cmd, args, env) => children.push(spawn(cmd, args, { cwd: ROOT, env: { ...process.env, SSA_WORK_DIR: WORK, ...env }, stdio: "ignore" }));
async function waitFor(url) { for (let i = 0; i < 80; i++) { try { if ((await fetch(url)).ok) return true; } catch (e) { /* not up */ } await sleep(250); } return false; }

class Client {
  constructor(name) { this.name = name; this.cookie = ""; }
  async req(method, url, body, raw) {
    const o = { method, headers: { Cookie: this.cookie, ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) } };
    if (body) o.body = body instanceof FormData ? body : JSON.stringify(body);
    const r = await fetch(B + url, o);
    const sc = r.headers.get("set-cookie"); if (sc) this.cookie = sc.split(";")[0];
    if (raw) return r;
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, json: ct.includes("json") ? await r.json() : null, res: r };
  }
  get(u) { return this.req("GET", u); } post(u, b) { return this.req("POST", u, b || {}); } del(u) { return this.req("DELETE", u); }
  async signup() { const r = await this.post("/api/auth/signup", { name: this.name, email: this.name.toLowerCase() + "@example.com", password: "TestPass123" }); if (r.status !== 201) throw new Error("signup " + r.status); this.id = r.json.user.id; }
  async analyzeSample(which = "synthetic") {
    const s = await this.post("/api/sample", { which });
    const m = {}; for (const [k, v] of Object.entries(s.json.suggested_mapping || {})) if (v) m[k] = v;
    return (await this.post("/api/analyze", { fileId: s.json.fileId, mapping: m, removeDuplicates: true, datasetName: s.json.originalName })).json;
  }
}

(async () => {
  await H.resetTestDb();
  start(PY, ["analytics/service.py"], { PY_PORT: String(PY_PORT) });
  start("node", ["server/server.js"], { PORT: String(NODE_PORT), PY_URL: "http://127.0.0.1:" + PY_PORT });
  try {
    check("test stack started", (await waitFor(B + "/api/health")) && (await waitFor("http://127.0.0.1:" + PY_PORT + "/health")));
    const health = await (await fetch(B + "/api/health")).json();
    check("health reports database up (Node and Python)", health.database === "up" && health.pythonDatabase === "up", JSON.stringify(health));

    const ann = new Client("Ann"), bob = new Client("Bob");
    await ann.signup(); await bob.signup();

    console.log("\n== Library is empty, then an analysis is saved automatically");
    let r = await ann.get("/api/library");
    check("new user: empty library with zero stats", r.status === 200 && r.json.datasets.length === 0 && r.json.stats.datasets === 0);
    r = await ann.get("/api/library"); const unauth = await fetch(B + "/api/library");
    check("library requires sign-in", unauth.status === 401);
    const a1 = await ann.analyzeSample("synthetic");
    check("analysis is stored in PostgreSQL (saved, dataset_id, run_id)", a1.saved === true && a1.dataset_id > 0 && a1.run_id > 0, JSON.stringify({ s: a1.saved, e: a1.save_error }));
    r = await ann.get("/api/library");
    const d1 = r.json.datasets[0];
    check("library lists it with KPIs and health score", r.json.datasets.length === 1 && d1.revenue === a1.kpis.total_revenue && d1.orders === a1.kpis.total_orders && d1.health != null && d1.runCount === 1, JSON.stringify(d1).slice(0, 200));
    check("library stats count rows stored", r.json.stats.rowsStored === d1.rowsAnalyzed && r.json.stats.analyses === 1);

    console.log("\n== Re-open from the database");
    r = await ann.post(`/api/library/${d1.id}/open`);
    check("re-open returns the identical KPIs", r.status === 200 && r.json.kpis.total_revenue === a1.kpis.total_revenue && r.json.kpis.total_orders === a1.kpis.total_orders && r.json.kpis.profit_margin_pct === a1.kpis.profit_margin_pct);
    check("re-open returns identical products, monthly series and insights", JSON.stringify(r.json.products) === JSON.stringify(a1.products) && JSON.stringify(r.json.monthly) === JSON.stringify(a1.monthly) && JSON.stringify(r.json.insights) === JSON.stringify(a1.insights));
    const reopened = r.json;
    check("re-opened analysis has filter options and a report file", reopened.filter_options && /^report_[0-9a-f]{32}\.xlsx$/.test(reopened.report_file) && reopened.dataset_id === d1.id);
    r = await ann.post("/api/filter", { reportFile: reopened.report_file, filters: { regions: [reopened.filter_options.regions.values[0]] } });
    check("dashboard filters work on a re-opened analysis", r.status === 200 && r.json.kpis.total_revenue < a1.kpis.total_revenue && r.json.dataset_id === d1.id);
    r = await ann.get("/api/library");
    check("opening updates last_opened_at", r.json.datasets[0].lastOpenedAt != null);

    console.log("\n== Save a view");
    const region = reopened.filter_options.regions.values[1];
    r = await ann.post("/api/library/save-view", { reportFile: reopened.report_file, filters: { regions: [region], date_from: "2024-01-01" }, title: "  Region view\u0007  ", notes: "my note" });
    check("save view returns run id and row count", r.status === 200 && r.json.run_id > 0 && r.json.rows_in_view > 0, JSON.stringify(r.json));
    const viewId = r.json.run_id;
    r = await ann.post("/api/library/save-view", { reportFile: reopened.report_file, filters: { regions: ["Nowhere"] }, title: "empty" });
    check("a view with no matching rows is refused with a clear message", r.status === 400 && /No rows|nothing/i.test(r.json.error), JSON.stringify(r.json));
    r = await ann.get(`/api/library/${d1.id}`);
    const view = r.json.runs.find((x) => x.id === viewId);
    check("details list both analyses; saved view has filters, notes, KPIs", r.json.runs.length === 2 && view.type === "saved_view" && view.notes === "my note" && view.filters.regions[0] === region && view.revenue > 0 && view.title === "Region view", JSON.stringify(view));
    check("details include insights, mapping, data quality", r.json.insights.headlines.length > 0 && r.json.insights.recommendations.length > 0 && Object.keys(r.json.mapping).length >= 5 && r.json.dataQuality && r.json.dataQuality.after > 0);
    r = await ann.post(`/api/library/${d1.id}/open`, { runId: viewId });
    check("opening a saved view returns its filters to restore", r.status === 200 && r.json.restore_filters && r.json.restore_filters.regions[0] === region && r.json.restore_filters.date_from === "2024-01-01", JSON.stringify(r.json.restore_filters));
    r = await ann.get(`/api/library/runs/${viewId}`);
    check("single run endpoint returns its stored insights", r.status === 200 && r.json.insights.findings.length > 0);

    console.log("\n== Reports are kept in the database");
    r = await ann.post("/api/pdf", { reportFile: reopened.report_file, filters: {}, charts: {} });
    check("PDF report is created", r.status === 200 && r.json.file, JSON.stringify(r.json));
    r = await ann.post("/api/export", { reportFile: reopened.report_file, filters: { regions: [region] } });
    check("Excel export is created", r.status === 200 && r.json.file);
    await sleep(400);
    r = await ann.get(`/api/library/${d1.id}`);
    const pdf = r.json.reports.find((x) => x.type === "pdf"), xl = r.json.reports.find((x) => x.type === "xlsx");
    check("both reports are listed (with the filter text)", pdf && xl && xl.filters.length > 0, JSON.stringify(r.json.reports));
    let dl = await ann.req("GET", `/api/library/reports/${pdf.id}/download`, null, true);
    let buf = Buffer.from(await dl.arrayBuffer());
    check("PDF downloads from the database as a real PDF", dl.status === 200 && /pdf/.test(dl.headers.get("content-type")) && buf.slice(0, 5).toString() === "%PDF-" && buf.length === pdf.size, buf.length + " vs " + pdf.size);
    dl = await ann.req("GET", `/api/library/reports/${xl.id}/download`, null, true); buf = Buffer.from(await dl.arrayBuffer());
    check("Excel downloads from the database (zip signature)", dl.status === 200 && buf.slice(0, 2).toString() === "PK");

    console.log("\n== Verify with SQL and CSV export");
    r = await ann.get(`/api/library/${d1.id}/verify`);
    check("SQL recalculation matches Python on all 7 headline numbers", r.status === 200 && r.json.allMatch && r.json.checks.length === 7, JSON.stringify(r.json.checks.filter((c) => !c.match)));
    const csv = await ann.req("GET", `/api/library/${d1.id}/csv`, null, true); const text = await csv.text(); const lines = text.trim().split("\n");
    check("CSV export streams every cleaned row from PostgreSQL", csv.status === 200 && lines.length === d1.rowsAnalyzed + 1 && /attachment/.test(csv.headers.get("content-disposition")) && lines[0].includes("order_ref,order_date,product"), lines.length);

    console.log("\n== SQL Explorer");
    r = await ann.get("/api/sql/queries");
    const queries = r.json.queries;
    check("catalog served with groups and explanations", r.status === 200 && queries.length >= 25 && Object.keys(r.json.groups).length >= 5 && queries.every((q) => q.explain && q.sql));
    let allOk = true, bad = "";
    for (const q of queries) { const rr = await ann.post("/api/sql/run", { datasetId: d1.id, queryId: q.id }); if (rr.status !== 200 || !Array.isArray(rr.json.columns) || rr.json.columns.length === 0) { allOk = false; bad += q.id + ":" + rr.status + " "; } }
    check(`all ${queries.length} queries run through the API on the user's dataset`, allOk, bad);
    r = await ann.post("/api/sql/run", { datasetId: d1.id, queryId: "kpis" });
    check("'kpis' query result equals the dashboard", Math.abs(r.json.rows[0][r.json.columns.indexOf("total_revenue")] - a1.kpis.total_revenue) < 0.01 && r.json.ms >= 0);
    r = await ann.post("/api/sql/run", { datasetId: d1.id, queryId: "call_procedure" });
    check("stored function result works through the API", r.status === 200 && r.json.rowCount === 5 && r.json.columns.includes("product"));
    r = await ann.post("/api/sql/run", { datasetId: d1.id, queryId: "DROP TABLE users" });
    check("arbitrary SQL is refused (only catalog ids are accepted)", r.status === 400);
    r = await ann.post("/api/sql/run", { datasetId: "1 OR 1=1", queryId: "kpis" });
    check("injection attempt in dataset id is rejected", r.status === 400);
    check("users table survives", (await H.db.one("SELECT COUNT(*) AS n FROM users")).n === 2);
    r = await ann.get("/api/sql/schema");
    check("schema browser lists 16 tables, views, routines, triggers + your row counts", r.status === 200 && r.json.tables.length === 16 && r.json.views.length === 9 && r.json.routines.length === 5 && r.json.triggers.length === 5 &&
      r.json.tables.find((t) => t.name === "sales").yourRows === d1.rowsAnalyzed && r.json.tables.find((t) => t.name === "sales").columns.some((c) => c.references === "datasets.dataset_id"));

    console.log("\n== Another user cannot see or touch Ann's data");
    await bob.analyzeSample("alt");
    r = await bob.get("/api/library");
    check("Bob's library contains only Bob's dataset", r.json.datasets.length === 1 && r.json.datasets[0].id !== d1.id);
    const secret = [["GET", `/api/library/${d1.id}`], ["POST", `/api/library/${d1.id}/open`], ["POST", `/api/library/${d1.id}/rename`], ["DELETE", `/api/library/${d1.id}`], ["GET", `/api/library/${d1.id}/verify`], ["GET", `/api/library/${d1.id}/csv`],
      ["GET", `/api/library/runs/${viewId}`], ["DELETE", `/api/library/runs/${viewId}`], ["GET", `/api/library/reports/${pdf.id}/download`], ["DELETE", `/api/library/reports/${pdf.id}`]];
    for (const [m, u] of secret) { const rr = await bob.req(m, u, m === "POST" ? { name: "hacked" } : null); check(`Bob: ${m} ${u.replace(/\d+/g, "#")} -> 404`, rr.status === 404, rr.status); }
    r = await bob.post("/api/sql/run", { datasetId: d1.id, queryId: "kpis" });
    check("Bob cannot run SQL on Ann's dataset", r.status === 404);
    r = await bob.post("/api/library/save-view", { reportFile: reopened.report_file, filters: {}, title: "x" });
    check("Bob cannot save a view on Ann's analysis", r.status === 404);
    r = await bob.get("/api/sql/schema");
    check("Bob's row counts do not include Ann's rows", r.json.tables.find((t) => t.name === "sales").yourRows < d1.rowsAnalyzed + 5000 && r.json.tables.find((t) => t.name === "datasets").yourRows === 1);

    console.log("\n== Rename, delete");
    r = await ann.post(`/api/library/${d1.id}/rename`, { name: "  Renamed <b>set</b>  " });
    check("rename works", r.status === 200 && r.json.name === "Renamed <b>set</b>");
    r = await ann.post(`/api/library/${d1.id}/rename`, { name: "   " });
    check("empty name is refused", r.status === 400);
    r = await ann.get("/api/library/abc"); check("non-numeric id is a clean 400", r.status === 400);
    r = await ann.del(`/api/library/runs/${a1.run_id}`);
    check("the first analysis cannot be deleted on its own", r.status === 404);
    r = await ann.del(`/api/library/runs/${viewId}`); check("a saved view can be deleted", r.status === 200);
    r = await ann.get(`/api/library/${d1.id}`); check("run_count updated by trigger after deleting a view", r.json.dataset.runCount === 1 && r.json.runs.length === 1);
    r = await ann.del(`/api/library/reports/${xl.id}`); check("a report can be deleted", r.status === 200);
    const counts = async () => (await H.db.one("SELECT (SELECT COUNT(*) FROM sales WHERE dataset_id = ?) s, (SELECT COUNT(*) FROM products WHERE dataset_id = ?) p, (SELECT COUNT(*) FROM reports WHERE dataset_id = ?) r", [d1.id, d1.id, d1.id]));
    const before = await counts();
    r = await ann.del(`/api/library/${d1.id}`);
    const after = await counts();
    check("delete removes the dataset and cascades", r.status === 200 && before.s > 0 && after.s === 0 && after.p === 0 && after.r === 0, JSON.stringify({ before, after }));
    check("audit trigger wrote a row", (await H.db.one("SELECT COUNT(*) AS n FROM deleted_datasets_log WHERE dataset_id = ? AND user_id = ?", [d1.id, ann.id])).n === 1);
    r = await ann.get("/api/library"); check("library is empty again", r.json.datasets.length === 0);
    r = await ann.post(`/api/library/${d1.id}/open`); check("a deleted dataset cannot be opened", r.status === 404);

    console.log("\n== Activity log is stored in PostgreSQL");
    r = await ann.get("/api/auth/activity");
    const types = new Set(r.json.items.map((i) => i.type));
    check("library actions appear in the activity log", ["save_view", "open_saved", "run_sql", "delete_dataset", "export_csv", "rename"].every((t) => types.has(t)), [...types].join());

    console.log("\n== CSV is safe against spreadsheet formula injection");
    const csvIn = "Order ID,Order Date,Product,Region,Revenue\n" + Array.from({ length: 12 }, (_, i) => `O${i},2024-01-${String(i + 1).padStart(2, "0")},"=HYPERLINK(""http://evil"")${i}",North,${100 + i}`).join("\n");
    const fd = new FormData(); fd.append("file", new Blob([csvIn], { type: "text/csv" }), "evil.csv");
    const up = await ann.req("POST", "/api/upload", fd);
    const mp = {}; for (const [k, v] of Object.entries(up.json.suggested_mapping || {})) if (v) mp[k] = v;
    const ev = (await ann.post("/api/analyze", { fileId: up.json.fileId, mapping: mp, datasetName: "evil.csv" })).json;
    const c2 = await (await ann.req("GET", `/api/library/${ev.dataset_id}/csv`, null, true)).text();
    check("formula-like product names are neutralised in the CSV", ev.saved && !/(^|,)=HYPERLINK/m.test(c2) && c2.includes("'=HYPERLINK"), c2.split("\n")[1]);
  } catch (e) {
    check("test run completed without crashing", false, e.stack || e);
  } finally {
    children.forEach((c) => { try { c.kill(); } catch (e) { /* gone */ } });
    await H.db.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();

/*
 Routes for My Library (saved datasets, views, reports) and the SQL Explorer.
 Every route checks the logged in user. Someone else's data just shows "not found".
 URLs start with /api/library and /api/sql
*/
const express = require("express");
const db = require("./db");
const catalog = require("./sql-catalog");

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const MAX_RESULT_ROWS = 500;

function idParam(v, what = "item") {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw httpErr(400, `Invalid ${what}.`);
  return n;
}
const cleanText = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// One dataset row as the browser needs it (dates as ISO text, JSON columns parsed).
const shapeDataset = (d) => ({
  id: d.dataset_id, name: d.name, source: d.source_type, filename: d.original_filename,
  rowsUploaded: d.rows_uploaded, rowsAnalyzed: d.rows_analyzed, dateFrom: d.date_from, dateTo: d.date_to,
  createdAt: db.toIso(d.created_at), lastOpenedAt: db.toIso(d.last_opened_at), runCount: d.run_count,
  revenue: d.total_revenue, orders: d.total_orders, avgOrder: d.avg_order_value, profit: d.total_profit, margin: d.profit_margin_pct,
  customers: d.unique_customers, products: d.unique_products, health: d.health_score,
  reportCount: d.report_count,
});

module.exports = function createLibrary({ callPython, auth, readFilterRequest }) {
  const lib = express.Router();
  const sql = express.Router();

  async function ownDataset(uid, id) {
    const d = await db.one("SELECT * FROM datasets WHERE dataset_id = ? AND user_id = ?", [id, uid]);
    if (!d) throw httpErr(404, "That saved dataset was not found.");
    return d;
  }

  // list
  lib.get("/", wrap(async (req, res) => {
    const stats = await db.one("SELECT datasets, rows_stored AS \"rowsStored\", analyses, reports FROM v_user_library WHERE user_id = ?", [req.user.id]);
    const rows = await db.query("SELECT * FROM v_dataset_library WHERE user_id = ? ORDER BY created_at DESC, dataset_id DESC", [req.user.id]);
    res.json({ stats: stats || { datasets: 0, rowsStored: 0, analyses: 0, reports: 0 }, datasets: rows.map(shapeDataset) });
  }));

  // save the current dashboard view as an analysis
  lib.post("/save-view", wrap(async (req, res) => {
    const { report, filters } = await readFilterRequest(req);  // also checks that this analysis belongs to the user
    const title = cleanText(req.body.title, 150) || "Saved view";
    const out = await callPython("/runs/save", { report, filters, user_id: req.user.id, title, notes: cleanText(req.body.notes, 1000) });
    auth.log(req.user.id, "save_view", title, req);
    res.json(out);
  }));

  lib.get("/runs/:runId", wrap(async (req, res) => {
    const runId = idParam(req.params.runId, "analysis");
    const run = await db.one("SELECT * FROM analysis_runs WHERE run_id = ? AND user_id = ?", [runId, req.user.id]);
    if (!run) throw httpErr(404, "That saved analysis was not found.");
    const ins = await db.query("SELECT kind, body FROM run_insights WHERE run_id = ? ORDER BY CASE kind WHEN 'headline' THEN 1 WHEN 'insight' THEN 2 ELSE 3 END, position", [runId]);
    res.json({ run: shapeRun(run), insights: { headlines: ins.filter((i) => i.kind === "headline").map((i) => i.body), findings: ins.filter((i) => i.kind === "insight").map((i) => i.body), recommendations: ins.filter((i) => i.kind === "recommendation").map((i) => i.body) } });
  }));

  lib.delete("/runs/:runId", wrap(async (req, res) => {
    const runId = idParam(req.params.runId, "analysis");
    const r = await db.run("DELETE FROM analysis_runs WHERE run_id = ? AND user_id = ? AND run_type = 'saved_view'", [runId, req.user.id]);
    if (!r.rowCount) throw httpErr(404, "That saved view was not found (the first analysis of a dataset cannot be deleted on its own).");
    auth.log(req.user.id, "delete_view", "Saved view deleted", req);
    res.json({ ok: true });
  }));

  // reports
  lib.get("/reports/:reportId/download", wrap(async (req, res) => {
    const rid = idParam(req.params.reportId, "report");
    const r = await db.one("SELECT r.file_type, r.file_name, f.content FROM reports r JOIN report_files f ON f.report_id = r.report_id WHERE r.report_id = ? AND r.user_id = ?", [rid, req.user.id]);
    if (!r) throw httpErr(404, "That report was not found.");
    res.setHeader("Content-Type", r.file_type === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${r.file_name.replace(/[^\w.\- ]/g, "_")}"`);
    res.send(r.content);
  }));

  lib.delete("/reports/:reportId", wrap(async (req, res) => {
    const r = await db.run("DELETE FROM reports WHERE report_id = ? AND user_id = ?", [idParam(req.params.reportId, "report"), req.user.id]);
    if (!r.rowCount) throw httpErr(404, "That report was not found.");
    res.json({ ok: true });
  }));

  // one dataset
  lib.get("/:id", wrap(async (req, res) => {
    const id = idParam(req.params.id, "dataset");
    await ownDataset(req.user.id, id);
    const base = await db.one("SELECT * FROM v_dataset_library WHERE dataset_id = ?", [id]);
    const d = await db.one("SELECT column_mapping, quality_report, data_quality FROM datasets WHERE dataset_id = ?", [id]);
    const runs = await db.query("SELECT * FROM analysis_runs WHERE dataset_id = ? ORDER BY run_id DESC", [id]);
    const reports = await db.query("SELECT report_id, file_type, file_name, file_size, filters_text, created_at FROM reports WHERE dataset_id = ? ORDER BY report_id DESC", [id]);
    const first = runs.filter((r) => r.run_type === "initial").pop();
    const ins = first ? await db.query("SELECT kind, body FROM run_insights WHERE run_id = ? ORDER BY CASE kind WHEN 'headline' THEN 1 WHEN 'insight' THEN 2 ELSE 3 END, position", [first.run_id]) : [];
    const dq = db.asJson(d.data_quality);
    res.json({
      dataset: shapeDataset(base),
      mapping: db.asJson(d.column_mapping, {}),
      cleaning: (db.asJson(d.quality_report, {}).steps) || [],
      dataQuality: dq && dq.after ? { before: dq.before && dq.before.score, after: dq.after.score, band: dq.after.band } : null,
      runs: runs.map(shapeRun),
      reports: reports.map((r) => ({ id: r.report_id, type: r.file_type, name: r.file_name, size: r.file_size, filters: r.filters_text, createdAt: db.toIso(r.created_at) })),
      insights: { headlines: ins.filter((i) => i.kind === "headline").map((i) => i.body), findings: ins.filter((i) => i.kind === "insight").map((i) => i.body), recommendations: ins.filter((i) => i.kind === "recommendation").map((i) => i.body) },
    });
  }));

  // Re-open: Python rebuilds the cleaned data from the sales table and analyses it again.
  lib.post("/:id/open", wrap(async (req, res) => {
    const id = idParam(req.params.id, "dataset");
    const ds = await ownDataset(req.user.id, id);
    let restore = null;
    if (req.body && req.body.runId != null) {
      const run = await db.one("SELECT filters FROM analysis_runs WHERE run_id = ? AND dataset_id = ? AND user_id = ?", [idParam(req.body.runId, "analysis"), id, req.user.id]);
      if (!run) throw httpErr(404, "That saved analysis was not found.");
      restore = db.asJson(run.filters, {});
    }
    const result = await callPython("/library/open", { user_id: req.user.id, dataset_id: id });
    await auth.own(req.user.id, result.report_file);
    auth.log(req.user.id, "open_saved", ds.name, req);
    res.json({ ...result, restore_filters: restore && Object.keys(restore).length ? restore : null });
  }));

  lib.post("/:id/rename", wrap(async (req, res) => {
    const id = idParam(req.params.id, "dataset");
    const name = cleanText(req.body && req.body.name, 150);
    if (name.length < 1) throw httpErr(400, "Please enter a name.");
    const r = await db.run("UPDATE datasets SET name = ? WHERE dataset_id = ? AND user_id = ?", [name, id, req.user.id]);
    if (!r.rowCount) throw httpErr(404, "That saved dataset was not found.");
    auth.log(req.user.id, "rename", name, req);
    res.json({ ok: true, name });
  }));

  // Delete = the stored function fn_delete_dataset (checks the owner, cascades to every child table, trigger writes the audit row).
  lib.delete("/:id", wrap(async (req, res) => {
    const id = idParam(req.params.id, "dataset");
    const ds = await ownDataset(req.user.id, id);
    try { await db.query("SELECT fn_delete_dataset(?, ?)", [req.user.id, id]); }
    catch (e) { if (e.code === "P0002") throw httpErr(404, "That saved dataset was not found."); throw e; }
    auth.log(req.user.id, "delete_dataset", ds.name, req);
    res.json({ ok: true });
  }));

  // "Verify with SQL": recalculate the headline numbers inside PostgreSQL and compare them with what Python stored.
  lib.get("/:id/verify", wrap(async (req, res) => {
    const id = idParam(req.params.id, "dataset");
    await ownDataset(req.user.id, id);
    const live = await db.one("SELECT * FROM v_dataset_live_kpis WHERE dataset_id = ?", [id]);
    const run = await db.one("SELECT * FROM analysis_runs WHERE dataset_id = ? AND run_type = 'initial' ORDER BY run_id LIMIT 1", [id]);
    if (!live || !run) throw httpErr(404, "Nothing to verify yet.");
    const pairs = [["Total revenue", run.total_revenue, live.total_revenue], ["Orders", run.total_orders, live.total_orders], ["Average order value", run.avg_order_value, live.avg_order_value],
      ["Total profit", run.total_profit, live.total_profit], ["Profit margin %", run.profit_margin_pct, live.profit_margin_pct], ["Customers", run.unique_customers, live.unique_customers], ["Products", run.unique_products, live.unique_products]];
    const same = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(Number(a) - Number(b)) <= 0.011);
    const checks = pairs.map(([label, python, sqlValue]) => ({ label, python, sql: sqlValue, match: same(python, sqlValue) }));
    res.json({ allMatch: checks.every((c) => c.match), rows: live.row_count, checks });
  }));

  // Export the cleaned data as CSV straight from the database (read in pages so a big dataset never fills the memory).
  lib.get("/:id/csv", wrap(async (req, res) => {
    const id = idParam(req.params.id, "dataset");
    const ds = await ownDataset(req.user.id, id);
    const safe = (v) => {
      if (v == null) return "";
      let t = String(v);
      if (typeof v === "string" && /^[=+\-@\t\r]/.test(t)) t = "'" + t;  // stops spreadsheet formulas from uploaded text
      return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
    };
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${ds.name.replace(/[^\w.\- ]/g, "_").slice(0, 80) || "dataset"}_cleaned.csv"`);
    res.write("\ufefforder_ref,order_date,product,category,region,customer,quantity,unit_price,revenue,cost,profit,discount_pct\n");
    let last = 0;
    for (;;) {
      const rows = await db.query("SELECT sale_id, order_ref, order_date, product, category, region, customer, quantity, unit_price, revenue, cost, profit, discount_pct FROM v_sales_detail WHERE dataset_id = ? AND sale_id > ? ORDER BY sale_id LIMIT 20000", [id, last]);
      if (!rows.length) break;
      res.write(rows.map((r) => [r.order_ref, r.order_date, r.product, r.category, r.region, r.customer, r.quantity, r.unit_price, r.revenue, r.cost, r.profit, r.discount_pct].map(safe).join(",")).join("\n") + "\n");
      last = rows[rows.length - 1].sale_id;
    }
    auth.log(req.user.id, "export_csv", ds.name, req);
    res.end();
  }));

  // Sql explorer
  sql.get("/queries", (req, res) => res.json({ groups: catalog.GROUPS, queries: catalog.publicList() }));

  sql.post("/run", wrap(async (req, res) => {
    const id = idParam(req.body && req.body.datasetId, "dataset");
    const q = catalog.byId.get(String((req.body && req.body.queryId) || ""));
    if (!q) throw httpErr(400, "Unknown query.");
    await ownDataset(req.user.id, id);
    const client = await db.getPool().connect();
    const started = Date.now();
    try {
      await client.query("BEGIN READ ONLY");  // nothing a query does can change data
      await client.query("SET LOCAL statement_timeout = '15s'");  // and a slow query is stopped after 15 seconds
      const r = await client.query(q.sql.replace(/:dataset_id\b/g, "$1"), [id]);  // :dataset_id in the catalog becomes the parameter $1
      const cols = r.fields.map((f) => f.name);
      res.json({ queryId: q.id, columns: cols, rows: r.rows.slice(0, MAX_RESULT_ROWS).map((row) => cols.map((c) => row[c])), rowCount: r.rows.length, truncated: r.rows.length > MAX_RESULT_ROWS, ms: Date.now() - started });
    } finally {
      try { await client.query("ROLLBACK"); } catch (e) { /* connection already gone */ }
      client.release();
    }
    auth.log(req.user.id, "run_sql", q.title, req);
  }));

  // The database design, read live from information_schema, plus how many rows this user has in each table.
  sql.get("/schema", wrap(async (req, res) => {
    const uid = req.user.id;
    const own = "(SELECT dataset_id FROM datasets WHERE user_id = ?)";
    const counts = await db.one(`SELECT
      (SELECT COUNT(*) FROM users WHERE user_id = ?) AS users, (SELECT COUNT(*) FROM sessions WHERE user_id = ?) AS sessions,
      (SELECT COUNT(*) FROM activity_log WHERE user_id = ?) AS activity_log, (SELECT COUNT(*) FROM file_access WHERE user_id = ?) AS file_access,
      (SELECT COUNT(*) FROM datasets WHERE user_id = ?) AS datasets,
      (SELECT COUNT(*) FROM categories WHERE dataset_id IN ${own}) AS categories, (SELECT COUNT(*) FROM products WHERE dataset_id IN ${own}) AS products,
      (SELECT COUNT(*) FROM regions WHERE dataset_id IN ${own}) AS regions, (SELECT COUNT(*) FROM customers WHERE dataset_id IN ${own}) AS customers,
      (SELECT COUNT(*) FROM sales WHERE dataset_id IN ${own}) AS sales, (SELECT COUNT(*) FROM analysis_runs WHERE user_id = ?) AS analysis_runs,
      (SELECT COUNT(*) FROM run_insights WHERE run_id IN (SELECT run_id FROM analysis_runs WHERE user_id = ?)) AS run_insights,
      (SELECT COUNT(*) FROM reports WHERE user_id = ?) AS reports, (SELECT COUNT(*) FROM report_files WHERE report_id IN (SELECT report_id FROM reports WHERE user_id = ?)) AS report_files,
      (SELECT COUNT(*) FROM deleted_datasets_log WHERE user_id = ?) AS deleted_datasets_log`,
      [uid, uid, uid, uid, uid, uid, uid, uid, uid, uid, uid, uid, uid, uid, uid]);
    const tables = await db.query(`SELECT c.relname AS name, COALESCE(obj_description(c.oid, 'pg_class'), '') AS comment
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname`);
    const cols = await db.query(`SELECT cl.relname AS t, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
        NOT a.attnotnull AS nullable, COALESCE(col_description(a.attrelid, a.attnum), '') AS comment,
        CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)) THEN 'PRI'
             WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisunique  AND a.attnum = ANY (i.indkey)) THEN 'UNI'
             ELSE '' END AS "keyType"
      FROM pg_attribute a JOIN pg_class cl ON cl.oid = a.attrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = 'public' AND cl.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY cl.relname, a.attnum`);
    const fks = await db.query(`SELECT kcu.table_name AS t, kcu.column_name AS col, ccu.table_name AS "refTable", ccu.column_name AS "refCol"
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`);
    const views = await db.query("SELECT table_name AS name FROM information_schema.views WHERE table_schema = 'public' ORDER BY table_name");
    const routines = await db.query("SELECT routine_name AS name, routine_type AS type FROM information_schema.routines WHERE routine_schema = 'public' AND routine_name NOT LIKE 'trg\\_fn\\_%' ORDER BY routine_type, routine_name");
    const triggers = await db.query("SELECT DISTINCT trigger_name AS name, event_manipulation AS event, action_timing AS timing, event_object_table AS \"tableName\" FROM information_schema.triggers WHERE trigger_schema = 'public' ORDER BY trigger_name");
    res.json({
      database: db.config().database,
      tables: tables.map((t) => ({
        name: t.name, comment: t.comment, yourRows: counts[t.name] == null ? null : counts[t.name],
        columns: cols.filter((c) => c.t === t.name).map((c) => {
          const fk = fks.find((f) => f.t === t.name && f.col === c.name);
          return { name: c.name, type: c.type, key: c.keyType, nullable: c.nullable === "YES", comment: c.comment, references: fk ? `${fk.refTable}.${fk.refCol}` : null };
        }),
      })),
      views: views.map((v) => v.name), routines, triggers,
    });
  }));

  return { library: lib, sql };
};

function shapeRun(r) {
  return {
    id: r.run_id, title: r.title, notes: r.notes, type: r.run_type, filters: db.asJson(r.filters, {}), rowsInView: r.rows_in_view, createdAt: db.toIso(r.created_at),
    revenue: r.total_revenue, orders: r.total_orders, avgOrder: r.avg_order_value, profit: r.total_profit, margin: r.profit_margin_pct,
    customers: r.unique_customers, products: r.unique_products, health: r.health_score,
  };
}

#!/usr/bin/env node
/**
 * db-cli.js - database tool.      node server/db-cli.js <command>      (or:  npm run db:setup)
 *
 *   setup    create the database (if needed) and run database/01..04 *.sql      (safe to run again)
 *   reset    DELETE the database completely and create it again      (needs --yes)
 *   status   show how many rows every table holds
 *   docs     rebuild database/analysis_queries.sql from the query catalog
 *   seed     create the demo account and three demo datasets (needs Python + pip install -r requirements.txt)
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
require("./env");
const db = require("./db");

const ROOT = path.join(__dirname, "..");
const SQL_DIR = path.join(ROOT, "database");
const FILES = ["01_schema.sql", "02_views.sql", "03_routines.sql", "04_triggers.sql"];

// Create the database if needed and run every .sql file. Returns { tables, views, routines, triggers }.
async function setup({ log = console.log } = {}) {
  const name = db.config().database;
  // 1. connect to the built-in "postgres" database and create ours when it is missing (CREATE DATABASE has no IF not EXISTS)
    if (process.env.SKIP_CREATE_DB !== "1") {
    const admin = await db.connectAdmin("postgres");
    try {
      const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
      if (!found.rowCount) await admin.query(`CREATE DATABASE ${db.ident(name)} ENCODING 'UTF8' TEMPLATE template0`);
    } finally { await admin.end(); }
  }
  // 2. connect to our database and run the four .sql files. PostgreSQL accepts a whole file in one query() call.
  const conn = await db.connectAdmin(name);
  try {
    for (const f of FILES) {
      try { await conn.query(fs.readFileSync(path.join(SQL_DIR, f), "utf8")); }
      catch (e) { e.message = `${f}: ${e.message}` + (e.position ? ` (at character ${e.position})` : ""); throw e; }
      log(`  ${f.padEnd(16)} ok`);
    }
    const n = async (sql) => (await conn.query(sql)).rows[0].n;
    return {
      tables: await n("SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"),
      views: await n("SELECT COUNT(*)::int AS n FROM information_schema.views WHERE table_schema = 'public'"),
      routines: await n("SELECT COUNT(*)::int AS n FROM information_schema.routines WHERE routine_schema = 'public' AND routine_name NOT LIKE 'trg\\_fn\\_%'"),
      triggers: await n("SELECT COUNT(DISTINCT trigger_name)::int AS n FROM information_schema.triggers WHERE trigger_schema = 'public'"),
    };
  } finally { await conn.end(); }
}

async function drop() {
  const admin = await db.connectAdmin("postgres");
  try { await admin.query(`DROP DATABASE IF EXISTS ${db.ident(db.config().database)} WITH (FORCE)`); } finally { await admin.end(); }  // FORCE also closes connections that are still open (PostgreSQL 13+)
}

async function status() {
  const name = db.config().database;
  const rows = await db.query("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name");
  console.log(`Database ${name} on ${db.config().host}:${db.config().port}`);
  for (const { t } of rows) {
    const { n } = await db.one(`SELECT COUNT(*) AS n FROM ${db.ident(t)}`);
    console.log("  " + String(t).padEnd(22) + String(n).padStart(9) + " rows");
  }
}

async function main() {
  const cmd = process.argv[2];
  try {
    if (cmd === "setup") {
      console.log(`Setting up database "${db.config().database}" on ${db.config().host}:${db.config().port} ...`);
      const r = await setup();
      console.log(`Done: ${r.tables} tables, ${r.views} views, ${r.routines} routines, ${r.triggers} triggers.\nNext:  npm run db:seed   (optional demo data)   then   npm start`);
    } else if (cmd === "reset") {
      if (!process.argv.includes("--yes")) { console.log(`This DELETES the database "${db.config().database}" and everything in it.\nRun again with --yes if you are sure:  npm run db:reset -- --yes`); process.exit(1); }
      await drop(); console.log("Database dropped."); const r = await setup(); console.log(`Created again: ${r.tables} tables, ${r.views} views, ${r.routines} routines, ${r.triggers} triggers.`);
    } else if (cmd === "status") {
      await status();
    } else if (cmd === "docs") {
      require("./sql-catalog").writeSqlFile();
      console.log("Wrote database/analysis_queries.sql");
    } else if (cmd === "seed") {
      const py = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
      const r = spawnSync(py, [path.join(SQL_DIR, "seed_demo.py")], { stdio: "inherit", cwd: ROOT });
      process.exit(r.status === null ? 1 : r.status);
    } else {
      console.log("Usage: node server/db-cli.js <setup | reset --yes | status | docs | seed>");
      process.exit(cmd ? 1 : 0);
    }
  } catch (e) {
    console.error("\nDatabase error: " + db.explain(e));
    if (process.env.DEBUG) console.error(e);
    process.exitCode = 1;
  } finally { await db.close(); }
}

if (require.main === module) main();
module.exports = { setup, drop, status };

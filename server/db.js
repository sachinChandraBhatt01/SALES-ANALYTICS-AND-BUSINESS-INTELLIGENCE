/*
 PostgreSQL connection for the Node side.
 Settings are read from .env: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME
 I use a connection pool because opening a new connection every time is slow.
 I write queries with ? and convert them to $1, $2 here. Times are in UTC.
*/
require("./env");
const { Pool, Client, types } = require("pg");

// pg returns some types as text by default. These four lines make them behave like normal JavaScript values:
types.setTypeParser(20, (v) => parseInt(v, 10));  // BIGINT (COUNT(*) is a bigint) -> number
types.setTypeParser(1700, (v) => parseFloat(v));  // NUMERIC (money-like columns) -> number
types.setTypeParser(1082, (v) => v);  // DATE  -> "2026-11-26" (plain text, no time zone surprises)
types.setTypeParser(1184, (v) => new Date(v).toISOString());  // TIMESTAMPTZ -> "2026-11-26T10:05:00.123Z"

const config = () => ({
  host: process.env.DB_HOST || "127.0.0.1",
  port: parseInt(process.env.DB_PORT, 10) || 5432,
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD || undefined,
  database: process.env.DB_NAME || "smart_sales_db",
  options: "-c timezone=UTC",  // every connection talks UTC
  ...(process.env.DB_SSL === "1" ? { ssl: { rejectUnauthorized: false } } : {}),
});

// Turn "a = ? AND b = ?" into "a = $1 AND b = $2". A ? inside 'quoted text' is left alone.
function toPg(sql) {
  let n = 0, out = "", inStr = false;
  for (const ch of String(sql)) {
    if (ch === "'") inStr = !inStr;
    if (ch === "?" && !inStr) out += "$" + ++n;
    else out += ch;
  }
  return out;
}

let pool = null;
function getPool() {
  if (!pool) {
    pool = new Pool({ ...config(), max: 10, connectionTimeoutMillis: 5000 });
    pool.on("error", (err) => console.error("Idle database connection error:", err.message));
  }
  return pool;
}

// Run one SQL statement with ? placeholders. Returns the full pg result ({ rows, rowCount, fields }).
const run = (sql, params = []) => getPool().query(toPg(sql), params);
// Same, but returns only the rows (an array).
async function query(sql, params = []) { return (await run(sql, params)).rows; }
// First row or null.
async function one(sql, params = []) { const r = await query(sql, params); return r[0] || null; }

/** Run several statements as one all-or-nothing unit: fn(tx) -> if it throws, everything is rolled back.
 *  tx.query(sql, params) works like db.query (? placeholders, returns the rows). */
async function transaction(fn) {
  const client = await getPool().connect();
  const tx = { query: async (sql, params = []) => (await client.query(toPg(sql), params)).rows };
  try {
    await client.query("BEGIN");
    const out = await fn(tx);
    await client.query("COMMIT");
    return out;
  } catch (e) { try { await client.query("ROLLBACK"); } catch (e2) { /* connection already gone */ } throw e; }
  finally { client.release(); }
}

// A single connection outside the pool (used by db-cli to create / drop the database itself).
async function connectAdmin(database = "postgres") {
  const c = new Client({ ...config(), database });
  await c.connect();
  return c;
}

// true when PostgreSQL answers. Never throws.
async function ping() {
  try { await getPool().query("SELECT 1"); return true; } catch (e) { return false; }
}

// Clear explanation for the most common connection problems (shown in the terminal, not in the browser).
function explain(err) {
  const code = err && err.code;
  const msg = (err && err.message) || "";
  const c = config();
  if (code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "ENOTFOUND")
     return `Cannot connect to PostgreSQL at ${c.host}:${c.port}. Start PostgreSQL first (Windows: start the "postgresql" service; Linux: sudo systemctl start postgresql; Mac: brew services start postgresql).`;
  if (code === "28P01" || code === "28000" || /client password must be a string/i.test(msg))
    return `PostgreSQL refused the user "${c.user}". Check DB_USER and DB_PASSWORD in the .env file (copy .env.example to .env if you have not yet).`;
  if (code === "3D000")
    return `The database "${c.database}" does not exist yet. Create it with:  npm run db:setup`;
  if (code === "42P01")
    return `A table is missing. Create the tables with:  npm run db:setup`;
  if (code === "42501")
    return `The user "${c.user}" has no permission for this. Use a user that may create databases (for example postgres) in the .env file.`;
  return msg || String(err);
}

async function close() { if (pool) { const p = pool; pool = null; await p.end(); } }

// PostgreSQL returns JSONB columns as objects already; this also accepts text.
function asJson(v, fallback = null) {
  if (v == null) return fallback;
  if (typeof v === "string") { try { return JSON.parse(v); } catch (e) { return fallback; } }
  return v;
}
// "2026-11-26T10:05:00.123Z" (or a "2026-11-26 10:05:00" text) -> always an ISO string ending in Z or an offset, or null.
const toIso = (s) => (s ? String(s).replace(" ", "T") + (/(Z|[+-]\d\d:?\d\d)$/.test(String(s)) ? "" : "Z") : null);

// Quote a table / database name for use inside SQL:  my"db -> "my""db"
const ident = (name) => '"' + String(name).replace(/"/g, '""') + '"';

module.exports = { config, getPool, query, run, one, transaction, connectAdmin, ping, explain, close, asJson, toIso, ident, toPg };

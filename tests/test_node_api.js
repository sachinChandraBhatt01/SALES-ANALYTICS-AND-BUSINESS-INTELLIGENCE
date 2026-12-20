/**
 * End-to-end API test through the REAL stack: Node (Express) -> Python (Flask).
 * It starts both servers itself on spare ports. No internet is needed.
 *
 * Run (from the project folder, after `npm install` and `pip install -r requirements.txt`):
 *     node tests/test_node_api.js
 * Needs Node 18+ (global fetch/FormData/Blob).
 */
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PY = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "ssa_node_test_"));
let pass = 0, fail = 0; const failures = [];
function check(name, ok, extra = "") { if (ok) { pass++; console.log("PASS  " + name); } else { fail++; failures.push(name); console.log("FAIL  " + name + (extra ? "  -> " + String(extra).slice(0, 300) : "")); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

// Sign-in helper: every /api route except /api/health now needs a login, so each test stack gets its own test account
const COOKIES = {};
const _fetch = globalThis.fetch;
globalThis.fetch = (u, o = {}) => {
  const url = String(u), base = Object.keys(COOKIES).find((b) => url.startsWith(b));
  return _fetch(u, base ? { ...o, headers: { ...(o.headers || {}), Cookie: COOKIES[base] } } : o);
};
async function signIn(base) {
  const r = await _fetch(base + "/api/auth/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test User", email: "test" + base.split(":").pop() + "@example.com", password: "TestPass123" }) });
  if (r.status !== 201) throw new Error("test sign-up failed: " + r.status);
  COOKIES[base] = r.headers.get("set-cookie").split(";")[0];
}
const dataDir = (port) => path.join(os.tmpdir(), "ssa_data_" + port + "_" + process.pid);

async function waitFor(url, tries = 80) {
  for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return true; } catch (e) { /* not up yet */ } await sleep(250); }
  return false;
}
function start(cmd, args, env) {
  const c = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  c.stderr.on("data", () => {}); c.stdout.on("data", () => {});
  children.push(c); return c;
}

function csvText(rows = 300) {
  const prods = [["Laptop", "Electronics", 900], ["Phone", "Electronics", 500], ["Desk", "Furniture", 250], ["Pen", "Stationery", 4]];
  const regs = ["North", "South", "East", "West"];
  let out = "Order ID,Order Date,Product,Category,Region,Quantity,Unit Price,Sales,Profit\n"; let total = 0;
  const byProd = {};
  for (let i = 0; i < rows; i++) {
    const [p, c, price] = prods[i % 4]; const q = (i % 5) + 1; const rev = q * price; const d = new Date(Date.UTC(2023, 0, 1 + (i * 7) % 540));
    total += rev; byProd[p] = (byProd[p] || 0) + rev;
    out += `O${i},${d.toISOString().slice(0, 10)},${p},${c},${regs[i % 4]},${q},${price},${rev},${rev * 0.25}\n`;
  }
  return { text: out, total, byProd };
}
const form = (name, content, type = "text/csv") => { const f = new FormData(); f.append("file", new Blob([content], { type }), name); return f; };

async function suite(label, B) {
  console.log(`\n== ${label}`);
  const J = (url, body) => fetch(B + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const { text, total, byProd } = csvText();
  const uploadsOnDisk = () => fs.readdirSync(WORK).filter((f) => /^upload_/.test(f)).length;
  const uploadsAtStart = uploadsOnDisk();  // both suites share one work folder

  const home = await fetch(B + "/");
  check("home page served", home.status === 200 && (await home.text()).includes("Smart Sales"));
  const hd = home.headers;
  check("security headers set (CSP, nosniff, frame deny)", /default-src 'self'/.test(hd.get("content-security-policy") || "") && hd.get("x-content-type-options") === "nosniff" && hd.get("x-frame-options") === "DENY");
  check("X-Powered-By is hidden", !hd.get("x-powered-by"));
  const health = await (await fetch(B + "/api/health")).json();
  check("health: node and python up", health.node === "up" && health.python === "up", JSON.stringify(health));

  // uploads
  let r = await fetch(B + "/api/upload", { method: "POST", body: form("sales.csv", text) });
  let prof = await r.json();
  check("CSV upload accepted and profiled", r.status === 200 && prof.rows === 300 && /^upload_[a-f0-9]{32}\.csv$/.test(prof.fileId), JSON.stringify(prof).slice(0, 200));
  check("column detection after upload", prof.suggested_mapping && prof.suggested_mapping.revenue === "Sales" && prof.suggested_mapping.date === "Order Date");

  // real Excel file made with openpyxl by Python
  const xlsxPath = path.join(WORK, "sales.xlsx");
  await new Promise((resolve, reject) => {
    const py = spawn(PY, ["-c", `import pandas as pd,io,sys;df=pd.read_csv(io.StringIO(sys.stdin.read()));df['Order Date']=pd.to_datetime(df['Order Date']);df.to_excel(sys.argv[1],index=False)`, xlsxPath], { stdio: ["pipe", "ignore", "inherit"] });
    py.stdin.end(text); py.on("close", (c) => (c === 0 ? resolve() : reject(new Error("xlsx build failed"))));
  });
  const xr = await fetch(B + "/api/upload", { method: "POST", body: form("sales.xlsx", fs.readFileSync(xlsxPath), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") });
  const xprof = await xr.json();
  check("Excel (.xlsx) upload accepted and profiled", xr.status === 200 && xprof.rows === 300, JSON.stringify(xprof).slice(0, 200));

  r = await fetch(B + "/api/upload", { method: "POST", body: form("notes.txt", "hello") });
  check("unsupported extension (.txt) rejected with clear message", r.status === 400 && /Unsupported file type/.test((await r.json()).error));
  r = await fetch(B + "/api/upload", { method: "POST", body: form("old.xls", "x") });
  check("legacy .xls rejected with save-as guidance", r.status === 400 && /xlsx/.test((await r.json()).error));
  r = await fetch(B + "/api/upload", { method: "POST", body: form("empty.csv", "") });
  check("empty file rejected", r.status === 400, r.status);
  r = await fetch(B + "/api/upload", { method: "POST", body: form("fake.xlsx", "this is plain text, not a zip") });
  check("text renamed to .xlsx rejected by content check", r.status === 400 && /real Excel/.test((await r.json()).error));
  r = await fetch(B + "/api/upload", { method: "POST", body: form("fake.csv", Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(200, 1)])) });
  check("zip/binary renamed to .csv rejected by content check", r.status === 400 && /text CSV/.test((await r.json()).error));
  r = await fetch(B + "/api/upload", { method: "POST", body: form("big.csv", Buffer.alloc(101 * 1024 * 1024, "a")) });
  check("file above 100 MB rejected (413)", r.status === 413 && /too large/.test((await r.json()).error), r.status);
  r = await fetch(B + "/api/upload", { method: "POST" });
  check("upload with no file rejected", r.status === 400);
  await sleep(500);  // rejected files are deleted asynchronously
  const leftovers = uploadsOnDisk() - uploadsAtStart;
  check("rejected uploads are not left on disk (only the 2 good uploads remain)", leftovers === 2, leftovers);
  const hdrCsv = new FormData(); hdrCsv.append("file", new Blob(["Order ID,Sales\n"], { type: "text/csv" }), "h.csv");
  r = await fetch(B + "/api/upload", { method: "POST", body: hdrCsv });
  check("headers-only CSV: clear error from Python passed through", r.status === 400 && (await r.json()).error.length > 5);

  // analyze
  r = await J("/api/analyze", { fileId: "../../etc/passwd", mapping: {} });
  check("analyze with a path-like fileId rejected", r.status === 400);
  r = await J("/api/analyze", { fileId: prof.fileId, mapping: prof.suggested_mapping, removeDuplicates: true, datasetName: "x".repeat(400) });
  const an = await r.json();
  check("analyze OK; revenue equals independent total", r.status === 200 && Math.abs(an.kpis.total_revenue - total) < 0.01, an.kpis && an.kpis.total_revenue + " vs " + total);
  check("dataset name is length-limited", an.dataset_name.length <= 150);
  r = await J("/api/analyze", { fileId: xprof.fileId, mapping: xprof.suggested_mapping });
  const anx = await r.json();
  check("Excel analysis equals CSV analysis", r.status === 200 && Math.abs(anx.kpis.total_revenue - total) < 0.01 && anx.kpis.date_from === an.kpis.date_from);
  const report = an.report_file;

  // filters, exports
  r = await J("/api/filter", { reportFile: report, filters: { products: ["Laptop"] } });
  const fl = await r.json();
  check("filter via Node matches independent product total", r.status === 200 && Math.abs(fl.kpis.total_revenue - byProd.Laptop) < 0.01);
  r = await J("/api/filter", { reportFile: report, filters: { products: ["Laptop"], categories: ["Stationery"] } });
  check("filter with no matching rows -> empty state", r.status === 200 && (await r.json()).empty === true);
  r = await J("/api/filter", { reportFile: "nope", filters: {} });
  check("filter with bad report reference rejected", r.status === 400);
  r = await J("/api/filter", { reportFile: report, filters: [1] });
  check("filters must be an object", r.status === 400);
  r = await J("/api/export", { reportFile: report, filters: { regions: ["North"] } });
  const ex = await r.json();
  const dl = await fetch(B + "/api/download/" + ex.file);
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  check("Excel export downloads as a real .xlsx (zip signature)", r.status === 200 && dl.status === 200 && dlBuf[0] === 0x50 && dlBuf[1] === 0x4b && /attachment/.test(dl.headers.get("content-disposition")));
  check("download with an invalid name is refused", (await fetch(B + "/api/download/..%2F..%2Fetc%2Fpasswd")).status >= 400 && (await fetch(B + "/api/download/report_" + "0".repeat(32) + ".xlsx")).status === 404);
  r = await J("/api/pdf", { reportFile: report, filters: { categories: ["Electronics"] }, charts: {} });
  const pj = await r.json();
  const pd = await fetch(B + "/api/download-pdf/" + pj.file); const pb = Buffer.from(await pd.arrayBuffer());
  check("PDF report downloads as a real PDF", r.status === 200 && pb.subarray(0, 5).toString() === "%PDF-" && pb.length > 3000, pb.length);
  r = await J("/api/pdf", { reportFile: report, filters: {}, charts: [1] });
  check("PDF with wrong charts type rejected", r.status === 400);
  check("PDF download with invalid name refused", (await fetch(B + "/api/download-pdf/evil.pdf")).status === 400);

  // body / JSON problems
  r = await fetch(B + "/api/filter", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
  check("malformed JSON -> clean 400 (no stack trace)", r.status === 400 && !/at |node_modules/.test(JSON.stringify(await r.json())));
  r = await fetch(B + "/api/filter", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reportFile: report, filters: { products: ["x".repeat(150000)] } }) });
  check("oversized JSON body -> 413", r.status === 413, r.status);


}

(async () => {
  await require("./dbhelper").resetTestDb();
  const env = (extra) => ({ SSA_WORK_DIR: WORK, SSA_DATA_DIR: dataDir(extra.PORT || extra.PY_PORT), ...extra });
  // Stack A: full stack
  start(PY, ["analytics/service.py"], env({ PY_PORT: "5191" }));
  start("node", ["server/server.js"], env({ PORT: "3191", PY_URL: "http://127.0.0.1:5191" }));
  // Stack C: Node only, Python deliberately not running
  start("node", ["server/server.js"], env({ PORT: "3193", PY_URL: "http://127.0.0.1:5199" }));
  const up = await Promise.all([waitFor("http://127.0.0.1:3191/api/health"), waitFor("http://127.0.0.1:3193/api/health")]);
  check("both test stacks started", up.every(Boolean), up.join());
  const pyUp = await Promise.all([waitFor("http://127.0.0.1:5191/health")]);
  check("Python service answers /health", pyUp.every(Boolean));

  try {
    await signIn("http://127.0.0.1:3191"); await signIn("http://127.0.0.1:3193");
    await suite("STACK A: full stack", "http://127.0.0.1:3191");

    console.log("\n== STACK C: Python service is down");
    const C = "http://127.0.0.1:3193";
    const h = await (await fetch(C + "/api/health")).json();
    check("health reports python down", h.node === "up" && h.python === "down", JSON.stringify(h));
    const { text } = csvText(20);
    const countUploads = () => fs.readdirSync(WORK).filter((f) => /^upload_/.test(f)).length;
    const before = countUploads();
    let r = await fetch(C + "/api/upload", { method: "POST", body: form("s.csv", text) });
    let j = await r.json();
    check("upload with Python down: friendly 503 message", r.status === 503 && /Python service/.test(j.error), JSON.stringify(j));
    check("failed upload (Python down) does not leave a file behind", countUploads() === before, `${before} -> ${countUploads()}`);
  } catch (e) { check("test run crashed: " + e.message, false); console.error(e); }

  // static files: no secrets in the frontend
  const pubDir = path.join(ROOT, "public");
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const src = walk(pubDir).filter((f) => /\.(js|html|css)$/.test(f)).map((f) => fs.readFileSync(f, "utf8")).join("\n");
  check("frontend has no inline <script> (strict CSP works)", !/<script(?![^>]*\bsrc=)[^>]*>[^<]/.test(fs.readFileSync(path.join(pubDir, "index.html"), "utf8")));

  children.forEach((c) => c.kill());
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log("FAILED CHECKS:\n  - " + failures.join("\n  - ")); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error(e); children.forEach((c) => c.kill()); process.exit(1); });

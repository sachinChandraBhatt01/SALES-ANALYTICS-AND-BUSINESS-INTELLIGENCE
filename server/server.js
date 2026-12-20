/*
 This is the main Express server.
 It serves the website, takes the uploaded file, checks it and sends it to the Python service.
 I kept all the calculations in Python, so there is no analysis code here.
 Saved data goes to PostgreSQL (see db.js and the database folder).
*/
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
require("./env");  // reads the .env file (database password etc.)
const auth = require("./auth");
const db = require("./db");

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "127.0.0.1";  // local only by default; set HOST=0.0.0.0 to share on your network
const PY_URL = process.env.PY_URL || "http://127.0.0.1:5001";
const MAX_MB = 100;
const ALLOWED = [".csv", ".xlsx"];
const WORK_DIR = process.env.SSA_WORK_DIR || path.join(os.tmpdir(), "smart_sales_analytics");
fs.mkdirSync(WORK_DIR, { recursive: true });

const app = express();
app.disable("x-powered-by");
if (process.env.TRUST_PROXY) app.set("trust proxy", process.env.TRUST_PROXY === "1" ? 1 : process.env.TRUST_PROXY);  // set when running behind nginx / a hosting proxy so client IPs and HTTPS are detected correctly
// Basic security headers. The page only needs its own files plus Chart.js from jsDelivr.
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; " +
    "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
  next();
});
// Chart pictures for the PDF report are sent as base64, so that one route accepts a larger body. Every other route keeps the 100 kb limit.
app.use("/api/pdf", express.json({ limit: "12mb" }));
app.use(express.json({ limit: "100kb" }));
app.use("/api", auth.sameOrigin);  // blocks requests that come from other websites

// Page access: the app itself needs a login; the login page and static files (css/js) stay public
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const safeNext = (n) => (typeof n === "string" && /^\/(?![\/\\])[\w\-./?=&%#]*$/.test(n) && !n.startsWith("/login") ? n : "/");
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
app.get(["/", "/index.html"], wrap(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");  // after sign-out the Back button must not show the dashboard
  if (!(await auth.getAuth(req))) return res.redirect("/login" + (req.query.expired ? "?expired=1" : ""));
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
}));
app.get(["/login", "/login.html", "/signup"], wrap(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if ((await auth.getAuth(req)) && !req.query.expired) return res.redirect(safeNext(req.query.next));
  res.sendFile(path.join(PUBLIC_DIR, "login.html"));
}));
app.use(express.static(PUBLIC_DIR, { index: false }));

// Accounts: sign up, sign in, sign out, activity log, profile
app.use("/api/auth", auth.router);

// Upload handling: random file names, size limit, extension check
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, WORK_DIR),
  filename: (req, file, cb) =>
    cb(null, "upload_" + crypto.randomBytes(16).toString("hex") + path.extname(file.originalname).toLowerCase()),
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === ".xls") return cb(new Error("Old Excel files (.xls) are not supported. In Excel choose File > Save As > Excel Workbook (.xlsx) or CSV, then upload again."));
    if (!ALLOWED.includes(ext)) return cb(new Error("Unsupported file type. Only .csv and .xlsx files are allowed."));
    cb(null, true);
  },
});

// Helper that calls the Python service.
// I use Node's http module here and not fetch(). The built-in fetch gives up after 5 minutes of waiting for
// the first byte, which broke big files: Python finished fine but Node had already shown "not reachable".
const http = require("http");
const PY_TIMEOUT_MS = 600000;  // 10 minutes
function callPython(route, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const url = new URL(PY_URL + route);
    const fail = (message, status, cause) => {
      if (cause) console.error("Could not reach the Python service on " + route + ":", cause.code || cause.message);
      const e = new Error(message);
      e.status = status;
      reject(e);
    };
    const req = http.request({
      hostname: url.hostname, port: url.port || 80, path: url.pathname, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      timeout: PY_TIMEOUT_MS,  // idle time without any data from Python
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) { /* not JSON */ }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (res.statusCode >= 500) console.error("Python service error on " + route + ":", data.error);  // details stay in the server log
          return fail(res.statusCode >= 500
            ? "The analysis service hit an unexpected problem. Please try again; details are in the Python terminal."
            : (data.error || "The analysis service returned an error."), res.statusCode);
        }
        resolve(data);
      });
      res.on("error", (err) => fail("The analysis service stopped answering while it was working. Check the Python terminal.", 502, err));
    });
    req.on("timeout", () => { req.destroy(); fail("The analysis took too long and was stopped. Try a smaller file or fewer rows.", 504); });
    req.on("error", (err) => {
      if (req.destroyed && err && err.code === "ECONNRESET") return;  // already handled by the timeout above
      fail("The analysis service is not reachable. Make sure the Python service is running (python analytics/service.py).", 503, err);
    });
    req.end(payload);
  });
}

// Routes
app.get("/api/health", wrap(async (req, res) => {
  let python = "down", pythonDb = false;
  try { const r = await fetch(PY_URL + "/health", { signal: AbortSignal.timeout(3000) }); if (r.ok) { python = "up"; pythonDb = (await r.json().catch(() => ({}))).database === "up"; } } catch (e) {}
  res.json({ node: "up", python, database: (await db.ping()) ? "up" : "down", pythonDatabase: pythonDb ? "up" : "down" });
}));

// Everything below this line needs a signed-in user.
app.use("/api", auth.requireAuth);

// The extension can be faked, so also look at the first bytes: .xlsx is a ZIP archive ("PK"), .csv is text (no NUL bytes).
function contentMatchesExtension(filePath, ext) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, n);
    const isZip = n >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
    if (ext === ".xlsx") return isZip;
    return !isZip && !head.includes(0);
  } finally { fs.closeSync(fd); }
}

app.post("/api/upload", upload.single("file"), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file was received. Choose a .csv or .xlsx file." });
  const ext = path.extname(req.file.filename).toLowerCase();
  if (req.file.size === 0) { fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: "The file is empty." }); }
  let looksRight = false;
  try { looksRight = contentMatchesExtension(req.file.path, ext); } catch (e) { /* treated as not matching */ }
  if (!looksRight) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: ext === ".xlsx" ? "This does not look like a real Excel (.xlsx) file. It may be corrupt or renamed from another format."
                                                             : "This does not look like a text CSV file. It may be an Excel or binary file renamed to .csv." });
  }
  try {
    await auth.own(req.user.id, req.file.filename);
    const profile = await callPython("/profile", { file: req.file.filename });
    auth.log(req.user.id, "upload", `${req.file.originalname} (${profile.rows} rows)`, req);
    res.json({ fileId: req.file.filename, originalName: req.file.originalname, ...profile });
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    throw err;
  }
}));

app.post("/api/sample", wrap(async (req, res) => {
  const SAMPLES = { alt: "sample_sales_alt_columns.csv", messy: "sample_sales_messy.csv", full: "sample_sales_synthetic.csv" };
  const key = req.body && req.body.which;
  const which = Object.prototype.hasOwnProperty.call(SAMPLES, key) ? SAMPLES[key] : SAMPLES.full;  // only these fixed files can be copied
  const name = "upload_" + crypto.randomBytes(16).toString("hex") + ".csv";
  fs.copyFileSync(path.join(__dirname, "..", "sample_data", which), path.join(WORK_DIR, name));
  await auth.own(req.user.id, name);
  const profile = await callPython("/profile", { file: name });
  auth.log(req.user.id, "sample", which, req);
  res.json({ fileId: name, originalName: which + " (synthetic)", ...profile });
}));

app.post("/api/analyze", wrap(async (req, res) => {
  const { fileId, mapping, removeDuplicates, datasetName } = req.body || {};
  if (typeof fileId !== "string" || !/^upload_[a-f0-9]{32}\.(csv|xlsx)$/.test(fileId))
    return res.status(400).json({ error: "Invalid file reference. Please upload the file again." });
  if (!(await auth.owns(req.user.id, fileId))) return res.status(404).json({ error: "That file was not found. Please upload it again." });
  const name = typeof datasetName === "string" ? datasetName.slice(0, 150) : "";
  // "save" makes the Python service store the cleaned data and the findings in PostgreSQL (tables datasets, sales, analysis_runs ...)
  const save = { user_id: req.user.id, source_type: /\(synthetic\)$/.test(name) ? "sample" : "upload" };
  const result = await callPython("/analyze", { file: fileId, mapping, remove_duplicates: removeDuplicates !== false, dataset_name: name, save });
  await auth.own(req.user.id, result.report_file);
  auth.log(req.user.id, "analyze", name || "Dataset analysed", req);
  res.json(result);
}));

// Dashboard filters, filtered Excel export and PDF report (all numbers are recalculated in Python)
const REPORT_XLSX = /^report_[a-f0-9]{32}\.xlsx$/;
async function readFilterRequest(req) {
  const { reportFile, filters } = req.body || {};
  if (!REPORT_XLSX.test(String(reportFile))) { const e = new Error("Invalid report reference. Please run the analysis again."); e.status = 400; throw e; }
  if (!(await auth.owns(req.user.id, reportFile))) { const e = new Error("That analysis was not found. Please run the analysis again."); e.status = 404; throw e; }
  if (filters != null && (typeof filters !== "object" || Array.isArray(filters))) { const e = new Error("Filters must be an object."); e.status = 400; throw e; }
  return { report: reportFile, filters: filters || {} };
}
// Keep a copy of every PDF / Excel report in PostgreSQL (tables reports + report_files) so it can be downloaded again later from My Library.
async function storeReport(uid, out, type, downloadName) {
  try {
    if (!out || !out.dataset_id) return;  // analysis was not stored in the database
    const buf = fs.readFileSync(path.join(WORK_DIR, out.file));
    if (buf.length > 15 * 1024 * 1024) return;  // files up to 15 MB are kept
    await db.transaction(async (tx) => {
      const r = await tx.query("INSERT INTO reports (dataset_id, user_id, file_type, file_name, file_size, filters_text) SELECT dataset_id, user_id, ?::text, ?::text, ?::int, ?::text FROM datasets WHERE dataset_id = ? AND user_id = ? RETURNING report_id",
        [type, downloadName, buf.length, String(out.filters_text || "").slice(0, 500), out.dataset_id, uid]);
      if (r.length) await tx.query("INSERT INTO report_files (report_id, content) VALUES (?, ?)", [r[0].report_id, buf]);  // BYTEA column: a Buffer goes in as it is
    });
  } catch (e) { console.error("Could not keep a copy of the report in the database:", e.message); }  // the download itself still works
}

app.post("/api/filter", wrap(async (req, res) => {
  res.json(await callPython("/filter", await readFilterRequest(req)));
}));
app.post("/api/context", wrap(async (req, res) => {  // light group-by used for Power BI style highlighting (selected + dimmed values)
  res.json(await callPython("/context", await readFilterRequest(req)));
}));
app.post("/api/export", wrap(async (req, res) => {
  const out = await callPython("/export", await readFilterRequest(req));  // { file } -> download with /api/download/:name
  await auth.own(req.user.id, out.file); auth.log(req.user.id, "export_xlsx", "Excel results (filtered)", req);
  await storeReport(req.user.id, out, "xlsx", "sales_analysis_results.xlsx");
  res.json({ file: out.file });
}));
app.post("/api/pdf", wrap(async (req, res) => {
  const body = await readFilterRequest(req);
  const charts = req.body.charts;
  if (charts != null && (typeof charts !== "object" || Array.isArray(charts))) return res.status(400).json({ error: "Chart images must be an object." });
  const out = await callPython("/pdf", { ...body, charts: charts || {} });  // { file } -> download with /api/download-pdf/:name
  await auth.own(req.user.id, out.file); auth.log(req.user.id, "export_pdf", "PDF business report", req);
  await storeReport(req.user.id, out, "pdf", "sales_business_report.pdf");
  res.json({ file: out.file });
}));
app.get("/api/download-pdf/:name", wrap(async (req, res) => {
  if (!/^pdf_[a-f0-9]{32}\.pdf$/.test(req.params.name)) return res.status(400).send("Invalid report name.");
  if (!(await auth.owns(req.user.id, req.params.name))) return res.status(404).send("Report not found. Please generate it again.");
  const full = path.join(WORK_DIR, req.params.name);
  if (!fs.existsSync(full)) return res.status(404).send("Report expired. Please generate it again.");
  res.download(full, "sales_business_report.pdf");
}));

app.get("/api/download/:name", wrap(async (req, res) => {
  if (!/^report_[a-f0-9]{32}\.xlsx$/.test(req.params.name)) return res.status(400).send("Invalid report name.");
  if (!(await auth.owns(req.user.id, req.params.name))) return res.status(404).send("Report not found. Please run the analysis again.");
  const full = path.join(WORK_DIR, req.params.name);
  if (!fs.existsSync(full)) return res.status(404).send("Report expired. Please run the analysis again.");
  auth.log(req.user.id, "download_xlsx", "Excel results downloaded", req);
  res.download(full, "sales_analysis_results.xlsx");
}));

// My Library (saved datasets, analyses, reports) and SQL Explorer: all data comes from PostgreSQL
const { library, sql } = require("./library")({ callPython, auth, readFilterRequest });
app.use("/api/library", library);
app.use("/api/sql", sql);

// Error handling
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? `File is too large. Maximum size is ${MAX_MB} MB.`
              : err.code === "LIMIT_UNEXPECTED_FILE" ? "Upload one file at a time, using the file chooser." : "The upload was not accepted: " + err.message;
    return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: msg });
  }
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "The request is too large." });
  if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "The request was not valid JSON." });
  if (err && err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  if (err && err.status) return res.status(err.status).json({ error: err.message || "The service reported a problem." });
  if (err && /^(Only |Unsupported|Old Excel)/.test(err.message || "")) return res.status(400).json({ error: err.message });  // upload type errors
  if (err && (err.code === "ECONNREFUSED" || err.code === "28P01" || err.code === "28000" || err.code === "3D000" || err.code === "42P01" || err.code === "57P01")) {
    console.error("Database problem: " + db.explain(err));
    return res.status(503).json({ error: "The database is not available right now. Make sure PostgreSQL is running (see the terminal for details)." });
  }
  console.error("Unexpected server error:", err);  // details stay in the server log, not in the browser
  res.status(500).json({ error: "Something went wrong on the server. Please try again." });
});

// Delete temporary files older than 1 hour
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  fs.readdir(WORK_DIR, (e, files) => {
    (files || []).forEach((f) => {
      const p = path.join(WORK_DIR, f);
      fs.stat(p, (e2, st) => { if (!e2 && st.mtimeMs < cutoff) fs.unlink(p, () => {}); });
    });
  });
}, 10 * 60 * 1000).unref();

if (require.main === module) {
  app.listen(PORT, HOST, async () => {
    console.log(`SALES ANALYTICS AND BUSINESS INTELLIGENCE running at http://localhost:${PORT}  (Python service expected at ${PY_URL})`);
    const c = db.config();
    try {
      await db.query("SELECT 1 FROM users LIMIT 1");
      console.log(`PostgreSQL connected: ${c.user}@${c.host}:${c.port}/${c.database}`);
    } catch (e) { console.error(`\n!! PostgreSQL problem: ${db.explain(e)}\n   The website needs the database for sign-in and saved analyses.\n`); }
  });
}
module.exports = app;

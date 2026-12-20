/**
 * UI logic test with jsdom (NOT a real browser: no layout, no real Chart.js drawing, no CSS).
 * It loads the real public/index.html and public/js/app.js, connects them to the real Node + Python servers
 * (started by this script) and drives the screen like a user: sample data -> mapping -> analysis -> filters.
 *
 * Run:  npm install   (installs the dev dependency jsdom)   then   node tests/ui_jsdom_test.js
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const PY = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "ssa_ui_test_"));
let pass = 0, fail = 0; const failures = [];
const check = (name, ok, extra = "") => { if (ok) { pass++; console.log("PASS  " + name); } else { fail++; failures.push(name); console.log("FAIL  " + name + (extra ? "  -> " + String(extra).slice(0, 300) : "")); } };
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
const start = (cmd, args, env) => { const c = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: "ignore" }); children.push(c); };
async function waitFor(url) { for (let i = 0; i < 80; i++) { try { if ((await fetch(url)).ok) return true; } catch (e) { /* not up */ } await sleep(250); } return false; }
async function until(fn, label, ms = 15000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch (e) { /* keep waiting */ } await sleep(50); } throw new Error("Timed out waiting for: " + label); }

const CHART_STUB = `window.Chart = class { constructor(c, cfg) { this.cfg = cfg; window.__charts = window.__charts || {}; window.__charts[c.id] = cfg; } destroy() {} };`;

async function openApp(base, errors) {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8").replace(/<script[^>]*src=[^>]*><\/script>/g, "");
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push("jsdomError: " + e.message));
  vc.on("error", (m) => errors.push("console.error: " + m));
  const dom = new JSDOM(html, { url: base + "/", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window;
  w.fetch = (u, o) => fetch(new URL(u, base).href, o);
  w.AbortController = AbortController;
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.Element.prototype.scrollIntoView = function () {};
  w.URL.createObjectURL = () => "blob:x"; w.URL.revokeObjectURL = () => {};
  w.eval(CHART_STUB);
  w.eval(fs.readFileSync(path.join(ROOT, "public/js/theme-init.js"), "utf8"));
  const tag = w.document.createElement("script");  // a real <script> element, so top-level const/let behave as in a browser
  tag.textContent = fs.readFileSync(path.join(ROOT, "public/js/app.js"), "utf8");
  w.document.body.appendChild(tag);
  return w;
}
const $ = (w, id) => w.document.getElementById(id);

async function runFlow(label, base) {
  console.log(`\n== ${label}`);
  const errors = []; const w = await openApp(base, errors);
  check("page initialises without script errors", errors.length === 0, errors.join(" | "));
  check("upload section visible, dashboard hidden", !$(w, "upload").classList.contains("hidden") && $(w, "dashboard").classList.contains("hidden"));

  $(w, "sampleFull").click();
  await until(() => !$(w, "mapping").classList.contains("hidden") && w.document.querySelectorAll("#mapGrid select").length >= 10, "mapping");
  check("mapping step shows detected columns", $(w, "map_revenue").value !== "");
  $(w, "analyzeBtn").click();
  await until(() => w.document.querySelectorAll("#kpis .kpi").length > 0, "KPIs");
  check("dashboard shows 6 KPI cards", w.document.querySelectorAll("#kpis .kpi").length === 6);


  // --- apply a filter
  $(w, "fFrom").value = "2024-01-01"; $(w, "fFrom").dispatchEvent(new w.Event("change"));
  await until(() => /Showing .* of/.test($(w, "rowCount").textContent) && !$(w, "dashboard").classList.contains("loading"), "filter applied");

  // --- empty filter state
  w.eval('state.sel.products = ["Office Chair"]; state.sel.categories = ["Stationery"]; filtersChanged();');  // a product that is not in that category
  await until(() => !$(w, "empty").classList.contains("hidden"), "empty state");
  check("filters with no rows show the empty state", !$(w, "empty").classList.contains("hidden"));
  check("no script errors during the whole flow", errors.length === 0, errors.join(" | "));
  w.close();
}

(async () => {
  await require("./dbhelper").resetTestDb();
  const env = (x) => ({ SSA_WORK_DIR: WORK, SSA_DATA_DIR: dataDir(x.PORT || x.PY_PORT), ...x });
  start(PY, ["analytics/service.py"], env({ PY_PORT: "5291" }));
  start("node", ["server/server.js"], env({ PORT: "3291", PY_URL: "http://127.0.0.1:5291" }));
  const ok = (await Promise.all(["http://127.0.0.1:3291/api/health", "http://127.0.0.1:5291/health"].map(waitFor))).every(Boolean);
  check("test servers started", ok);
  try {
    await signIn("http://127.0.0.1:3291");
    await runFlow("Main UI flow", "http://127.0.0.1:3291");

  } catch (e) { check("UI test crashed: " + e.message, false); console.error(e); }
  children.forEach((c) => c.kill());
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log("FAILED CHECKS:\n  - " + failures.join("\n  - ")); process.exit(1); }
  process.exit(0);
})();

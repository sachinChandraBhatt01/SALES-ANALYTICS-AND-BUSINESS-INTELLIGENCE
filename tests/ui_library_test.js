/**
 * UI logic test for "My Library" and "SQL Explorer" with jsdom (NOT a real browser: no layout, no CSS, no Chart.js drawing).
 * Loads the real public/index.html + app.js + account.js + library.js against the real Node + Python + PostgreSQL stack.
 *     node tests/ui_library_test.js
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");
const H = require("./dbhelper");

const ROOT = path.join(__dirname, "..");
const PY = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const NODE_PORT = 3491, PY_PORT = 5491, BASE = "http://127.0.0.1:" + NODE_PORT;
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "ssa_uilib_test_"));
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => { if (ok) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (extra ? "  -> " + String(extra).slice(0, 300) : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
const start = (cmd, args, env) => children.push(spawn(cmd, args, { cwd: ROOT, env: { ...process.env, SSA_WORK_DIR: WORK, ...env }, stdio: "ignore" }));
async function waitFor(url) { for (let i = 0; i < 80; i++) { try { if ((await fetch(url)).ok) return true; } catch (e) { /* not up */ } await sleep(250); } return false; }
async function until(fn, label, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch (e) { /* keep waiting */ } await sleep(50); } throw new Error("Timed out waiting for: " + label); }

let COOKIE = "";
const _fetch = globalThis.fetch;
globalThis.fetch = (u, o = {}) => _fetch(u, String(u).startsWith(BASE) ? { ...o, headers: { ...(o.headers || {}), Cookie: COOKIE } } : o);

const CHART_STUB = `window.Chart = class { constructor(c, cfg) { this.cfg = cfg; } destroy() {} };`;
function openApp(errors) {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8").replace(/<script[^>]*src=[^>]*><\/script>/g, "");
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push("jsdomError: " + e.message));
  vc.on("error", (m) => errors.push("console.error: " + m));
  const dom = new JSDOM(html, { url: BASE + "/", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window;
  w.fetch = (u, o) => fetch(new URL(u, BASE).href, o);
  w.AbortController = AbortController;
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.Element.prototype.scrollIntoView = function () {};
  w.scrollTo = () => {};
  w.URL.createObjectURL = () => "blob:x"; w.URL.revokeObjectURL = () => {};
  w.eval(CHART_STUB);
  w.eval(fs.readFileSync(path.join(ROOT, "public/js/theme-init.js"), "utf8"));
  for (const f of ["app.js", "account.js", "library.js"]) {  // real <script> elements so top-level const/let behave as in a browser
    const tag = w.document.createElement("script"); tag.textContent = fs.readFileSync(path.join(ROOT, "public/js", f), "utf8"); w.document.body.appendChild(tag);
  }
  return w;
}
const $ = (w, id) => w.document.getElementById(id);
const toasts = (w) => [...w.document.querySelectorAll("#toasts .toast")].map((t) => t.textContent);

(async () => {
  await H.resetTestDb();
  start(PY, ["analytics/service.py"], { PY_PORT: String(PY_PORT) });
  start("node", ["server/server.js"], { PORT: String(NODE_PORT), PY_URL: "http://127.0.0.1:" + PY_PORT });
  try {
    check("test stack started", (await waitFor(BASE + "/api/health")) && (await waitFor("http://127.0.0.1:" + PY_PORT + "/health")));
    const sr = await _fetch(BASE + "/api/auth/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "UI Tester", email: "ui@example.com", password: "TestPass123" }) });
    COOKIE = sr.headers.get("set-cookie").split(";")[0];

    const errors = []; const w = openApp(errors);
    const ev = (code) => w.eval(code);
    await sleep(300);
    check("page initialises without script errors (app + account + library)", errors.length === 0, errors.join(" | "));
    check("starts on the analysis page", w.document.body.dataset.page === "analysis");
    check("sidebar has My Library and SQL Explorer links", !!$(w, "navLibrary") && !!$(w, "navSql"));

    console.log("\n== Empty library");
    $(w, "navLibrary").click();
    await until(() => w.document.querySelector("#page-library .lib-empty"), "empty library");
    check("library page shows; upload/dashboard are hidden by data-page", w.document.body.dataset.page === "library" && $(w, "navLibrary").getAttribute("aria-current") === "page" && $(w, "pageTitle").textContent === "My Library");
    check("empty state explains what to do", /Your library is empty/.test($(w, "page-library").textContent));
    $(w, "navSql").click();
    await until(() => w.document.querySelector("#page-sql .lib-empty"), "empty sql");
    check("SQL Explorer with no data explains why", /No data to query yet/.test($(w, "page-sql").textContent));

    console.log("\n== Analyze -> saved automatically");
    $(w, "navLibrary").click(); $(w, "sampleFull").click();
    // the sample button lives on the analysis page: go there first
    $(w, "sideNav").querySelector('[data-page-link="analysis"]').click();
    $(w, "sampleFull").click();
    await until(() => w.document.querySelectorAll("#mapGrid select").length >= 10, "mapping");
    $(w, "analyzeBtn").click();
    await until(() => w.document.querySelectorAll("#kpis .kpi").length === 6, "dashboard");
    await until(() => toasts(w).some((t) => /saved to My Library/.test(t)), "saved toast");
    check("toast confirms the analysis was saved to PostgreSQL", toasts(w).some((t) => /saved to My Library \(PostgreSQL\)/.test(t)), toasts(w).join("|"));
    check("Save view button enabled (analysis has a dataset id)", $(w, "saveViewBtn").disabled === false && ev("state.datasetId") > 0);

    console.log("\n== Save view dialog");
    ev("state.sel.regions = [state.options.regions.values[0]]; refresh()");
    await until(() => ev("state.view && state.view.filter_info && state.view.filter_info.active"), "filtered view");
    $(w, "saveViewBtn").click();
    await until(() => $(w, "svTitle"), "save dialog");
    check("dialog suggests a name from the active filters", $(w, "svTitle").value.length > 0 && $(w, "svTitle").value !== "Whole dataset", $(w, "svTitle").value);
    $(w, "svTitle").value = "My <b>North</b> view"; $(w, "svNotes").value = "for the viva";
    $(w, "svSave").click();
    await until(() => toasts(w).some((t) => /View saved to My Library/.test(t)), "view saved toast");
    check("view saved and dialog closed", !$(w, "svTitle") && toasts(w).some((t) => /rows\)/.test(t)));

    console.log("\n== Library page");
    $(w, "navLibrary").click();
    await until(() => w.document.querySelector("#libList .lib-card"), "library card");
    const card = w.document.querySelector("#libList .lib-card");
    check("one dataset card with name, revenue and health score", /synthetic/i.test(card.textContent) && /19\.4M|19,352|19\.35M/.test(card.textContent) && card.querySelector(".health b").textContent.length > 0, card.textContent.slice(0, 200));
    check("5 summary tiles; saved analyses = 2", w.document.querySelectorAll("#page-library .stat").length === 5 && /2\s*Saved analyses/.test($(w, "page-library").querySelectorAll(".stat")[2].textContent.replace(/\s+/g, " ")), [...w.document.querySelectorAll(".stat")].map((s) => s.textContent).join("|"));
    check("card buttons have accessible names", [...card.querySelectorAll("button")].every((b) => (b.textContent.trim() || b.getAttribute("aria-label"))));

    console.log("\n== Details dialog + Verify with SQL");
    card.querySelector('[data-act="details"]').click();
    await until(() => w.document.querySelector(".dlg.wide"), "details dialog");
    const dlg = w.document.querySelector(".dlg");
    check("details list both saved analyses, the view with its text escaped (no HTML injection)", dlg.querySelectorAll(".row-list li").length >= 2 && !dlg.querySelector("b") && /My <b>North<\/b> view/.test(dlg.textContent), dlg.textContent.slice(0, 300));
    check("details show insights and mapping", /Headlines/.test(dlg.textContent) && /revenue/.test(dlg.querySelector(".kv").textContent));
    dlg.querySelector('[data-act="verify"]').click();
    await until(() => /All 7 headline numbers/.test($(w, "verifyOut").textContent), "verify result");
    check("'Verify with SQL' shows 7 matching rows", $(w, "verifyOut").querySelectorAll("tbody tr").length === 7 && [...$(w, "verifyOut").querySelectorAll("td.ok")].length === 7);

    console.log("\n== Open a saved view restores its filters");
    dlg.querySelector('[data-act="openrun"][data-run]').click();  // first button = newest run = the saved view
    await until(() => w.document.body.dataset.page === "analysis" && w.document.querySelectorAll("#kpis .kpi").length === 6 && ev("state.sel.regions.length") === 1, "view opened");
    check("dashboard shown, region filter restored from the database", ev("state.sel.regions.length") === 1 && ev("state.datasetId") > 0, toasts(w).join("|"));
    check("mapping panel hidden after opening from the library", $(w, "mapping").classList.contains("hidden"));
    await until(() => ev("state.view && state.view.filter_info && state.view.filter_info.active"), "filter applied");
    check("filtered numbers shown (fewer rows than the whole file)", ev("state.view.filter_info.rows_filtered") < ev("state.view.filter_info.rows_total"));

    console.log("\n== SQL Explorer");
    $(w, "navSql").click();
    await until(() => w.document.querySelectorAll("#sqlList button").length >= 25, "query list");
    check("28 ready-made queries grouped by topic", w.document.querySelectorAll("#sqlList button").length === 28 && w.document.querySelectorAll("#sqlList h5").length >= 5);
    check("first query is shown with explanation and highlighted SQL", /Headline KPIs/.test($(w, "sqlMain").textContent) && $(w, "sqlMain").querySelectorAll(".sql-code .k").length > 3);
    w.document.querySelector('#sqlList [data-q="top_products"]').click();
    check("choosing a query shows its concepts (JOIN ...)", [...w.document.querySelectorAll("#sqlMain .tag")].some((t) => t.textContent === "JOIN"));
    $(w, "sqlRun").click();
    await until(() => w.document.querySelectorAll("#sqlResult tbody tr").length === 10, "10 result rows");
    check("running a query shows a result table and timing", /10 rows in \d+ ms/.test($(w, "sqlMeta").textContent) && /Office Chair/.test($(w, "sqlResult").textContent));
    w.document.querySelector('#sqlList [data-q="rollup"]').click(); $(w, "sqlRun").click();
    await until(() => w.document.querySelector("#sqlResult td.nul"), "NULL cells");
    check("NULL values (ROLLUP subtotals) are displayed as NULL", /NULL/.test($(w, "sqlResult").textContent));
    w.document.querySelector('#sqlList [data-q="call_procedure"]').click(); $(w, "sqlRun").click();
    await until(() => w.document.querySelectorAll("#sqlResult tbody tr").length === 5, "procedure rows");
    check("stored function result displayed", /revenue_rank/.test($(w, "sqlResult").textContent));
    check("highlighter escapes HTML in code", ev(`highlightSql("SELECT '<img src=x onerror=1>' -- <b>")`).indexOf("<img") === -1);

    console.log("\n== Database design tab");
    w.document.querySelector('#sqlTabs [data-tab="schema"]').click();
    await until(() => w.document.querySelectorAll("#sqlPaneSchema .schema-card").length === 16, "schema cards");
    check("16 table cards with columns, PK/FK badges and your row counts", w.document.querySelectorAll(".key.pk").length >= 16 && w.document.querySelectorAll(".key.fk").length >= 15 && /sales/.test($(w, "sqlPaneSchema").textContent));
    check("ER diagram image is present", !!w.document.querySelector('#sqlPaneSchema img[src="/img/er-diagram.svg"]'));
    check("views, routines and triggers are listed", /v_product_performance/.test($(w, "sqlPaneSchema").textContent) && /fn_delete_dataset/.test($(w, "sqlPaneSchema").textContent) && /trg_datasets_after_delete/.test($(w, "sqlPaneSchema").textContent));

    console.log("\n== XSS, rename, delete");
    await _fetch(BASE + "/api/library/" + ev("state.datasetId") + "/rename", { method: "POST", headers: { "Content-Type": "application/json", Cookie: COOKIE }, body: JSON.stringify({ name: '<img src=x onerror="window.__xss=1">Evil' }) });
    $(w, "navLibrary").click();
    await until(() => w.document.querySelector("#libList .lib-card") && /Evil/.test($(w, "libList").textContent), "renamed card");
    check("a hostile dataset name is shown as text, never as HTML", !w.document.querySelector("#libList img") && !w.__xss && /<img src=x/.test($(w, "libList").textContent));
    w.document.querySelector('#libList [data-act="rename"]').click();
    await until(() => $(w, "rnName"), "rename dialog");
    $(w, "rnName").value = "Quarterly sales"; $(w, "rnSave").click();
    await until(() => /Quarterly sales/.test($(w, "libList").textContent), "rename applied");
    check("rename dialog saves to the database and refreshes the card", true);
    w.document.querySelector('#libList [data-act="delete"]').click();
    await until(() => $(w, "dlYes"), "delete dialog");
    check("delete asks for confirmation and names what will be lost", /sales rows/.test(w.document.querySelector(".dlg").textContent) && /fn_delete_dataset/.test(w.document.querySelector(".dlg").textContent));
    $(w, "dlYes").click();
    await until(() => w.document.querySelector("#page-library .lib-empty"), "empty after delete");
    check("after deleting, the library is empty again and Save view is disabled", $(w, "saveViewBtn").disabled === true);
    const left = await H.db.one("SELECT (SELECT COUNT(*) FROM sales) s, (SELECT COUNT(*) FROM datasets) d");
    check("PostgreSQL really has no rows left", left.s === 0 && left.d === 0, JSON.stringify(left));
    check("no script errors during the whole session", errors.length === 0, errors.join(" | "));
    w.close();
  } catch (e) {
    check("UI library test completed without crashing", false, e.stack || e);
  } finally {
    children.forEach((c) => { try { c.kill(); } catch (e) { /* gone */ } });
    await H.db.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();

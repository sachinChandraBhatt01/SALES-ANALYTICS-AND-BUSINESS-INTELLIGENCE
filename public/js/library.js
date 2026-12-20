"use strict";
// library.js - "My Library" (saved datasets, saved analyses, reports) and the "SQL Explorer".
// Loaded after app.js and account.js; re-uses their helpers ($, esc, fmt, ic, toast, api, postJson, openDialog ...).
// All data comes from the PostgreSQL-backed API (/api/library/..., /api/sql/...). Nothing is calculated here.

const lib = { data: null, sql: { queries: null, groups: null, current: null, dataset: null, tab: "queries", schema: null, ready: false } };
const PAGE_TITLES = { library: "My Library", sql: "SQL Explorer" };

// small helpers
const healthClass = (s) => (s == null ? "na" : s >= 75 ? "ok" : s >= 50 ? "warn" : "err");
const money = (n) => (n == null ? "n/a" : fmtC(n));
const fileSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");
const ago = (iso) => (iso ? timeAgo(iso) : "never");
function busy(btn, on) { if (!btn) return; btn.disabled = on; btn.classList.toggle("busy", on); }
function describeFilters(f) {
  const parts = [];
  if (f.date_from || f.date_to) parts.push(`${f.date_from || "start"} to ${f.date_to || "end"}`);
  for (const k of ["products", "categories", "regions"]) if (f[k].length) parts.push(f[k].slice(0, 2).join(", ") + (f[k].length > 2 ? ` +${f[k].length - 2}` : ""));
  return parts.join(" | ");
}

// page switching
function showPage(name) {
  document.body.dataset.page = name;
  document.querySelectorAll("[data-page-link]").forEach((a) => (a.dataset.pageLink === name ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  if (name !== "analysis") document.querySelectorAll("#sideNav a.active").forEach((a) => a.classList.remove("active"));
  $("pageTitle").textContent = PAGE_TITLES[name] || (state.base ? "Sales dashboard" : "Smart Sales Data Analytics");
  if (name === "library") loadLibrary();
  if (name === "sql") initSql();
}

// My library
async function loadLibrary() {
  const root = $("page-library");
  if (!lib.data) root.innerHTML = `<div class="page-hero"><div><h2>My Library</h2><p class="muted"><span class="spinner inline" role="status" aria-label="Loading"></span> Loading your saved analyses from the database...</p></div></div>`;
  try { lib.data = await api("/api/library"); renderLibrary(); }
  catch (e) {
    root.innerHTML = `<div class="page-hero"><div><h2>My Library</h2></div></div><div class="msg error" role="alert">${esc(e.message)}</div><div class="btn-row"><button class="btn" id="libRetry" type="button">Try again</button></div>`;
    $("libRetry").addEventListener("click", loadLibrary);
  }
}

function cardHtml(d) {
  const hc = healthClass(d.health);
  const range = d.dateFrom && d.dateTo ? `${d.dateFrom} to ${d.dateTo}` : null;
  return `<article class="card lib-card" data-id="${d.id}">
    <div class="lib-top">
      <div><h3>${esc(d.name)}</h3>
        <div class="lib-tags"><span class="tag ${d.source === "sample" ? "" : "accent"}">${d.source === "sample" ? "Sample data" : "Your upload"}</span><span class="tag">${fmt(d.rowsAnalyzed)} rows</span>${range ? `<span class="tag">${esc(range)}</span>` : ""}<span class="tag">${fmt(d.runCount)} saved ${d.runCount === 1 ? "analysis" : "analyses"}</span></div></div>
      <div class="health ${hc}" style="--p:${d.health == null ? 0 : d.health}" role="img" aria-label="Business health score ${d.health == null ? "not available" : fmt(d.health, 0) + " out of 100"}" title="Business health score (0-100)"><b>${d.health == null ? "-" : fmt(d.health, 0)}</b></div>
    </div>
    <dl class="lib-metrics">
      <div><dt>Revenue</dt><dd>${esc(money(d.revenue))}</dd></div><div><dt>Orders</dt><dd>${fmt(d.orders)}</dd></div>
      <div><dt>Margin</dt><dd>${d.margin == null ? "n/a" : fmt(d.margin, 1) + "%"}</dd></div><div><dt>Customers</dt><dd>${d.customers == null ? "n/a" : fmt(d.customers)}</dd></div>
    </dl>
    <p class="lib-meta">Saved ${esc(ago(d.createdAt))} &middot; opened ${esc(ago(d.lastOpenedAt))} &middot; ${fmt(d.reportCount)} reports</p>
    <div class="lib-actions">
      <button class="btn primary" type="button" data-act="open">${ic("grid", "sm")}Open dashboard</button>
      <button class="btn" type="button" data-act="details">${ic("info", "sm")}Details</button>
      <button class="btn" type="button" data-act="rename" aria-label="Rename ${esc(d.name)}" title="Rename">${ic("edit", "sm")}</button>
      <button class="btn danger" type="button" data-act="delete" aria-label="Delete ${esc(d.name)}" title="Delete">${ic("trash", "sm")}</button>
    </div></article>`;
}

function renderLibrary() {
  const { stats, datasets } = lib.data;
  const st = (v, label) => `<div class="stat"><b>${fmt(v)}</b><span>${label}</span></div>`;
  $("page-library").innerHTML = `
    <div class="page-hero"><div><h2>My Library</h2><p class="muted">Every analysis is saved in your PostgreSQL database. Open it again whenever you like - nothing needs to be uploaded twice.</p></div>
      <span class="db-pill">${ic("db")} Stored in PostgreSQL</span></div>
    <div class="stat-row">${st(stats.datasets, "Datasets")}${st(stats.rowsStored, "Sales rows stored")}${st(stats.analyses, "Saved analyses")}${st(stats.reports, "Reports kept")}</div>
    ${datasets.length ? `<div class="lib-grid" id="libList">${datasets.map(cardHtml).join("")}</div>`
      : `<div class="card lib-empty">${ic("folder")}<h3>Your library is empty</h3><p class="muted">Upload a sales file or load a sample and click <strong>Analyze data</strong>. It is saved here automatically.</p>
         <div class="btn-row"><button class="btn primary" type="button" id="libGoUpload">${ic("upload", "sm")}Upload a file</button></div></div>`}`;
  const go = $("libGoUpload"); if (go) go.addEventListener("click", () => { showPage("analysis"); $("upload").scrollIntoView({ behavior: "smooth" }); });
  const list = $("libList");
  if (list) list.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    const id = Number(b.closest(".lib-card").dataset.id), d = lib.data.datasets.find((x) => x.id === id); if (!d) return;
    if (b.dataset.act === "open") openDataset(id, null, b);
    else if (b.dataset.act === "details") openDetails(id, b);
    else if (b.dataset.act === "rename") renameDialog(d, b);
    else if (b.dataset.act === "delete") deleteDialog(d, b);
  });
}

// Rebuild a saved dataset from PostgreSQL and show its dashboard (optionally restoring the filters of a saved view).
async function openDataset(id, runId, btn) {
  busy(btn, true);
  toast("Opening from the database...", "info", 2000);
  try {
    const r = await postJson(`/api/library/${id}/open`, runId ? { runId } : {});
    state.fileId = null; state.profile = null;
    showEl("mapping", false);
    enterDashboard(r, r.restore_filters || null);
    toast(r.restore_filters ? "Saved view opened with its filters." : "Opened from your library.", "success", 3000);
  } catch (e) { toast(e.message, "error", 8000); }
  finally { busy(btn, false); }
}

// dialogs
function renameDialog(d, opener) {
  const dlg = openDialog("Rename dataset", `<div class="field"><label for="rnName">Name</label><input id="rnName" maxlength="150" value="${esc(d.name)}"></div>
    <div id="rnMsg" class="msg hidden"></div><div class="btn-row"><button class="btn primary" id="rnSave" type="button">Save name</button><button class="btn" id="rnCancel" type="button">Cancel</button></div>`, opener);
  const save = async () => {
    const name = $("rnName").value.trim(); if (!name) return showMsg("rnMsg", "Please enter a name.");
    busy($("rnSave"), true);
    try { await postJson(`/api/library/${d.id}/rename`, { name }); closeDialog(opener); toast("Renamed.", "success", 2500); loadLibrary(); }
    catch (e) { showMsg("rnMsg", e.message); busy($("rnSave"), false); }
  };
  $("rnSave").addEventListener("click", save);
  $("rnName").addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
  $("rnCancel").addEventListener("click", () => closeDialog(opener));
}

function deleteDialog(d, opener) {
  openDialog("Delete this dataset?", `<p>You are about to delete <strong>${esc(d.name)}</strong> with its ${fmt(d.rowsAnalyzed)} sales rows, ${fmt(d.runCount)} saved analyses and ${fmt(d.reportCount)} reports.</p>
    <p class="muted small">This runs the stored function <code>fn_delete_dataset</code> in PostgreSQL and cannot be undone.</p>
    <div id="dlMsg" class="msg hidden"></div><div class="btn-row"><button class="btn danger" id="dlYes" type="button">${ic("trash", "sm")}Delete permanently</button><button class="btn" id="dlNo" type="button">Keep it</button></div>`, opener);
  $("dlNo").addEventListener("click", () => closeDialog(opener)); $("dlNo").focus();
  $("dlYes").addEventListener("click", async () => {
    busy($("dlYes"), true);
    try {
      await api(`/api/library/${d.id}`, { method: "DELETE" });
      if (state.datasetId === d.id) { state.datasetId = null; $("saveViewBtn").disabled = true; }
      closeDialog(); toast("Dataset deleted.", "success", 3000); loadLibrary();
    } catch (e) { showMsg("dlMsg", e.message); busy($("dlYes"), false); }
  });
}

async function openDetails(id, opener) {
  let d;
  try { d = await api(`/api/library/${id}`); } catch (e) { return toast(e.message, "error", 7000); }
  const ds = d.dataset, list = (arr) => (arr && arr.length ? `<ul>${arr.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : `<p class="muted small">None.</p>`);
  const mapRows = Object.entries(d.mapping).map(([k, v]) => `<dt>${esc(k.replace("_", " "))}</dt><dd>${esc(v)}</dd>`).join("");
  const runs = d.runs.map((r) => `<li class="row-item"><div class="grow"><strong>${esc(r.title)}</strong>
      <span class="sub">${r.type === "initial" ? "First analysis" : "Saved view"} &middot; ${fmt(r.rowsInView)} rows &middot; revenue ${esc(money(r.revenue))}${r.margin == null ? "" : " &middot; margin " + fmt(r.margin, 1) + "%"}${r.health == null ? "" : " &middot; health " + fmt(r.health, 0)} &middot; ${esc(fullTime(r.createdAt))}</span>
      ${r.notes ? `<span class="sub">${esc(r.notes)}</span>` : ""}</div>
      <div class="acts"><button class="btn sm primary" type="button" data-act="openrun" data-run="${r.id}">Open</button>${r.type === "saved_view" ? `<button class="btn sm danger" type="button" data-act="delrun" data-run="${r.id}" aria-label="Delete saved view ${esc(r.title)}">${ic("trash", "sm")}</button>` : ""}</div></li>`).join("");
  const reports = d.reports.length ? d.reports.map((r) => `<li class="row-item"><div class="grow"><strong>${r.type === "pdf" ? "PDF business report" : "Excel workbook"}</strong><span class="sub">${esc(fileSize(r.size))} &middot; ${esc(fullTime(r.createdAt))}${r.filters ? " &middot; " + esc(r.filters) : ""}</span></div>
      <div class="acts"><button class="btn sm" type="button" data-act="dlreport" data-rep="${r.id}">${ic("download", "sm")}Download</button><button class="btn sm danger" type="button" data-act="delreport" data-rep="${r.id}" aria-label="Delete report">${ic("trash", "sm")}</button></div></li>`).join("")
    : `<li class="muted small">No reports yet. Use <strong>PDF report</strong> or <strong>More &rarr; Excel</strong> on the dashboard; a copy is kept here.</li>`;

  const dlg = openDialog(ds.name, `
    <h4>Overview</h4>
    <div class="lib-tags"><span class="tag">${fmt(ds.rowsUploaded)} rows uploaded</span><span class="tag ok">${fmt(ds.rowsAnalyzed)} rows stored after cleaning</span>
      ${d.dataQuality ? `<span class="tag ${d.dataQuality.after >= 85 ? "ok" : d.dataQuality.after >= 70 ? "warn" : "err"}">Data quality ${fmt(d.dataQuality.before, 1)} &rarr; ${fmt(d.dataQuality.after, 1)}</span>` : ""}
      ${ds.dateFrom ? `<span class="tag">${esc(ds.dateFrom)} to ${esc(ds.dateTo)}</span>` : ""}</div>
    <div class="btn-row"><button class="btn primary" type="button" data-act="open">${ic("grid", "sm")}Open dashboard</button>
      <button class="btn" type="button" data-act="sql">${ic("code", "sm")}Explore with SQL</button>
      <button class="btn" type="button" data-act="verify">${ic("shield", "sm")}Verify with SQL</button>
      <button class="btn" type="button" data-act="csv">${ic("download", "sm")}Cleaned data (CSV)</button></div>
    <div id="verifyOut" class="verify"></div>
    <h4>Saved analyses (${d.runs.length})</h4><ul class="row-list">${runs}</ul>
    <h4>Key findings</h4>
    <details open><summary>Headlines (${d.insights.headlines.length})</summary>${list(d.insights.headlines)}</details>
    <details><summary>Business insights (${d.insights.findings.length})</summary>${list(d.insights.findings)}</details>
    <details><summary>Recommendations (${d.insights.recommendations.length})</summary>${list(d.insights.recommendations)}</details>
    <h4>Reports (${d.reports.length})</h4><ul class="row-list">${reports}</ul>
    <h4>Column mapping used</h4><dl class="kv">${mapRows || "<dd>-</dd>"}</dl>
    ${d.cleaning.length ? `<h4>Cleaning steps</h4>${list(d.cleaning)}` : ""}`, opener);
  dlg.classList.add("wide");
  dlg.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    const act = b.dataset.act;
    if (act === "open") { closeDialog(); openDataset(id); }
    else if (act === "openrun") { closeDialog(); openDataset(id, Number(b.dataset.run)); }
    else if (act === "sql") { closeDialog(); lib.sql.dataset = id; showPage("sql"); }
    else if (act === "csv") download(`/api/library/${id}/csv`);
    else if (act === "dlreport") download(`/api/library/reports/${b.dataset.rep}/download`);
    else if (act === "verify") verifyDataset(id, b);
    else if (act === "delrun" || act === "delreport") {
      busy(b, true);
      try { await api(act === "delrun" ? `/api/library/runs/${b.dataset.run}` : `/api/library/reports/${b.dataset.rep}`, { method: "DELETE" }); closeDialog(); toast("Deleted.", "success", 2500); loadLibrary(); openDetails(id, opener); }
      catch (err) { toast(err.message, "error", 6000); busy(b, false); }
    }
  });
}

async function verifyDataset(id, btn) {
  busy(btn, true);
  try {
    const v = await api(`/api/library/${id}/verify`);
    $("verifyOut").innerHTML = `<div class="msg ${v.allMatch ? "info" : "error"}" role="status">${v.allMatch ? `All ${v.checks.length} headline numbers calculated by PostgreSQL from the ${fmt(v.rows)} stored rows match the numbers Python calculated.` : "Some numbers differ between PostgreSQL and the stored analysis."}</div>
      <div class="scroll"><table><thead><tr><th>Measure</th><th class="num">Python (stored)</th><th class="num">SQL (live)</th><th>Match</th></tr></thead><tbody>${v.checks.map((c) =>
        `<tr><td>${esc(c.label)}</td><td class="num">${c.python == null ? "n/a" : fmt(c.python, 2)}</td><td class="num">${c.sql == null ? "n/a" : fmt(c.sql, 2)}</td><td class="${c.match ? "ok" : "bad"}">${c.match ? "&#10003;" : "&#10007;"}</td></tr>`).join("")}</tbody></table></div>`;
  } catch (e) { $("verifyOut").innerHTML = `<div class="msg error" role="alert">${esc(e.message)}</div>`; }
  finally { busy(btn, false); }
}

// save the current dashboard view
async function saveViewDialog() {
  const btn = $("saveViewBtn");
  if (!state.datasetId) return toast("This analysis is not stored in the database, so it cannot be saved as a view.", "warn", 6000);
  await settle();
  const f = currentFilters(), desc = describeFilters(f);
  openDialog("Save this view", `<p class="muted small">Stores the current filters, the headline numbers and the findings for these rows in your PostgreSQL database. You can re-open it from My Library at any time.</p>
    <div class="field"><label for="svTitle">Name</label><input id="svTitle" maxlength="150" value="${esc(desc ? desc.slice(0, 100) : "Whole dataset")}"></div>
    <div class="field"><label for="svNotes">Notes (optional)</label><textarea id="svNotes" maxlength="1000" placeholder="What is this view about?"></textarea></div>
    <div id="svMsg" class="msg hidden"></div><div class="btn-row"><button class="btn primary" id="svSave" type="button">${ic("save", "sm")}Save view</button><button class="btn" id="svCancel" type="button">Cancel</button></div>`, btn);
  $("svCancel").addEventListener("click", () => closeDialog(btn));
  const save = async () => {
    busy($("svSave"), true);
    try {
      const r = await postJson("/api/library/save-view", { reportFile: state.report, filters: f, title: $("svTitle").value, notes: $("svNotes").value });
      closeDialog(btn); lib.data = null;
      toast(`View saved to My Library (${fmt(r.rows_in_view)} rows).`, "success", 4000);
    } catch (e) { showMsg("svMsg", e.message); busy($("svSave"), false); }
  };
  $("svSave").addEventListener("click", save);
  $("svTitle").addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
}

// Sql explorer
const SQL_KEYWORDS = new Set(("SELECT FROM WHERE GROUP BY ORDER HAVING LIMIT JOIN LEFT RIGHT INNER OUTER ON AS AND OR NOT IN IS NULL EXISTS BETWEEN CASE WHEN THEN ELSE END DISTINCT " +
  "UNION ALL WITH OVER PARTITION ROWS PRECEDING CURRENT ROW ROLLUP DESC ASC CALL INSERT UPDATE DELETE SET USE UNBOUNDED").split(" "));
function highlightSql(sql) {
  return String(sql).replace(/(--[^\n]*)|('(?:[^']|'')*')|(@\w+)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z_0-9]*\b)(\s*\()?|([\s\S])/g, (m, com, str, vr, num, word, paren, other) => {
    if (com) return `<span class="c">${esc(com)}</span>`;
    if (str) return `<span class="s">${esc(str)}</span>`;
    if (vr) return `<span class="v">${esc(vr)}</span>`;
    if (num) return `<span class="n">${esc(num)}</span>`;
    if (word) { const k = SQL_KEYWORDS.has(word.toUpperCase()); return (k ? `<span class="k">${esc(word)}</span>` : paren ? `<span class="f">${esc(word)}</span>` : esc(word)) + esc(paren || ""); }
    return esc(other);
  });
}

async function initSql() {
  const root = $("page-sql"), S = lib.sql;
  if (!S.ready) {
    root.innerHTML = `<div class="page-hero"><div><h2>SQL Explorer</h2><p class="muted">Real PostgreSQL queries running on <strong>your</strong> data. Read the SQL, see what it answers, run it. All queries are read-only.</p></div>
      <div class="seg" id="sqlTabs" role="group" aria-label="SQL Explorer view"><button type="button" data-tab="queries" aria-pressed="true">Queries</button><button type="button" data-tab="schema" aria-pressed="false">Database design</button></div></div>
      <div id="sqlPaneQueries"></div><div id="sqlPaneSchema" class="hidden"></div>`;
    $("sqlTabs").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) sqlTab(b.dataset.tab); });
    S.ready = true;
  }
  const pane = $("sqlPaneQueries");
  pane.innerHTML = `<p class="muted"><span class="spinner inline" role="status" aria-label="Loading"></span> Loading...</p>`;
  try {
    if (!S.queries) { const q = await api("/api/sql/queries"); S.queries = q.queries; S.groups = q.groups; }
    lib.data = await api("/api/library");
  } catch (e) { pane.innerHTML = `<div class="msg error" role="alert">${esc(e.message)}</div>`; return; }
  const ds = lib.data.datasets;
  if (!ds.length) { pane.innerHTML = `<div class="card lib-empty">${ic("db")}<h3>No data to query yet</h3><p class="muted">The SQL queries run on your saved datasets. Analyze a file first (or load a sample); it is stored in PostgreSQL automatically.</p><div class="btn-row"><button class="btn primary" id="sqlGoUpload" type="button">${ic("upload", "sm")}Upload a file</button></div></div>`;
    $("sqlGoUpload").addEventListener("click", () => { showPage("analysis"); $("upload").scrollIntoView({ behavior: "smooth" }); }); return; }
  if (!ds.some((d) => d.id === S.dataset)) S.dataset = ds[0].id;
  if (!S.current) S.current = S.queries[0].id;
  pane.innerHTML = `<div class="sql-bar"><div><label for="sqlDataset">Dataset to query</label><select id="sqlDataset">${ds.map((d) => `<option value="${d.id}" ${d.id === S.dataset ? "selected" : ""}>${esc(d.name)} (#${d.id}, ${fmt(d.rowsAnalyzed)} rows)</option>`).join("")}</select></div>
      <span class="muted small">${S.queries.length} ready-made queries &middot; every one is explained</span></div>
    <div class="sql-layout"><nav class="sql-list" id="sqlList" aria-label="Queries"></nav><section class="card sql-main" id="sqlMain" aria-live="polite"></section></div>`;
  $("sqlDataset").addEventListener("change", (e) => { S.dataset = Number(e.target.value); $("sqlResult").innerHTML = ""; $("sqlMeta").textContent = ""; });
  $("sqlList").innerHTML = Object.entries(S.groups).map(([g, label]) => {
    const items = S.queries.filter((q) => q.group === g); if (!items.length) return "";
    return `<h5>${esc(label)}</h5>` + items.map((q) => `<button type="button" data-q="${esc(q.id)}">${esc(q.title)}</button>`).join("");
  }).join("");
  $("sqlList").addEventListener("click", (e) => { const b = e.target.closest("[data-q]"); if (b) { S.current = b.dataset.q; renderQuery(); } });
  renderQuery();
  if (S.tab === "schema") sqlTab("schema");
}

function renderQuery() {
  const S = lib.sql, q = S.queries.find((x) => x.id === S.current) || S.queries[0];
  document.querySelectorAll("#sqlList button").forEach((b) => b.setAttribute("aria-current", String(b.dataset.q === q.id)));
  $("sqlMain").innerHTML = `<h3>${esc(q.title)}</h3><p class="sql-q">${esc(q.question)}</p>
    <div class="lib-tags">${q.concepts.map((c) => `<span class="tag accent">${esc(c)}</span>`).join("")}</div>
    <p class="sql-explain gap-top">${esc(q.explain)}</p>
    <pre class="sql-code" tabindex="0" aria-label="SQL code"><code>${highlightSql(q.sql)}</code></pre>
    <div class="sql-actions"><button class="btn primary" type="button" id="sqlRun">${ic("play", "sm")}Run query</button><button class="btn" type="button" id="sqlCopy">${ic("copy", "sm")}Copy SQL</button><span class="sql-meta" id="sqlMeta"></span></div>
    <div id="sqlResult" class="sql-result-wrap"></div>`;
  $("sqlRun").addEventListener("click", runQuery);
  $("sqlCopy").addEventListener("click", async () => {
    const text = `SET @dataset_id = ${S.dataset};\n${q.sql}`;
    try { await navigator.clipboard.writeText(text); toast("SQL copied. Paste it into psql or pgAdmin.", "success", 3000); } catch (e) { toast("Could not copy automatically. Select the code and press Ctrl+C.", "warn", 5000); }
  });
}

async function runQuery() {
  const S = lib.sql, btn = $("sqlRun");
  busy(btn, true); $("sqlMeta").textContent = "Running...";
  try {
    const r = await postJson("/api/sql/run", { datasetId: S.dataset, queryId: S.current });
    $("sqlMeta").textContent = `${fmt(r.rowCount)} row${r.rowCount === 1 ? "" : "s"}${r.truncated ? " (first 500 shown)" : ""} in ${r.ms} ms`;
    const isNum = r.columns.map((_, i) => r.rows.some((row) => typeof row[i] === "number"));
    $("sqlResult").innerHTML = r.rows.length ? `<div class="sql-result"><table><thead><tr>${r.columns.map((c, i) => `<th class="${isNum[i] ? "num" : ""}">${esc(c)}</th>`).join("")}</tr></thead><tbody>${
      r.rows.map((row) => `<tr>${row.map((v, i) => v == null ? `<td class="nul">NULL</td>` : `<td class="${isNum[i] ? "num" : ""}">${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      : `<p class="muted">The query ran but returned no rows for this dataset.</p>`;
  } catch (e) { $("sqlMeta").textContent = ""; $("sqlResult").innerHTML = `<div class="msg error" role="alert">${esc(e.message)}</div>`; }
  finally { busy(btn, false); }
}

function sqlTab(tab) {
  const S = lib.sql; S.tab = tab;
  document.querySelectorAll("#sqlTabs button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tab === tab)));
  showEl("sqlPaneQueries", tab === "queries"); showEl("sqlPaneSchema", tab === "schema");
  if (tab === "schema") loadSchema();
}

async function loadSchema() {
  const pane = $("sqlPaneSchema"), S = lib.sql;
  if (S.schema) return renderSchema(S.schema);
  pane.innerHTML = `<p class="muted"><span class="spinner inline" role="status" aria-label="Loading"></span> Reading the database design...</p>`;
  try { S.schema = await api("/api/sql/schema"); renderSchema(S.schema); }
  catch (e) { pane.innerHTML = `<div class="msg error" role="alert">${esc(e.message)}</div>`; }
}

function renderSchema(s) {
  const tag = (c) => (c.key === "PRI" ? `<span class="key pk">PK</span>` : "") + (c.references ? `<span class="key fk" title="references ${esc(c.references)}">FK</span>` : "") + (c.key === "UNI" ? `<span class="key uq">UQ</span>` : "");
  $("sqlPaneSchema").innerHTML = `
    <div class="card"><h3>${ic("db", "sm")} Database <code>${esc(s.database)}</code></h3>
      <div class="lib-tags"><span class="tag accent">${s.tables.length} tables</span><span class="tag accent">${s.views.length} views</span><span class="tag accent">${s.routines.length} stored routines</span><span class="tag accent">${s.triggers.length} triggers</span></div>
      <p class="muted small gap-top">A <strong>star schema</strong>: the big fact table <code>sales</code> holds one row per sale and points to small dimension tables (<code>products</code>, <code>categories</code>, <code>regions</code>, <code>customers</code>). Foreign keys with <code>ON DELETE CASCADE</code> keep everything consistent.</p>
      <div class="er-box"><img src="/img/er-diagram.svg" alt="Entity relationship diagram of the database" loading="lazy"></div>
      <h4>Views</h4><div class="obj-list">${s.views.map((v) => `<span class="tag">${esc(v)}</span>`).join("")}</div>
      <h4>Stored routines</h4><div class="obj-list">${s.routines.map((r) => `<span class="tag">${esc(r.type.toLowerCase())}: ${esc(r.name)}</span>`).join("")}</div>
      <h4>Triggers</h4><div class="obj-list">${s.triggers.map((t) => `<span class="tag" title="${esc(t.timing + " " + t.event + " on " + t.tableName)}">${esc(t.name)}</span>`).join("")}</div></div>
    <div class="schema-grid">${s.tables.map((t) => `<div class="card schema-card"><h4><span>${esc(t.name)}</span>${t.yourRows == null ? "" : `<span class="tag ${t.yourRows ? "accent" : ""}" title="rows that belong to you">${fmt(t.yourRows)} rows</span>`}</h4>
      <p class="cmt">${esc(t.comment)}</p><div class="scroll"><table><tbody>${t.columns.map((c) => `<tr><td>${esc(c.name)}${tag(c)}</td><td class="muted">${esc(c.type)}${c.nullable ? "" : " NOT NULL"}</td></tr>`).join("")}</tbody></table></div></div>`).join("")}</div>`;
}

// wiring
function wireLibrary() {
  document.querySelectorAll("[data-page-link]").forEach((a) => a.addEventListener("click", (e) => {
    const p = a.dataset.pageLink;
    if (p !== "analysis") { e.preventDefault(); showPage(p); window.scrollTo({ top: 0 }); document.body.classList.remove("nav-open"); }
    else showPage("analysis");
  }));
  document.querySelectorAll("#navDash a").forEach((a) => a.addEventListener("click", () => showPage("analysis")));
  $("saveViewBtn").addEventListener("click", saveViewDialog);
  showPage(location.hash === "#library" ? "library" : location.hash === "#sql" ? "sql" : "analysis");
}
wireLibrary();

"use strict";
// app.js - frontend logic. Talks only to the Node.js API (/api/...). No business calculation is done here:
// when a filter changes, the browser sends the filter values and Python recalculates everything from the matching rows.

const $ = (id) => document.getElementById(id);
const state = {
  fileId: null, profile: null, report: null, datasetId: null,  // report = file name of the analysis stored on the server
  base: null,  // result for the whole file
  view: null,  // result for the rows selected by the filters (same as base when no filter)
  options: null,  // filter choices (dates, products, categories, regions)
  sel: { products: [], categories: [], regions: [] },
  charts: {}, trendKey: "monthly", seq: 0, abort: null, timer: null, pending: null,
  ctx: null,  // cross-filter context: all values of a filtered dimension (selected ones are highlighted, the rest dimmed)
  vis: {}, eff: {}, cfgs: {},  // per-visual toolbar choices, what is really drawn, and the last chart configs (for table / CSV)
  focus: null, focusReturn: null, trendShown: null, brush: null, brushed: false,
};

// helpers
// Escape text before putting uploaded-file content into HTML (prevents script injection).
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n, d = 0) => (n == null || Number.isNaN(Number(n)) ? "N/A" : Number(n).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));
const fmtC = (n) => {  // compact number for chart axes: 1.2K, 3.4M
  const v = Math.abs(n);
  if (v >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  if (v >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (v >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
  return String(Math.round(n * 100) / 100);
};
const pct = (v) => (v == null ? "N/A" : (v > 0 ? "+" : "") + fmt(v, 1) + "%");
const short = (s, n = 22) => (String(s).length > n ? String(s).slice(0, n - 1) + "…" : String(s));
const ic = (name, cls = "") => `<svg class="ic ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const showEl = (id, on) => $(id).classList.toggle("hidden", !on);
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
const merge = (a, b) => {  // deep merge for chart options
  const out = Array.isArray(a) ? a.slice() : { ...a };
  for (const k of Object.keys(b || {})) out[k] = isObj(b[k]) && isObj(out[k]) ? merge(out[k], b[k]) : b[k];
  return out;
};
const alpha = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };

function showMsg(id, text, kind = "error") {
  const el = $(id); el.textContent = text; el.className = "msg " + kind;
  el.setAttribute("role", kind === "error" ? "alert" : "status");  // errors are announced immediately by screen readers
}
function hideMsg(id) { $(id).className = "msg hidden"; }

function toast(text, kind = "info", ms = 5000) {
  const box = $("toasts");
  [...box.children].forEach((o) => { if (o.firstChild && o.firstChild.textContent === text) o.remove(); });  // same message twice -> show once
  while (box.children.length >= 3) box.firstElementChild.remove();  // never pile up more than 3
  const t = document.createElement("div");
  t.className = "toast " + kind;
  t.setAttribute("role", kind === "error" ? "alert" : "status");
  const span = document.createElement("span"); span.textContent = text;
  const x = document.createElement("button"); x.setAttribute("aria-label", "Dismiss"); x.innerHTML = ic("x", "sm");
  x.addEventListener("click", () => t.remove());
  t.append(span, x);
  $("toasts").append(t);
  if (ms) setTimeout(() => t.remove(), ms);
}

async function api(url, options) {
  let res;
  try { res = await fetch(url, options); }
  catch (e) { if (e.name === "AbortError") throw e; throw new Error("Cannot reach the server. Is it running?"); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === "auth") { location.href = "/login?expired=1&next=" + encodeURIComponent(location.pathname); throw new Error(data.error); }  // session ended -> back to sign-in
  if (!res.ok) throw new Error(data.error || "Request failed (" + res.status + ").");
  return data;
}
const postJson = (url, body, extra = {}) => api(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...extra });

function download(url, name = "") {
  const a = document.createElement("a"); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
}

// upload
async function uploadFile(file) {
  hideMsg("uploadMsg");
  const ext = file.name.toLowerCase().split(".").pop();
  if (!["csv", "xlsx"].includes(ext)) return showMsg("uploadMsg", "Please choose a .csv or .xlsx file.");
  if (file.size > 100 * 1024 * 1024) return showMsg("uploadMsg", "File is too large. Maximum size is 100 MB.");
  if (file.size === 0) return showMsg("uploadMsg", "The file is empty.");
  const fd = new FormData();
  fd.append("file", file);
  showMsg("uploadMsg", "Uploading and reading the file...", "info loading");
  $("analyzeBtn").disabled = true;  // the old column mapping must not be analysed while the new file is still being read
  try { onProfile(await api("/api/upload", { method: "POST", body: fd })); hideMsg("uploadMsg"); }
  catch (e) { showMsg("uploadMsg", e.message); }
  finally { $("analyzeBtn").disabled = false; }
}
async function useSample(which) {
  hideMsg("uploadMsg");
  $("analyzeBtn").disabled = true;
  try { onProfile(await postJson("/api/sample", { which })); }
  catch (e) { showMsg("uploadMsg", e.message); }
  finally { $("analyzeBtn").disabled = false; }
}

function onProfile(p) {
  state.fileId = p.fileId; state.profile = p; state.base = state.view = null; state.ctx = null; state.report = null; closeFocus();
  showEl("dashboard", false); showEl("navDash", false); showEl("filterbar", false); showEl("exportWrap", false); showEl("datasetChip", false);
  $("pageTitle").textContent = "Smart Sales Data Analytics";
  showEl("mapping", true);
  $("fileInfo").textContent = `File: ${p.originalName} - ${fmt(p.rows)} rows, ${p.columns.length} columns.`;
  $("profileStats").innerHTML =
    `<span class="chip">Duplicate rows: ${fmt(p.duplicate_rows)}</span>` +
    p.columns.filter((c) => c.missing > 0).map((c) => `<span class="chip">${esc(c.name)}: ${fmt(c.missing)} missing</span>`).join("") +
    (p.columns.every((c) => c.missing === 0) ? `<span class="chip">No missing values</span>` : "");
  const cols = p.columns.map((c) => c.name);
  $("previewTable").innerHTML =
    "<thead><tr>" + cols.map((c) => `<th>${esc(c)}</th>`).join("") + "</tr></thead><tbody>" +
    p.preview.map((r) => "<tr>" + cols.map((c) => `<td>${esc(r[c])}</td>`).join("") + "</tr>").join("") + "</tbody>";
  $("mapGrid").innerHTML = p.fields.map((f) => {
    const sel = p.suggested_mapping[f.key];
    const type = (n) => (p.columns.find((c) => c.name === n) || {}).type;
    return `<div><label for="map_${esc(f.key)}">${esc(f.label)}</label><select id="map_${esc(f.key)}" data-field="${esc(f.key)}">
      <option value="">- not available -</option>` +
      cols.map((c) => `<option value="${esc(c)}" ${c === sel ? "selected" : ""}>${esc(c)} (${esc(type(c))})</option>`).join("") +
      `</select></div>`;
  }).join("");
  document.querySelectorAll("#mapGrid select").forEach((s) => s.addEventListener("change", showMapHints));
  showMapHints();
  hideMsg("mapMsg");
  $("mapping").scrollIntoView({ behavior: "smooth" });
}

// revenue can come from three places
const canGetRevenue = (m) => !!(m.revenue || (m.quantity && m.unit_price) || (m.profit && (m.cost || (m.unit_cost && m.quantity))));

// tells the user, before analyzing, what can be worked out from the selected columns
function showMapHints() {
  const m = {};
  document.querySelectorAll("#mapGrid select").forEach((s) => { if (s.value) m[s.dataset.field] = s.value; });
  const can = [];
  const cost = m.cost || (m.unit_cost && m.quantity);
  if (!m.revenue && canGetRevenue(m)) can.push("revenue");
  if (!m.cost && m.unit_cost && m.quantity) can.push("total cost");
  if (!m.profit && cost && canGetRevenue(m)) can.push("profit");
  if (!cost && m.profit && canGetRevenue(m)) can.push("total cost");
  if (!m.unit_price && m.quantity && canGetRevenue(m)) can.push("unit price");
  if (!m.quantity && m.unit_price && m.revenue) can.push("quantity (only if it gives whole numbers)");
  $("mapHints").textContent = !canGetRevenue(m) ? "Revenue is needed: map it, or quantity and unit price, or total cost and profit."
    : can.length ? "Can be calculated from your columns: " + can.join(", ") + "." : "";
}

// analyze
async function runAnalysis() {
  hideMsg("mapMsg");
  const mapping = {};
  document.querySelectorAll("#mapGrid select").forEach((s) => { if (s.value) mapping[s.dataset.field] = s.value; });
  const used = Object.values(mapping);
  if (new Set(used).size !== used.length) return showMsg("mapMsg", "The same column is mapped to more than one field. Please map each column once.");
  if (!canGetRevenue(mapping))
    return showMsg("mapMsg", "Map a Revenue column, or Quantity and Unit price, or Total cost and Profit.");
  $("analyzeBtn").disabled = true;
  showMsg("mapMsg", "Analyzing your data. Large files can take a little while...", "info loading");
  try {
    const r = await postJson("/api/analyze", { fileId: state.fileId, mapping, removeDuplicates: $("removeDup").checked, datasetName: state.profile.originalName });
    hideMsg("mapMsg");
    enterDashboard(r);
    if (r.saved) toast("Done! The analysis is also saved in My Library.", "success", 4500);
    else if (r.saved === false) toast("Analysis is ready, but saving it failed: " + (r.save_error || "database problem"), "warn", 9000);
    else toast("Analysis is ready. Try the filters to dig into the data.", "success", 3500);
  } catch (e) { showMsg("mapMsg", e.message); }
  finally { $("analyzeBtn").disabled = false; }
}

// Show the dashboard for a finished analysis (a new one, or one re-opened from My Library).
function enterDashboard(r, restore) {
  state.base = state.view = r; state.ctx = null; state.report = r.report_file; state.options = r.filter_options;
  state.datasetId = r.dataset_id || null;  // set when the analysis is stored in PostgreSQL
  if (typeof showPage === "function") showPage("analysis");
  closeFocus();
  initFilters(r.filter_options);
  showEl("dashboard", true); showEl("navDash", true); showEl("filterbar", true); showEl("exportWrap", true);
  $("saveViewBtn").disabled = !state.datasetId;
  $("saveViewBtn").title = state.datasetId ? "Save the current filters and numbers to My Library (stored in PostgreSQL)" : "This analysis is not stored in the database, so it cannot be saved as a view.";
  $("datasetChip").textContent = r.dataset_name; showEl("datasetChip", true);
  $("pageTitle").textContent = "Sales dashboard";
  if (window.matchMedia("(max-width: 680px)").matches) { $("fbBody").classList.add("collapsed"); $("fbToggle").setAttribute("aria-expanded", "false"); }
  if (restore) applyFilters(restore); else showView();
  $("sec-overview").scrollIntoView({ behavior: "smooth" });
}

// Put saved filter values (as stored by "Save view") back into the filter bar and refresh the dashboard.
function applyFilters(f) {
  const o = state.options;
  state.sel = { products: [], categories: [], regions: [] };
  for (const k of ["products", "categories", "regions"]) {
    const allowed = new Set((o[k] && o[k].values) || []);
    state.sel[k] = (Array.isArray(f[k]) ? f[k] : []).filter((v) => allowed.has(v));  // ignore values that are no longer in the data
    if (MS[k]) MS[k].label();
  }
  if (o.date.available) { setDates(f.date_from || o.date.min, f.date_to || o.date.max); $("fPreset").value = f.date_from || f.date_to ? "custom" : "all"; }
  renderActiveChips(currentFilters()); renderCrumbs();
  clearTimeout(state.timer); state.timer = null;
  return refresh();
}

// Filters
const MS = {};  // multi-select controls by filter key

const plural = (n) => (n.endsWith("y") ? n.slice(0, -1) + "ies" : n + "s");  // category -> categories
function makeMultiSelect(key, wrapId, labelId, noun) {
  const nouns = plural(noun);
  const root = $(wrapId);
  root.innerHTML = `<button type="button" class="ms-btn" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="${labelId}"><span></span>${ic("chev", "sm")}</button>
    <div class="ms-panel hidden"><input type="text" placeholder="Search ${nouns}..." aria-label="Search ${nouns}" maxlength="80">
    <div class="ms-tools"><button type="button" data-act="all">Select shown</button><button type="button" data-act="none">Clear</button></div>
    <div class="ms-list" role="listbox" aria-multiselectable="true"></div></div>`;
  const btn = root.querySelector(".ms-btn"), panel = root.querySelector(".ms-panel"), search = panel.querySelector("input"), list = panel.querySelector(".ms-list");
  const ctl = { key, noun, values: [], truncated: false, shown: [], btn };
  const label = () => {
    const sel = state.sel[key];
    btn.firstElementChild.textContent = sel.length === 0 ? `All ${nouns}` : sel.length === 1 ? sel[0] : `${sel.length} ${nouns} selected`;
    btn.classList.toggle("on", sel.length > 0);
  };
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    ctl.shown = ctl.values.filter((v) => !q || v.toLowerCase().includes(q));
    const rows = ctl.shown.slice(0, 300);
    list.innerHTML = rows.length ? rows.map((v, i) => `<label><input type="checkbox" data-i="${i}" ${state.sel[key].includes(v) ? "checked" : ""}><span>${esc(v)}</span></label>`).join("")
      : `<div class="ms-empty">No ${noun} matches.</div>`;
    if (ctl.shown.length > 300) list.insertAdjacentHTML("beforeend", `<div class="ms-empty">Showing 300 of ${fmt(ctl.shown.length)}. Type to narrow the list.</div>`);
    else if (ctl.truncated && !q) list.insertAdjacentHTML("beforeend", `<div class="ms-empty">List limited to the first ${fmt(ctl.values.length)} values. Type to search.</div>`);
  };
  const open = (on) => { panel.classList.toggle("hidden", !on); btn.setAttribute("aria-expanded", String(on)); if (on) { search.value = ""; draw(); search.focus(); } };
  btn.addEventListener("click", () => { const willOpen = panel.classList.contains("hidden"); closeMenus(); open(willOpen); });
  search.addEventListener("input", draw);
  list.addEventListener("change", (e) => {
    const cb = e.target.closest("input[type=checkbox]"); if (!cb) return;
    const v = ctl.shown[Number(cb.dataset.i)], sel = state.sel[key];
    if (cb.checked && !sel.includes(v)) sel.push(v); else if (!cb.checked) state.sel[key] = sel.filter((x) => x !== v);
    label(); filtersChanged();
  });
  panel.querySelector(".ms-tools").addEventListener("click", (e) => {
    const act = e.target.dataset.act; if (!act) return;
    if (act === "none") state.sel[key] = [];
    else state.sel[key] = Array.from(new Set([...state.sel[key], ...ctl.shown.slice(0, 200)]));  // server accepts at most 200 values per filter
    label(); draw(); filtersChanged();
  });
  ctl.close = () => open(false); ctl.label = label; ctl.draw = draw;
  ctl.setOptions = (o, why) => {
    ctl.values = o.values || []; ctl.truncated = !!o.truncated;
    btn.disabled = !o.available;
    btn.title = o.available ? "" : why;
    if (!o.available) btn.firstElementChild.textContent = "Not in this data"; else label();
  };
  MS[key] = ctl;
}
function closeMenus() { Object.values(MS).forEach((m) => m.close()); showEl("exportMenu", false); $("exportBtn").setAttribute("aria-expanded", "false"); }

function initFilters(o) {
  state.sel = { products: [], categories: [], regions: [] };
  const caps = state.base.capabilities;
  MS.products.setOptions(o.products, caps.products.note);
  MS.categories.setOptions(o.categories, caps.categories.note);
  MS.regions.setOptions(o.regions, caps.regions.note);
  const d = o.date;
  [$("fFrom"), $("fTo"), $("fPreset")].forEach((el) => (el.disabled = !d.available));
  $("fFrom").min = $("fTo").min = d.min || ""; $("fFrom").max = $("fTo").max = d.max || "";
  $("fFrom").title = $("fTo").title = d.available ? "" : caps.trends.note;
  setDates(d.min, d.max); $("fPreset").value = "all";
  $("activeChips").innerHTML = ""; showEl("fbCount", false);
  $("rowCount").textContent = "";
}
function setDates(from, to) { $("fFrom").value = from || ""; $("fTo").value = to || ""; $("fFrom").removeAttribute("aria-invalid"); $("fTo").removeAttribute("aria-invalid"); }

// Filters exactly as they will be sent to the server. A date equal to the first/last date in the data is "no filter".
function currentFilters() {
  const d = (state.options && state.options.date) || {};
  const from = $("fFrom").value, to = $("fTo").value;
  return {
    date_from: from && from !== d.min ? from : null, date_to: to && to !== d.max ? to : null,
    products: state.sel.products.slice(), categories: state.sel.categories.slice(), regions: state.sel.regions.slice(),
  };
}
const filtersActive = (f) => !!(f.date_from || f.date_to || f.products.length || f.categories.length || f.regions.length);

function applyPreset(v) {
  const d = state.options.date; if (!d.available || v === "custom") return;
  const max = new Date(d.max + "T00:00:00Z"), iso = (x) => x.toISOString().slice(0, 10);
  let from = d.min;
  if (v === "30" || v === "90" || v === "365") { const x = new Date(max); x.setUTCDate(x.getUTCDate() - (Number(v) - 1)); from = iso(x) < d.min ? d.min : iso(x); }
  if (v === "year") { const y = `${d.max.slice(0, 4)}-01-01`; from = y < d.min ? d.min : y; }
  setDates(from, d.max);
}

function dateOk() {
  const a = $("fFrom"), b = $("fTo");
  const d = state.options.date;
  [a, b].forEach((el) => { if (el.value && d.min && el.value < d.min) el.value = d.min; if (el.value && d.max && el.value > d.max) el.value = d.max; });
  if (!a.value) a.value = d.min; if (!b.value) b.value = d.max;  // an emptied box falls back to the full range
  const bad = a.value > b.value;
  a.setAttribute("aria-invalid", String(bad)); b.setAttribute("aria-invalid", String(bad));
  if (bad) toast("The start date must be on or before the end date.", "warn");
  return !bad;
}

function renderActiveChips(f) {
  const chips = [];
  if (f.date_from || f.date_to) chips.push({ text: `Date: ${f.date_from || "start"} to ${f.date_to || "end"}`, rm: () => { setDates(state.options.date.min, state.options.date.max); $("fPreset").value = "all"; } });
  [["products", "Product"], ["categories", "Category"], ["regions", "Region"]].forEach(([k, label]) => f[k].forEach((v) =>
    chips.push({ text: `${label}: ${short(v, 28)}`, rm: () => { state.sel[k] = state.sel[k].filter((x) => x !== v); MS[k].label(); } })));
  const box = $("activeChips"); box.innerHTML = "";
  chips.forEach((c) => {
    const el = document.createElement("span"); el.className = "chip";
    const t = document.createElement("span"); t.textContent = c.text;
    const b = document.createElement("button"); b.type = "button"; b.setAttribute("aria-label", "Remove filter " + c.text); b.innerHTML = ic("x", "sm");
    b.addEventListener("click", () => { c.rm(); filtersChanged(); });
    el.append(t, b); box.append(el);
  });
  $("fbCount").textContent = String(chips.length); showEl("fbCount", chips.length > 0);
}

// Called after any filter control changes. The server is asked once the user pauses (250 ms).
function filtersChanged() {
  if (!state.base) return;
  renderActiveChips(currentFilters());
  renderCrumbs();
  clearTimeout(state.timer);
  state.timer = setTimeout(() => { state.timer = null; refresh(); }, 250);
}

function setLoading(on) {
  $("dashboard").classList.toggle("loading", on);
  showEl("fbSpin", on);
  document.querySelectorAll("#kpis .kpi").forEach((k) => k.classList.toggle("skeleton", on));
}

async function refresh() {
  const f = currentFilters();
  const seq = ++state.seq;
  if (state.abort) state.abort.abort();
  if (!filtersActive(f)) { state.view = state.base; state.ctx = null; setLoading(false); showView(); return; }  // no filter: reuse the full result, no request
  state.abort = new AbortController();
  const signal = state.abort.signal;
  setLoading(true);
  // A product / category / region selection also asks for the "context": every value of that dimension, so the charts can keep
  // showing the unselected ones dimmed. If that request fails the charts simply show the filtered values only.
  const needCtx = f.products.length || f.categories.length || f.regions.length;
  const job = (async () => {
    try {
      const [r, c] = await Promise.all([
        postJson("/api/filter", { reportFile: state.report, filters: f }, { signal }),
        needCtx ? postJson("/api/context", { reportFile: state.report, filters: f }, { signal }).then((x) => x.context || null).catch((e) => { if (e.name === "AbortError") throw e; return null; }) : null,
      ]);
      if (seq !== state.seq) return;
      state.view = r; state.ctx = c; showView();
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.seq) return;
      toast(e.message, "error", 8000);
    } finally { if (seq === state.seq) { setLoading(false); state.pending = null; } }
  })();
  state.pending = job;
  return job;
}
async function settle() {  // wait until the dashboard shows the current filters (used before exporting)
  if (state.timer) { clearTimeout(state.timer); state.timer = null; await refresh(); }
  else if (state.pending) await state.pending;
}

function resetFilters() {
  state.sel = { products: [], categories: [], regions: [] };
  Object.values(MS).forEach((m) => { m.label(); });
  setDates(state.options.date.min, state.options.date.max); $("fPreset").value = "all";
  renderActiveChips(currentFilters());
  clearTimeout(state.timer); state.timer = null;
  refresh();
}

// show the current view
function showView() {
  const r = state.view;
  const info = r.filter_info || state.base.filter_info;
  $("rowCount").textContent = info.active ? `Showing ${fmt(info.rows_filtered)} of ${fmt(info.rows_total)} rows` : `${fmt(info.rows_total)} rows (no filters)`;
  if (r.empty) {
    showEl("view", false); showEl("empty", true); $("emptyMsg").textContent = r.message || "Widen the date range or remove a filter.";
    return;
  }
  showEl("empty", false); showEl("view", true);
  renderDashboard(r);
}

// Dashboard
function deltaBadge(g, trend) {
  if (g == null) return "";
  const cls = trend === "positive" ? "up" : trend === "negative" ? "down" : "flat";
  const icon = cls === "up" ? "up" : cls === "down" ? "down" : "flat";
  return `<span class="delta ${cls}">${ic(icon)}${esc(pct(g))}</span>`;
}

// Tiny trend line under a KPI value (needs at least 3 points)
function sparkline(values) {
  const v = values.filter((x) => x != null && Number.isFinite(Number(x))).map(Number);
  if (v.length < 3) return "";
  const W = 120, H = 30, P = 3, mn = Math.min(...v), span = (Math.max(...v) - mn) || 1;
  const pts = v.map((y, i) => [P + i * (W - 2 * P) / (v.length - 1), H - P - (y - mn) / span * (H - 2 * P)]);
  const line = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)} ${H} L${pts[0][0].toFixed(1)} ${H} Z`;
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path class="sp-area" d="${area}"/><path class="sp-line" d="${line}"/></svg>`;
}

function kpiCard({ icon, tone = "", label, value, sub = "", badge = "", tip, na = false, cls = "", spark = "" }) {
  return `<div class="kpi ${cls}"><div class="kpi-top"><span class="kpi-label">${esc(label)}</span><span class="kpi-icon ${tone}">${ic(icon)}</span></div>
    <div class="kpi-value ${na ? "na-val" : ""}">${esc(value)}</div>${spark}
    <div class="kpi-sub">${badge}${badge && sub ? " " : ""}${esc(sub)}</div>
    <span class="tip" tabindex="0" role="note" aria-label="${esc(label)}: ${esc(tip)}" data-tip="${esc(tip)}" style="position:absolute;right:14px;bottom:12px">${ic("info")}</span></div>`;
}

function renderKpis(r) {
  const k = r.kpis, cmp = r.comparison, m = cmp && cmp.month, y = cmp && cmp.year;
  const mOk = !!(m && m.available);
  const change = (key) => {  // change badge for a KPI: latest complete month vs the month before it, in the selected rows
    if (!mOk) return { badge: "", why: " No comparison is shown: " + ((m && m.reason) || "a valid date column is needed.") };
    const g = m.growth[key + "_pct"];
    if (g == null) return { badge: "", why: " No % change is shown because the earlier month's value is zero or missing." };
    return { badge: deltaBadge(g, m.trend[key]), why: "", sub: `vs ${m.previous_label}` };
  };
  const base = "Calculated from the rows currently selected by the filters.";
  const chg = "The change badge compares the latest complete month in the selected rows with the month before it.";
  const rev = change("revenue"), ord = change("orders"), aov = change("aov"), pro = change("profit");
  const series = r.monthly && r.monthly.length >= 3 ? r.monthly : r.daily && r.daily.length >= 3 ? r.daily : [];  // sparklines follow the selected rows
  const sp = { revenue: sparkline(series.map((x) => x.revenue)), orders: sparkline(series.map((x) => x.orders)),
    aov: sparkline(series.map((x) => (x.orders ? x.revenue / x.orders : null))), profit: sparkline(series.map((x) => x.profit)) };
  const cards = [
    kpiCard({ icon: "money", label: "Total revenue", value: fmt(k.total_revenue), spark: sp.revenue, badge: rev.badge, sub: rev.sub || "", tip: `Sum of revenue. ${base} ${chg}${rev.why}` }),
    kpiCard({ icon: "cart", label: "Total orders", value: fmt(k.total_orders), spark: sp.orders, badge: ord.badge, sub: ord.sub || k.orders_note, tip: `Number of orders (${k.orders_note}). ${base} ${chg}${ord.why}` }),
    kpiCard({ icon: "receipt", label: "Average order value", value: fmt(k.average_order_value, 2), spark: sp.aov, badge: aov.badge, sub: aov.sub || "revenue / orders", tip: `Total revenue divided by total orders. ${base} ${chg}${aov.why}` }),
    k.total_profit != null
      ? kpiCard({ icon: "coins", tone: k.total_profit < 0 ? "err" : "ok", label: "Total profit", value: fmt(k.total_profit), spark: sp.profit, badge: pro.badge, sub: `Margin ${fmt(k.profit_margin_pct, 1)}%`, tip: `Sum of profit (mapped, or revenue minus cost). ${base} ${chg}${pro.why}` })
      : kpiCard({ icon: "coins", label: "Total profit", value: "N/A", na: true, sub: "needs a profit or cost column", tip: "The uploaded file has no profit column, and no cost column to calculate it. No profit figure is shown rather than an invented one." }),
  ];
  // Revenue growth: shown only when a real previous period exists
  if (mOk && m.growth.revenue_pct != null) {
    const g = m.growth.revenue_pct, tone = m.trend.revenue === "positive" ? "ok" : m.trend.revenue === "negative" ? "err" : "";
    const yr = y && y.available && y.growth.revenue_pct != null ? ` | year: ${pct(y.growth.revenue_pct)}` : "";
    cards.push(kpiCard({ icon: "trend", tone, label: "Revenue growth", value: pct(g), sub: `${m.current_label} vs ${m.previous_label}${yr}`,
      tip: "Revenue of the latest complete month versus the month before it, within the selected rows. Incomplete first/last months are skipped so a partial month never looks like a drop. The year figure compares like-for-like months of the latest two years." }));
  } else {
    cards.push(kpiCard({ icon: "trend", label: "Revenue growth", value: "N/A", na: true, sub: ((m && m.reason) || "needs a date column").slice(0, 80),
      tip: "Growth needs two complete months with revenue in the earlier one. " + ((m && m.reason) || "") + " Try widening the date range." }));
  }
  const dq = r.data_quality && r.data_quality.after;
  if (dq && dq.score != null) {
    const tone = dq.score >= 85 ? "ok" : dq.score >= 70 ? "warn" : "err";
    cards.push(kpiCard({ icon: "shield", tone, label: "Data quality score", value: fmt(dq.score, 1) + " / 100", sub: `${dq.band} | before cleaning ${fmt(r.data_quality.before.score, 1)}`, cls: "score",
      tip: "Score of the whole uploaded file after cleaning (missing values, duplicates, invalid dates/numbers, inconsistencies). It does not change with the filters." }));
  } else cards.push(kpiCard({ icon: "shield", label: "Data quality score", value: "N/A", na: true, sub: "could not be calculated", tip: "The data quality score could not be calculated for this file." }));
  $("kpis").innerHTML = cards.join("");
  const extra = [];
  if (k.total_quantity != null) extra.push(`Units sold: ${fmt(k.total_quantity)}`);
  if (k.unique_products != null) extra.push(`Products: ${fmt(k.unique_products)}`);
  if (k.unique_customers != null) extra.push(`Customers: ${fmt(k.unique_customers)}`);
  extra.push(`Rows in view: ${fmt((r.filter_info || {}).rows_filtered)}`);
  $("kpiExtra").innerHTML = extra.map((t) => `<span class="chip">${esc(t)}</span>`).join("");
  renderFlexible(r);
}

// extra metrics (follow the filters) and where each field came from (whole file)
function renderFlexible(r) {
  const list = r.extra_metrics || [];
  const show = (m) => m.kind === "percent" ? fmt(m.value, 1) + "%" : fmt(m.value, m.kind === "count" ? 0 : 2);
  $("extraMetrics").innerHTML = list.map((m) => `<div class="metric"><span>${esc(m.label)}</span><strong>${esc(show(m))}</strong><small>${esc(m.how)}</small></div>`).join("");
  showEl("extraBox", list.length > 0);
  const sources = ((state.base && state.base.quality) || {}).field_sources || [];
  const names = { file: "From file", filled: "File + calculated", calculated: "Calculated", missing: "Not available" };
  $("sourceTable").innerHTML = "<thead><tr><th>Field</th><th>Status</th><th>Details</th></tr></thead><tbody>" +
    sources.map((s) => `<tr><td>${esc(s.label)}</td><td><span class="src-tag ${esc(s.status)}">${esc(names[s.status] || s.status)}</span></td><td>${esc(s.detail)}</td></tr>`).join("") + "</tbody>";
  showEl("sourceBox", sources.length > 0);
}

function renderDashboard(r) {
  $("rangeInfo").textContent = r.kpis.date_from ? `Data from ${r.kpis.date_from} to ${r.kpis.date_to}` : "No date column mapped, so time trends are not available.";
  $("notices").innerHTML = Object.entries(r.capabilities).filter(([key, v]) => !v.available && key !== "customers").map(([, v]) => `<div class="notice">${esc(v.note)}</div>`).join("");
  renderKpis(r);
  drawCharts(r);

  $("insights").innerHTML = r.insights.map((t) => `<li>${esc(t)}</li>`).join("");
  $("recs").innerHTML = r.recommendations.length ? r.recommendations.map((t) => `<li>${esc(t)}</li>`).join("") : "<li>No recommendations could be generated from the available columns.</li>";

  if (r.products) {
    const hasP = r.products[0] && r.products[0].profit != null;
    $("productTable").innerHTML = `<thead><tr><th>Product</th><th class="num">Revenue</th><th class="num">Share %</th>${hasP ? '<th class="num">Profit</th><th class="num">Margin %</th>' : ""}</tr></thead><tbody>` +
      r.products.map((p) => `<tr${rowAttrs("products", p.name)}><td>${esc(p.name)}</td><td class="num">${fmt(p.revenue)}</td><td class="num">${fmt(p.share_pct, 1)}</td>${hasP ? `<td class="num">${fmt(p.profit)}</td><td class="num">${fmt(p.margin_pct, 1)}</td>` : ""}</tr>`).join("") + "</tbody>";
  } else $("productTable").innerHTML = `<tbody><tr><td class="na">Not available: ${esc(r.capabilities.products.note)}</td></tr></tbody>`;

  if (r.regions) {
    const hasP = r.regions[0] && r.regions[0].profit != null;
    $("regionTable").innerHTML = tbl(["#Rank", "Region", "#Revenue", "#Share %"].concat(hasP ? ["#Profit", "#Margin %"] : []),
      r.regions.slice(0, 50).map((x, i) => `<tr${rowAttrs("regions", x.name)}><td class="num">${i + 1}</td><td>${esc(x.name)}</td><td class="num">${fmt(x.revenue)}</td><td class="num">${fmt(x.share_pct, 1)}</td>${hasP ? `<td class="num">${fmt(x.profit)}</td><td class="num">${fmt(x.margin_pct, 1)}</td>` : ""}</tr>`));
  } else $("regionTable").innerHTML = `<tbody><tr><td class="na">Not available: ${esc(r.capabilities.regions.note)}</td></tr></tbody>`;

  const q = r.quality, info = r.filter_info || {};
  $("quality").innerHTML =
    `<li>Rows uploaded: ${fmt(q.rows_uploaded)}; rows analyzed (after cleaning): ${fmt(q.rows_analyzed)}${info.active ? `; rows in the current filtered view: ${fmt(info.rows_filtered)}` : ""}.</li>` +
    `<li>Duplicate rows found: ${fmt(q.duplicates_found)}.</li>` +
    `<li>Revenue source: ${esc(q.revenue_source)}.${q.profit_source ? " Profit source: " + esc(q.profit_source) + "." : ""}</li>` +
    Object.entries(q.missing_by_field).filter(([, v]) => v > 0).map(([f, v]) => `<li>Missing values in ${esc(f)}: ${fmt(v)}</li>`).join("") +
    q.steps.map((s) => `<li>${esc(s)}</li>`).join("");

  renderAdvanced(r);
  renderDeep(r);
}

// Charts
const LIGHT = { mode: "light", ink: "#172036", muted: "#5b6684", line: "#e0e5f1", surface: "#ffffff", pos: "#2b8a3e", neg: "#c92a2a", grey: "#8a93a8", warn: "#e8590c",
  palette: ["#3b5bdb", "#f08c00", "#12a07a", "#d6336c", "#1098ad", "#7048e8", "#e8590c", "#74a30d", "#868e96", "#a61e4d"] };
const DARK = { mode: "dark", ink: "#e8ebf5", muted: "#9aa5c4", line: "#2b3350", surface: "#161b2d", pos: "#5fd07a", neg: "#ff8585", grey: "#7d88a8", warn: "#ffa94d",
  palette: ["#8da2ff", "#ffb84d", "#3ed6a8", "#ff7aa8", "#4ed3e6", "#b197fc", "#ff9a5c", "#a9e34b", "#adb5bd", "#f783ac"] };
const theme = () => (document.documentElement.dataset.theme === "dark" ? DARK : LIGHT);

// What each visual offers in its toolbar (like the Power BI "visual header")
const MEASURES = [["revenue", "Revenue"], ["profit", "Profit"], ["orders", "Orders"], ["quantity", "Units"]];
const ML = Object.fromEntries(MEASURES);
const SORTS = [["value", "Value, high to low"], ["asc", "Value, low to high"], ["name", "Name, A to Z"]];
const VISUALS = {
  trend:    { title: "Revenue trend", types: [["area", "Area"], ["line", "Line"], ["bar", "Columns"]], labels: true },
  weekday:  { title: "Revenue by weekday", types: [["bar", "Columns"], ["line", "Line"]], labels: true },
  category: { title: "Sales by category", dim: "categories", types: [["doughnut", "Donut"], ["pie", "Pie"], ["column", "Columns"], ["bar", "Bars"]], measure: true, sort: true, labels: true },
  profit:   { title: "Profit analysis by category", dim: "categories", labels: true },
  products: { title: "Top products", dim: "products", types: [["bar", "Bars"], ["column", "Columns"], ["doughnut", "Donut"]], measure: true, sort: true, labels: true },
  pareto:   { title: "Contribution to revenue", dim: "products", labels: true },
  regions:  { title: "Regional sales", dim: "regions", types: [["column", "Columns"], ["bar", "Bars"], ["doughnut", "Donut"]], measure: true, sort: true, labels: true, both: true },
  mom:      { title: "Month-over-month revenue growth", labels: true },
  anomaly:  { title: "Daily revenue and unusual days" },
};
const VIS_CANVAS = { trend: "cTrend", weekday: "cWeekday", category: "cCategory", profit: "cProfit", products: "cProducts", pareto: "cPareto", regions: "cRegion", mom: "cMom", anomaly: "cAnomaly" };
// Settings the user picked for a visual. The PDF pictures (offscreen) ignore them, so the report always looks the same.
const visState = (key, o) => (o && o.offscreen ? {} : (state.vis[key] = state.vis[key] || {}));
const setEff = (key, o, eff) => { if (!o || !o.offscreen) state.eff[key] = eff; };  // what is really drawn (the toolbar mirrors it)

// Rows of one dimension. While that dimension has a selection, the "context" (all values, calculated with the other filters)
// is used so the selected items stay visible next to the dimmed rest, as in Power BI.
function dimRows(dim, r, o) {
  const c = !(o && o.offscreen) && state.ctx && state.ctx[dim];
  return (c && c.length ? c : r[dim]) || null;
}
const selSet = (dim, o) => new Set(o && o.offscreen ? [] : state.sel[dim] || []);

// Options shared by every chart. o.s is a size multiplier (1 on screen, 2 for the larger pictures used in the PDF).
function baseOpts(T, o, extra = {}) {
  const s = o.s || 1;
  return merge({
    responsive: !o.offscreen, maintainAspectRatio: false,
    animation: o.offscreen || o.big ? false : { duration: 450, easing: "easeOutQuart" },
    font: { size: 12 * s },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { labels: { color: T.ink, usePointStyle: true, boxWidth: 8 * s, padding: 12 * s } },
      tooltip: { backgroundColor: T.mode === "dark" ? "#0b0e19" : "#172036", titleColor: "#fff", bodyColor: "#e8ebf5", footerColor: "#9aa5c4", padding: 10, boxPadding: 4,
        callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y != null ? c.parsed.y : c.parsed)}` } },
    },
    scales: {
      x: { ticks: { color: T.muted, maxRotation: 0, autoSkip: true, maxTicksLimit: 12 }, grid: { display: false, color: T.line }, border: { color: T.line } },
      y: { beginAtZero: true, ticks: { color: T.muted, callback: (v) => fmtC(v) }, grid: { color: T.line }, border: { display: false } },
    },
  }, extra);
}
const horizontal = (T, o, extra = {}) => baseOpts(T, o, merge({
  indexAxis: "y", interaction: { mode: "index", axis: "y", intersect: false },
  scales: { x: { beginAtZero: true, ticks: { color: T.muted, callback: (v) => fmtC(v) }, grid: { color: T.line }, display: true }, y: { ticks: { color: T.ink, autoSkip: false }, grid: { display: false } } },
  plugins: { legend: { display: false } },
}, extra));

// Chart plugins written for this app (no extra libraries)
// Value labels: numbers drawn on bars, points and slices when the "data labels" toggle of a visual is on.
const valueLabels = {
  id: "valueLabels",
  afterDatasetsDraw(chart, args, opts) {
    if (!opts || !opts.show) return;
    const T = theme(), ctx = chart.ctx, family = (typeof Chart !== "undefined" && Chart.defaults && Chart.defaults.font && Chart.defaults.font.family) || "system-ui, sans-serif";
    ctx.save();
    ctx.font = `600 11px ${family}`; ctx.lineJoin = "round"; ctx.lineWidth = 3; ctx.strokeStyle = T.surface;
    chart.data.datasets.forEach((ds, i) => {
      if (ds.noLabels || !chart.isDatasetVisible(i)) return;
      const meta = chart.getDatasetMeta(i), f = ds.labelFmt || ((v) => fmtC(v));
      if (meta.data.length > (opts.max || 40)) return;  // too many points: labels would only be clutter
      meta.data.forEach((el, j) => {
        const v = ds.data[j];
        if (v == null || !Number.isFinite(Number(v))) return;
        const txt = String(f(v, j));
        let x, y, align = "center", base = "middle", fill = T.ink;
        if (meta.type === "doughnut" || meta.type === "pie") {
          if (!(el.circumference > 0.3)) return;  // slice too thin for text
          const p = el.tooltipPosition(); x = p.x; y = p.y; fill = T.mode === "dark" ? "#0e1220" : "#ffffff"; ctx.lineWidth = 0;
        } else if (meta.type === "bar") {
          if (chart.options.indexAxis === "y") { x = el.x + (v < 0 ? -6 : 6); y = el.y; align = v < 0 ? "right" : "left"; }
          else { x = el.x; y = el.y + (v < 0 ? 12 : -8); }
        } else { x = el.x; y = el.y - 10; }
        ctx.textAlign = align; ctx.textBaseline = base; ctx.fillStyle = fill;
        if (ctx.lineWidth) ctx.strokeText(txt, x, y);
        ctx.fillText(txt, x, y);
        ctx.lineWidth = 3;
      });
    });
    ctx.restore();
  },
};
// Brush: the rubber band drawn while the user drags across the trend chart to choose a date range.
const brushPlugin = {
  id: "brushBand",
  afterDraw(chart) {
    const b = state.brush;
    if (!b || chart.canvas.id !== "cTrend") return;
    const a = chart.chartArea, ctx = chart.ctx, T = theme(), x0 = Math.min(b.x0, b.x1), w = Math.abs(b.x1 - b.x0);
    ctx.save(); ctx.fillStyle = alpha(T.palette[0], 0.16); ctx.strokeStyle = T.palette[0]; ctx.lineWidth = 1;
    ctx.fillRect(x0, a.top, w, a.bottom - a.top); ctx.strokeRect(x0 + 0.5, a.top + 0.5, w, a.bottom - a.top - 1);
    ctx.restore();
  },
};
const PLUGINS = [valueLabels];
const labelOpts = (v, o, extra = {}) => ({ plugins: { valueLabels: { show: !!v.labels && !o.offscreen, ...extra } }, layout: { padding: v.labels && !o.offscreen ? { top: 18, right: 46 } : {} } });

// Click + hover behaviour. pick(index, nativeEvent) decides what a click on item `index` does.
const multiKey = (ne) => !!(ne && (ne.ctrlKey || ne.metaKey || ne.shiftKey));
function pickable(o, pick) {
  if (o.offscreen) return {};
  return {
    onClick: (evt, els) => { if (state.brushed || !els.length) return; try { pick(els[0].index, evt.native || {}); } catch (e) { console.error(e); } },
    onHover: (evt, els, chart) => { chart.canvas.style.cursor = els.length ? "pointer" : "default"; },
  };
}
function pickRow(dim, rows, i, ne) {
  const row = rows[i];
  if (!row) return;
  if (row.other) return toast('These values are grouped as "Other". Use the filter list above to pick one of them.', "info", 4000);
  selectValue(dim, row.name, multiKey(ne));
}

// Row helpers
function sortRows(rows, m, how) {
  const val = (x) => (x[m] == null ? -Infinity : x[m]);
  const body = rows.filter((x) => !x.other), other = rows.filter((x) => x.other);
  if (how === "asc") body.sort((a, b) => val(a) - val(b));
  else if (how === "name") body.sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: "base" }));
  else body.sort((a, b) => val(b) - val(a));
  return body.concat(other);
}
const topKeep = (rows, n, keep) => rows.filter((x, i) => i < n || keep.has(x.name)).map((x) => ({ ...x }));  // rows must already be ranked
// Keep the biggest n rows (plus any selected one) and fold the rest into one "Other" row (large datasets stay readable)
function topWithOther(rows, n, keep) {
  if (rows.length <= n) return rows.map((x) => ({ ...x }));
  const head = [], rest = [];
  rows.forEach((x, i) => (i < n - 1 || (keep && keep.has(x.name)) ? head : rest).push({ ...x }));
  if (!rest.length) return head;
  const sum = (k) => rest.reduce((a, x) => a + (x[k] || 0), 0);
  const other = { name: `Other (${rest.length})`, revenue: sum("revenue"), share_pct: sum("share_pct"), other: true };
  if (rows.some((x) => x.profit != null)) { other.profit = sum("profit"); other.margin_pct = other.revenue ? other.profit / other.revenue * 100 : null; }
  if (rows.some((x) => x.orders != null)) other.orders = sum("orders");
  if (rows.some((x) => x.quantity != null)) other.quantity = sum("quantity");
  head.push(other);
  return head;
}

// Revenue, orders, units or profit by category / product / region as donut, pie, columns or bars
function catChart(key, r, T, o) {
  const spec = VISUALS[key], dim = spec.dim, v = visState(key, o), s = o.s || 1;
  let rows = dimRows(dim, r, o);
  if (!rows || !rows.length) return null;
  const sel = selSet(dim, o), has = (m) => rows.some((x) => x[m] != null);
  let measure = v.measure || (spec.both && has("profit") ? "both" : "revenue");
  if (measure === "both" ? !has("profit") : !has(measure)) measure = "revenue";
  const natural = key === "category" ? "doughnut" : key === "products" ? "bar" : null;
  let type = spec.types.some(([t]) => t === v.type) ? v.type : natural;
  if ((type === "doughnut" || type === "pie") && measure === "both") measure = "revenue";
  const m1 = measure === "both" ? "revenue" : measure;
  rows = rows.slice().sort((a, b) => (b[m1] || 0) - (a[m1] || 0));
  rows = key === "products" ? topKeep(rows, 10, sel) : topWithOther(rows, key === "regions" ? 12 : 8, sel);
  rows = sortRows(rows, m1, v.sort || "value");
  if (!type) type = rows.length > 7 ? "bar" : "column";
  let circular = type === "doughnut" || type === "pie";
  if (circular && rows.some((x) => (x[m1] || 0) < 0)) { type = key === "regions" ? "column" : "bar"; circular = false; }  // a negative value cannot be a slice
  setEff(key, o, { type, measure, sort: v.sort || "value" });

  const names = rows.map((c) => c.name), labels = names.map((n) => short(n, circular ? 28 : key === "products" ? (o.offscreen ? 30 : 24) : 18));
  const isSel = (c) => sel.has(c.name);
  const base = (c, i) => (c.other ? T.grey : T.palette[i % T.palette.length]);
  const tone = (c, col) => (sel.size && !isSel(c) ? alpha(col, 0.28) : col);  // unselected items fade, like Power BI
  const tip = { callbacks: {
    title: (it) => names[it[0].dataIndex],
    label: (c) => {
      const row = rows[c.dataIndex], val = c.dataset.data[c.dataIndex];
      return `${c.dataset.label}: ${fmt(val)}` + (c.dataset.label === "Revenue" && row.share_pct != null ? ` (${fmt(row.share_pct, 1)}% of total)` : "");
    },
    footer: (it) => (o.offscreen || rows[it[0].dataIndex].other ? "" : isSel(rows[it[0].dataIndex]) ? "Click to clear this filter" : "Click to filter the dashboard"),
  } };
  const click = pickable(o, (i, ne) => pickRow(dim, rows, i, ne));

  if (circular) {
    const total = rows.reduce((a, c) => a + Math.max(0, c[m1] || 0), 0);
    return { type, names, plugins: PLUGINS, data: { labels, datasets: [{ label: ML[m1], data: rows.map((c) => c[m1]),
      backgroundColor: rows.map((c, i) => tone(c, base(c, i))), borderColor: rows.map((c) => (isSel(c) ? T.ink : T.surface)), borderWidth: 2 * s,
      hoverOffset: 6, offset: rows.map((c) => (isSel(c) ? 10 : 0)), labelFmt: (val) => fmt(total ? val / total * 100 : 0, 0) + "%" }] },
      options: baseOpts(T, o, merge({ cutout: type === "doughnut" ? "58%" : 0, interaction: { mode: "nearest", intersect: true }, scales: { x: { display: false }, y: { display: false } },
        plugins: { legend: { position: o.offscreen || window.innerWidth > 680 ? "right" : "bottom", labels: { color: T.ink, boxWidth: 10 * s, usePointStyle: true } }, tooltip: tip } },
        merge(click, { plugins: { valueLabels: { show: !!v.labels && !o.offscreen } } }))) };
  }
  const mk = (m, label, idx) => ({ label, data: rows.map((c) => c[m]), borderRadius: 4,
    backgroundColor: rows.map((c, i) => tone(c, c.other ? T.grey : key === "category" ? base(c, i) : T.palette[idx])),
    borderColor: rows.map((c) => (isSel(c) ? T.ink : "transparent")), borderWidth: rows.map((c) => (isSel(c) ? 2 * s : 0)) });
  const ds = measure === "both" ? [mk("revenue", "Revenue", 1), mk("profit", "Profit", 2)] : [mk(m1, ML[m1], key === "products" ? 5 : key === "regions" ? 1 : 0)];
  const horiz = type === "bar", legendOn = ds.length > 1;
  const opts = { plugins: { legend: { display: legendOn }, tooltip: tip } };
  return { type: "bar", names, plugins: PLUGINS, data: { labels, datasets: ds },
    options: (horiz ? horizontal : baseOpts)(T, o, merge(merge(opts, click), labelOpts(v, o))) };
}

const CH = {
  trend(r, T, o = {}) {
    const key = [o.trendKey || state.trendKey, "monthly", "daily", "yearly"].find((k) => r[k] && r[k].length);
    if (!key) return null;
    const rows = r[key], s = o.s || 1, many = rows.length > 60, v = visState("trend", o);
    const hasP = rows[0].profit != null;
    const type = VISUALS.trend.types.some(([t]) => t === v.type) ? v.type : key === "yearly" ? "bar" : "area";
    const bar = type === "bar";
    setEff("trend", o, { type });
    const mk = (label, k, c) => ({ label, data: rows.map((m) => m[k]), borderColor: c, backgroundColor: bar ? c : alpha(c, 0.12), fill: type === "area" && k === "revenue", tension: 0.25,
      borderRadius: bar ? 3 : 0, borderWidth: (many ? 1.5 : 2.2) * s, pointRadius: many ? 0 : 3 * s, pointHoverRadius: 5 * s, pointHitRadius: 10, labelFmt: (val) => fmtC(val) });
    const ds = [mk("Revenue", "revenue", T.palette[0])];
    if (hasP) ds.push(mk("Profit", "profit", T.palette[2]));
    const tip = { callbacks: {
      afterBody: (it) => { const m = rows[it[0].dataIndex]; return m && m.orders != null ? `Orders: ${fmt(m.orders)}` : ""; },
      footer: () => (o.offscreen ? "" : key === "daily" ? "Click to focus on this day" : "Click to drill down. Drag to pick a date range."),
    } };
    const click = pickable(o, (i) => drillTrend(rows[i].label, key));
    return { key, cfg: { type: bar ? "bar" : "line", plugins: o.offscreen ? [] : [valueLabels, brushPlugin], data: { labels: rows.map((m) => m.label), datasets: ds },
      options: baseOpts(T, o, merge(merge({ plugins: { legend: { display: hasP }, tooltip: tip } }, click), labelOpts(v, o, { max: 24 }))) } };
  },
  weekday(r, T, o = {}) {
    if (!r.weekday) return null;
    const v = visState("weekday", o), line = v.type === "line", c = T.palette[3];
    setEff("weekday", o, { type: line ? "line" : "bar" });
    return { type: line ? "line" : "bar", plugins: PLUGINS, data: { labels: r.weekday.map((d) => d.label.slice(0, 3)), datasets: [{ label: "Revenue", data: r.weekday.map((d) => d.revenue),
      backgroundColor: line ? alpha(c, 0.15) : c, borderColor: c, fill: line, tension: 0.3, borderRadius: 4, pointRadius: 3, labelFmt: (val) => fmtC(val) }] },
      options: baseOpts(T, o, merge({ plugins: { legend: { display: false }, tooltip: { callbacks: { title: (it) => r.weekday[it[0].dataIndex].label } } } }, labelOpts(v, o))) };
  },
  category(r, T, o = {}) { return catChart("category", r, T, o); },
  products(r, T, o = {}) { return catChart("products", r, T, o); },
  regions(r, T, o = {}) { return catChart("regions", r, T, o); },
  profit(r, T, o = {}) {
    const all = dimRows("categories", r, o);
    if (!all || !all.some((c) => c.margin_pct != null)) return null;
    const sel = selSet("categories", o), v = visState("profit", o), s = o.s || 1;
    const rows = topKeep(all.filter((c) => c.profit != null), 10, sel);
    if (!rows.length) return null;
    const barCol = (c) => (c.profit < 0 ? T.neg : T.palette[2]), tone = (c, col) => (sel.size && !sel.has(c.name) ? alpha(col, 0.28) : col);
    const click = pickable(o, (i, ne) => pickRow("categories", rows, i, ne));
    return { type: "bar", plugins: PLUGINS, data: { labels: rows.map((c) => short(c.name, 16)), datasets: [
      { type: "bar", label: "Profit", data: rows.map((c) => c.profit), backgroundColor: rows.map((c) => tone(c, barCol(c))), borderColor: rows.map((c) => (sel.has(c.name) ? T.ink : "transparent")),
        borderWidth: rows.map((c) => (sel.has(c.name) ? 2 * s : 0)), borderRadius: 4, yAxisID: "y", order: 2 },
      { type: "line", label: "Margin %", data: rows.map((c) => c.margin_pct), borderColor: T.palette[1], backgroundColor: T.palette[1], borderWidth: 2.2 * s, pointRadius: 4 * s, yAxisID: "y1", order: 1, noLabels: true }] },
      options: baseOpts(T, o, merge(merge({ scales: { y: { title: { display: true, text: "Profit", color: T.muted } }, y1: { position: "right", grid: { drawOnChartArea: false }, ticks: { color: T.muted, callback: (x) => x + "%" }, title: { display: true, text: "Margin %", color: T.muted } } },
        plugins: { tooltip: { callbacks: { title: (it) => rows[it[0].dataIndex].name, label: (c) => (c.dataset.yAxisID === "y1" ? `Margin: ${fmt(c.parsed.y, 1)}%` : `Profit: ${fmt(c.parsed.y)}`),
          footer: (it) => (o.offscreen ? "" : sel.has(rows[it[0].dataIndex].name) ? "Click to clear this filter" : "Click to filter the dashboard") } } } }, click), labelOpts(v, o))) };
  },
  pareto(r, T, o = {}) {
    const pa = r.product_analysis;
    if (!pa || !pa.available) return null;
    const s = o.s || 1, sel = selSet("products", o), v = visState("pareto", o);
    let top = pa.top;
    const c = !o.offscreen && state.ctx && state.ctx.products;
    if (c && c.length) {  // a product is selected: rank all products so the selection is seen in context
      const ranked = c.slice().sort((a, b) => (b.revenue || 0) - (a.revenue || 0)), tot = ranked.reduce((a, x) => a + (x.revenue || 0), 0);
      let cum = 0;
      top = ranked.slice(0, 10).map((x) => { cum += x.revenue || 0; return { name: x.name, share_pct: tot ? x.revenue / tot * 100 : 0, cumulative_pct: tot ? cum / tot * 100 : 0 }; });
    }
    const tone = (p, col) => (sel.size && !sel.has(p.name) ? alpha(col, 0.28) : col);
    const click = pickable(o, (i, ne) => pickRow("products", top, i, ne));
    return { type: "bar", plugins: PLUGINS, data: { labels: top.map((p) => short(p.name, 14)), datasets: [
      { type: "bar", label: "Share of revenue (%)", data: top.map((p) => p.share_pct), backgroundColor: top.map((p) => tone(p, T.palette[5])), borderColor: top.map((p) => (sel.has(p.name) ? T.ink : "transparent")),
        borderWidth: top.map((p) => (sel.has(p.name) ? 2 * s : 0)), borderRadius: 4, yAxisID: "y", order: 2, labelFmt: (val) => fmt(val, 1) + "%" },
      { type: "line", label: "Cumulative share (%)", data: top.map((p) => p.cumulative_pct), borderColor: T.palette[1], backgroundColor: T.palette[1], borderWidth: 2.2 * s, pointRadius: 3 * s, tension: 0.2, yAxisID: "y1", order: 1, noLabels: true }] },
      options: baseOpts(T, o, merge(merge({ scales: { x: { ticks: { maxRotation: 50, autoSkip: false } }, y: { ticks: { callback: (x) => x + "%" }, title: { display: true, text: "Share %", color: T.muted } },
        y1: { position: "right", min: 0, max: 100, grid: { drawOnChartArea: false }, ticks: { color: T.muted, callback: (x) => x + "%" }, title: { display: true, text: "Cumulative %", color: T.muted } } },
        plugins: { tooltip: { callbacks: { title: (it) => top[it[0].dataIndex].name, label: (cc) => `${cc.dataset.label}: ${fmt(cc.parsed.y, 1)}%`,
          footer: (it) => (o.offscreen ? "" : sel.has(top[it[0].dataIndex].name) ? "Click to clear this filter" : "Click to filter the dashboard") } } } }, click), labelOpts(v, o))) };
  },
  comparison(r, T, o = {}, key = "month") {
    const x = r.comparison && r.comparison[key];
    if (!x || !x.available) return null;
    const metrics = [["Revenue", "revenue"], ["Profit", "profit"]].filter(([, k]) => x.current[k] != null);
    return { type: "bar", data: { labels: metrics.map(([l]) => l), datasets: [
      { label: x.previous_label, data: metrics.map(([, k]) => x.previous[k]), backgroundColor: T.grey, borderRadius: 4 },
      { label: x.current_label, data: metrics.map(([, k]) => x.current[k]), backgroundColor: T.palette[0], borderRadius: 4 }] }, options: baseOpts(T, o) };
  },
  mom(r, T, o = {}) {
    const ms = r.comparison && r.comparison.mom_series;
    if (!ms || ms.length < 2) return null;
    const v = visState("mom", o);
    const click = pickable(o, (i) => { const b = periodBounds(ms[i].label); if (b) { state.trendKey = "daily"; setDateRange(b[0], b[1]); } });
    return { type: "bar", plugins: PLUGINS, data: { labels: ms.map((m) => m.label + (m.complete ? "" : " (partial)")), datasets: [{ label: "Growth vs previous month (%)", data: ms.map((m) => m.growth_pct),
      backgroundColor: ms.map((m) => (m.growth_pct != null && m.growth_pct < 0 ? T.neg : T.pos)), borderRadius: 3, labelFmt: (val) => pct(val) }] },
      options: baseOpts(T, o, merge(merge({ scales: { y: { beginAtZero: false, ticks: { callback: (x) => x + "%" } } }, plugins: { legend: { display: false },
        tooltip: { callbacks: { label: (c) => (c.parsed.y == null ? "n/a (partial month)" : `Growth: ${pct(c.parsed.y)}`), footer: () => (o.offscreen ? "" : "Click to focus on this month") } } } }, click), labelOpts(v, o, { max: 36 }))) };
  },
  anomaly(r, T, o = {}) {
    const d = r.anomalies && r.anomalies.daily_chart;
    if (!d) return null;
    const n = d.values.length, s = o.s || 1;
    const click = pickable(o, (i) => { const day = d.labels[i]; if (day) { state.trendKey = "daily"; setDateRange(day, day); } });
    return { type: "line", data: { labels: d.labels, datasets: [
      { label: "Daily revenue", data: d.values, borderColor: T.palette[4], backgroundColor: T.palette[4], borderWidth: 1.5 * s, tension: 0.1, pointHitRadius: 8,
        pointRadius: d.flagged.map((f) => (f ? 5 * s : 0)), pointBackgroundColor: d.flagged.map((f) => (f ? T.neg : T.palette[4])), pointBorderColor: d.flagged.map((f) => (f ? T.neg : T.palette[4])) },
      { label: "Upper limit (Q3 + 1.5 x IQR)", data: Array(n).fill(d.upper), borderColor: T.warn, borderDash: [6, 4], pointRadius: 0, borderWidth: 1.5 * s },
      { label: "Lower limit", data: Array(n).fill(d.lower), borderColor: T.grey, borderDash: [6, 4], pointRadius: 0, borderWidth: 1.5 * s }] },
      options: baseOpts(T, o, merge({ plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y)}`, afterLabel: (c) => (c.datasetIndex === 0 && d.flagged[c.dataIndex] ? "Flagged as unusual" : ""),
        footer: () => (o.offscreen ? "" : "Click to focus on this day") } } } }, click)) };
  },
};

function whyNot(key, r) {
  const caps = r.capabilities, pa = r.product_analysis;
  switch (key) {
    case "trend": case "weekday": case "mom": return caps.trends.note || "Not enough dated rows for this chart.";
    case "category": return caps.categories.note || "No category data in the selected rows.";
    case "profit": return !caps.profit.available ? caps.profit.note : !caps.categories.available ? caps.categories.note : "Profit by category is not available for the selected rows.";
    case "products": return caps.products.note || "No product data in the selected rows.";
    case "pareto": return (pa && pa.reason) || caps.products.note || "Not available for the selected rows.";
    case "regions": return caps.regions.note || "No region data in the selected rows.";
    case "anomaly": return "Not enough daily data for the anomaly chart (it needs a date column and at least 14 selling days in the selected rows).";
    default: return "Not available for the selected rows.";
  }
}

// Draw or update one chart. When the chart type did not change the existing chart is updated in place, so bars and slices
// glide to their new values when a filter changes instead of the chart being rebuilt.
function mkChart(id, cfg) {
  const old = state.charts[id];
  if (!cfg) { if (old) { old.destroy(); delete state.charts[id]; } return; }
  const plug = (cfg.plugins || []).length;
  if (old && old._ssaType === cfg.type && old._ssaPlug === plug && typeof old.update === "function") {
    try { old.data = cfg.data; old.options = cfg.options; old.update(); return; } catch (e) { /* fall through: rebuild the chart */ }
  }
  if (old) { old.destroy(); delete state.charts[id]; }
  const ch = new Chart($(id), cfg);
  ch._ssaType = cfg.type; ch._ssaPlug = plug;
  state.charts[id] = ch;
}
function setChartCard(card, cfg, reason) {
  const box = card.querySelector(".chart-box"), na = card.querySelector(".na");
  box.classList.toggle("hidden", !cfg);
  na.classList.toggle("hidden", !!cfg);
  if (!cfg) na.textContent = "Not available: " + reason;
}

function buildChart(key, r, T, o = {}) {
  if (key === "trend") { const t = CH.trend(r, T, o); return t && t.cfg; }
  return CH[key](r, T, o);
}
function visTitle(key, eff) {
  const m = eff.measure, name = m === "both" ? "revenue and profit" : (ML[m] || "Revenue").toLowerCase();
  if (key === "category") return !m || m === "revenue" ? "Sales by category" : `${ML[m]} by category`;
  if (key === "products") return `Top products by ${name}`;
  if (key === "regions") return !m || m === "revenue" ? "Regional sales" : `Regional ${name}`;
  return VISUALS[key].title;
}
// Draw one visual on the dashboard and bring its toolbar, title and table view in line with what is drawn.
function drawOne(key, r, T, chartsOk = typeof Chart !== "undefined") {
  const card = document.querySelector(`[data-chart="${key}"]`);
  let cfg;
  if (key === "trend") { const t = CH.trend(r, T, {}); cfg = t && t.cfg; state.trendShown = t ? t.key : null; } else cfg = CH[key](r, T, {});
  state.cfgs[key] = cfg || null;
  setChartCard(card, chartsOk ? cfg : null, chartsOk ? whyNot(key, r) : "charts could not be loaded (no internet connection to the Chart.js CDN).");
  if (chartsOk) mkChart(VIS_CANVAS[key], cfg);
  syncVisual(key, cfg, card);
  return cfg;
}

function drawCharts(r) {
  const chartsOk = typeof Chart !== "undefined";
  if (!chartsOk) {
    $("notices").insertAdjacentHTML("beforeend", `<div class="notice">Charts could not load (Chart.js is fetched from a CDN and needs an internet connection). Tables, insights and the PDF report still work, and every visual's table and CSV buttons still work.</div>`);
  }
  const T = theme();
  Object.keys(VIS_CANVAS).forEach((key) => drawOne(key, r, T, chartsOk));
  renderTrendControls(r);
  // comparison charts (month / year)
  [["month", "cCmpMonth"], ["year", "cCmpYear"]].forEach(([key, id]) => {
    const cfg = chartsOk ? CH.comparison(r, T, {}, key) : null;
    showEl(id, !!cfg); $(id).parentElement.classList.toggle("hidden", !cfg);
    mkChart(id, cfg);
  });
  renderCrumbs();
  if (state.focus) drawFocus();
}

// trend period switch (monthly / daily / yearly): only periods that exist are offered
function renderTrendControls(r) {
  const shown = state.trendShown;
  const opts = [["monthly", "Monthly"], ["daily", "Daily"], ["yearly", "Yearly"]].filter(([k]) => r[k] && r[k].length);
  if (shown && !opts.some(([k]) => k === state.trendKey)) state.trendKey = shown;
  $("trendSeg").innerHTML = opts.length > 1 ? opts.map(([k, l]) => `<button type="button" data-k="${k}" aria-pressed="${k === shown}">${l}</button>`).join("") : "";
  $("trendNote").textContent = shown === "daily" ? "(last 90 days with data)" : "";
}
$("trendSeg").addEventListener("click", (e) => {
  const k = e.target.dataset.k; if (!k || !state.view || state.view.empty) return;
  state.trendKey = k;
  drawOne("trend", state.view, theme());
  renderTrendControls(state.view);
  if (state.focus === "trend") drawFocus();
});

// Drill-down, date brush, cross-filter selection
// A trend label ("2024", "2024-03" or "2024-03-15") -> the first and last day it covers.
function periodBounds(label) {
  const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/.exec(String(label || ""));
  if (!m) return null;
  const [, y, mo, d] = m;
  if (!mo) return [`${y}-01-01`, `${y}-12-31`];
  if (!d) return [`${y}-${mo}-01`, `${y}-${mo}-${String(new Date(Date.UTC(Number(y), Number(mo), 0)).getUTCDate()).padStart(2, "0")}`];
  return [`${y}-${mo}-${d}`, `${y}-${mo}-${d}`];
}
function setDateRange(from, to) {
  const d = state.options && state.options.date;
  if (!d || !d.available || !from || !to) return;
  if (from < d.min) from = d.min;
  if (to > d.max) to = d.max;
  if (from > to) return;
  setDates(from, to);
  $("fPreset").value = from === d.min && to === d.max ? "all" : "custom";
  filtersChanged();
}
// Click on a year -> its months; on a month -> its days; on a day -> just that day.
function drillTrend(label, key) {
  const b = periodBounds(label);
  if (!b) return;
  state.trendKey = key === "yearly" ? "monthly" : "daily";
  setDateRange(b[0], b[1]);
}
function drillUp() {
  const d = state.options.date, from = $("fFrom").value, to = $("fTo").value;
  state.trendKey = "monthly";
  if (from && to && from.slice(0, 7) === to.slice(0, 7)) setDateRange(`${from.slice(0, 4)}-01-01`, `${from.slice(0, 4)}-12-31`);
  else { setDates(d.min, d.max); $("fPreset").value = "all"; filtersChanged(); }
}
function renderCrumbs() {
  const box = $("trendCrumbs"), f = currentFilters(), on = !!(f.date_from || f.date_to);
  box.classList.toggle("hidden", !on);
  box.innerHTML = on ? `<button type="button" class="btn sm" data-act="up" title="Go up one level: a month goes back to its year, a year back to all time">${ic("up", "sm")}Drill up</button><span class="muted small">${esc($("fFrom").value)} to ${esc($("fTo").value)}</span>` : "";
}
$("trendCrumbs").addEventListener("click", (e) => { if (e.target.closest("[data-act=up]") && state.options) drillUp(); });

// Click on a bar / slice / row: pick only that value (click it again to clear). Ctrl, Shift or Cmd + click adds or removes one.
function selectValue(dim, name, multi) {
  const ctl = MS[dim], sel = state.sel[dim] || [];
  if (!ctl || ctl.btn.disabled) return;
  const has = sel.includes(name);
  if (multi) { if (!has && sel.length >= 200) return toast("At most 200 values can be selected in one filter.", "warn"); state.sel[dim] = has ? sel.filter((x) => x !== name) : [...sel, name]; }
  else state.sel[dim] = has && sel.length === 1 ? [] : [name];
  ctl.label(); filtersChanged();
}

// Drag across the trend chart to choose a date range (the rubber band is drawn by brushPlugin).
function attachBrush(canvas) {
  let start = null;
  const chart = () => state.charts[canvas.id];
  const px = (e) => e.clientX - canvas.getBoundingClientRect().left;
  canvas.addEventListener("pointerdown", (e) => {
    const ch = chart();
    if (!ch || !ch.chartArea || e.button !== 0) return;
    const x = px(e);
    if (x < ch.chartArea.left || x > ch.chartArea.right) return;
    start = x; state.brush = null;
  });
  window.addEventListener("pointermove", (e) => {
    const ch = chart();
    if (start == null || !ch) return;
    const a = ch.chartArea, x = Math.max(a.left, Math.min(a.right, px(e)));
    if (Math.abs(x - start) > 6) { state.brush = { x0: start, x1: x }; ch.draw(); }
  });
  const finish = () => {
    if (start == null) return;
    const b = state.brush, ch = chart();
    start = null; state.brush = null;
    if (!b || !ch) return;
    state.brushed = true; setTimeout(() => { state.brushed = false; }, 100);  // the click that ends a drag must not also drill down
    ch.draw();
    const sc = ch.scales && ch.scales.x, labels = ch.data.labels || [];
    if (!sc || !labels.length) return;
    const clamp = (i) => Math.max(0, Math.min(labels.length - 1, Math.round(i)));
    let a = clamp(sc.getValueForPixel(b.x0)), z = clamp(sc.getValueForPixel(b.x1));
    if (a > z) [a, z] = [z, a];
    const lo = periodBounds(labels[a]), hi = periodBounds(labels[z]);
    if (lo && hi) setDateRange(lo[0], hi[1]);
  };
  window.addEventListener("pointerup", finish);
  window.addEventListener("pointercancel", () => { start = null; state.brush = null; });
}

// Visual toolbar, focus mode, exports
const toolBtn = (act, icon, title, pressed) => `<button type="button" class="vt-btn" data-vis="${act}" title="${esc(title)}" aria-label="${esc(title)}"${pressed === undefined ? "" : ` aria-pressed="${pressed}"`}>${ic(icon)}</button>`;
function toolsHtml(key, inFocus) {
  const sp = VISUALS[key];
  let h = "";
  if (sp.types) h += `<select data-vis="type" aria-label="Chart type">${sp.types.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>`;
  if (sp.measure) h += `<select data-vis="measure" aria-label="Measure">${MEASURES.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}${sp.both ? '<option value="both">Revenue + profit</option>' : ""}</select>`;
  if (sp.sort) h += `<select data-vis="sort" aria-label="Sort order">${SORTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>`;
  if (h) h += '<span class="vt-sep"></span>';
  if (sp.labels) h += toolBtn("labels", "tag", "Show data labels", false);
  h += toolBtn("table", "table", "Show data as a table", false) + toolBtn("png", "image", "Download as a picture (PNG)") + toolBtn("csv", "csv", "Download the data (CSV)");
  if (!inFocus) h += toolBtn("focus", "expand", "Focus mode: open this visual large");
  return h;
}
function initToolbars() {
  Object.keys(VISUALS).forEach((key) => {
    const head = document.querySelector(`[data-chart="${key}"] .card-head`);
    if (!head) return;
    const box = document.createElement("div");
    box.className = "vis-tools hidden"; box.dataset.key = key; box.setAttribute("role", "toolbar"); box.setAttribute("aria-label", VISUALS[key].title + " options");
    box.innerHTML = toolsHtml(key, false);
    head.append(box);
  });
}
const measureOk = (key, m) => {
  if (m === "revenue") return true;
  const rows = state.view && !state.view.empty ? dimRows(VISUALS[key].dim, state.view, {}) : null;
  return !!rows && rows.some((x) => (m === "both" ? x.profit : x[m]) != null);
};
function syncTools(t, key) {
  if (!t) return;
  const v = visState(key), eff = state.eff[key] || {};
  const set = (name, val) => { const el = t.querySelector(`select[data-vis="${name}"]`); if (el && val != null) el.value = val; };
  set("type", eff.type); set("measure", eff.measure); set("sort", eff.sort);
  const press = (name, on) => { const b = t.querySelector(`button[data-vis="${name}"]`); if (b) b.setAttribute("aria-pressed", String(!!on)); };
  press("labels", v.labels); press("table", v.table);
  const ms = t.querySelector('select[data-vis="measure"]');
  if (ms) [...ms.options].forEach((op) => { op.disabled = op.hidden = !measureOk(key, op.value); });
}
// The table view of a visual: the same numbers as the chart, readable and copyable.
function cfgTable(key) {
  const cfg = state.cfgs[key];
  if (!cfg) return "";
  const labels = cfg.names || cfg.data.labels || [], ds = cfg.data.datasets.filter((d) => !d.hideInTable && !String(d.label).includes("limit"));
  return `<table><thead><tr><th>Item</th>${ds.map((d) => `<th class="num">${esc(d.label)}</th>`).join("")}</tr></thead><tbody>` +
    labels.map((l, i) => `<tr><td>${esc(l)}</td>${ds.map((d) => `<td class="num">${d.data[i] == null ? "" : fmt(d.data[i], 2)}</td>`).join("")}</tr>`).join("") + "</tbody></table>";
}
function syncVisual(key, cfg, card) {
  const tools = card.querySelector(".vis-tools");
  if (tools) tools.classList.toggle("hidden", !cfg);
  const v = visState(key);
  syncTools(tools, key);
  const h3 = card.querySelector(".card-head h3");
  if (h3 && cfg && (key === "category" || key === "products" || key === "regions")) h3.textContent = visTitle(key, state.eff[key] || {});
  let box = card.querySelector(".vis-data");
  if (!box) { box = document.createElement("div"); box.className = "vis-data scroll hidden"; card.querySelector(".chart-box").after(box); }
  const show = !!(v.table && cfg);
  box.classList.toggle("hidden", !show);
  if (show) { box.innerHTML = cfgTable(key); card.querySelector(".chart-box").classList.add("hidden"); } else box.innerHTML = "";
}
function redrawVisual(key) {
  if (!state.view || state.view.empty) return;
  drawOne(key, state.view, theme());
  if (key === "trend") renderTrendControls(state.view);
  if (state.focus === key) drawFocus();
}

function exportPng(key, inFocus) {
  const canvas = $(inFocus ? "cFocus" : VIS_CANVAS[key]);
  if (!canvas || !canvas.width) return toast("This chart has not been drawn yet, so there is nothing to save.", "warn");
  const out = document.createElement("canvas"); out.width = canvas.width; out.height = canvas.height;
  const x = out.getContext("2d"); x.fillStyle = theme().surface; x.fillRect(0, 0, out.width, out.height); x.drawImage(canvas, 0, 0);
  download(out.toDataURL("image/png"), `${key}.png`);
}
// CSV cells that start with = + - @ could run as formulas when opened in Excel, so text like that is prefixed with an apostrophe.
const csvCell = (x) => {
  let t = x == null ? "" : String(x);
  if (typeof x === "string" && /^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
};
function exportCsv(key) {
  const cfg = state.cfgs[key];
  if (!cfg) return;
  const labels = cfg.names || cfg.data.labels || [], ds = cfg.data.datasets.filter((d) => !d.hideInTable && !String(d.label).includes("limit"));
  const lines = [["Item", ...ds.map((d) => d.label)], ...labels.map((l, i) => [l, ...ds.map((d) => d.data[i])])].map((row) => row.map(csvCell).join(","));
  const url = URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  download(url, `${key}.csv`);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function openFocus(key) {
  if (!state.view || state.view.empty || !state.cfgs[key]) return;
  state.focus = key; state.focusReturn = document.activeElement;
  const h3 = document.querySelector(`[data-chart="${key}"] .card-head h3`);
  $("focusTitle").textContent = ((h3 && h3.firstChild && h3.firstChild.textContent) || VISUALS[key].title).trim();
  const t = $("focusTools"); t.dataset.key = key; t.innerHTML = toolsHtml(key, true);
  showEl("focusModal", true); document.body.style.overflow = "hidden";
  drawFocus();
  $("focusClose").focus();
}
function drawFocus() {
  const key = state.focus, r = state.view;
  if (!key) return;
  const cfg = r && !r.empty && buildChart(key, r, theme(), { focus: true });
  if (!cfg) return closeFocus();
  const v = visState(key), t = $("focusTools");
  $("focusTitle").textContent = (VISUALS[key].dim ? visTitle(key, state.eff[key] || {}) : VISUALS[key].title);
  syncTools(t, key);
  const body = document.querySelector("#focusModal .focus-body"), data = $("focusData");
  body.classList.toggle("hidden", !!v.table); data.classList.toggle("hidden", !v.table);
  if (v.table) data.innerHTML = cfgTable(key);
  if (typeof Chart !== "undefined" && !v.table) mkChart("cFocus", cfg);
}
function closeFocus() {
  if (!state.focus) return;
  state.focus = null;
  mkChart("cFocus", null);
  showEl("focusModal", false); document.body.style.overflow = "";
  if (state.focusReturn && state.focusReturn.focus) state.focusReturn.focus();
}

// One listener for every visual toolbar (on the cards and in focus mode)
document.addEventListener("change", (e) => {
  const sel = e.target.closest && e.target.closest(".vis-tools select[data-vis]");
  if (!sel) return;
  const key = sel.closest(".vis-tools").dataset.key;
  visState(key)[sel.dataset.vis] = sel.value;
  redrawVisual(key);
});
document.addEventListener("click", (e) => {
  const b = e.target.closest && e.target.closest(".vis-tools button[data-vis]");
  if (!b) return;
  const key = b.closest(".vis-tools").dataset.key, act = b.dataset.vis, inFocus = !!b.closest("#focusModal"), v = visState(key);
  if (act === "labels" || act === "table") { v[act] = !v[act]; redrawVisual(key); }
  else if (act === "png") exportPng(key, inFocus);
  else if (act === "csv") exportCsv(key);
  else if (act === "focus") openFocus(key);
});
$("focusClose").addEventListener("click", closeFocus);
$("focusModal").addEventListener("click", (e) => { if (e.target === $("focusModal")) closeFocus(); });
$("focusModal").addEventListener("keydown", (e) => {  // keep Tab inside the dialog while it is open
  if (e.key !== "Tab") return;
  const items = [...$("focusModal").querySelectorAll("button, select, [tabindex]")].filter((x) => !x.disabled && x.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

// Rows of the ranking tables are clickable too: they filter the dashboard like a click on a bar.
const rowAttrs = (dim, name) => ` data-dim="${dim}" data-val="${esc(name)}" tabindex="0"${state.sel[dim] && state.sel[dim].includes(name) ? ' class="on"' : ""}`;
function rowPick(e) {
  const tr = e.target.closest && e.target.closest("tr[data-dim]");
  if (tr) selectValue(tr.dataset.dim, tr.dataset.val, multiKey(e));
}
document.addEventListener("click", rowPick);
document.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("tr[data-dim]")) { e.preventDefault(); rowPick(e); } });

// Pictures of the charts for the PDF report. They are drawn off-screen in the LIGHT theme (white background, dark text)
// whatever theme is on screen, so the printed report is always readable.
async function captureCharts(r) {
  const out = {};
  if (typeof Chart === "undefined" || !r || r.empty) return out;
  const o = { offscreen: true, s: 2 };
  const t = CH.trend(r, LIGHT, { ...o, trendKey: "monthly" });
  const jobs = {
    trend: t && t.cfg, category: CH.category(r, LIGHT, o), products: CH.products(r, LIGHT, o), regions: CH.regions(r, LIGHT, o), profit: CH.profit(r, LIGHT, o),
    comparison: CH.comparison(r, LIGHT, o, "month") || CH.comparison(r, LIGHT, o, "year"), anomaly: CH.anomaly(r, LIGHT, o),
  };
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-20000px;top:0;width:1600px;height:720px;overflow:hidden";
  document.body.append(host);
  const whiteBg = { id: "whiteBg", beforeDraw: (c) => { const x = c.ctx; x.save(); x.fillStyle = "#ffffff"; x.fillRect(0, 0, c.width, c.height); x.restore(); } };
  try {
    for (const [key, cfg] of Object.entries(jobs)) {
      if (!cfg) continue;
      const canvas = document.createElement("canvas");
      canvas.width = 1600; canvas.height = 720;
      host.append(canvas);
      try {
        const chart = new Chart(canvas, { ...cfg, options: merge(cfg.options, { devicePixelRatio: 1 }), plugins: [whiteBg] });
        out[key] = canvas.toDataURL("image/png");
        chart.destroy();
      } catch (e) { /* a chart that fails to draw is simply left out of the report */ }
      canvas.remove();
    }
  } finally { host.remove(); }
  return out;
}

// ADVANCED SECTIONS (tables)
const tbl = (head, rows) => `<thead><tr>${head.map((h) => `<th${h.startsWith("#") ? ' class="num"' : ""}>${esc(h.replace(/^#/, ""))}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody>`;
const trendBadge = (t) => `<span class="trend ${esc(t)}">${t === "positive" ? "&#9650; Positive" : t === "negative" ? "&#9660; Negative" : t === "flat" ? "&#9644; Flat" : "N/A"}</span>`;

function renderAdvanced(r) {
  const secs = ["cardRecs", "cardQuality", "cardAnomaly", "cardProducts", "cardCatTable"];
  if (!r.comparison && !r.data_quality) {  // older result or advanced module failed
    $("advError").textContent = r.advanced_error || "Advanced analytics are not available for this result.";
    showEl("advError", true); secs.forEach((id) => showEl(id, false));
    $("cmpMonth").innerHTML = $("cmpYear").innerHTML = "";
    return;
  }
  showEl("advError", false); secs.forEach((id) => showEl(id, true));
  renderSmartRecs(r.smart_recommendations || []);
  renderCompare(r.comparison);
  renderQuality(r.data_quality);
  renderAnomalies(r.anomalies);
  renderProducts(r);
}


// DEEP DIVE
function renderDeep(r) {
  const d = r.deep;
  const chartsOk = typeof Chart !== "undefined", T = theme();
  const ids = ["cardForecast", "cardSeason", "cardRfm", "cardAbc", "cardMatrix", "cardDisc"];
  if (!d) { ids.forEach((i) => showEl(i, false)); $("execSummary").classList.add("hidden"); $("deepNote").textContent = r.deep_error || "Deep dive is not available for this result."; showEl("deepNote", true); return; }
  ids.forEach((i) => showEl(i, true));
  const why = [];
  const bad = (k, id) => { if (!d[k] || !d[k].available) { showEl(id, false); mkChart({ cardForecast: "cForecast", cardSeason: "cSeason", cardRfm: "cRfm", cardMatrix: "cMatrix", cardDisc: "cDisc" }[id]); why.push(d[k] ? d[k].reason : "not available"); return true; } return false; };

  // executive summary + health score
  const sm = d.summary || {};
  if ((sm.lines && sm.lines.length) || sm.health) {
    const h = sm.health, tone = h ? (h.score >= 70 ? "good" : h.score >= 45 ? "mid" : "bad") : "";
    const ring = h ? `<div class="health ${tone}" style="--p:${h.score}"><div class="health-in"><strong>${fmt(h.score)}</strong><span>health</span></div></div>` : "";
    const parts = h ? `<div class="hparts">${h.parts.map((p) => `<div class="hp"><span>${esc(p.name)}</span><div class="bar"><i style="width:${p.score}%"></i></div><b>${fmt(p.score)}</b></div>`).join("")}</div>` : "";
    $("execSummary").innerHTML = `<div class="exec-main"><h3>Executive summary <button type="button" class="exec-copy" id="copySummary">Copy</button></h3><ul class="exec-list">${(sm.lines || []).map((l) => `<li class="${esc(l.tone)}">${esc(l.text)}</li>`).join("")}</ul></div>` +
      (h ? `<div class="exec-health">${ring}${parts}<details><summary>What is this score?</summary><p class="muted small">${esc(h.method)}</p></details></div>` : "");
    $("execSummary").classList.remove("hidden");
    // handy for pasting the findings into an email or a report
    $("copySummary").onclick = async () => {
      const text = "Executive summary\n" + (sm.lines || []).map((l) => "- " + l.text).join("\n");
      try { await navigator.clipboard.writeText(text); toast("Summary copied.", "success", 2500); }
      catch (e) { toast("Could not copy automatically. Select the text and copy it by hand.", "warn", 5000); }
    };
  } else $("execSummary").classList.add("hidden");

  // forecast
  if (!bad("forecast", "cardForecast")) {
    const f = d.forecast, hist = f.history.slice(-24), n = hist.length;
    const labels = hist.map((x) => x.label).concat(f.forecast.map((x) => x.label));
    const pad = (a) => Array(n).fill(null).concat(a);
    const last = hist[n - 1].revenue;
    $("fcBadge").textContent = f.backtest_mape_pct != null ? `back-test error ~${fmt(f.backtest_mape_pct, 1)}%` : "not back-tested (short history)";
    $("fcStats").innerHTML = [`Next 3 months: ${fmt(f.next_total)}`, f.vs_last3_pct != null ? `vs last 3 months: ${f.vs_last3_pct > 0 ? "+" : ""}${fmt(f.vs_last3_pct, 1)}%` : null,
      `Trend: ${f.trend_per_month > 0 ? "+" : ""}${fmt(f.trend_per_month)} per month`, f.uses_seasonality ? "Seasonality included" : "No seasonality (under 24 months)"].filter(Boolean).map((t) => `<span class="chip">${esc(t)}</span>`).join("");
    $("fcMethod").textContent = f.method;
    if (chartsOk) mkChart("cForecast", { type: "line", data: { labels, datasets: [
      { label: "High (80%)", data: pad(f.forecast.map((x) => x.high)).map((v, i) => (i === n - 1 ? last : v)), borderColor: "transparent", backgroundColor: alpha(T.palette[0], 0.14), fill: "+1", pointRadius: 0, order: 3 },
      { label: "Low (80%)", data: pad(f.forecast.map((x) => x.low)).map((v, i) => (i === n - 1 ? last : v)), borderColor: "transparent", pointRadius: 0, fill: false, order: 3 },
      { label: "Actual", data: hist.map((x) => x.revenue), borderColor: T.palette[0], backgroundColor: T.palette[0], tension: 0.25, borderWidth: 2.4, pointRadius: 2.5, order: 1 },
      { label: "Forecast", data: pad(f.forecast.map((x) => x.revenue)).map((v, i) => (i === n - 1 ? last : v)), borderColor: T.palette[1], borderDash: [6, 5], backgroundColor: T.palette[1], tension: 0.25, borderWidth: 2.4, pointRadius: 3.5, order: 2 }] },
      options: baseOpts(T, {}, { plugins: { legend: { labels: { filter: (i) => !i.text.includes("(80%)") } }, tooltip: { callbacks: { label: (c) => (c.dataset.label.includes("(80%)") || c.parsed.y == null ? null : `${c.dataset.label}: ${fmt(c.parsed.y)}`) } } } }) });
  }

  // seasonality
  if (!bad("seasonality", "cardSeason")) {
    const s = d.seasonality;
    $("seasonText").textContent = `Seasonality is ${s.strength}. ${s.best_month} is usually the strongest month (index ${fmt(s.best_index)}) and ${s.worst_month} the weakest (${fmt(s.worst_index)}). ${s.method}`;
    if (chartsOk) mkChart("cSeason", { type: "bar", data: { labels: s.months.map((m) => m.month), datasets: [{ label: "Index (100 = average)", data: s.months.map((m) => m.index),
      backgroundColor: s.months.map((m) => (m.index >= 100 ? T.palette[2] : alpha(T.palette[3], 0.85))), borderRadius: 4 }] },
      options: baseOpts(T, {}, { plugins: { legend: { display: false } }, scales: { y: { beginAtZero: false } } }) });
  }

  // customer segments
  if (!bad("customers", "cardRfm")) {
    const c = d.customers, colors = [T.palette[2], T.palette[0], T.palette[4], T.palette[5], T.palette[3], T.palette[8]];
    $("rfmStats").innerHTML = [`Customers: ${fmt(c.total_customers)}`, `Repeat customers: ${fmt(c.repeat_rate_pct, 1)}%`, `Avg orders / customer: ${fmt(c.avg_orders_per_customer, 1)}`,
      `Avg revenue / customer: ${fmt(c.avg_revenue_per_customer)}`, `Top 10% customers: ${fmt(c.top10pct_share, 1)}% of revenue`].map((t) => `<span class="chip">${esc(t)}</span>`).join("");
    $("rfmTable").innerHTML = tbl(["Segment", "#Customers", "#Revenue %", "#Avg recency (days)", "What to do"],
      c.segments.map((x, i) => `<tr><td><span class="dot" style="background:${colors[i % 6]}"></span><strong>${esc(x.segment)}</strong></td><td class="num">${fmt(x.customers)}</td><td class="num">${fmt(x.revenue_pct, 1)}</td><td class="num">${fmt(x.avg_recency_days)}</td><td>${esc(x.advice)}</td></tr>`));
    $("rfmMethod").textContent = c.method + ` Reference date: ${c.snapshot_date}.`;
    if (chartsOk) mkChart("cRfm", { type: "doughnut", data: { labels: c.segments.map((x) => x.segment), datasets: [{ data: c.segments.map((x) => x.revenue), backgroundColor: colors, borderColor: T.surface, borderWidth: 2 }] },
      options: { responsive: true, maintainAspectRatio: false, cutout: "62%", plugins: { legend: { position: "bottom", labels: { color: T.ink, usePointStyle: true, boxWidth: 8 } }, tooltip: { callbacks: { label: (x) => `${x.label}: ${fmt(x.parsed)} revenue` } } } } });
  }

  // Abc
  if (!bad("abc", "cardAbc")) {
    const a = d.abc;
    $("abcBars").innerHTML = a.classes.map((c) => `<div class="abc"><div class="abc-top"><span class="abc-tag ${c.class}">${c.class}</span><strong>${fmt(c.products)} products</strong><span class="muted small">(${fmt(c.products_pct, 0)}%)</span><span class="abc-rev">${fmt(c.revenue_pct, 1)}% of revenue</span></div><div class="bar"><i class="${c.class}" style="width:${c.revenue_pct}%"></i></div><div class="muted small">${esc(c.examples.join(", "))}</div></div>`).join("");
    $("abcMethod").textContent = a.method;
  }

  // product matrix
  if (!bad("matrix", "cardMatrix")) {
    const m = d.matrix, qc = { Star: T.palette[2], "Cash cow": T.palette[0], "Question mark": T.palette[1], Dog: T.palette[3] };
    $("matrixLegend").innerHTML = m.summary.map((q) => `<div class="quad"><span class="dot" style="background:${qc[q.quadrant]}"></span><strong>${esc(q.quadrant)}</strong> <span class="muted small">(${q.products})</span><div class="muted small">${esc(q.advice)}</div><div class="small">${esc(q.names.join(", "))}</div></div>`).join("");
    if (chartsOk) mkChart("cMatrix", { type: "scatter", data: { datasets: Object.keys(qc).map((k) => ({ label: k, data: m.points.filter((p) => p.quadrant === k).map((p) => ({ x: p.revenue, y: p.margin, name: p.product })), backgroundColor: alpha(qc[k], 0.85), pointRadius: 7, pointHoverRadius: 9 })) },
      options: baseOpts(T, {}, { interaction: { mode: "nearest", intersect: true }, scales: { x: { beginAtZero: true, title: { display: true, text: "Revenue", color: T.muted }, ticks: { color: T.muted, callback: (v) => fmtC(v) }, grid: { color: T.line } }, y: { beginAtZero: false, title: { display: true, text: "Margin %", color: T.muted }, ticks: { color: T.muted }, grid: { color: T.line } } },
        plugins: { tooltip: { callbacks: { label: (c) => `${c.raw.name}: revenue ${fmt(c.raw.x)}, margin ${fmt(c.raw.y, 1)}%` } } } }) });
  }

  // discounts
  if (!bad("discounts", "cardDisc")) {
    const x = d.discounts, hasM = x.bands.some((b) => b.margin_pct != null);
    $("discTable").innerHTML = tbl(["Discount", "#Revenue %"].concat(hasM ? ["#Margin %"] : []), x.bands.map((b) => `<tr><td>${esc(b.band)}</td><td class="num">${fmt(b.revenue_pct, 1)}</td>${hasM ? `<td class="num">${fmt(b.margin_pct, 1)}</td>` : ""}</tr>`));
    $("discText").textContent = (x.finding ? x.finding + " " : "") + `${fmt(x.discounted_revenue_pct, 1)}% of revenue comes from discounted lines.`;
    if (chartsOk) mkChart("cDisc", { type: "bar", data: { labels: x.bands.map((b) => b.band), datasets: [{ label: hasM ? "Margin %" : "Revenue %", data: x.bands.map((b) => (hasM ? b.margin_pct : b.revenue_pct)), backgroundColor: x.bands.map((_, i) => alpha(T.palette[0], 1 - i * 0.14)), borderRadius: 4 }] },
      options: baseOpts(T, {}, { plugins: { legend: { display: false } } }) });
  }
  $("deepNote").innerHTML = why.length ? `<strong>Some deep-dive cards are hidden:</strong><ul>${[...new Set(why)].map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : "";
  showEl("deepNote", why.length > 0);
}

function renderSmartRecs(list) {
  $("smartRecs").innerHTML = list.length
    ? list.map((x) => `<li class="${esc(x.priority)}"><span class="pri ${esc(x.priority)}">${esc(x.priority)}</span><strong>${esc(x.title)}</strong> <span class="muted small">(${esc(x.area)})</span><br>${esc(x.recommendation)}<span class="why">Why: ${esc(x.reason)}</span></li>`).join("")
    : "<li>No recommendations could be generated from the selected rows.</li>";
}

function cmpBlock(title, c) {
  if (!c || !c.available) return `<h3>${esc(title)}</h3><div class="na">Not available: ${esc((c && c.reason) || "not enough data")}</div>`;
  const rows = [["Revenue", "revenue", 0], ["Orders", "orders", 0], ["Profit", "profit", 0], ["Average order value", "aov", 2]]
    .filter(([, k]) => c.current[k] != null)
    .map(([label, k, d]) => `<tr><td>${label}</td><td class="num">${fmt(c.previous[k], d)}</td><td class="num">${fmt(c.current[k], d)}</td><td class="num">${pct(c.growth[k + "_pct"])}</td><td>${trendBadge(c.trend[k])}</td></tr>`);
  const noProfit = c.current.profit == null ? '<p class="muted small">Profit is not shown because the file has no profit (or cost) column.</p>' : "";
  return `<h3>${esc(title)}</h3><div class="scroll"><table>${tbl(["Metric", "#" + c.previous_label, "#" + c.current_label, "#Growth", "Trend"], rows)}</table></div>${noProfit}`;
}

function renderCompare(c) {
  $("cmpMonth").innerHTML = cmpBlock("Latest complete month vs previous month", c && c.month);
  $("cmpYear").innerHTML = cmpBlock("Latest year vs previous year", c && c.year);
  const notes = [];
  [c && c.month, c && c.year].forEach((x) => (x && x.notes ? notes.push(...x.notes) : 0));
  if (c && c.notes) notes.push(...c.notes);
  $("cmpNotes").innerHTML = [...new Set(notes)].map((t) => `<li>${esc(t)}</li>`).join("");
}

function renderQuality(q) {
  if (!q) return;
  const tile = (label, d) => `<div class="kpi score"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${d.score == null ? "N/A" : fmt(d.score, 1)}</div><div class="kpi-sub"><span class="band ${esc((d.band || "").split(" ")[0])}">${esc(d.band || "")}</span> out of 100</div></div>`;
  $("dqTiles").innerHTML = tile("Before cleaning", q.before) + tile("After cleaning", q.after) +
    (q.change != null ? `<div class="kpi"><div class="kpi-label">Change from cleaning</div><div class="kpi-value">${q.change > 0 ? "+" : ""}${fmt(q.change, 1)}</div><div class="kpi-sub">points</div></div>` : "");
  const rows = q.before.checks.map((b, i) => {
    const a = q.after.checks[i];
    const cell = (c) => (c.applicable ? `${fmt(c.points, 1)} / ${c.max_points}<br><span class="muted small">${fmt(c.bad)} of ${fmt(c.total)} (${fmt(c.bad_pct, 2)}%)</span>` : `<span class="muted">not applicable</span>`);
    return `<tr><td><strong>${esc(b.name)}</strong></td><td class="num">${cell(b)}</td><td class="num">${cell(a)}</td><td>${esc(b.applicable ? b.reason : b.detail || "No column to check.")}</td></tr>`;
  });
  $("dqTable").innerHTML = tbl(["Check", "#Points before", "#Points after", "What was found (before cleaning)"], rows);
  const w = q.before.checks.map((c) => `${c.name} ${c.max_points}`).join(", ");
  $("dqFormula").textContent = q.formula + " Weights: " + w + ".";
  $("dqSuggest").innerHTML = q.suggestions.length ? q.suggestions.map((s) => `<li><strong>${esc(s.check)}:</strong> ${esc(s.text)}</li>`).join("") : "<li>No data quality problems were found by these checks.</li>";
  $("dqNote").textContent = q.note || "";
}

function renderAnomalies(a) {
  if (!a) return;
  const entries = Object.entries(a.counts || {});
  $("anSummary").innerHTML = entries.length ? entries.map(([k, v]) => `<span class="chip">${esc(k)}: ${fmt(v)}</span>`).join("") : '<span class="chip">No anomalies found by the rules used</span>';
  const range = (x) => (x.expected_low != null ? `${fmt(x.expected_low)} to ${fmt(x.expected_high)}` : `Baseline: ${fmt(x.baseline)}`);
  const rows = (a.items || []).map((x) => `<tr><td>${esc(x.type)}</td><td>${esc(x.when)}</td><td>${esc(x.item)}</td><td class="num">${fmt(x.actual)}</td><td>${esc(range(x))}</td><td>${esc(x.reason)}</td></tr>`);
  $("anTable").innerHTML = rows.length ? tbl(["Detected", "When", "Related to", "#Actual", "Expected range / baseline", "Reason"], rows) : '<tbody><tr><td class="na">No unusual values were detected.</td></tr></tbody>';
  $("anMethods").innerHTML = (a.methods || []).map((t) => `<li>${esc(t)}</li>`).join("");
  $("anNotes").innerHTML = (a.notes || []).map((t) => `<li>${esc(t)}</li>`).join("");
}

function renderProducts(r) {
  const pa = r.product_analysis, ca = r.category_analysis;
  if (pa && pa.available) {
    const c = pa.concentration || {};
    $("concChips").innerHTML = [["Top product", c.top1_pct], ["Top 3 products", c.top3_pct], ["Top 5 products", c.top5_pct], ["Top 10 products", c.top10_pct], ["Top 20% of products", c.top20pct_share]]
      .filter(([, v]) => v != null).map(([l, v]) => `<span class="chip">${l}: ${fmt(v, 1)}% of revenue</span>`).join("") +
      (c.level ? `<span class="chip">Concentration: ${esc(c.level)}</span>` : "") + (c.effective_products ? `<span class="chip">Effective no. of products: ${fmt(c.effective_products, 1)}</span>` : "");
    $("concText").textContent = c.explanation || "";
    const hasP = pa.top[0] && pa.top[0].profit != null;
    const head = ["#Rank", "Product", "#Revenue", "#Share %", "#Cumulative %"].concat(hasP ? ["#Profit", "#Margin %"] : []);
    const line = (p, cum) => `<tr${rowAttrs("products", p.name)}><td class="num">${p.rank}</td><td>${esc(p.name)}</td><td class="num">${fmt(p.revenue)}</td><td class="num">${fmt(p.share_pct, 1)}</td><td class="num">${cum ? fmt(p.cumulative_pct, 1) : ""}</td>${hasP ? `<td class="num">${fmt(p.profit)}</td><td class="num">${fmt(p.margin_pct, 1)}</td>` : ""}</tr>`;
    $("topTable").innerHTML = tbl(head, pa.top.map((p) => line(p, true)));
    $("bottomTable").innerHTML = pa.bottom.length ? tbl(head, pa.bottom.map((p) => line(p, false))) : '<tbody><tr><td class="na">No separate bottom list.</td></tr></tbody>';
    $("bottomNote").textContent = pa.bottom_note || "";
  } else {
    $("concChips").innerHTML = ""; $("concText").textContent = "";
    $("topTable").innerHTML = `<tbody><tr><td class="na">Not available: ${esc((pa && pa.reason) || "needs a product column")}</td></tr></tbody>`;
    $("bottomTable").innerHTML = ""; $("bottomNote").textContent = "";
  }
  if (ca && ca.available) {
    const hasM = ca.items.some((x) => x.margin_pct != null), hasC = ca.items.some((x) => x.recent_change_pct != null);
    const label = { best: "Best performing", low: "Low performing", middle: "Middle" };
    const rows = ca.items.map((x) => `<tr${rowAttrs("categories", x.name)}><td class="num">${x.rank}</td><td>${esc(x.name)}</td><td class="num">${fmt(x.revenue)}</td><td class="num">${fmt(x.share_pct, 1)}</td>${hasM ? `<td class="num">${fmt(x.margin_pct, 1)}</td>` : ""}${hasC ? `<td class="num">${pct(x.recent_change_pct)}</td>` : ""}<td><span class="band ${esc(x.band)}">${esc(label[x.band])}</span></td><td>${x.needs_attention.length ? esc("Needs attention: " + x.needs_attention.join("; ")) : ""}</td></tr>`);
    $("catTable").innerHTML = tbl(["#Rank", "Category", "#Revenue", "#Share %"].concat(hasM ? ["#Margin %"] : [], hasC ? ["#Recent change"] : [], ["Band", "Notes"]), rows);
    $("catNote").textContent = ca.window_note || "";
  } else {
    $("catTable").innerHTML = `<tbody><tr><td class="na">Not available: ${esc((ca && ca.reason) || "needs a category column")}</td></tr></tbody>`;
    $("catNote").textContent = "";
  }
}

// Exports
async function withBusy(btn, label, fn) {
  const old = btn.innerHTML;
  btn.disabled = true; btn.classList.add("busy"); btn.querySelector("span") && (btn.querySelector("span").textContent = label);
  try { await fn(); } finally { btn.disabled = false; btn.classList.remove("busy"); btn.innerHTML = old; }
}

async function downloadPdf() {
  if (!state.report) return;
  closeMenus();
  await withBusy($("pdfBtn"), "Preparing...", async () => {
    try {
      await settle();  // make sure the charts match the current filters
      if (state.view.empty) throw new Error("No rows match the selected filters, so there is nothing to put in a report.");
      const f = currentFilters();
      const charts = await captureCharts(state.view);
      if (!Object.keys(charts).length) toast("Charts are not available (Chart.js did not load), so the PDF will contain tables and text only.", "warn", 7000);
      const res = await postJson("/api/pdf", { reportFile: state.report, filters: f, charts });
      download("/api/download-pdf/" + encodeURIComponent(res.file), "sales_business_report.pdf");
      toast("PDF report created" + (filtersActive(f) ? " for the current filters." : "."), "success");
    } catch (e) { toast(e.message, "error", 9000); }
  });
}

async function downloadExcel() {
  closeMenus();
  try {
    await settle();
    const f = currentFilters();
    if (!filtersActive(f)) return download("/api/download/" + encodeURIComponent(state.report), "sales_analysis_results.xlsx");
    const res = await postJson("/api/export", { reportFile: state.report, filters: f });
    download("/api/download/" + encodeURIComponent(res.file), "sales_analysis_results.xlsx");
    toast("Excel file created for the current filters.", "success");
  } catch (e) { toast(e.message, "error", 8000); }
}

function downloadJson() {
  closeMenus();
  if (!state.view) return;
  const blob = new Blob([JSON.stringify({ filters: currentFilters(), result: state.view }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  download(url, "sales_analysis_results.json");
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// Theme, navigation, wiring
function applyTheme(t, save = true) {
  document.documentElement.dataset.theme = t;
  if (save) { try { localStorage.setItem("ssa-theme", t); } catch (e) { /* storage may be blocked */ } }
  $("themeIcon").innerHTML = `<use href="#i-${t === "dark" ? "sun" : "moon"}"/>`;
  $("themeBtn").setAttribute("aria-label", t === "dark" ? "Switch to light theme" : "Switch to dark theme");
  $("themeBtn").setAttribute("aria-pressed", String(t === "dark"));
  if (state.view && !state.view.empty && typeof Chart !== "undefined") drawCharts(state.view);  // charts take their colours from the theme
}

function wire() {
  makeMultiSelect("products", "msProducts", "lblProducts", "product");
  makeMultiSelect("categories", "msCategories", "lblCategories", "category");
  makeMultiSelect("regions", "msRegions", "lblRegions", "region");
  Object.values(MS).forEach((m) => { m.setOptions({ available: false, values: [] }, ""); });
  initToolbars();
  attachBrush($("cTrend"));

  $("fileInput").addEventListener("change", (e) => { if (e.target.files[0]) uploadFile(e.target.files[0]); e.target.value = ""; });
  const dz = $("dropzone");
  ["dragover", "dragenter"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
  dz.addEventListener("drop", (e) => { if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]); });
  dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("fileInput").click(); } });
  $("sampleFull").addEventListener("click", () => useSample("full"));
  $("sampleAlt").addEventListener("click", () => useSample("alt"));
  $("sampleMessy").addEventListener("click", () => useSample("messy"));
  $("analyzeBtn").addEventListener("click", runAnalysis);

  // filters
  $("fPreset").addEventListener("change", (e) => { applyPreset(e.target.value); filtersChanged(); });
  ["fFrom", "fTo"].forEach((id) => $(id).addEventListener("change", () => { $("fPreset").value = "custom"; if (dateOk()) filtersChanged(); else renderActiveChips(currentFilters()); }));
  $("resetBtn").addEventListener("click", resetFilters);
  $("emptyReset").addEventListener("click", resetFilters);
  $("fbToggle").addEventListener("click", () => { const c = $("fbBody").classList.toggle("collapsed"); $("fbToggle").setAttribute("aria-expanded", String(!c)); });
  document.addEventListener("click", (e) => { if (!e.target.closest(".ms") && !e.target.closest(".menu-wrap")) closeMenus(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (state.focus) closeFocus(); closeMenus(); document.body.classList.remove("nav-open"); } });

  // exports
  $("pdfBtn").addEventListener("click", downloadPdf);
  $("exportBtn").addEventListener("click", () => { const open = $("exportMenu").classList.contains("hidden"); closeMenus(); showEl("exportMenu", open); $("exportBtn").setAttribute("aria-expanded", String(open)); });
  $("dlExcel").addEventListener("click", downloadExcel);
  $("dlJson").addEventListener("click", downloadJson);
  $("printBtn").addEventListener("click", () => { closeMenus(); window.print(); });

  // theme + navigation
  $("themeBtn").addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
  applyTheme(document.documentElement.dataset.theme || "light", false);
  $("menuBtn").addEventListener("click", () => { const o = document.body.classList.toggle("nav-open"); $("menuBtn").setAttribute("aria-expanded", String(o)); });
  $("scrim").addEventListener("click", () => document.body.classList.remove("nav-open"));
  $("sideNav").addEventListener("click", (e) => { if (e.target.closest("a")) document.body.classList.remove("nav-open"); });
  if ("IntersectionObserver" in window) {
    const links = new Map([...document.querySelectorAll("[data-nav]")].map((a) => [a.dataset.nav, a]));
    const io = new IntersectionObserver((entries) => entries.forEach((en) => {
      if (en.isIntersecting) { links.forEach((a) => a.classList.remove("active")); const a = links.get(en.target.id); if (a) a.classList.add("active"); }
    }), { rootMargin: "-30% 0px -60% 0px" });
    links.forEach((a, id) => { const el = $(id); if (el) io.observe(el); });
  }
}

wire();

"use strict";
// account.js - the signed-in user's menu (top bar), activity log and account settings dialogs.
// Loaded after app.js and re-uses its helpers ($, esc, ic, toast, showEl).

const me = { user: null, trap: null };

const ACTIVITY = {
  signup: ["Account created", "user"], login: ["Signed in", "shield"], login_failed: ["Failed sign-in attempt", "alert", true], logout: ["Signed out", "logout"],
  logout_others: ["Signed out other devices", "logout"], profile: ["Profile updated", "user"], password: ["Password changed", "key"],
  upload: ["Uploaded a file", "upload"], sample: ["Loaded sample data", "grid"], analyze: ["Ran an analysis", "trend"],
  save_view: ["Saved a view to My Library", "save"], delete_view: ["Deleted a saved view", "trash"], open_saved: ["Opened a saved analysis", "folder"], rename: ["Renamed a dataset", "edit"], delete_dataset: ["Deleted a dataset", "trash"], export_csv: ["Exported cleaned data (CSV)", "download"], run_sql: ["Ran a SQL query", "code"],
  export_pdf: ["Created a PDF report", "download"], export_xlsx: ["Created Excel results", "download"], download_xlsx: ["Downloaded Excel results", "download"],
  
};

function timeAgo(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  if (s < 7 * 86400) return Math.round(s / 86400) + " d ago";
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
const fullTime = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const initials = (n) => (String(n || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("") || "?").toUpperCase();

async function authApi(url, body) {
  let res;
  try { res = await fetch(url, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); }
  catch (e) { throw Object.assign(new Error("Cannot reach the server. Is it running?"), { fields: {} }); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === "auth") { location.href = "/login?expired=1"; throw new Error(data.error); }
  if (!res.ok) throw Object.assign(new Error(data.error || "Request failed."), { fields: data.fields || {}, status: res.status });
  return data;
}

// dialog helper (focus trap, Escape, click outside)
function openDialog(title, bodyHtml, opener) {
  closeDialog();
  const scrim = document.createElement("div");
  scrim.className = "dlg-scrim";
  scrim.innerHTML = `<div class="dlg" role="dialog" aria-modal="true" aria-labelledby="dlgTitle">
    <div class="dlg-head"><h3 id="dlgTitle">${esc(title)}</h3><button type="button" class="icon-btn" id="dlgClose" aria-label="Close">${ic("x")}</button></div>
    <div class="dlg-body">${bodyHtml}</div></div>`;
  document.body.append(scrim);
  document.body.style.overflow = "hidden";
  const dlg = scrim.firstElementChild;
  const close = () => closeDialog(opener);
  scrim.addEventListener("mousedown", (e) => { if (e.target === scrim) close(); });
  $("dlgClose").addEventListener("click", close);
  me.trap = (e) => {
    if (e.key === "Escape") { e.preventDefault(); return close(); }
    if (e.key !== "Tab") return;
    const f = [...dlg.querySelectorAll("button,input,a[href],[tabindex]:not([tabindex='-1'])")].filter((x) => !x.disabled && x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  document.addEventListener("keydown", me.trap);
  setTimeout(() => { const f = dlg.querySelector("input,button:not(#dlgClose)"); (f || $("dlgClose")).focus(); }, 30);
  return dlg;
}
function closeDialog(returnTo) {
  const s = document.querySelector(".dlg-scrim");
  if (s) s.remove();
  document.body.style.overflow = "";
  if (me.trap) { document.removeEventListener("keydown", me.trap); me.trap = null; }
  if (returnTo && returnTo.focus) returnTo.focus();
}

// user menu
function paintUser() {
  const u = me.user;
  $("userAvatar").textContent = initials(u.name);
  $("userName").textContent = u.name.split(" ")[0];
  $("userMenuAvatar").textContent = initials(u.name);
  $("userMenuName").textContent = u.name;
  $("userMenuEmail").textContent = u.email;
  const w = $("welcomeLine");
  if (w) w.textContent = `${new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 18 ? "Good afternoon" : "Good evening"}, ${u.name.split(" ")[0]}`;
}
function setMenu(open) {
  showEl("userMenu", open);
  $("userBtn").setAttribute("aria-expanded", String(open));
  if (open) { const first = $("userMenu").querySelector("button"); if (first) first.focus(); }
}

async function signOut() {
  const btn = $("menuLogout"); btn.disabled = true;
  try { await authApi("/api/auth/logout", {}); } catch (e) { /* leave anyway */ }
  location.href = "/login?signedout=1";
}

// activity log
async function showActivity(opener) {
  const dlg = openDialog("Activity log", `<p class="muted small">Recent actions on your account. If you see something you don't recognise, change your password.</p><div id="actBody"><p class="empty-note"><span class="spinner inline"></span>Loading...</p></div>`, opener);
  try {
    const { items } = await authApi("/api/auth/activity?limit=100");
    dlg.querySelector("#actBody").innerHTML = items.length ? `<ul class="act-list">` + items.map((a) => {
      const [label, icon, bad] = ACTIVITY[a.type] || [a.type, "info"];
      const meta = [a.detail, a.device].filter(Boolean).join(" · ");
      return `<li class="act-item${bad ? " bad" : ""}"><span class="act-ic">${ic(icon)}</span><div class="act-main"><strong>${esc(label)}</strong>${meta ? `<span>${esc(meta)}</span>` : ""}</div><time class="act-time" datetime="${esc(a.t)}" title="${esc(fullTime(a.t))}">${esc(timeAgo(a.t))}</time></li>`;
    }).join("") + `</ul>` : `<p class="empty-note">No activity yet.</p>`;
  } catch (e) { dlg.querySelector("#actBody").innerHTML = `<div class="msg error">${esc(e.message)}</div>`; }
}

// account settings
function fieldErr(dlg, id, msg) { const i = dlg.querySelector("#" + id), e = dlg.querySelector("#" + id + "Err"); i.setAttribute("aria-invalid", msg ? "true" : "false"); e.textContent = msg || ""; }

async function showAccount(opener) {
  const u = me.user;
  const dlg = openDialog("Account settings", `
    <h4>Profile</h4>
    <dl class="kv"><dt>Email</dt><dd>${esc(u.email)}</dd><dt>Member since</dt><dd>${esc(new Date(u.createdAt).toLocaleDateString(undefined, { dateStyle: "long" }))}</dd></dl>
    <form id="profForm" novalidate>
      <div class="field"><label for="acName">Display name</label><input id="acName" type="text" maxlength="60" value="${esc(u.name)}" autocomplete="name" aria-describedby="acNameErr"><p class="field-err" id="acNameErr" aria-live="polite"></p></div>
      <div class="btn-row"><button class="btn primary" type="submit" id="profBtn">Save name</button></div>
    </form>
    <h4>Change password</h4>
    <form id="pwForm" novalidate>
      <div class="field"><label for="acCur">Current password</label><input id="acCur" type="password" autocomplete="current-password" aria-describedby="acCurErr"><p class="field-err" id="acCurErr" aria-live="polite"></p></div>
      <div class="field"><label for="acNew">New password</label><input id="acNew" type="password" autocomplete="new-password" aria-describedby="acNewErr"><p class="field-err" id="acNewErr" aria-live="polite"></p></div>
      <p class="muted small">At least 8 characters, with a letter and a number. Changing it signs you out on your other devices.</p>
      <div class="btn-row"><button class="btn primary" type="submit" id="pwBtn">Update password</button></div>
    </form>
    <h4>Where you're signed in</h4>
    <div id="sessBody"><p class="muted small"><span class="spinner inline"></span>Loading...</p></div>`, opener);

  dlg.querySelector("#profForm").addEventListener("submit", async (e) => {
    e.preventDefault(); const name = dlg.querySelector("#acName").value.trim(); fieldErr(dlg, "acName", "");
    if (name.length < 2) return fieldErr(dlg, "acName", "Please enter your name (at least 2 characters).");
    const b = dlg.querySelector("#profBtn"); b.disabled = true;
    try { const r = await authApi("/api/auth/profile", { name }); me.user = r.user; paintUser(); toast("Name updated.", "info", 3000); }
    catch (err) { fieldErr(dlg, "acName", (err.fields && err.fields.name) || err.message); }
    finally { b.disabled = false; }
  });
  dlg.querySelector("#pwForm").addEventListener("submit", async (e) => {
    e.preventDefault(); fieldErr(dlg, "acCur", ""); fieldErr(dlg, "acNew", "");
    const cur = dlg.querySelector("#acCur").value, next = dlg.querySelector("#acNew").value;
    if (!cur) return fieldErr(dlg, "acCur", "Enter your current password.");
    if (next.length < 8 || !/[A-Za-z]/.test(next) || !/\d/.test(next)) return fieldErr(dlg, "acNew", "Use 8+ characters with a letter and a number.");
    const b = dlg.querySelector("#pwBtn"); b.disabled = true;
    try {
      await authApi("/api/auth/password", { current: cur, next });
      dlg.querySelector("#pwForm").reset(); toast("Password updated. Other devices were signed out.", "info", 5000); loadSessions(dlg);
    } catch (err) {
      const f = err.fields || {};
      if (f.current) fieldErr(dlg, "acCur", f.current); else fieldErr(dlg, "acNew", f.next || err.message);
    } finally { b.disabled = false; }
  });
  loadSessions(dlg);
}

async function loadSessions(dlg) {
  const box = dlg.querySelector("#sessBody"); if (!box) return;
  try {
    const { sessions } = await authApi("/api/auth/sessions");
    box.innerHTML = sessions.map((s) => `<div class="sess"><div><strong>${esc(s.device)}</strong>${s.current ? ` <span class="tag-now">This device</span>` : ""}<small>${esc(s.ip || "unknown IP")} · active ${esc(timeAgo(s.lastSeen))}</small></div></div>`).join("") +
      (sessions.length > 1 ? `<div class="btn-row"><button class="btn" id="outOthers" type="button">Sign out all other devices</button></div>` : "");
    const o = box.querySelector("#outOthers");
    if (o) o.addEventListener("click", async () => { o.disabled = true; try { await authApi("/api/auth/logout-others", {}); toast("Signed out on all other devices.", "info", 3500); } catch (e) { toast(e.message, "error"); } loadSessions(dlg); });
  } catch (e) { box.innerHTML = `<div class="msg error">${esc(e.message)}</div>`; }
}

// start
(async function initAccount() {
  if (!$("userBtn")) return;
  try { me.user = (await authApi("/api/auth/me")).user; } catch (e) { return; }
  paintUser();
  $("userBtn").addEventListener("click", () => setMenu($("userMenu").classList.contains("hidden")));
  document.addEventListener("click", (e) => { if (!e.target.closest("#userWrap")) setMenu(false); });
  $("userMenu").addEventListener("keydown", (e) => { if (e.key === "Escape") { setMenu(false); $("userBtn").focus(); } });
  $("menuActivity").addEventListener("click", () => { setMenu(false); showActivity($("userBtn")); });
  $("menuAccount").addEventListener("click", () => { setMenu(false); showAccount($("userBtn")); });
  $("menuLogout").addEventListener("click", signOut);
})();

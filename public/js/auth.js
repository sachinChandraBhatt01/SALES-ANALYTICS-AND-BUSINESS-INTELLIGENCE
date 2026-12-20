"use strict";
// auth.js - behaviour of the sign-in / create-account page. Talks only to /api/auth/*.
// The server repeats every check (never trust the browser); the checks here exist to give instant, friendly feedback.

const $ = (id) => document.getElementById(id);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const params = new URLSearchParams(location.search);

// destination after sign-in (same-site paths only)
function nextUrl() {
  const n = params.get("next");
  return typeof n === "string" && /^\/(?![\/\\])[\w\-./?=&%#]*$/.test(n) && !n.startsWith("/login") ? n : "/";
}

// theme
function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  try { localStorage.setItem("ssa-theme", t); } catch (e) { /* storage blocked */ }
  $("themeIcon").firstElementChild.setAttribute("href", t === "dark" ? "#i-sun" : "#i-moon");
  $("themeBtn").setAttribute("aria-label", t === "dark" ? "Switch to light theme" : "Switch to dark theme");
  $("themeBtn").setAttribute("aria-pressed", String(t === "dark"));
}
$("themeBtn").addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
applyTheme(document.documentElement.dataset.theme || "light");

// tabs
const tabs = { login: $("tabLogin"), signup: $("tabSignup") };
const panels = { login: $("panelLogin"), signup: $("panelSignup") };
function show(which, focus = true) {
  for (const k of Object.keys(tabs)) {
    const on = k === which;
    tabs[k].setAttribute("aria-selected", String(on)); tabs[k].tabIndex = on ? 0 : -1;
    panels[k].classList.toggle("hidden", !on);
  }
  document.querySelector(".auth-tabs").classList.toggle("is-signup", which === "signup");
  document.title = (which === "signup" ? "Create account" : "Sign in") + " · SALES ANALYTICS AND BUSINESS INTELLIGENCE";
  history.replaceState(null, "", (which === "signup" ? "/signup" : "/login") + location.search);
  if (focus) (which === "signup" ? $("suName") : $("liEmail")).focus({ preventScroll: true });
}
tabs.login.addEventListener("click", () => show("login"));
tabs.signup.addEventListener("click", () => show("signup"));
document.querySelector(".auth-tabs").addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") { const to = tabs.login.getAttribute("aria-selected") === "true" ? "signup" : "login"; show(to, false); tabs[to].focus(); }
});
document.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => show(b.dataset.go)));

// field helpers
function setErr(inputId, msg) {
  const input = $(inputId), err = $(inputId + "Err");
  input.setAttribute("aria-invalid", msg ? "true" : "false");
  if (err) err.textContent = msg || "";
  input.closest(".field").classList.remove("ok");
  return !msg;
}
function setOk(inputId) { const f = $(inputId).closest(".field"); f.classList.add("ok"); }
function formAlert(id, msg) { const a = $(id); a.textContent = msg || ""; a.classList.toggle("hidden", !msg); }
function notice(msg, ok = false) { const n = $("authNotice"); n.textContent = msg; n.className = "notice" + (ok ? " ok" : "") + (msg ? "" : " hidden"); }
function applyServerFields(map, fields) {
  let first = null;
  for (const [k, id] of Object.entries(map)) if (fields && fields[k]) { setErr(id, fields[k]); first = first || id; }
  if (first) $(first).focus();
  return !!first;
}

// show / hide password
document.querySelectorAll(".pw-toggle").forEach((b) => b.addEventListener("click", () => {
  const input = $(b.dataset.for), show = input.type === "password";
  input.type = show ? "text" : "password";
  b.setAttribute("aria-pressed", String(show)); b.setAttribute("aria-label", show ? "Hide password" : "Show password");
  b.firstElementChild.firstElementChild.setAttribute("href", show ? "#i-eye-off" : "#i-eye");
  input.focus();
}));

// caps lock warning
$("liPass").addEventListener("keyup", (e) => { if (e.getModifierState) $("liCaps").classList.toggle("hidden", !e.getModifierState("CapsLock")); });
$("liPass").addEventListener("blur", () => $("liCaps").classList.add("hidden"));

// forgot password help
$("forgotBtn").addEventListener("click", () => {
  const box = $("forgotBox"), open = box.classList.contains("hidden");
  box.classList.toggle("hidden", !open); $("forgotBtn").setAttribute("aria-expanded", String(open));
});

// busy button + lockout countdown
function busy(btn, on, label) {
  btn.classList.toggle("busy", on); btn.disabled = on;
  if (label) btn.querySelector(".btn-label").textContent = label;
}
let lockTimer = null;
function lockout(btn, seconds, idleLabel, alertId) {
  clearInterval(lockTimer);
  let left = seconds;
  const tick = () => {
    if (left <= 0) { clearInterval(lockTimer); btn.disabled = false; btn.querySelector(".btn-label").textContent = idleLabel; formAlert(alertId, ""); return; }
    const m = Math.floor(left / 60), s = String(left % 60).padStart(2, "0");
    btn.disabled = true; btn.querySelector(".btn-label").textContent = `Try again in ${m}:${s}`; left--;
  };
  tick(); lockTimer = setInterval(tick, 1000);
}

async function post(url, body) {
  let res;
  try { res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); }
  catch (e) { return { ok: false, status: 0, data: { error: "Cannot reach the server. Check that it is running and your connection is working." } }; }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
function success(btn, text) {
  btn.disabled = true; btn.classList.remove("busy"); btn.classList.add("done");
  btn.querySelector(".btn-label").innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> ' + text;
  setTimeout(() => { location.href = nextUrl(); }, 650);
}

// sign in
const loginMap = { email: "liEmail", password: "liPass" };
function validateLogin() {
  const e = $("liEmail").value.trim(), p = $("liPass").value;
  const a = setErr("liEmail", !e ? "Enter your email." : !EMAIL_RE.test(e) ? "That doesn't look like an email address." : "");
  const b = setErr("liPass", p ? "" : "Enter your password.");
  return a && b;
}
$("liEmail").addEventListener("blur", () => { if ($("liEmail").value) setErr("liEmail", EMAIL_RE.test($("liEmail").value.trim()) ? "" : "That doesn't look like an email address."); });
["liEmail", "liPass"].forEach((id) => $(id).addEventListener("input", () => { if ($(id).getAttribute("aria-invalid") === "true") setErr(id, ""); formAlert("loginAlert", ""); }));

$("loginForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  formAlert("loginAlert", ""); notice("");
  if (!validateLogin()) { (($("liEmail").getAttribute("aria-invalid") === "true") ? $("liEmail") : $("liPass")).focus(); return; }
  const btn = $("loginBtn"); busy(btn, true, "Signing in...");
  const r = await post("/api/auth/login", { email: $("liEmail").value.trim(), password: $("liPass").value, remember: $("liRemember").checked });
  if (r.ok) return success(btn, "Welcome back, " + (r.data.user.name || "").split(" ")[0] + "!");
  busy(btn, false, "Sign in");
  formAlert("loginAlert", r.data.error || "Sign in failed. Please try again.");
  applyServerFields(loginMap, r.data.fields);
  if (r.status === 401) { $("liPass").select(); }
  if (r.status === 429 && r.data.retryAfter) lockout(btn, r.data.retryAfter, "Sign in", "loginAlert");
});

// sign up
function rulesOf(p) { return { len: p.length >= 8, letter: /[A-Za-z]/.test(p), num: /\d/.test(p) }; }
const COMMON = /^(password|12345678|123456789|qwerty123|abcd1234|password1|iloveyou1)$/i;
function strength(p) {
  if (!p) return { level: 0, text: "Use 8+ characters with letters and numbers." };
  const r = rulesOf(p);
  if (!(r.len && r.letter && r.num) || COMMON.test(p)) return { level: 1, text: COMMON.test(p) ? "Too common. Try something less guessable." : "Too weak: meet the requirements below." };
  let score = 2;  // meets the minimum
  if (p.length >= 12) score++;
  if (/[a-z]/.test(p) && /[A-Z]/.test(p) && /[^A-Za-z0-9]/.test(p)) score++;
  else if (p.length >= 16) score++;
  return { level: Math.min(score, 4), text: ["", "", "Okay. Longer is stronger.", "Good password.", "Excellent password!"][Math.min(score, 4)] };
}
function paintStrength() {
  const p = $("suPass").value, s = strength(p), r = rulesOf(p);
  $("pwMeter").dataset.level = String(s.level); $("pwMeterText").textContent = s.text;
  document.querySelectorAll("#pwRules li").forEach((li) => li.classList.toggle("met", r[li.dataset.rule]));
}
const signupMap = { name: "suName", email: "suEmail", password: "suPass" };
function validateSignup(full = true) {
  const n = $("suName").value.trim().replace(/\s+/g, " "), e = $("suEmail").value.trim(), p = $("suPass").value, c = $("suPass2").value;
  const ok = [
    setErr("suName", n.length < 2 ? "Please enter your name." : ""),
    setErr("suEmail", !e ? "Enter your email." : !EMAIL_RE.test(e) ? "That doesn't look like an email address." : ""),
    setErr("suPass", !p ? "Choose a password." : (() => { const r = rulesOf(p); return r.len && r.letter && r.num ? "" : "Password needs 8+ characters, a letter and a number."; })()),
    setErr("suPass2", !c ? "Please confirm your password." : c !== p ? "The passwords don't match." : ""),
  ];
  return ok.every(Boolean);
}
$("suPass").addEventListener("input", () => { paintStrength(); if ($("suPass").getAttribute("aria-invalid") === "true") setErr("suPass", ""); if ($("suPass2").value) liveMatch(); });
function liveMatch() { const same = $("suPass2").value === $("suPass").value; setErr("suPass2", same ? "" : "The passwords don't match."); if (same && $("suPass2").value) setOk("suPass2"); }
$("suPass2").addEventListener("input", () => { if ($("suPass2").value.length >= $("suPass").value.length || $("suPass2").getAttribute("aria-invalid") === "true") liveMatch(); });
$("suName").addEventListener("blur", () => { if ($("suName").value) setErr("suName", $("suName").value.trim().length < 2 ? "Please enter your name." : ""); });
$("suEmail").addEventListener("blur", () => { if ($("suEmail").value) setErr("suEmail", EMAIL_RE.test($("suEmail").value.trim()) ? "" : "That doesn't look like an email address."); });
["suName", "suEmail"].forEach((id) => $(id).addEventListener("input", () => { if ($(id).getAttribute("aria-invalid") === "true") setErr(id, ""); formAlert("signupAlert", ""); }));

$("signupForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  formAlert("signupAlert", ""); notice("");
  if (!validateSignup()) { const bad = document.querySelector("#signupForm [aria-invalid='true']"); if (bad) bad.focus(); return; }
  const btn = $("signupBtn"); busy(btn, true, "Creating your account...");
  const r = await post("/api/auth/signup", { name: $("suName").value.trim(), email: $("suEmail").value.trim(), password: $("suPass").value, remember: true });
  if (r.ok) return success(btn, "Account created!");
  busy(btn, false, "Create account");
  formAlert("signupAlert", r.data.error || "Could not create the account. Please try again.");
  applyServerFields(signupMap, r.data.fields);
  if (r.status === 429 && r.data.retryAfter) lockout(btn, r.data.retryAfter, "Create account", "signupAlert");
  if (r.status === 409) { const em = $("suEmail").value; $("liEmail").value = em; }  // a click on "Sign in" will already have the email filled in
});

// start
if (params.get("expired")) notice("Your session ended, so you were signed out. Please sign in again.");
else if (params.get("signedout")) notice("You have been signed out. See you soon!", true);
show(location.pathname === "/signup" ? "signup" : "login", false);
(location.pathname === "/signup" ? $("suName") : $("liEmail")).focus({ preventScroll: true });
paintStrength();

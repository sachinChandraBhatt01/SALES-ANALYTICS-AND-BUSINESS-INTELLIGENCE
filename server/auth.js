/*
 Login and signup code, sessions, activity log and file ownership (all in PostgreSQL).
 Tables: users, sessions, activity_log, file_access.
 - passwords are hashed with scrypt and a random salt, never saved as plain text
 - the session token is in an HttpOnly cookie, the database only has its SHA-256
 - too many wrong logins get blocked for some time (counters are in memory)
 - a user can only open their own files
*/
const crypto = require("crypto");
const express = require("express");
const db = require("./db");

const COOKIE = "ssa_sid";
const SESSION_HOURS = 12;  // without "keep me signed in": expires after 12 hours of inactivity
const REMEMBER_DAYS = 30;  // with it: 30 days of inactivity
const MAX_ACTIVITY_PER_USER = 300;
const OWNER_TTL_HOURS = 3;
const SECURE_COOKIE = process.env.COOKIE_SECURE === "1" || process.env.NODE_ENV === "production";

// activity log
const inflight = new Set();  // log writes still running (so the activity page never misses the newest entry)
const clientIp = (req) => String(req.ip || (req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, "");
function deviceName(ua) {
  ua = String(ua || "");
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "Unknown OS";
  const br = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return br + " on " + os;
}
// Record something the user did. `type` is a short code; `detail` is optional human text (kept short). Never throws.
function log(uid, type, detail, req) {
  if (!uid) return Promise.resolve();
  const p = db.query("INSERT INTO activity_log (user_id, action_type, detail, ip_address, device) VALUES (?,?,?,?,?)",
    [uid, String(type).slice(0, 40), detail ? String(detail).slice(0, 190) : "", req ? clientIp(req).slice(0, 64) : "", req ? deviceName(req.get("user-agent")).slice(0, 80) : ""])
    .catch((e) => console.error("Could not write activity log:", e.message))
    .finally(() => inflight.delete(p));
  inflight.add(p);
  return p;
}
const flushLog = () => Promise.all([...inflight]);

// passwords
const SCRYPT = { N: 16384, r: 8, p: 1, len: 64 };
const scrypt = (pw, salt, o) => new Promise((res, rej) => crypto.scrypt(pw, salt, o.len, { N: o.N, r: o.r, p: o.p }, (e, k) => (e ? rej(e) : res(k))));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}
async function verifyPassword(pw, stored) {
  const [alg, N, r, p, salt, key] = String(stored || "").split("$");
  if (alg !== "scrypt" || !key) return false;
  const want = Buffer.from(key, "base64");
  const got = await scrypt(pw, Buffer.from(salt, "base64"), { N: +N, r: +r, p: +p, len: want.length });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
let DUMMY_HASH = null;  // compared against when the email is unknown, so timing does not reveal which emails exist
hashPassword("not-a-real-password-" + crypto.randomBytes(4).toString("hex")).then((h) => { DUMMY_HASH = h; });

function passwordProblem(pw, email) {
  if (typeof pw !== "string") return "Please enter a password.";
  if (pw.length < 8) return "Use at least 8 characters.";
  if (pw.length > 128) return "The password is too long (maximum 128 characters).";
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return "Include at least one letter and one number.";
  if (email && pw.toLowerCase() === String(email).toLowerCase()) return "The password must not be your email address.";
  if (/^(password|12345678|123456789|qwerty123|abcd1234|password1|iloveyou1)$/i.test(pw)) return "That password is too common. Choose something less guessable.";
  return null;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normEmail = (e) => String(e || "").trim().toLowerCase();
const cleanName = (n) => String(n || "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim();
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, createdAt: db.toIso(u.createdAt), lastLoginAt: db.toIso(u.lastLoginAt) });
const USER_COLS = "user_id AS id, full_name AS name, email, password_hash AS pw, created_at AS \"createdAt\", last_login_at AS \"lastLoginAt\"";
const userByEmail = (em) => db.one(`SELECT ${USER_COLS} FROM users WHERE email = ?`, [em]);

// sessions
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || "").split(";").forEach((p) => { const i = p.indexOf("="); if (i > 0) { try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) { /* ignore bad cookie */ } } });
  return out;
}
function setCookie(res, token, remember) {
  const parts = [`${COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (remember) parts.push("Max-Age=" + REMEMBER_DAYS * 86400);
  if (SECURE_COOKIE) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}
const clearCookie = (res) => res.append("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE_COOKIE ? "; Secure" : ""}`);
const idleSeconds = (remember) => (remember ? REMEMBER_DAYS * 86400 : SESSION_HOURS * 3600);

async function createSession(req, res, uid, remember) {
  const token = crypto.randomBytes(32).toString("base64url");
  await db.query("INSERT INTO sessions (session_hash, user_id, remember_me, ip_address, device) VALUES (?,?,?,?,?)",
    [sha(token), uid, !!remember, clientIp(req).slice(0, 64), deviceName(req.get("user-agent")).slice(0, 80)]);
  setCookie(res, token, remember);
  return sha(token);
}
// Returns { user, sid } for a valid session cookie, otherwise null. Extends the session while the person is active.
async function getAuth(req) {
  if (req._auth !== undefined) return req._auth;
  const token = parseCookies(req)[COOKIE];
  let out = null;
  if (token) {
    const sid = sha(token);
    const row = await db.one(`SELECT s.remember_me AS remember, EXTRACT(EPOCH FROM (NOW() - s.last_seen_at)) AS idle,
        u.user_id AS id, u.full_name AS name, u.email, u.password_hash AS pw, u.created_at AS \"createdAt\", u.last_login_at AS \"lastLoginAt\"
      FROM sessions s JOIN users u ON u.user_id = s.user_id WHERE s.session_hash = ?`, [sid]);
    if (row) {
      if (row.idle > idleSeconds(row.remember)) await db.query("DELETE FROM sessions WHERE session_hash = ?", [sid]);
      else {
        if (row.idle > 60) db.query("UPDATE sessions SET last_seen_at = NOW() WHERE session_hash = ?", [sid]).catch(() => {});
        out = { user: { id: row.id, name: row.name, email: row.email, pw: row.pw, createdAt: row.createdAt, lastLoginAt: row.lastLoginAt }, sid };
      }
    }
  }
  req._auth = out;
  return out;
}
const dropUserSessions = (uid, exceptSid) => db.query("DELETE FROM sessions WHERE user_id = ? AND session_hash <> ?", [uid, exceptSid || ""]);

// rate limiting
const attempts = new Map();  // key -> { n, first, lockedUntil, locks }
function throttle(key, { max, windowMs }) {  // returns seconds to wait, or 0 if allowed
  const now = Date.now(), a = attempts.get(key);
  if (!a) return 0;
  if (a.lockedUntil > now) return Math.ceil((a.lockedUntil - now) / 1000);
  if (now - a.first > windowMs) { attempts.delete(key); return 0; }
  return 0;
}
function fail(key, { max, windowMs, lockMs }) {
  const now = Date.now();
  let a = attempts.get(key);
  if (!a || (now - a.first > windowMs && a.lockedUntil <= now)) a = { n: 0, first: now, lockedUntil: 0, locks: a ? a.locks : 0 };
  a.n++;
  if (a.n >= max) { a.locks++; a.lockedUntil = now + Math.min(lockMs * 2 ** (a.locks - 1), 30 * 60e3); a.n = 0; a.first = now; }
  attempts.set(key, a);
}
const clearFails = (key) => attempts.delete(key);
setInterval(() => { const now = Date.now(); for (const [k, a] of attempts) if (a.lockedUntil < now && now - a.first > 3600e3) attempts.delete(k); }, 10 * 60e3).unref();
const LOGIN_RULE = { max: 5, windowMs: 15 * 60e3, lockMs: 60e3 };
const IP_RULE = { max: 30, windowMs: 15 * 60e3, lockMs: 5 * 60e3 };
const SIGNUP_RULE = { max: 10, windowMs: 60 * 60e3, lockMs: 10 * 60e3 };
const waitText = (s) => (s >= 90 ? Math.ceil(s / 60) + " minutes" : s + " seconds");

// file ownership (table file_access)
async function own(uid, name) {
  if (uid && name) await db.query("INSERT INTO file_access (file_name, user_id) VALUES (?,?) ON CONFLICT (file_name) DO UPDATE SET user_id = EXCLUDED.user_id, created_at = NOW()", [String(name).slice(0, 80), uid]);
}
async function owns(uid, name) {
  if (!uid || !name) return false;
  return !!(await db.one("SELECT 1 AS ok FROM file_access WHERE file_name = ? AND user_id = ?", [String(name).slice(0, 80), uid]));
}
// Housekeeping every minute: remove expired sessions and old file-ownership rows.
setInterval(() => {
  db.query("DELETE FROM sessions WHERE (NOT remember_me AND last_seen_at < NOW() - ? * INTERVAL '1 second') OR (remember_me AND last_seen_at < NOW() - ? * INTERVAL '1 second')", [idleSeconds(false), idleSeconds(true)]).catch(() => {});
  db.query("DELETE FROM file_access WHERE created_at < NOW() - ? * INTERVAL '1 hour'", [OWNER_TTL_HOURS]).catch(() => {});
}, 60e3).unref();

// middleware
// Blocks requests from other websites (cross-site request forgery): an Origin header, when present, must match this server.
function sameOrigin(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const o = req.get("origin");
  if (o) { let ok = false; try { ok = new URL(o).host === req.get("host"); } catch (e) { /* invalid */ } if (!ok) return res.status(403).json({ error: "Request blocked: it came from a different website." }); }
  next();
}
async function requireAuth(req, res, next) {
  try {
    const a = await getAuth(req);
    if (!a) return res.status(401).json({ error: "Your session has ended. Please sign in again.", code: "auth" });
    req.user = a.user; req.sid = a.sid;
    next();
  } catch (e) { next(e); }
}

// routes
const router = express.Router();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);  // Express 4 does not catch async errors itself

router.get("/me", wrap(async (req, res) => {
  const a = await getAuth(req);
  if (!a) return res.status(401).json({ error: "Not signed in.", code: "auth" });
  const mine = await db.one("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", [a.user.id]);
  res.json({ user: publicUser(a.user), sessions: mine.n });
}));

router.post("/signup", wrap(async (req, res) => {
  const ip = clientIp(req);
  const wait = throttle("signup|" + ip, SIGNUP_RULE);
  if (wait) return res.status(429).json({ error: `Too many sign-up attempts. Try again in ${waitText(wait)}.`, retryAfter: wait });
  const { name, email, password, remember } = req.body || {};
  const errors = {};
  const nm = cleanName(name), em = normEmail(email);
  if (nm.length < 2) errors.name = "Please enter your name (at least 2 characters).";
  else if (nm.length > 60) errors.name = "That name is too long (maximum 60 characters).";
  if (!EMAIL_RE.test(em) || em.length > 120) errors.email = "Enter a valid email address, like name@example.com.";
  const pwErr = passwordProblem(password, em);
  if (pwErr) errors.password = pwErr;
  if (Object.keys(errors).length) { fail("signup|" + ip, SIGNUP_RULE); return res.status(400).json({ error: "Please fix the highlighted fields.", fields: errors }); }
  const dup = () => res.status(409).json({ error: "An account with this email already exists. Try signing in instead.", fields: { email: "This email is already registered." } });
  if (await userByEmail(em)) { fail("signup|" + ip, SIGNUP_RULE); return dup(); }
  const id = crypto.randomUUID();
  try {
    await db.query("INSERT INTO users (user_id, full_name, email, password_hash, last_login_at) VALUES (?,?,?,?,NOW())", [id, nm, em, await hashPassword(password)]);
  } catch (e) {
    if (e.code === "23505") return dup();  // two sign-ups at the same moment: the UNIQUE key on email decides
    throw e;
  }
  await createSession(req, res, id, remember);
  log(id, "signup", "Account created", req);
  res.status(201).json({ user: publicUser(await userByEmail(em)) });
}));

router.post("/login", wrap(async (req, res) => {
  const { email, password, remember } = req.body || {};
  const em = normEmail(email), ip = clientIp(req);
  if (!em || typeof password !== "string" || !password) return res.status(400).json({ error: "Enter your email and password.", fields: { ...(em ? {} : { email: "Enter your email." }), ...(password ? {} : { password: "Enter your password." }) } });
  const kAcc = "login|" + em + "|" + ip, kIp = "loginip|" + ip;
  const wait = Math.max(throttle(kAcc, LOGIN_RULE), throttle(kIp, IP_RULE));
  if (wait) return res.status(429).json({ error: `Too many failed attempts. For your security, try again in ${waitText(wait)}.`, retryAfter: wait });
  const user = await userByEmail(em);
  const ok = await verifyPassword(password.slice(0, 200), user ? user.pw : DUMMY_HASH);
  if (!user || !ok) {
    fail(kAcc, LOGIN_RULE); fail(kIp, IP_RULE);
    if (user) log(user.id, "login_failed", "Wrong password", req);
    await sleep(250);
    return res.status(401).json({ error: "Incorrect email or password." });
  }
  clearFails(kAcc);
  await db.query("UPDATE users SET last_login_at = NOW() WHERE user_id = ?", [user.id]);
  const prev = await getAuth(req); if (prev) await db.query("DELETE FROM sessions WHERE session_hash = ?", [prev.sid]);
  await createSession(req, res, user.id, remember);
  log(user.id, "login", remember ? "Signed in (kept signed in)" : "Signed in", req);
  res.json({ user: publicUser(await userByEmail(em)) });
}));

router.post("/logout", wrap(async (req, res) => {
  const a = await getAuth(req);
  if (a) { log(a.user.id, "logout", "Signed out", req); await db.query("DELETE FROM sessions WHERE session_hash = ?", [a.sid]); }
  clearCookie(res);
  res.json({ ok: true });
}));

router.use(requireAuth);

router.get("/activity", wrap(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), MAX_ACTIVITY_PER_USER);
  await flushLog();
  const rows = await db.query("SELECT created_at AS t, action_type AS type, detail, ip_address AS ip, device FROM activity_log WHERE user_id = ? ORDER BY log_id DESC LIMIT ?", [req.user.id, limit]);
  res.json({ items: rows.map((r) => ({ ...r, t: db.toIso(r.t) })) });
}));

router.get("/sessions", wrap(async (req, res) => {
  const rows = await db.query("SELECT session_hash AS id, device, ip_address AS ip, created_at AS created, last_seen_at AS lastSeen FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC", [req.user.id]);
  const list = rows.map((r) => ({ device: r.device, ip: r.ip, created: db.toIso(r.created), lastSeen: db.toIso(r.lastSeen), current: r.id === req.sid }))
    .sort((a, b) => (a.current ? -1 : b.current ? 1 : b.lastSeen.localeCompare(a.lastSeen)));
  res.json({ sessions: list });
}));

router.post("/logout-others", wrap(async (req, res) => {
  await dropUserSessions(req.user.id, req.sid);
  log(req.user.id, "logout_others", "Signed out all other devices", req);
  res.json({ ok: true });
}));

router.post("/profile", wrap(async (req, res) => {
  const nm = cleanName(req.body && req.body.name);
  if (nm.length < 2 || nm.length > 60) return res.status(400).json({ error: "Please enter a name between 2 and 60 characters.", fields: { name: "Name must be 2 to 60 characters." } });
  await db.query("UPDATE users SET full_name = ? WHERE user_id = ?", [nm, req.user.id]);
  req.user.name = nm;
  log(req.user.id, "profile", "Name updated", req);
  res.json({ user: publicUser(req.user) });
}));

router.post("/password", wrap(async (req, res) => {
  const { current, next } = req.body || {};
  const wait = throttle("pw|" + req.user.id, LOGIN_RULE);
  if (wait) return res.status(429).json({ error: `Too many attempts. Try again in ${waitText(wait)}.`, retryAfter: wait });
  if (typeof current !== "string" || !(await verifyPassword(current.slice(0, 200), req.user.pw))) {
    fail("pw|" + req.user.id, LOGIN_RULE);
    return res.status(400).json({ error: "Your current password is not correct.", fields: { current: "Current password is not correct." } });
  }
  const problem = passwordProblem(next, req.user.email);
  if (problem) return res.status(400).json({ error: problem, fields: { next: problem } });
  if (next === current) return res.status(400).json({ error: "The new password must be different from the current one.", fields: { next: "Choose a different password." } });
  await db.query("UPDATE users SET password_hash = ? WHERE user_id = ?", [await hashPassword(next), req.user.id]);
  clearFails("pw|" + req.user.id);
  await dropUserSessions(req.user.id, req.sid);  // changing the password signs out every other device
  log(req.user.id, "password", "Password changed; other devices signed out", req);
  res.json({ ok: true });
}));

router.use((req, res) => res.status(404).json({ error: "Not found." }));

// command-line helpers (used by server/users-cli.js)
const admin = {
  list: async () => (await db.query("SELECT email, full_name AS name, created_at AS \"createdAt\", last_login_at AS \"lastLoginAt\" FROM users ORDER BY created_at")).map((u) => ({ ...u, createdAt: db.toIso(u.createdAt), lastLoginAt: db.toIso(u.lastLoginAt) })),
  async setPassword(email, pw) {
    const u = await userByEmail(normEmail(email)); if (!u) throw new Error("No such user.");
    const p = passwordProblem(pw, u.email); if (p) throw new Error(p);
    await db.query("UPDATE users SET password_hash = ? WHERE user_id = ?", [await hashPassword(pw), u.id]);
    await dropUserSessions(u.id); await log(u.id, "password", "Password reset by administrator", null);
  },
  async remove(email) {
    const u = await userByEmail(normEmail(email)); if (!u) throw new Error("No such user.");
    await db.query("DELETE FROM users WHERE user_id = ?", [u.id]);  // ON DELETE CASCADE removes sessions, datasets, sales, reports ...
  },
};

module.exports = { router, requireAuth, sameOrigin, getAuth, log, flushLog, own, owns, admin, hashPassword, verifyPassword };

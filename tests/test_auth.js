/**
 * Authentication tests: starts ONLY the Node server (Python is not needed) and checks sign-up, sign-in, sessions,
 * page protection, rate limiting, cross-site request blocking and per-user data isolation.
 *     npm install      (once)
 *     node tests/test_auth.js
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PORT = 3391, B = "http://127.0.0.1:" + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ssa_auth_test_"));
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => { if (ok) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (extra ? "  -> " + String(extra).slice(0, 300) : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (url, body, cookie = "", headers = {}) => fetch(B + url, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body) });
const GET = (url, cookie = "", opt = {}) => fetch(B + url, { headers: cookie ? { Cookie: cookie } : {}, redirect: "manual", ...opt });
const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];

(async () => {
  const H = require("./dbhelper"); await H.resetTestDb();
  const srv = spawn("node", ["server/server.js"], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), PY_URL: "http://127.0.0.1:5999", SSA_WORK_DIR: path.join(tmp, "work"), SSA_DATA_DIR: path.join(tmp, "data") }, stdio: "ignore" });
  try {
    for (let i = 0; i < 40; i++) { try { if ((await fetch(B + "/api/health")).ok) break; } catch (e) { /* not up */ } await sleep(250); }

    console.log("== Page protection");
    let r = await GET("/");
    check("dashboard redirects to /login when signed out", r.status === 302 && /^\/login/.test(r.headers.get("location") || ""), r.status);
    r = await GET("/login");
    check("login page is public", r.status === 200 && (await r.text()).includes("Create account"));
    r = await GET("/css/auth.css");
    check("static assets are public (login page needs them)", r.status === 200);
    r = await GET("/api/auth/me");
    check("/api/auth/me = 401 when signed out", r.status === 401);
    r = await fetch(B + "/api/upload", { method: "POST" });
    check("upload is blocked when signed out", r.status === 401);
    r = await J("/api/analyze", { fileId: "upload_" + "a".repeat(32) + ".csv", mapping: {} });
    check("analyze is blocked when signed out", r.status === 401);
    r = await GET("/api/health");
    check("health check stays public", r.status === 200);

    console.log("\n== Sign up");
    r = await J("/api/auth/signup", { name: "", email: "nope", password: "123" });
    let d = await r.json();
    check("invalid sign-up lists every problem", r.status === 400 && d.fields.name && d.fields.email && d.fields.password, JSON.stringify(d));
    r = await J("/api/auth/signup", { name: "Asha Verma", email: "asha@example.com", password: "password" });
    check("password without a number is refused", r.status === 400);
    r = await J("/api/auth/signup", { name: "Asha Verma", email: "Asha@Example.com", password: "Sunrise2026", remember: true });
    d = await r.json();
    const sc = r.headers.get("set-cookie") || "";
    check("sign-up works and returns the user without a password", r.status === 201 && d.user.email === "asha@example.com" && !JSON.stringify(d).includes("Sunrise2026") && !d.user.pw);
    check("session cookie is HttpOnly + SameSite", /HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc), sc);
    check("'keep me signed in' sets a long Max-Age", /Max-Age=\d{6,}/.test(sc), sc);
    const asha = cookieOf(r);
    r = await J("/api/auth/signup", { name: "Someone", email: "ASHA@example.com", password: "Sunrise2026" });
    check("same email twice is refused (case-insensitive)", r.status === 409);
    const row = await H.db.one("SELECT password_hash, email FROM users WHERE email = ?", ["asha@example.com"]);
    check("password is stored only as a scrypt hash (users table in PostgreSQL)", row && !row.password_hash.includes("Sunrise2026") && row.password_hash.startsWith("scrypt$"));
    const sess = await H.db.query("SELECT session_hash FROM sessions");
    check("session table holds a SHA-256 of the token, never the token", sess.length >= 1 && sess.every((s) => /^[0-9a-f]{64}$/.test(s.session_hash) && !asha.includes(s.session_hash)));

    console.log("\n== Signed in");
    r = await GET("/", asha);
    check("dashboard opens with a session", r.status === 200 && (await r.text()).includes('id="userBtn"'));
    r = await GET("/login", asha);
    check("login page sends a signed-in user to the dashboard", r.status === 302 && r.headers.get("location") === "/");
    r = await GET("/login?next=//evil.example.com", asha);
    check("open-redirect attempt is neutralised", r.status === 302 && r.headers.get("location") === "/", r.headers.get("location"));
    r = await GET("/api/auth/me", asha);
    d = await r.json();
    check("/api/auth/me returns the profile", r.status === 200 && d.user.name === "Asha Verma");
    r = await J("/api/analyze", { fileId: "upload_" + "b".repeat(32) + ".csv", mapping: {} }, asha);
    check("a file you did not upload is 'not found' (ownership)", r.status === 404, r.status);
    r = await J("/api/filter", { reportFile: "report_" + "c".repeat(32) + ".xlsx", filters: {} }, asha);
    check("an analysis you did not create is 'not found'", r.status === 404, r.status);
    r = await GET("/api/download/report_" + "c".repeat(32) + ".xlsx", asha);
    check("download of someone else's report is refused", r.status === 404);

    console.log("\n== Cross-site requests");
    r = await J("/api/auth/profile", { name: "Hacker" }, asha, { Origin: "https://evil.example.com" });
    check("POST with a foreign Origin header is blocked", r.status === 403);
    r = await J("/api/auth/profile", { name: "Asha V." }, asha, { Origin: B });
    check("POST with the app's own Origin works", r.status === 200);

    console.log("\n== Second user cannot see the first user's data");
    r = await J("/api/auth/signup", { name: "Ravi Kumar", email: "ravi@example.com", password: "Monsoon2026" });
    const ravi = cookieOf(r);
    r = await GET("/api/auth/activity", ravi);
    d = await r.json();
    check("activity log only contains the user's own events", r.status === 200 && d.items.length === 1 && d.items[0].type === "signup", JSON.stringify(d));

    console.log("\n== Activity, sessions, password");
    r = await GET("/api/auth/activity", asha); d = await r.json();
    check("activity log records sign-up and profile update", ["signup", "profile"].every((t) => d.items.some((i) => i.type === t)), JSON.stringify(d.items.map((i) => i.type)));
    r = await J("/api/auth/login", { email: "asha@example.com", password: "Sunrise2026" });
    const asha2 = cookieOf(r);
    check("second sign-in (another device) works", r.status === 200 && asha2 && asha2 !== asha);
    r = await J("/api/auth/password", { current: "wrong", next: "Another2026" }, asha);
    check("password change needs the right current password", r.status === 400);
    r = await J("/api/auth/password", { current: "Sunrise2026", next: "Another2026" }, asha);
    check("password change works", r.status === 200);
    r = await GET("/api/auth/me", asha2);
    check("password change signs out other devices", r.status === 401);
    r = await GET("/api/auth/me", asha);
    check("...but keeps this device signed in", r.status === 200);

    console.log("\n== Sign out");
    r = await J("/api/auth/logout", {}, asha);
    check("logout clears the cookie", r.status === 200 && /Max-Age=0/.test(r.headers.get("set-cookie") || ""));
    r = await GET("/api/auth/me", asha);
    check("the old cookie no longer works", r.status === 401);

    console.log("\n== Wrong passwords and rate limiting");
    r = await J("/api/auth/login", { email: "asha@example.com", password: "Sunrise2026" });
    check("old password no longer works", r.status === 401);
    r = await J("/api/auth/login", { email: "ghost@example.com", password: "whatever1" }); d = await r.json();
    const r2 = await J("/api/auth/login", { email: "asha@example.com", password: "bad-pass-1" }); const d2 = await r2.json();
    check("unknown email and wrong password give the same message", d.error === d2.error, d.error + " | " + d2.error);
    for (let i = 0; i < 4; i++) r = await J("/api/auth/login", { email: "asha@example.com", password: "bad" + i });
    r = await J("/api/auth/login", { email: "asha@example.com", password: "Another2026" }); d = await r.json();
    check("repeated failures lock the account temporarily (429 + retryAfter)", r.status === 429 && d.retryAfter > 0, r.status + " " + JSON.stringify(d));
    r = await J("/api/auth/login", { email: "ravi@example.com", password: "Monsoon2026" });
    check("other accounts are not affected by that lock", r.status === 200);
  } catch (e) { check("test run completed without crashing", false, e.stack); }
  finally { srv.kill(); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();

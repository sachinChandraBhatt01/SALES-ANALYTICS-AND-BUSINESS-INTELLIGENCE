#!/usr/bin/env node
/**
 * users-cli.js - small administrator tool (there is no email service, so this is how a forgotten password is reset).
 *   node server/users-cli.js list
 *   node server/users-cli.js reset-password <email> <new-password>
 *   node server/users-cli.js delete <email>        (also deletes all of that user's datasets, and reports)
 * Users live in PostgreSQL, so changes take effect immediately - no restart needed.
 */
const { admin } = require("./auth");
const db = require("./db");
const [cmd, a, b] = process.argv.slice(2);
(async () => {
  try {
    if (cmd === "list") { const l = await admin.list(); console.table(l.length ? l : [{ info: "no users yet" }]); }
    else if (cmd === "reset-password" && a && b) { await admin.setPassword(a, b); console.log("Password updated for " + a + ". That user was signed out on every device."); }
    else if (cmd === "delete" && a) { await admin.remove(a); console.log("Deleted " + a + " and everything that belonged to that account."); }
    else { console.log("Usage:\n  node server/users-cli.js list\n  node server/users-cli.js reset-password <email> <new-password>\n  node server/users-cli.js delete <email>"); process.exitCode = 1; }
  } catch (e) { console.error("Error: " + db.explain(e)); process.exitCode = 1; }
  await db.close();
  process.exit();
})();

/**
 * dbhelper.js - gives the Node tests a clean PostgreSQL database.
 * SAFETY: only a database whose name ends in "_test" is ever dropped. By default smart_sales_test is used,
 * so running the tests can never touch the data of the real application (smart_sales_db).
 */
if (!process.env.DB_NAME || !/_test$/.test(process.env.DB_NAME)) process.env.DB_NAME = "smart_sales_test";
const cli = require("../server/db-cli");
const db = require("../server/db");

async function resetTestDb() {
  const name = db.config().database;
  if (!/_test$/.test(name)) throw new Error("Refusing to reset a database that is not a test database: " + name);
  await db.close();
  await cli.drop();
  await cli.setup({ log: () => {} });
}
async function available() { try { const r = await db.ping(); return r || (await cli.setup({ log: () => {} }), true); } catch (e) { return false; } }
module.exports = { resetTestDb, available, db };

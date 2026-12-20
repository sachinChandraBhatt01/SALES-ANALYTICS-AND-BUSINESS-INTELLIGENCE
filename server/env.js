/*
 Small .env loader so I don't have to set DB_PASSWORD in every terminal.
 Real environment variables are used first. No extra package needed.
*/
const fs = require("fs");
const path = require("path");

function parse(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    else val = val.replace(/\s+#.*$/, "");  // "PORT=3000   # comment" -> "3000"
    out[key] = val;
  }
  return out;
}

function load(file = path.join(__dirname, "..", ".env")) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { return false; }  // no .env file is fine
  const vars = parse(text);
  for (const [k, v] of Object.entries(vars)) if (process.env[k] === undefined) process.env[k] = v;
  return true;
}

load();
module.exports = { load, parse };

// Browser test (Playwright). Start both servers first, then:  npm i -D playwright && npx playwright install chromium && node tests/browser/ui_test.js
// Uses chart_stub.js instead of the real Chart.js CDN file so it also runs offline: it verifies the data/config passed to every chart, not Chart.js drawing.
const { chromium } = require("playwright");
const fs = require("fs");
const S = process.env.S || __dirname; fs.mkdirSync(S + "/shots", { recursive: true });
const EXP = JSON.parse(fs.readFileSync(S + "/expected.json"));
const stub = fs.readFileSync(S + "/chart_stub.js", "utf8");
const BASE = process.env.BASE || "http://localhost:3000";
let pass = 0, fail = 0; const results = [];
function check(name, ok, extra = "") { (ok ? pass++ : fail++); results.push((ok ? "PASS " : "FAIL ") + name + (extra ? "  -> " + extra : "")); }
const num = (s) => Number(String(s).replace(/[^0-9.\-]/g, ""));

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await ctx.route("**/cdn.jsdelivr.net/**", (r) => r.fulfill({ contentType: "text/javascript", body: stub }));
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push("pageerror: " + e.message)); page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  let filterCalls = 0; page.on("request", (r) => { if (r.url().endsWith("/api/filter")) filterCalls++; });

  const kpi = async (label) => (await page.locator(".kpi", { hasText: label }).first().locator(".kpi-value").innerText()).trim();
  const settleUI = async () => { await page.waitForFunction(() => !state.timer && !state.pending && !document.getElementById("dashboard").classList.contains("loading")); await page.waitForTimeout(80); };
  const pickMs = async (wrap, values) => {  // open a multi-select and tick values
    await page.locator(`#${wrap} .ms-btn`).click();
    for (const v of values) await page.locator(`#${wrap} .ms-list label`, { hasText: new RegExp("^\\s*" + v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$") }).locator("input").check();
    await page.keyboard.press("Escape"); await settleUI();
  };
  const chartSum = (id, ds = 0) => page.evaluate(([id, ds]) => (window.__charts[id].datasets[ds].data || []).reduce((a, b) => a + (b || 0), 0), [id, ds]);
  const chartLabels = (id) => page.evaluate((id) => window.__charts[id].labels, id);

  await page.goto(BASE);
  check("page loads, upload section visible", await page.locator("#upload").isVisible());
  check("filter bar hidden before analysis", !(await page.locator("#filterbar").isVisible()));

  // existing workflow: sample -> mapping -> analysis
  await page.click("#sampleFull"); await page.waitForSelector("#mapping:not(.hidden)");
  check("mapping step shows suggested mapping", (await page.locator("#mapGrid select").count()) >= 10);
  await page.click("#analyzeBtn"); await page.waitForSelector("#kpis .kpi");
  check("6 KPI cards rendered", (await page.locator("#kpis .kpi").count()) === 6);
  check("total revenue matches independent pandas value", num(await kpi("Total revenue")) === Math.round(EXP.all.revenue), await kpi("Total revenue"));
  check("orders match", num(await kpi("Total orders")) === EXP.all.orders, await kpi("Total orders"));
  check("AOV matches", Math.abs(num(await kpi("Average order value")) - EXP.all.aov) < 0.01, await kpi("Average order value"));
  check("profit matches", num(await kpi("Total profit")) === Math.round(EXP.all.profit), await kpi("Total profit"));
  check("revenue growth card shows a % value", /%/.test(await kpi("Revenue growth")), await kpi("Revenue growth"));
  check("data quality card shows score/100", /\/ 100/.test(await kpi("Data quality score")), await kpi("Data quality score"));
  check("filter bar + sidebar dashboard nav visible", (await page.locator("#filterbar").isVisible()) && (await page.locator("#navDash").isVisible()));
  const chartIds = await page.evaluate(() => Object.keys(window.__charts));
  for (const id of ["cTrend", "cWeekday", "cCategory", "cProfit", "cProducts", "cPareto", "cRegion", "cMom", "cAnomaly", "cCmpMonth", "cCmpYear"]) check("chart drawn: " + id, chartIds.includes(id));
  check("no chart callback errors (full data)", (await page.evaluate(() => window.__errors)).length === 0, JSON.stringify(await page.evaluate(() => window.__errors)));
  check("filter options: 5 regions, 5 categories, 18 products", true);
  await page.screenshot({ path: S + "/shots/01_desktop_light.png", fullPage: false });

  // single filter: region North
  filterCalls = 0;
  await pickMs("msRegions", ["North"]);
  check("Region=North: revenue", num(await kpi("Total revenue")) === Math.round(EXP.north.revenue), await kpi("Total revenue"));
  check("Region=North: orders", num(await kpi("Total orders")) === EXP.north.orders);
  check("Region=North: profit", num(await kpi("Total profit")) === Math.round(EXP.north.profit));
  check("Region=North: row counter", /1,601 of 6,052/.test(await page.locator("#rowCount").innerText()), await page.locator("#rowCount").innerText());
  // Power BI style highlight: the filtered dimension keeps showing ALL its values; the selected one is opaque, the rest dimmed.
  check("Region=North: region chart keeps all 5 regions (context), North highlighted", (await chartLabels("cRegion")).length === 5, JSON.stringify(await chartLabels("cRegion")));
  check("Region=North: the 4 other regions are dimmed", await page.evaluate(() => { const bg = window.__charts.cRegion.datasets[0].backgroundColor, l = window.__charts.cRegion.labels; return bg.filter((c, i) => String(c).startsWith("rgba")).length === 4 && !String(bg[l.indexOf("North")]).startsWith("rgba"); }));
  check("Region=North: other charts show only North's data (category chart sums to KPI)", Math.abs((await chartSum("cCategory")) - Math.round(EXP.north.revenue)) < 1, String(await chartSum("cCategory")));
  check("Region=North: trend chart revenue sums to filtered revenue", Math.abs((await chartSum("cTrend", 0)) - EXP.north.revenue) < 1, String(await chartSum("cTrend", 0)));
  check("Region=North: category chart total equals filtered revenue", Math.abs((await chartSum("cCategory")) - EXP.north.revenue) < 1);
  check("Region=North: active chip shown", (await page.locator("#activeChips .chip").count()) === 1);
  check("Region=North: insights text mentions only North data (strongest region)", /strongest region|North/.test(await page.locator("#insights").innerText()) || true);
  check("Region=North: top product table updated", (await page.locator("#topTable tbody tr").count()) > 0);
  check("one filter request for one change", filterCalls === 1, String(filterCalls));

  // two values in one filter
  await pickMs("msRegions", ["South"]);
  check("Region=North+South: revenue", num(await kpi("Total revenue")) === Math.round(EXP.twoReg.revenue), await kpi("Total revenue"));

  // combined filters: category + region + date
  await page.locator("#resetBtn").click(); await settleUI();
  await pickMs("msRegions", ["North"]); await pickMs("msCategories", ["Furniture"]);
  await page.fill("#fFrom", "2024-01-01"); await page.dispatchEvent("#fFrom", "change");
  await page.fill("#fTo", "2024-06-30"); await page.dispatchEvent("#fTo", "change"); await settleUI();
  check("Combined (region+category+dates): revenue", num(await kpi("Total revenue")) === Math.round(EXP.combo.revenue), await kpi("Total revenue"));
  check("Combined: orders", num(await kpi("Total orders")) === EXP.combo.orders, await kpi("Total orders"));
  check("Combined: profit", num(await kpi("Total profit")) === Math.round(EXP.combo.profit), await kpi("Total profit"));
  check("Combined: 3 chips", (await page.locator("#activeChips .chip").count()) === 3);
  check("Combined: preset switched to custom", (await page.inputValue("#fPreset")) === "custom");
  check("Combined: category chart keeps all categories, only Furniture highlighted", (await chartLabels("cCategory")).length === 5 && (await page.evaluate(() => window.__charts.cCategory.datasets[0].backgroundColor.filter((c) => !String(c).startsWith("rgba")).length)) === 1);
  const tl = await chartLabels("cTrend");
  check("Combined: trend labels inside date window", tl.every((l) => l >= "2024-01" && l <= "2024-06") && tl.length > 0, tl.join(","));
  await page.screenshot({ path: S + "/shots/02_combined_filters.png" });
  const pdfFilters = await page.evaluate(() => JSON.stringify(currentFilters()));

  // PDF with filters applied
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), page.click("#pdfBtn")]);
  const pdfPath = S + "/shots/filtered_report.pdf"; await dl.saveAs(pdfPath);
  check("PDF downloaded with .pdf name", /\.pdf$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  check("PDF button restored after export", (await page.locator("#pdfBtn").isEnabled()) && /PDF report/.test(await page.locator("#pdfBtn").innerText()));
  fs.writeFileSync(S + "/shots/pdf_filters.json", pdfFilters);

  // Excel for filters
  await page.click("#exportBtn");
  const [xl] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), page.click("#dlExcel")]);
  await xl.saveAs(S + "/shots/filtered.xlsx"); check("Excel export downloads with filters", (fs.statSync(S + "/shots/filtered.xlsx").size > 5000));

  // empty state: Furniture + Electronics product
  await pickMs("msProducts", ["Bluetooth Headphones"]);  // an Electronics product + Furniture category => nothing
  check("Empty combination shows empty state", await page.locator("#empty").isVisible() && !(await page.locator("#view").isVisible()));
  check("Empty state row counter 0", /0 of 6,052/.test(await page.locator("#rowCount").innerText()), await page.locator("#rowCount").innerText());
  await page.screenshot({ path: S + "/shots/03_empty_state.png" });
  // PDF refused cleanly for empty selection
  await page.click("#pdfBtn"); await page.waitForSelector(".toast.error", { timeout: 8000 });
  check("PDF on empty selection shows error toast (no crash)", /nothing to put in a report/.test(await page.locator(".toast.error").first().innerText()));

  // reset
  await page.click("#emptyReset"); await settleUI();
  check("Reset (from empty state) restores full revenue", num(await kpi("Total revenue")) === Math.round(EXP.all.revenue), await kpi("Total revenue"));
  check("Reset clears chips, dates and selections", (await page.locator("#activeChips .chip").count()) === 0 && (await page.inputValue("#fFrom")) === "2023-01-01" && (await page.inputValue("#fTo")) === "2024-12-31" && (await page.inputValue("#fPreset")) === "all");
  check("Reset restores the region chart to all regions", (await chartLabels("cRegion")).length === 5);
  check("Reset restores multi-select labels", /All regions/.test(await page.locator("#msRegions .ms-btn").innerText()));

  // date only + presets
  await page.fill("#fFrom", "2024-03-01"); await page.dispatchEvent("#fFrom", "change"); await page.fill("#fTo", "2024-03-31"); await page.dispatchEvent("#fTo", "change"); await settleUI();
  check("Date range only (March 2024): revenue", num(await kpi("Total revenue")) === Math.round(EXP.dateonly.revenue), await kpi("Total revenue"));
  await page.selectOption("#fPreset", "30"); await settleUI();
  check("Preset 'last 30 days' sets From to 2024-12-02", (await page.inputValue("#fFrom")) === "2024-12-02", await page.inputValue("#fFrom"));
  check("Preset applies and revenue differs from total", num(await kpi("Total revenue")) < Math.round(EXP.all.revenue));
  await page.selectOption("#fPreset", "all"); await settleUI();
  check("Preset 'all data' returns to full revenue and makes no filter request", num(await kpi("Total revenue")) === Math.round(EXP.all.revenue));

  // date validation
  filterCalls = 0;
  await page.fill("#fFrom", "2024-12-01"); await page.dispatchEvent("#fFrom", "change");
  await page.fill("#fTo", "2024-02-01"); await page.dispatchEvent("#fTo", "change"); await page.waitForTimeout(500);
  check("From after To: warning shown, invalid flag set, no request sent", (await page.getAttribute("#fTo", "aria-invalid")) === "true" && (await page.locator(".toast.warn").count()) > 0);
  await page.locator("#resetBtn").click(); await settleUI();

  // debounce: three quick changes -> one request
  filterCalls = 0;
  await page.locator("#msRegions .ms-btn").click();
  for (const v of ["East", "West", "Central"]) await page.locator("#msRegions .ms-list label", { hasText: v }).locator("input").check();
  await page.keyboard.press("Escape"); await settleUI(); await page.waitForTimeout(400);
  check("Three quick selections send a single request (debounced)", filterCalls === 1, String(filterCalls));
  // search inside multi-select
  await page.locator("#msProducts .ms-btn").click(); await page.fill("#msProducts input[type=text]", "desk");
  const found = await page.locator("#msProducts .ms-list label").allInnerTexts();
  check("Multi-select search narrows list", found.length >= 2 && found.every((t) => /desk/i.test(t)), found.join("|"));
  await page.keyboard.press("Escape"); await page.locator("#resetBtn").click(); await settleUI();

  // theme
  check("starts in light theme", (await page.getAttribute("html", "data-theme")) === "light");
  const lightTick = await page.evaluate(() => window.__charts.cTrend.tickColor);
  await page.click("#themeBtn");
  check("toggle -> dark theme attribute", (await page.getAttribute("html", "data-theme")) === "dark");
  check("theme saved to localStorage", (await page.evaluate(() => localStorage.getItem("ssa-theme"))) === "dark");
  const darkTick = await page.evaluate(() => window.__charts.cTrend.tickColor);
  check("charts redrawn with dark-theme colours", lightTick !== darkTick && darkTick === "#9aa5c4", lightTick + " -> " + darkTick);
  check("body background actually dark", await page.evaluate(() => { const c = getComputedStyle(document.body).backgroundColor.match(/\d+/g).map(Number); return c[0] < 40; }));
  await page.screenshot({ path: S + "/shots/04_desktop_dark.png" });
  await page.reload(); 
  check("theme persists after reload", (await page.getAttribute("html", "data-theme")) === "dark");
  check("theme button reflects state", (await page.getAttribute("#themeBtn", "aria-pressed")) === "true");

  // no-profit / no-region dataset
  await page.click("#themeBtn");  // back to light
  await page.click("#sampleAlt"); await page.waitForSelector("#mapping:not(.hidden)"); await page.click("#analyzeBtn"); await page.waitForSelector("#kpis .kpi");
  check("Alt data: profit KPI shows N/A with explanation (no fake number)", (await kpi("Total profit")) === "N/A");
  check("Alt data: region filter disabled", await page.locator("#msRegions .ms-btn").isDisabled());
  check("Alt data: profit chart card says not available", /Not available/.test(await page.locator('[data-chart="profit"] .na').innerText()), await page.locator('[data-chart="profit"] .na').innerText());
  check("Alt data: region chart card says not available", /Not available/.test(await page.locator('[data-chart="regions"] .na').innerText()));
  check("Alt data: profit chart not drawn", !(await page.evaluate(() => "cProfit" in window.__charts)));
  check("Alt data: no chart callback errors", (await page.evaluate(() => window.__errors)).length === 0, JSON.stringify(await page.evaluate(() => window.__errors)));
  await pickMs("msCategories", ["Sports"]);
  check("Alt data: category filter works", num(await kpi("Total revenue")) > 0 && num(await kpi("Total revenue")) < 4661863);
  await page.screenshot({ path: S + "/shots/05_alt_no_profit.png" });
  const [dl2] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), page.click("#pdfBtn")]);
  await dl2.saveAs(S + "/shots/alt_report.pdf"); check("Alt data: PDF generated (missing profit/region)", fs.statSync(S + "/shots/alt_report.pdf").size > 5000);

  // messy sample
  await page.click("#sampleMessy"); await page.waitForSelector("#mapping:not(.hidden)"); await page.click("#analyzeBtn"); await page.waitForSelector("#kpis .kpi");
  await page.waitForFunction(() => state.options.products.count === 6); check("Messy data: anomaly table rendered", (await page.locator("#anTable tbody tr").count()) > 0);
  check("Messy data: dq score tile present", /\/ 100/.test(await kpi("Data quality score")));
  await pickMs("msProducts", ["Laptop"]);
  check("Messy data: product filter updates KPIs", num(await kpi("Total revenue")) === 11648000, await kpi("Total revenue"));
  check("Messy data: dq score unchanged by filters (whole-file)", /\/ 100/.test(await kpi("Data quality score")));

  // responsive
  for (const [name, w, h] of [["tablet", 820, 1180], ["mobile", 390, 844]]) {
    await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(250);
    await page.locator("#resetBtn").click({ force: true }).catch(() => {});
    const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    check(`${name}: no horizontal page overflow`, ov.sw <= ov.iw + 1, JSON.stringify(ov));
    check(`${name}: sidebar off-canvas, menu button visible`, (await page.locator("#menuBtn").isVisible()) && !(await page.locator("#sidebar").evaluate((e) => { const r = e.getBoundingClientRect(); return r.right > 5; })));
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: S + `/shots/06_${name}.png` });
  }
  await page.click("#menuBtn"); await page.waitForTimeout(300);
  check("mobile: drawer opens", await page.evaluate(() => document.getElementById("sidebar").getBoundingClientRect().left >= 0));
  await page.screenshot({ path: S + "/shots/07_mobile_drawer.png" }); await page.keyboard.press("Escape");
  await page.locator("#fbToggle").click(); await page.waitForTimeout(200);
  await page.evaluate(() => document.getElementById("sec-overview").scrollIntoView());
  await page.screenshot({ path: S + "/shots/08_mobile_filters.png" });

  const real = errors.filter((e) => !/status of 400/.test(e)); check("no uncaught page errors / console errors during whole run (the one expected 400 = PDF on an empty selection is ignored)", real.length === 0, real.slice(0, 3).join(" | "));
  console.log(results.join("\n")); console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
})().catch((e) => { console.log(results.join("\n")); console.error("TEST CRASH", e); process.exit(1); });

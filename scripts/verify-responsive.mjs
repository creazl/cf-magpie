// 多宽度响应式验证：1920/1440/1024/390，截图 + 布局度量
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const BASE = (process.argv[2] || process.env.MAGPIE_URL || "http://localhost:8787").replace(/\/$/, "");
const KEY = process.argv[3] || process.env.ADMIN_KEY || "";
if (!KEY) { console.error("需要提供 ADMIN_KEY（第 3 个参数或 ADMIN_KEY 环境变量）"); process.exit(1); }
const outDir = path.resolve("artifacts/verify-responsive");
fs.mkdirSync(outDir, { recursive: true });
const CHROME = process.env.CHROME_PATH || undefined;
const viewports = [
  { name: "1920", width: 1920, height: 1080 },
  { name: "1440", width: 1440, height: 900 },
  { name: "1024", width: 1024, height: 768 },
  { name: "390", width: 390, height: 844 },
];
const pages = [
  ["agents", null],
  ["usage", "overview"],
  ["usage", "requests"],
  ["providers", null],
  ["routing", null],
  ["groups", null],
  ["gateway", null],
  ["settings", "sync"],
];
const browser = await chromium.launch({ headless: true, ...(CHROME ? { executablePath: CHROME } : {}), args: ["--no-sandbox"] });
const report = { base: BASE, results: [], errors: [] };
for (const vp of viewports) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  page.on("requestfailed", (r) => { if (!/cloudflareinsights\.com/.test(r.url())) report.errors.push(`[reqfail] ${vp.name} ${r.url()} ${r.failure() && r.failure().errorText}`); });
  page.on("console", (m) => { if (m.type() === "error" && !/ERR_TIMED_OUT|cloudflareinsights|ERR_FAILED|CORS policy/.test(m.text())) errs.push(m.text()); });
  await page.goto(BASE + "/admin", { waitUntil: "networkidle", timeout: 45000 });
  await page.waitForTimeout(500);
  if (await page.locator("#login-overlay.show").count()) {
    await page.fill("#login-key", KEY);
    await page.click("#btn-login");
    await page.waitForFunction(() => !document.querySelector("#login-overlay").classList.contains("show"), null, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1000);
  }
  for (const [view, sub] of pages) {
    const label = vp.name + "-" + view + (sub ? "-" + sub : "");
    try {
      // 移动端导航横向滚动，直接调用核心 go() 以避免点击被遮挡；同时验证导航可达性另行检查
      await page.evaluate(([v, sb]) => window.MPA.go(v, sb || undefined), [view, sub]);
      await page.waitForTimeout(1600);
      await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
      const metrics = await page.evaluate(() => {
        const de = document.documentElement;
        const content = document.querySelector(".content");
        const main = document.querySelector(".main");
        const cr = content.getBoundingClientRect();
        const mr = main.getBoundingClientRect();
        const sidebar = document.querySelector(".sidebar").getBoundingClientRect();
        const active = document.querySelector(".view.active");
        const wraps = Array.from(active ? active.querySelectorAll(".table-wrap, .code-block, .flow-wrap") : []).map((w) => ({
          cls: w.className.split(" ")[0], sw: w.scrollWidth, cw: w.clientWidth,
        }));
        const wide = Array.from(active ? active.querySelectorAll("table") : []).map((t) => ({ sw: t.scrollWidth, cw: t.parentElement.clientWidth }));
        return {
          docScrollW: de.scrollWidth, innerW: window.innerWidth,
          contentLeft: Math.round(cr.left), contentRight: Math.round(window.innerWidth - cr.right), contentW: Math.round(cr.width),
          mainW: Math.round(mr.width), sidebarW: Math.round(sidebar.width), mainLeft: Math.round(mr.left),
          wraps, wide,
        };
      });
      const dup = metrics.docScrollW > metrics.innerW + 1;
      if (dup) report.errors.push(`${label}: 页面横向溢出 ${metrics.docScrollW} > ${metrics.innerW}`);
      if (errs.length) report.errors.push(`${label}: page errors ${errs.join(" | ")}`);
      await page.screenshot({ path: path.join(outDir, label + ".png"), fullPage: false });
      report.results.push({ label, width: vp.width, ...metrics, overflow: dup });
    } catch (e) {
      report.errors.push(label + ": " + String(e.message || e));
    }
  }
  await ctx.close();
}
// 移动端导航可达性 + 关键列自适应检查
const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true });
const mp = await mctx.newPage();
await mp.goto(BASE + "/admin", { waitUntil: "networkidle", timeout: 45000 });
await mp.waitForTimeout(400);
if (await mp.locator("#login-overlay.show").count()) {
  await mp.fill("#login-key", KEY); await mp.click("#btn-login"); await mp.waitForTimeout(1200);
}
const mobileNav = {};
try {
  await mp.locator('#nav button[data-view="usage"]:not([data-sub])').first().scrollIntoViewIfNeeded();
  await mp.locator('#nav button[data-view="usage"]:not([data-sub])').first().click();
  await mp.waitForTimeout(300);
  mobileNav.usageSubVisible = await mp.locator("#usage-sub button[data-sub='requests']").isVisible();
  await mp.locator("#usage-sub button[data-sub='requests']").first().scrollIntoViewIfNeeded();
  await mp.locator("#usage-sub button[data-sub='requests']").first().click();
  await mp.waitForSelector("#view-usage table", { timeout: 12000 }).catch(() => {});
  await mp.waitForTimeout(400);
  mobileNav.requestsOk = (await mp.locator("#view-usage table").count()) > 0;
  mobileNav.crumb = await mp.locator("#crumb-page").innerText();
  await mp.locator('#nav button[data-view="settings"]:not([data-sub])').first().scrollIntoViewIfNeeded();
  await mp.locator('#nav button[data-view="settings"]:not([data-sub])').first().click();
  await mp.waitForTimeout(300);
  await mp.locator("#settings-sub button[data-sub='sync']").first().scrollIntoViewIfNeeded();
  await mp.locator("#settings-sub button[data-sub='sync']").first().click();
  await mp.waitForTimeout(1000);
  mobileNav.settingsSyncOk = (await mp.locator("#view-settings textarea").count()) > 0;
  mobileNav.navScrollable = await mp.evaluate(() => { const n = document.querySelector("#nav"); return n.scrollWidth > n.clientWidth; });
  mobileNav.docNoOverflow = await mp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  await mp.screenshot({ path: path.join(outDir, "390-nav-settings-sync.png") });
} catch (e) { report.errors.push("mobile nav: " + String(e.message || e)); }
report.mobileNav = mobileNav;
// 桌面关键列：agents 表格在 1920/1440 下是否被裁切
const dctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, ignoreHTTPSErrors: true });
const dp = await dctx.newPage();
await dp.goto(BASE + "/admin", { waitUntil: "networkidle", timeout: 45000 });
await dp.waitForTimeout(400);
if (await dp.locator("#login-overlay.show").count()) { await dp.fill("#login-key", KEY); await dp.click("#btn-login"); await dp.waitForTimeout(1200); }
await dp.evaluate(() => window.MPA.go("agents"));
await dp.waitForSelector("#view-agents .cell-wrap", { timeout: 10000 }).catch(() => {});
await dp.waitForTimeout(400);
report.tableCheck = await dp.evaluate(() => {
  const wrap = document.querySelector("#view-agents .table-wrap");
  const cell = document.querySelector("#view-agents .cell-wrap");
  if (!wrap) return null;
  const wr = wrap.getBoundingClientRect();
  const cr = cell ? cell.getBoundingClientRect() : null;
  return { wrapScrollW: wrap.scrollWidth, wrapClientW: wrap.clientWidth, cellRight: cr ? Math.round(cr.right) : null, wrapRight: Math.round(wr.right), clipped: cr ? cr.right > wr.right + 1 : false, cellWraps: cell ? Math.round(cr.height) : null };
});
await dctx.close(); await mctx.close();
await browser.close();
report.ok = report.errors.length === 0 && Object.values(report.mobileNav || {}).every((v) => v === true || typeof v === "string");
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({
  ok: report.ok,
  mobileNav: report.mobileNav, tableCheck: report.tableCheck,
  errors: report.errors.slice(0, 20),
  sample: report.results.filter((r) => ["1920-agents", "1920-usage-overview", "1440-agents", "1024-agents", "390-agents", "390-usage-overview", "1920-routing"].includes(r.label)).map((r) => ({
    label: r.label, contentW: r.contentW, left: r.contentLeft, right: r.contentRight, mainLeft: r.mainLeft, sidebarW: r.sidebarW, overflow: r.overflow,
    wraps: r.wraps && r.wraps.filter((w) => w.sw > w.cw + 1),
  })),
}, null, 2));

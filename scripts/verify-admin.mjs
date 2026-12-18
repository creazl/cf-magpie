// 浏览器 E2E 验证：登录 /admin，逐项点击侧边栏全部视图，采集控制台错误与截图
// 用法：node scripts/verify-admin.mjs [baseUrl] [adminKey]
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const BASE = (process.argv[2] || process.env.MAGPIE_URL || "http://localhost:8787").replace(/\/$/, "");
const KEY = process.argv[3] || process.env.ADMIN_KEY || "";
if (!KEY) { console.error("需要提供 ADMIN_KEY（第 3 个参数或 ADMIN_KEY 环境变量）"); process.exit(1); }
const outDir = path.resolve("artifacts/verify");
fs.mkdirSync(outDir, { recursive: true });

const steps = [
  ["agents"], ["sessions"], ["resources"], ["artifacts"],
  ["providers"], ["routing"], ["groups"], ["gateway"],
  ["usage", "overview"], ["usage", "requests"], ["usage", "sessions"], ["usage", "context"],
  ["redaction"], ["plugins"],
  ["settings", "general"], ["settings", "quota"], ["settings", "network"], ["settings", "models"],
  ["settings", "privacy"], ["settings", "observability"], ["settings", "sync"], ["settings", "about"],
];

const errors = [];
const report = { base: BASE, startedAt: new Date().toISOString(), steps: [], consoleErrors: [], pageErrors: [], badResponses: [] };

const CHROME = process.env.CHROME_PATH || undefined;
const browser = await chromium.launch({ headless: true, ...(CHROME ? { executablePath: CHROME } : {}), args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true });
const page = await ctx.newPage();
page.setDefaultTimeout(10000);
page.on("console", (m) => { if (m.type() === "error") report.consoleErrors.push(m.text()); });
page.on("pageerror", (e) => report.pageErrors.push(String(e && e.stack || e)));
page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("/api/hello")) report.badResponses.push(r.status() + " " + r.url()); });

await page.goto(BASE + "/admin", { waitUntil: "networkidle", timeout: 45000 });
await page.waitForTimeout(600);
if (await page.locator("#login-overlay.show").count()) {
  await page.fill("#login-key", KEY);
  await page.click("#btn-login");
  await page.waitForFunction(() => !document.querySelector("#login-overlay").classList.contains("show"), null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1200);
}

for (const [view, sub] of steps) {
  const sel = sub ? `#nav button[data-view="${view}"][data-sub="${sub}"]` : `#nav button[data-view="${view}"]`;
  const item = { view, sub: sub || null, ok: false };
  try {
    if (sub) {
      const mainSel = `#nav button[data-view="${view}"]:not([data-sub])`;
      await page.locator(mainSel).first().click();
      await page.waitForTimeout(250);
    }
    const loc = page.locator(sel).first();
    item.exists = (await loc.count()) > 0;
    if (!item.exists) throw new Error("nav button missing: " + sel);
    await loc.click();
    const READY = {
      "usage:overview": "#view-usage .stats .kpi",
      "usage:requests": "#view-usage table",
      "usage:sessions": "#view-usage .stats .kpi",
      "usage:context": "#view-usage .stats .kpi",
      "redaction": "#red-rules .rule-card",
      "routing": "#route-flow svg, #route-flow .empty",
      "gateway": "#gw-status-kpis .kpi",
      "settings": "#view-settings input, #view-settings textarea, #view-settings .panel",
      "agents": "#view-agents .stats .kpi",
      "sessions": "#view-sessions .stats .kpi",
      "providers": "#view-providers .list-row",
      "groups": "#view-groups .card",
      "plugins": "#view-plugins .card",
      "resources": "#view-resources .panel",
      "artifacts": "#view-artifacts .panel",
    };
    const readySel = READY[view + (sub ? ":" + sub : "")] || READY[view];
    if (readySel) await page.waitForSelector(readySel, { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(350);
    await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
    const active = await page.evaluate(() => document.querySelector(".view.active")?.id || "");
    const visible = await page.evaluate(() => {
      const el = document.querySelector(".view.active");
      if (!el) return { len: 0, text: "" };
      return { len: el.innerText.trim().length, text: el.innerText.slice(0, 160) };
    });
    item.activeView = active;
    item.textLen = visible.len;
    item.preview = visible.text.replace(/\s+/g, " ").slice(0, 120);
    item.ok = active === "view-" + view && visible.len > 10;
    const shot = path.join(outDir, `${view}${sub ? "-" + sub : ""}.png`);
    await page.screenshot({ path: shot, fullPage: false });
    item.screenshot = shot;
  } catch (e) {
    item.error = String(e.message || e);
    errors.push(item);
  }
  report.steps.push(item);
}

// 交互抽查（不写配置）
report.interactions = [];
async function check(name, fn) {
  try { const v = await fn(); report.interactions.push({ name, ok: !!v }); }
  catch (e) { report.interactions.push({ name, ok: false, error: String(e.message || e) }); }
}
await page.locator('#nav button[data-view="usage"]:not([data-sub])').first().click();
await page.waitForTimeout(300);
await page.locator('#nav button[data-view="usage"][data-sub="overview"]').first().click();
await page.waitForSelector("#view-usage .stats .kpi", { timeout: 12000 }).catch(() => {});
await page.waitForTimeout(400);
await check("usage overview has 5 KPI", async () => (await page.locator("#view-usage .stats .kpi").count()) >= 5);
await check("usage chart bars", async () => (await page.locator("#view-usage .chart .bar").count()) > 0);
await check("usage metric switch", async () => { await page.locator('#ov-metric-seg button[data-metric="cost_usd"]').click(); await page.waitForTimeout(200); return true; });
await check("usage range 30", async () => { await page.locator('#usage-days-seg button[data-days="30"]').click(); await page.waitForTimeout(2200); return (await page.locator("#view-usage .stats .kpi").count()) >= 5; });
await page.locator('#nav button[data-view="providers"]:not([data-sub])').first().click();
await page.waitForSelector("#view-providers .list-row", { timeout: 8000 }).catch(() => {});
await page.waitForTimeout(500);
await check("provider rows", async () => (await page.locator("#view-providers .list-row").count()) >= 1);
await check("provider expand", async () => { await page.locator("#view-providers .list-row").first().click(); await page.waitForTimeout(350); return await page.locator("#view-providers .expand:visible").count() > 0; });
await page.locator('#nav button[data-view="gateway"]:not([data-sub])').first().click();
await page.waitForSelector("#gw-status-kpis .kpi", { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(300);
await check("gateway key cards", async () => (await page.locator("#view-gateway .key-card").count()) >= 1);
await check("gateway endpoints", async () => (await page.locator("#view-gateway .endpoint-row").count()) >= 4);
await page.locator('#nav button[data-view="routing"]:not([data-sub])').first().click();
await page.waitForSelector("#route-day-seg button", { timeout: 12000 }).catch(() => {});
await page.waitForTimeout(1500);
await check("routing flow svg", async () => (await page.locator("#route-flow svg").count()) > 0);
await check("routing day buttons", async () => (await page.locator("#route-day-seg button").count()) >= 7);
await page.locator('#nav button[data-view="settings"]:not([data-sub])').first().click();
await page.waitForTimeout(500);
await page.locator('#nav button[data-view="settings"][data-sub="sync"]').first().click();
await page.waitForSelector("#view-settings textarea", { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(300);
await check("settings sync raw editor", async () => (await page.locator("#view-settings textarea").count()) >= 1);
await page.locator('#nav button[data-view="settings"][data-sub="about"]').first().click();
await page.waitForTimeout(600);
await check("settings about hello btn", async () => (await page.locator("#ab-hello").count()) > 0);

await page.screenshot({ path: path.join(outDir, "_last.png") });
report.finishedAt = new Date().toISOString();
report.ok = report.steps.every((s) => s.ok) && (report.interactions || []).every((x) => x.ok) && report.pageErrors.length === 0 && report.badResponses.length === 0;
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({
  ok: report.ok,
  steps: report.steps.map((s) => `${s.view}${s.sub ? "/" + s.sub : ""}:${s.ok ? "OK" : "FAIL(" + (s.error || s.activeView + " len=" + s.textLen) + ")"}`),
  pageErrors: report.pageErrors.slice(0, 10),
  consoleErrors: report.consoleErrors.slice(0, 15),
  badResponses: report.badResponses.slice(0, 20),
  interactions: report.interactions,
}, null, 2));
await browser.close();
process.exit(report.ok ? 0 : 1);

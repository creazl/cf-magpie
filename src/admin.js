// 管理 API 与控制台页面：/admin 与 /admin/api/*
import ADMIN_HTML from "./admin.html";
import CORE_CLIENT from "./client/core.client.js";
import USAGE_CLIENT from "./client/usage.client.js";
import MODELS_CLIENT from "./client/models.client.js";
import WORKSPACE_CLIENT from "./client/workspace.client.js";
import SETTINGS_CLIENT from "./client/settings.client.js";
import {
  loadConfig,
  saveConfig,
  normalizeConfig,
  getUsageSummary,
  getRecentRouteEvents,
  clearUsage,
  redactText,
  getUsageOverview,
  queryRequests,
  listSessions,
  getSessionDetail,
  getContextRows,
  listAgents,
  getRoutesStats,
  listArtifacts,
  createArtifact,
  getArtifact,
  deleteArtifact,
} from "./store.js";
import { getProviderKeys } from "./routing.js";
import { pluginList, applyPluginUpdate, compatReport, importOfficialPlugins, getPluginEnabled } from "./plugins.js";
import { discoverGitHub, discoverProviders } from "./discover.js";
import { json, errorJson } from "./util.js";

const VERSION = "0.5.2";

// 3.15 前端文本模块 → /admin/assets/<name>.js
const CLIENT_MODULES = {
  core: CORE_CLIENT,
  usage: USAGE_CLIENT,
  models: MODELS_CLIENT,
  workspace: WORKSPACE_CLIENT,
  settings: SETTINGS_CLIENT,
};

function randHex(bytes = 12) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function adminAuthorized(request, env) {
  const key = request.headers.get("x-admin-key") || "";
  const want = env.ADMIN_KEY || "";
  return Boolean(want) && key === want;
}

function clampDays(raw, def = 30) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(Math.max(n, 1), 90);
}

export async function handleAdmin(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/admin";
  const method = request.method;

  // 3.15 控制台页面与前端脚本：无鉴权
  if (path === "/admin") {
    return new Response(ADMIN_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  const assetMatch = /^\/admin\/assets\/([a-z]+)\.js$/.exec(path);
  if (assetMatch && CLIENT_MODULES[assetMatch[1]]) {
    return new Response(CLIENT_MODULES[assetMatch[1]], {
      status: 200,
      headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" },
    });
  }

  if (!adminAuthorized(request, env)) return errorJson("invalid admin key", 401, "authentication_error");

  // ---- 现有：配置 ----
  if (path === "/admin/api/config" && method === "GET") {
    const cfg = await loadConfig(env);
    return json({ config: cfg, env: { accountId: env.CF_ACCOUNT_ID || "", gatewayId: env.AI_GATEWAY_ID || "" } });
  }

  if (path === "/admin/api/config" && method === "PUT") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return errorJson("config must be a JSON object", 400);
    if (body.providers && !Array.isArray(body.providers)) return errorJson("providers must be an array", 400);
    if (body.keys && !Array.isArray(body.keys)) return errorJson("keys must be an array", 400);
    const cfg = normalizeConfig(body);
    await saveConfig(env, cfg);
    return json({ ok: true, config: cfg });
  }

  // ---- 现有：密钥 ----
  if (path === "/admin/api/keys" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body) return errorJson("invalid JSON body", 400);
    const cfg = await loadConfig(env);
    const rec = {
      id: "k-" + randHex(6),
      name: String(body.name || "key").slice(0, 64),
      key: "sk-" + randHex(24),
      models: Array.isArray(body.models) && body.models.length ? body.models.map((m) => String(m).trim()).filter(Boolean) : ["*"],
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    if (body.maxSpendUSD != null && body.maxSpendUSD !== "" && !Number.isNaN(Number(body.maxSpendUSD))) rec.maxSpendUSD = Number(body.maxSpendUSD);
    if (body.expiresAt) {
      const d = new Date(body.expiresAt);
      if (Number.isNaN(d.getTime())) return errorJson("expiresAt is not a valid date", 400);
      rec.expiresAt = d.toISOString();
    }
    cfg.keys.push(rec);
    await saveConfig(env, cfg);
    return json({ ok: true, key: rec, config: cfg });
  }

  if (path.startsWith("/admin/api/keys/") && method === "DELETE") {
    const id = decodeURIComponent(path.slice("/admin/api/keys/".length));
    const cfg = await loadConfig(env);
    const before = cfg.keys.length;
    cfg.keys = cfg.keys.filter((k) => k.id !== id);
    if (cfg.keys.length === before) return errorJson("key not found", 404, "not_found");
    await saveConfig(env, cfg);
    return json({ ok: true, config: cfg });
  }

  if (path.startsWith("/admin/api/keys/") && path.endsWith("/rotate") && method === "POST") {
    const id = decodeURIComponent(path.slice("/admin/api/keys/".length, -"/rotate".length));
    const cfg = await loadConfig(env);
    const rec = cfg.keys.find((k) => k.id === id);
    if (!rec) return errorJson("key not found", 404, "not_found");
    rec.key = "sk-" + randHex(24);
    rec.rotatedAt = new Date().toISOString();
    await saveConfig(env, cfg);
    return json({ ok: true, key: rec, config: cfg });
  }

  // ---- 现有：路由事件 / 用量 / 请求 ----
  if (path === "/admin/api/routes" && method === "GET") {
    const limit = parseInt(url.searchParams.get("limit") || "100", 10) || 100;
    return json({ routes: await getRecentRouteEvents(env, limit) });
  }

  if (path === "/admin/api/usage" && method === "DELETE") {
    const ok = await clearUsage(env);
    if (!ok) return errorJson("failed to clear usage", 500, "internal_error");
    return json({ ok: true });
  }

  if (path === "/admin/api/usage" && method === "GET") {
    const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "7", 10) || 7, 1), 90);
    const summary = await getUsageSummary(env, null, days);
    return json(summary || { days, totals: {}, byModel: [], byDay: [], byKey: [], byAgent: [] });
  }

  // ---- 3.1 overview ----
  if (path === "/admin/api/overview" && method === "GET") {
    const days = clampDays(url.searchParams.get("days"), 30);
    const cfg = await loadConfig(env);
    return json(await getUsageOverview(env, cfg, days));
  }

  // ---- 3.2 requests 扩展（向后兼容） ----
  if (path === "/admin/api/requests" && method === "GET") {
    const filters = {
      limit: parseInt(url.searchParams.get("limit") || "100", 10) || 100,
      status: url.searchParams.get("status") || "",
      key: url.searchParams.get("key") || "",
      agent: url.searchParams.get("agent") || "",
      provider: url.searchParams.get("provider") || "",
      model: url.searchParams.get("model") || "",
      q: url.searchParams.get("q") || "",
    };
    const daysRaw = url.searchParams.get("days");
    if (daysRaw) filters.days = clampDays(daysRaw, 30);
    return json(await queryRequests(env, filters));
  }

  // ---- 3.3 sessions 列表 ----
  if (path === "/admin/api/sessions" && method === "GET") {
    const filters = {
      limit: parseInt(url.searchParams.get("limit") || "100", 10) || 100,
      agent: url.searchParams.get("agent") || "",
      q: url.searchParams.get("q") || "",
    };
    const daysRaw = url.searchParams.get("days");
    if (daysRaw) filters.days = clampDays(daysRaw, 30);
    return json(await listSessions(env, filters));
  }

  // ---- 3.4 会话详情 ----
  if (path.startsWith("/admin/api/sessions/") && method === "GET") {
    const id = decodeURIComponent(path.slice("/admin/api/sessions/".length));
    const cfg = await loadConfig(env);
    const detail = await getSessionDetail(env, id, cfg);
    if (!detail) return errorJson("session not found", 404, "not_found");
    return json(detail);
  }

  // ---- 3.5 上下文占用 ----
  if (path === "/admin/api/context" && method === "GET") {
    const days = clampDays(url.searchParams.get("days"), 30);
    const cfg = await loadConfig(env);
    return json(await getContextRows(env, cfg, days));
  }

  // ---- 3.6 agents ----
  if (path === "/admin/api/agents" && method === "GET") {
    const days = clampDays(url.searchParams.get("days"), 30);
    return json(await listAgents(env, days));
  }

  // ---- 3.7 routes/stats（需在 /admin/api/routes 精确匹配之后/之前均可，路径不同） ----
  if (path === "/admin/api/routes/stats" && method === "GET") {
    const days = clampDays(url.searchParams.get("days"), 7);
    const day = url.searchParams.get("day") || null;
    return json(await getRoutesStats(env, days, day));
  }

  // ---- 3.8 网关状态 ----
  if (path === "/admin/api/gateway/status" && method === "GET") {
    const cfg = await loadConfig(env);
    const origin = url.origin;
    const baseUrl = (cfg.settings.network.publicBaseUrl || "").replace(/\/+$/, "") || origin;
    let kvOk = false;
    let dbOk = false;
    try {
      await env.KV.get("config");
      kvOk = true;
    } catch {}
    try {
      await env.DB.prepare("SELECT 1").first();
      dbOk = true;
    } catch {}

    const providers = cfg.providers || [];
    const keys = cfg.keys || [];
    const groups = Object.keys(cfg.routes.groups || {});
    const aliases = Object.keys(cfg.routes.aliases || {});

    const models = [];
    const seen = new Set();
    const pushModel = (m) => {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        models.push(m);
      }
    };
    for (const g of groups) {
      const gObj = cfg.routes.groups[g];
      let targets = [];
      if (Array.isArray(gObj)) targets = gObj.map((x) => (typeof x === "string" ? x : x?.target));
      else if (gObj) targets = (gObj.targets || gObj.items || []).map((x) => (typeof x === "string" ? x : x?.target));
      pushModel({ id: g, kind: "group", models: targets.filter(Boolean) });
    }
    for (const a of aliases) pushModel({ id: a, kind: "alias" });
    for (const p of providers) {
      // 只暴露已启用且有可用 Key（含 keyless）的供应商模型，避免 Chatbox 出现不可调用的模型
      if (p.enabled === false || !getProviderKeys(p, env).length) continue;
      if (Array.isArray(p.models)) {
        for (const m of p.models) {
          if (m === "*") continue;
          pushModel({ id: `${p.id}/${m}`, kind: "model", provider: p.id });
        }
      }
    }

    return json({
      ok: true,
      time: Date.now(),
      version: VERSION,
      name: "magpie",
      host: url.host,
      baseUrl,
      accountId: env.CF_ACCOUNT_ID || "",
      gatewayId: env.AI_GATEWAY_ID || "magpie",
      kvOk,
      dbOk,
      providers: { total: providers.length, enabled: providers.filter((p) => p.enabled !== false).length, ready: providers.filter((p) => getProviderKeys(p, env).length > 0).length },
      groups,
      aliases,
      keys: { total: keys.length, enabled: keys.filter((k) => k.enabled !== false).length },
      endpoints: [
        { proto: "OpenAI 兼容", label: "OpenAI", url: `${baseUrl}/v1` },
        { proto: "Anthropic", label: "Anthropic", url: baseUrl },
        { proto: "Google Gemini", label: "Gemini", url: `${baseUrl}/v1beta` },
        { proto: "Ollama 兼容", label: "Ollama", url: baseUrl },
      ],
      models,
      modelList: models.map((m) => m.id),
      lan: {
        enabled: cfg.settings.network.lanShare === true,
        shareUrl: baseUrl,
        note: "云端 Worker 无局域网地址；局域网共享需自托管引擎",
      },
    });
  }

  // ---- 3.9 settings 读取 ----
  if (path === "/admin/api/settings" && method === "GET") {
    const cfg = await loadConfig(env);
    const baseUrl = (cfg.settings.network.publicBaseUrl || "").replace(/\/+$/, "") || url.origin;
    return json({
      settings: cfg.settings,
      redaction: cfg.redaction,
      plugins: cfg.plugins,
      about: { worker: "cf-magpie", version: VERSION, accountId: env.CF_ACCOUNT_ID || "", gatewayId: env.AI_GATEWAY_ID || "magpie", host: url.host, baseUrl },
    });
  }

  // ---- 3.10 settings 写入 ----
  if (path === "/admin/api/settings" && method === "PUT") {
    const body = await request.json().catch(() => null);
    const SECTION_KEYS = {
      general: ["name", "defaultModel", "timezone", "language"],
      quota: ["monthlyBudgetUSD", "dailyTokens", "alertPct", "defaultKeyMaxSpendUSD"],
      network: ["publicBaseUrl", "lanShare", "corsOrigins"],
      models: ["contextWindows", "fallbackGroup"],
      privacy: ["logContent", "redactionEnabled", "retentionDays", "maskKeys"],
      observability: ["usageEnabled", "routeTracing", "sampleRate", "logLevel"],
    };
    const NUMERIC = {
      quota: ["monthlyBudgetUSD", "dailyTokens", "alertPct", "defaultKeyMaxSpendUSD"],
      privacy: ["retentionDays"],
      observability: ["sampleRate"],
    };
    if (!body || typeof body !== "object" || Array.isArray(body)) return errorJson("body must be a JSON object", 400);
    const section = body.section;
    if (!SECTION_KEYS[section]) return errorJson(`unknown section: ${section}`, 400, "invalid_request_error");
    const value = body.value && typeof body.value === "object" ? body.value : {};
    const cfg = await loadConfig(env);
    const merged = { ...cfg.settings[section] };
    for (const key of SECTION_KEYS[section]) {
      if (!(key in value)) continue;
      let v = value[key];
      if ((NUMERIC[section] || []).includes(key)) {
        const n = Number(v);
        if (Number.isNaN(n)) return errorJson(`"${key}" must be a number`, 400, "invalid_request_error");
        v = n;
      }
      merged[key] = v;
    }
    cfg.settings[section] = merged;
    await saveConfig(env, cfg);
    return json({ ok: true, settings: cfg.settings });
  }

  // ---- 3.11 脱敏 ----
  if (path === "/admin/api/redaction" && method === "PUT") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return errorJson("body must be a JSON object", 400);
    const cfg = await loadConfig(env);
    let rules = cfg.redaction.rules;
    if (Array.isArray(body.rules)) {
      rules = [];
      for (const r of body.rules) {
        try {
          new RegExp(r.pattern, r.flags || "g");
        } catch {
          return errorJson(`invalid regex: ${r.pattern}`, 400, "invalid_request_error");
        }
        rules.push({
          id: r.id || "rule-" + randHex(3),
          name: r.name || "规则",
          pattern: r.pattern,
          flags: r.flags || "g",
          replacement: r.replacement || "[REDACTED]",
          enabled: r.enabled !== false,
        });
      }
    }
    cfg.redaction = { enabled: body.enabled !== undefined ? !!body.enabled : cfg.redaction.enabled !== false, rules };
    await saveConfig(env, cfg);
    return json({ ok: true, redaction: cfg.redaction });
  }

  if (path === "/admin/api/redaction/test" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || typeof body.text !== "string") return errorJson("text is required", 400, "invalid_request_error");
    const cfg = await loadConfig(env);
    const rules = Array.isArray(body.rules) ? body.rules : cfg.redaction.rules;
    const { output, matches } = redactText({ redaction: { rules } }, body.text);
    return json({ ok: true, output, matches });
  }

  // ---- 3.12 插件（含官方 Magpie 插件兼容映射） ----
  if (path === "/admin/api/plugins" && method === "GET") {
    const cfg = await loadConfig(env);
    return json({ plugins: pluginList(cfg) });
  }

  if (path === "/admin/api/plugins" && method === "PUT") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return errorJson("body must be a JSON object", 400);
    const cfg = await loadConfig(env);
    const res = applyPluginUpdate(cfg, body.id, body);
    if (!res.ok) return errorJson(res.error || "plugin update failed", res.status || 400, res.status === 404 ? "not_found" : "invalid_request_error", res.errors ? { details: res.errors } : {});
    await saveConfig(env, cfg);
    const out = { ok: true, plugins: pluginList(cfg), targetId: res.pluginId };
    if (res.ignored && res.ignored.length) out.ignored = res.ignored;
    return json(out);
  }

  if (path === "/admin/api/plugins/compat" && method === "GET") {
    const cfg = await loadConfig(env);
    return json(compatReport(cfg));
  }

  if (path === "/admin/api/plugins/discover" && method === "GET") {
    const cfg = await loadConfig(env);
    if (!getPluginEnabled(cfg, "github-discovery")) return errorJson("GitHub 免费资源发现插件未启用", 403, "plugin_disabled");
    const out = await discoverGitHub(env, url);
    if (!out.ok) {
      const extra = {};
      if (out.rateLimited) extra.rateLimited = true;
      if (out.hint) extra.hint = out.hint;
      return errorJson(out.error || "GitHub 搜索失败", out.status || 502, "github_error", extra);
    }
    return json(out);
  }

  if (path === "/admin/api/plugins/discover/providers" && method === "GET") {
    const cfg = await loadConfig(env);
    if (!getPluginEnabled(cfg, "github-discovery")) return errorJson("GitHub 免费资源发现插件未启用", 403, "plugin_disabled");
    const out = await discoverProviders(env, url, cfg);
    if (!out.ok) {
      const extra = {};
      if (out.rateLimited) extra.rateLimited = true;
      if (out.hint) extra.hint = out.hint;
      return errorJson(out.error || "GitHub 免费供应商提取失败", out.status || 502, "github_error", extra);
    }
    return json(out);
  }

  if (path === "/admin/api/plugins/compat/import" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return errorJson("body must be a JSON object", 400);
    const cfg = await loadConfig(env);
    const res = importOfficialPlugins(cfg, body);
    if (!res.ok) return errorJson(res.error || "import failed", res.status || 400, "invalid_request_error");
    await saveConfig(env, cfg);
    return json({ ...res, plugins: pluginList(cfg), compat: compatReport(cfg) });
  }

  // ---- 3.13 资源库 ----
  if (path === "/admin/api/resources" && method === "GET") {
    const cfg = await loadConfig(env);
    const resources = [...(cfg.resources || [])].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return json({ resources });
  }

  if (path === "/admin/api/resources" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return errorJson("body must be a JSON object", 400);
    const name = String(body.name || "").trim();
    if (!name || body.content == null) return errorJson("name and content are required", 400, "invalid_request_error");
    const kind = ["prompt", "system", "snippet"].includes(body.kind) ? body.kind : "prompt";
    const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t)).filter(Boolean) : [];
    const cfg = await loadConfig(env);
    const rec = { id: "res-" + randHex(4), name, kind, content: String(body.content), tags, createdAt: new Date().toISOString() };
    cfg.resources.push(rec);
    await saveConfig(env, cfg);
    return json({ ok: true, resource: rec });
  }

  if (path.startsWith("/admin/api/resources/") && method === "PUT") {
    const id = decodeURIComponent(path.slice("/admin/api/resources/".length));
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return errorJson("body must be a JSON object", 400);
    const cfg = await loadConfig(env);
    const rec = cfg.resources.find((r) => r.id === id);
    if (!rec) return errorJson("resource not found", 404, "not_found");
    if (body.name != null) rec.name = String(body.name).trim();
    if (body.kind != null) rec.kind = ["prompt", "system", "snippet"].includes(body.kind) ? body.kind : rec.kind;
    if (body.content != null) rec.content = String(body.content);
    if (Array.isArray(body.tags)) rec.tags = body.tags.map((t) => String(t)).filter(Boolean);
    await saveConfig(env, cfg);
    return json({ ok: true, resource: rec });
  }

  if (path.startsWith("/admin/api/resources/") && method === "DELETE") {
    const id = decodeURIComponent(path.slice("/admin/api/resources/".length));
    const cfg = await loadConfig(env);
    const before = cfg.resources.length;
    cfg.resources = cfg.resources.filter((r) => r.id !== id);
    if (cfg.resources.length === before) return errorJson("resource not found", 404, "not_found");
    await saveConfig(env, cfg);
    return json({ ok: true });
  }

  // ---- 3.14 Artifacts ----
  if (path === "/admin/api/artifacts" && method === "GET") {
    return json({ artifacts: await listArtifacts(env) });
  }

  if (path === "/admin/api/artifacts" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return errorJson("body must be a JSON object", 400);
    const name = String(body.name || "").trim();
    if (!name || body.content == null) return errorJson("name and content are required", 400, "invalid_request_error");
    const content = typeof body.content === "string" ? body.content : JSON.stringify(body.content);
    const rec = {
      id: "art-" + randHex(6),
      name,
      kind: body.kind || null,
      mime: body.mime || null,
      size: new TextEncoder().encode(content).length,
      content,
      created_at: Date.now(),
    };
    await createArtifact(env, rec);
    return json({ ok: true, artifact: rec });
  }

  if (path.startsWith("/admin/api/artifacts/") && method === "GET") {
    const id = decodeURIComponent(path.slice("/admin/api/artifacts/".length));
    const artifact = await getArtifact(env, id);
    if (!artifact) return errorJson("artifact not found", 404, "not_found");
    return json({ artifact });
  }

  if (path.startsWith("/admin/api/artifacts/") && method === "DELETE") {
    const id = decodeURIComponent(path.slice("/admin/api/artifacts/".length));
    const ok = await deleteArtifact(env, id);
    if (!ok) return errorJson("artifact not found", 404, "not_found");
    return json({ ok: true });
  }

  return errorJson(`admin route not found: ${method} ${path}`, 404, "not_found");
}

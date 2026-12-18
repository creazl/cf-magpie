// 存储层：KV 配置（含引导）、D1 用量/路由事件/计数器/Artifacts
// KV：单键 "config" 保存整个配置（管理员可通过 /admin 修改）
// D1：usage（每次调用一行）、route_events（会话级路由追踪）、counters（轮询/灰度计数器）、artifacts

export function todayUTC(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

function bootstrapConfig(env) {
  let providers = [];
  try {
    providers = JSON.parse(env.PROVIDERS || "[]");
  } catch {}
  let routes = { groups: {}, aliases: {} };
  try {
    routes = JSON.parse(env.ROUTES || '{"groups":{},"aliases":{}}');
  } catch {}
  const envKeys = (env.GATEWAY_KEYS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    providers: providers.map((p) => ({
      keys: [],
      keyStrategy: "order",
      enabled: true,
      ...p,
    })),
    routes,
    keys: envKeys.map((k, i) => ({
      id: i === 0 ? "default" : `env-${i}`,
      name: i === 0 ? "default" : `env-${i}`,
      key: k,
      models: ["*"],
      enabled: true,
    })),
    middleware: [],
    pricing: {},
  };
}

// ---- 2.1 新增配置字段默认值（normalizeConfig 补默认并深合并，不丢旧字段） ----

const DEFAULT_SETTINGS = {
  general: { name: "magpie", defaultModel: "fast", timezone: "Asia/Shanghai", language: "zh-CN" },
  quota: { monthlyBudgetUSD: 0, dailyTokens: 0, alertPct: 80, defaultKeyMaxSpendUSD: 0 },
  network: { publicBaseUrl: "", lanShare: false, corsOrigins: "*" },
  models: { contextWindows: {}, fallbackGroup: "fast" },
  privacy: { logContent: false, redactionEnabled: true, retentionDays: 90, maskKeys: true },
  observability: { usageEnabled: true, routeTracing: true, sampleRate: 1, logLevel: "info" },
};

const DEFAULT_REDACTION = {
  enabled: true,
  rules: [
    { id: "api-key", name: "API Key / Bearer", pattern: "(sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}|Bearer\\s+[A-Za-z0-9._-]{12,})", flags: "g", replacement: "[REDACTED]", enabled: true },
    { id: "email", name: "邮箱", pattern: "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}", flags: "g", replacement: "[EMAIL]", enabled: true },
    { id: "phone", name: "手机号", pattern: "1[3-9]\\d{9}", flags: "g", replacement: "[PHONE]", enabled: true },
  ],
};

function mergeSettings(saved) {
  const out = {};
  for (const [sec, def] of Object.entries(DEFAULT_SETTINGS)) {
    const s = saved && saved[sec] && typeof saved[sec] === "object" ? saved[sec] : {};
    out[sec] = { ...def, ...s };
    if (sec === "models") {
      out[sec].contextWindows = { ...(def.contextWindows || {}), ...(s.contextWindows || {}) };
    }
  }
  return out;
}

function mergeRedaction(saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  const rules = Array.isArray(s.rules) ? s.rules.map((r) => ({ ...DEFAULT_REDACTION.rules[0], ...r })) : DEFAULT_REDACTION.rules.map((r) => ({ ...r }));
  return { enabled: s.enabled !== false, rules };
}

export function normalizeConfig(cfg) {
  const out = cfg && typeof cfg === "object" ? cfg : {};
  out.providers = Array.isArray(out.providers) ? out.providers : [];
  out.routes = out.routes && typeof out.routes === "object" ? out.routes : {};
  out.routes.groups = out.routes.groups && typeof out.routes.groups === "object" ? out.routes.groups : {};
  out.routes.aliases = out.routes.aliases && typeof out.routes.aliases === "object" ? out.routes.aliases : {};
  out.keys = Array.isArray(out.keys) ? out.keys : [];
  out.middleware = Array.isArray(out.middleware) ? out.middleware : [];
  out.pricing = out.pricing && typeof out.pricing === "object" ? out.pricing : {};
  out.settings = mergeSettings(out.settings);
  out.redaction = mergeRedaction(out.redaction);
  out.plugins = out.plugins && typeof out.plugins === "object" ? out.plugins : {};
  out.pluginCompat = out.pluginCompat && typeof out.pluginCompat === "object" ? out.pluginCompat : {};
  out.pluginCompat.rows = out.pluginCompat.rows && typeof out.pluginCompat.rows === "object" ? out.pluginCompat.rows : {};
  out.pluginCompat.imports = Array.isArray(out.pluginCompat.imports) ? out.pluginCompat.imports : [];
  if (!out.pluginCompat.hostApi) out.pluginCompat.hostApi = "1.0";
  out.resources = Array.isArray(out.resources) ? out.resources : [];
  return out;
}

export async function loadConfig(env) {
  let cfg = null;
  try {
    cfg = await env.KV.get("config", "json");
  } catch {}
  if (!cfg) {
    cfg = bootstrapConfig(env);
    try {
      await env.KV.put("config", JSON.stringify(cfg));
    } catch {}
  }
  const normalized = normalizeConfig(cfg);
  // env / accountId / gatewayId 只在内存里可见，不进入 JSON / KV
  Object.defineProperty(normalized, "env", { value: env, enumerable: false, configurable: true });
  Object.defineProperty(normalized, "accountId", { value: env.CF_ACCOUNT_ID || "", enumerable: false, configurable: true });
  Object.defineProperty(normalized, "gatewayId", { value: env.AI_GATEWAY_ID || "default", enumerable: false, configurable: true });
  return normalized;
}

export async function saveConfig(env, cfg) {
  const { env: _env, ...clean } = cfg || {};
  await env.KV.put("config", JSON.stringify(normalizeConfig(clean)));
}

// ---------------------------------------------------------------- D1

let schemaReady = false;
// 旧库可能缺 cache_read_tokens / reasoning_tokens 两列；探测后决定 SQL 是否带新列
let usageColsOk = null;

async function probeUsageCols(env) {
  if (usageColsOk !== null) return usageColsOk;
  try {
    await env.DB.prepare("SELECT cache_read_tokens, reasoning_tokens FROM usage LIMIT 1").first();
    usageColsOk = true;
  } catch {
    usageColsOk = false;
  }
  return usageColsOk;
}

export async function ensureSchema(env) {
  if (schemaReady || !env.DB) return;
  try {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        day TEXT NOT NULL,
        key_id TEXT,
        key_name TEXT,
        agent TEXT,
        session TEXT,
        endpoint TEXT,
        requested_model TEXT,
        provider TEXT,
        model TEXT,
        provider_key_idx INTEGER,
        category TEXT,
        prompt_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        total_tokens INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0,
        status INTEGER,
        error TEXT,
        latency_ms INTEGER
      )`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_usage_key_day ON usage(key_id, day)`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_usage_day ON usage(day)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS route_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        session TEXT NOT NULL,
        requested_model TEXT,
        provider TEXT,
        model TEXT,
        attempts TEXT,
        category TEXT
      )`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_route_session ON route_events(session, id)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, n INTEGER NOT NULL)`),
    ]);
  } catch {
    // 表已存在或 D1 暂时不可用时忽略
  }
  // 2.2 追加新列，各自 try/catch，失败忽略（旧库缺列时读路径回退为常量 0）
  for (const sql of [
    "ALTER TABLE usage ADD COLUMN cache_read_tokens INTEGER DEFAULT 0",
    "ALTER TABLE usage ADD COLUMN reasoning_tokens INTEGER DEFAULT 0",
  ]) {
    try {
      await env.DB.prepare(sql).run();
    } catch {}
  }
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT, mime TEXT,
      size INTEGER, content TEXT, created_at INTEGER
    )`).run();
  } catch {}
  await probeUsageCols(env);
  schemaReady = true;
}

export async function nextCounter(env, name) {
  try {
    const row = await env.DB.prepare(
      "INSERT INTO counters(name, n) VALUES(?, 1) ON CONFLICT(name) DO UPDATE SET n = n + 1 RETURNING n"
    )
      .bind(name)
      .first();
    return row?.n ?? 1;
  } catch {
    return 1;
  }
}

// ---------------------------------------------------------------- 价格

export function computeCost(cfg, providerId, model, usage) {
  const provider = cfg.providers.find((p) => p.id === providerId);
  const price =
    cfg.pricing?.[`${providerId}/${model}`] ||
    provider?.pricing?.[model] ||
    provider?.pricing?.["*"] ||
    cfg.pricing?.["*"] ||
    {};
  const inRate = price.in ?? price.input ?? 0;
  const outRate = price.out ?? price.output ?? 0;
  const prompt = usage?.prompt_tokens || 0;
  const completion = usage?.completion_tokens || 0;
  const cost = (prompt / 1e6) * inRate + (completion / 1e6) * outRate;
  return Math.round(cost * 1e6) / 1e6;
}

// ---------------------------------------------------------------- 脱敏

// 对文本应用 cfg.redaction 中已启用的规则；返回 { output, matches: [规则名] }
export function redactText(cfg, text) {
  const src = String(text ?? "");
  const rules = cfg?.redaction?.rules || [];
  const matches = [];
  let out = src;
  for (const rule of rules) {
    if (rule.enabled === false) continue;
    let re;
    try {
      re = new RegExp(rule.pattern, rule.flags || "g");
    } catch {
      continue; // 无效正则跳过
    }
    if (re.test(out)) {
      matches.push(rule.name || rule.id || "rule");
    }
    out = out.replace(re, rule.replacement || "[REDACTED]");
  }
  return { output: out, matches };
}

// ---------------------------------------------------------------- 写入

export async function recordUsage(env, cfg, row) {
  if (!env.DB) return;
  // 2.2 可观测性开关：usageEnabled === false 直接不落库
  if (cfg?.settings?.observability?.usageEnabled === false) return;
  await ensureSchema(env);
  const usage = row.usage || {};
  const prompt = usage.prompt_tokens || 0;
  const completion = usage.completion_tokens || 0;
  const total = usage.total_tokens || prompt + completion;
  const cost = computeCost(cfg, row.provider, row.model, { prompt_tokens: prompt, completion_tokens: completion });
  const cacheRead = usage.cache_read_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0;
  const reasoning = usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? 0;
  // 2.2 脱敏 error 文本（enabled !== false 即启用）
  let error = row.error ? String(row.error).slice(0, 500) : null;
  if (error && cfg?.redaction?.enabled !== false) {
    error = redactText(cfg, error).output;
  }
  const ok = await probeUsageCols(env);
  const baseArgs = [
    row.ts || Date.now(),
    todayUTC(row.ts || Date.now()),
    row.key_id || null,
    row.key_name || null,
    row.agent || null,
    row.session || null,
    row.endpoint || null,
    row.requested_model || null,
    row.provider || null,
    row.model || null,
    row.provider_key_idx ?? null,
    row.category || null,
    prompt,
    completion,
    total,
    cost,
    row.status ?? null,
    error,
    row.latency_ms ?? null,
  ];
  try {
    if (ok) {
      await env.DB.prepare(
        `INSERT INTO usage (ts, day, key_id, key_name, agent, session, endpoint, requested_model, provider, model, provider_key_idx, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms, cache_read_tokens, reasoning_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(...baseArgs, cacheRead, reasoning)
        .run();
    } else {
      await env.DB.prepare(
        `INSERT INTO usage (ts, day, key_id, key_name, agent, session, endpoint, requested_model, provider, model, provider_key_idx, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(...baseArgs)
        .run();
    }
  } catch {}
}

// route-trace 开关：cfg 可选；cfg.settings.observability.routeTracing === false 时不落库
export async function recordRouteEvent(env, event, cfg) {
  if (!env.DB || !event.session) return;
  if (cfg?.settings?.observability?.routeTracing === false) return;
  await ensureSchema(env);
  try {
    await env.DB.prepare(
      "INSERT INTO route_events (ts, session, requested_model, provider, model, attempts, category) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        event.ts || Date.now(),
        event.session,
        event.requested_model || null,
        event.provider || null,
        event.model || null,
        event.attempts ? JSON.stringify(event.attempts).slice(0, 2000) : null,
        event.category || null
      )
      .run();
  } catch {}
}

export async function getKeySpend(env, keyId) {
  if (!env.DB) return 0;
  await ensureSchema(env);
  try {
    const row = await env.DB.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM usage WHERE key_id = ?").bind(keyId).first();
    return row?.s || 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- 聚合查询（新旧列容错）

function sumCol(col, ok) {
  return ok ? `COALESCE(SUM(${col}),0)` : "0";
}

export async function getUsageSummary(env, keyId, days = 30) {
  if (!env.DB) return null;
  await ensureSchema(env);
  const ok = usageColsOk === true;
  const since = Date.now() - days * 86400000;
  const where = keyId ? "WHERE key_id = ? AND ts >= ?" : "WHERE ts >= ?";
  const args = keyId ? [keyId, since] : [since];
  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(AVG(latency_ms),0) AS avg_latency_ms,
            COALESCE(SUM(CASE WHEN status < 400 THEN completion_tokens ELSE 0 END),0) AS ok_completion_tokens,
            COALESCE(SUM(CASE WHEN status < 400 THEN latency_ms ELSE 0 END),0) AS ok_latency_ms
     FROM usage ${where}`
  )
    .bind(...args)
    .first();
  const byModel = await env.DB.prepare(
    `SELECT requested_model, provider, model, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens),0) AS completion_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(AVG(latency_ms),0) AS avg_latency_ms,
            COALESCE(SUM(CASE WHEN status < 400 THEN completion_tokens ELSE 0 END),0) AS ok_completion_tokens,
            COALESCE(SUM(CASE WHEN status < 400 THEN latency_ms ELSE 0 END),0) AS ok_latency_ms
     FROM usage ${where} GROUP BY requested_model, provider, model ORDER BY requests DESC LIMIT 50`
  )
    .bind(...args)
    .all();
  const byDay = await env.DB.prepare(
    `SELECT day, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors
     FROM usage ${where} GROUP BY day ORDER BY day ASC LIMIT 120`
  )
    .bind(...args)
    .all();
  const byKey = await env.DB.prepare(
    `SELECT key_id, key_name, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors
     FROM usage ${where} GROUP BY key_id, key_name ORDER BY requests DESC LIMIT 50`
  )
    .bind(...args)
    .all();
  const byAgent = await env.DB.prepare(
    `SELECT agent, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors
     FROM usage ${where} GROUP BY agent ORDER BY requests DESC LIMIT 30`
  )
    .bind(...args)
    .all();
  return {
    days,
    totals: totals || { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_usd: 0, errors: 0, ok: 0, avg_latency_ms: 0, ok_completion_tokens: 0, ok_latency_ms: 0, cache_read_tokens: 0, reasoning_tokens: 0 },
    byModel: byModel.results || [],
    byDay: byDay.results || [],
    byKey: byKey.results || [],
    byAgent: byAgent.results || [],
  };
}

export async function getRecentRequests(env, keyId, limit = 50) {
  if (!env.DB) return [];
  await ensureSchema(env);
  const ok = usageColsOk === true;
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500);
  const cols = ok
    ? "ts, day, key_name, agent, session, endpoint, requested_model, provider, model, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms, cache_read_tokens, reasoning_tokens"
    : "ts, day, key_name, agent, session, endpoint, requested_model, provider, model, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms, 0 AS cache_read_tokens, 0 AS reasoning_tokens";
  const stmt = keyId
    ? env.DB.prepare(`SELECT ${cols} FROM usage WHERE key_id = ? ORDER BY id DESC LIMIT ?`).bind(keyId, lim)
    : env.DB.prepare(`SELECT ${cols} FROM usage ORDER BY id DESC LIMIT ?`).bind(lim);
  const { results } = await stmt.all();
  return results || [];
}

export async function getRecentRouteEvents(env, limit = 100) {
  if (!env.DB) return [];
  await ensureSchema(env);
  const lim = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, ts, session, requested_model, provider, model, attempts, category FROM route_events ORDER BY id DESC LIMIT ?"
    )
      .bind(lim)
      .all();
    return (results || []).map((row) => {
      let attempts = null;
      try { attempts = row.attempts ? JSON.parse(row.attempts) : null; } catch {}
      return { ...row, attempts };
    });
  } catch {
    return [];
  }
}

export async function clearUsage(env) {
  if (!env.DB) return false;
  await ensureSchema(env);
  try {
    await env.DB.prepare("DELETE FROM usage").run();
    await env.DB.prepare("DELETE FROM route_events").run();
    // 2.2 clearUsage 不清 artifacts
    return true;
  } catch {
    return false;
  }
}

export async function getRouteEvent(env, session, after = 0) {
  if (!env.DB || !session) return null;
  await ensureSchema(env);
  let row = null;
  if (after) {
    row = await env.DB.prepare("SELECT * FROM route_events WHERE session = ? AND id > ? ORDER BY id ASC LIMIT 1").bind(session, after).first();
  } else {
    row = await env.DB.prepare("SELECT * FROM route_events WHERE session = ? ORDER BY id DESC LIMIT 1").bind(session).first();
  }
  if (!row) return null;
  let attempts = null;
  try {
    attempts = row.attempts ? JSON.parse(row.attempts) : null;
  } catch {}
  return { ...row, attempts };
}

// 某路由组今天各 provider/model 的调用次数（pace 模式用）
export async function getTodayCounts(env, requestedModel) {
  if (!env.DB) return new Map();
  await ensureSchema(env);
  try {
    const { results } = await env.DB.prepare(
      "SELECT provider, model, COUNT(*) AS c FROM usage WHERE day = ? AND requested_model = ? GROUP BY provider, model"
    )
      .bind(todayUTC(), requestedModel)
      .all();
    const map = new Map();
    for (const r of results || []) map.set(`${r.provider}/${r.model}`, r.c);
    return map;
  } catch {
    return new Map();
  }
}

// 某提供商今天各 key 索引的调用次数（least_used 轮询用）
export async function getTodayKeyCounts(env, providerId) {
  if (!env.DB) return new Map();
  await ensureSchema(env);
  try {
    const { results } = await env.DB.prepare(
      "SELECT provider_key_idx AS idx, COUNT(*) AS c FROM usage WHERE day = ? AND provider = ? AND provider_key_idx IS NOT NULL GROUP BY provider_key_idx"
    )
      .bind(todayUTC(), providerId)
      .all();
    const map = new Map();
    for (const r of results || []) map.set(r.idx, r.c);
    return map;
  } catch {
    return new Map();
  }
}

// ---------------------------------------------------------------- 筛选 WHERE 构建（admin 扩展接口共用）

function buildWhere(f = {}) {
  const clauses = [];
  const args = [];
  if (f.days) {
    clauses.push("ts >= ?");
    args.push(Date.now() - f.days * 86400000);
  }
  if (f.status) {
    if (f.status === "ok") clauses.push("status < 400");
    else if (f.status === "err") clauses.push("status >= 400");
    else if (!Number.isNaN(Number(f.status))) {
      clauses.push("status = ?");
      args.push(Number(f.status));
    }
  }
  if (f.key) { clauses.push("key_name = ?"); args.push(f.key); }
  if (f.agent) { clauses.push("agent = ?"); args.push(f.agent); }
  if (f.provider) { clauses.push("provider = ?"); args.push(f.provider); }
  if (f.model) {
    clauses.push("(requested_model LIKE ? OR model LIKE ?)");
    args.push(`%${f.model}%`, `%${f.model}%`);
  }
  if (f.q) {
    clauses.push("(requested_model LIKE ? OR model LIKE ? OR provider LIKE ? OR session LIKE ? OR agent LIKE ? OR endpoint LIKE ? OR key_name LIKE ? OR category LIKE ?)");
    const like = `%${f.q}%`;
    args.push(like, like, like, like, like, like, like, like);
  }
  return { where: clauses.length ? "WHERE " + clauses.join(" AND ") : "", args };
}

function kpiRow(row) {
  const r = row || {};
  const requests = r.requests || 0;
  const ok = r.ok || 0;
  const okLatency = r.ok_latency_ms || 0;
  const okCompletion = r.ok_completion_tokens || 0;
  return {
    requests,
    ok,
    errors: r.errors || 0,
    prompt_tokens: r.prompt_tokens || 0,
    completion_tokens: r.completion_tokens || 0,
    total_tokens: r.total_tokens || 0,
    cache_read_tokens: r.cache_read_tokens || 0,
    reasoning_tokens: r.reasoning_tokens || 0,
    cost_usd: r.cost_usd || 0,
    avg_latency_ms: r.avg_latency_ms || 0,
    ok_completion_tokens: okCompletion,
    ok_latency_ms: okLatency,
    output_tps: okLatency > 0 ? Math.round((okCompletion / (okLatency / 1000)) * 100) / 100 : 0,
    ok_rate: requests > 0 ? Math.round((ok / requests) * 1000) / 10 : 0,
  };
}

// 3.1 overview
export async function getUsageOverview(env, cfg, days = 30) {
  if (!env.DB) {
    return { days, quota: emptyQuota(cfg), totals: kpiRow({}), trend: [], agentRanking: [], modelRanking: [], keyRanking: [] };
  }
  await ensureSchema(env);
  const ok = usageColsOk === true;
  const since = Date.now() - days * 86400000;
  const { where, args } = buildWhere({ days });

  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(AVG(latency_ms),0) AS avg_latency_ms,
            COALESCE(SUM(CASE WHEN status < 400 THEN completion_tokens ELSE 0 END),0) AS ok_completion_tokens,
            COALESCE(SUM(CASE WHEN status < 400 THEN latency_ms ELSE 0 END),0) AS ok_latency_ms,
            COUNT(DISTINCT session) AS sessions, COUNT(DISTINCT agent) AS agents
     FROM usage ${where}`
  )
    .bind(...args)
    .first();

  const dayRows = await env.DB.prepare(
    `SELECT day, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors
     FROM usage ${where} GROUP BY day`
  )
    .bind(...args)
    .all();
  const dayMap = new Map((dayRows.results || []).map((r) => [r.day, r]));
  const trend = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = todayUTC(Date.now() - i * 86400000);
    const r = dayMap.get(d) || {};
    trend.push({ day: d, requests: r.requests || 0, prompt_tokens: r.prompt_tokens || 0, completion_tokens: r.completion_tokens || 0, total_tokens: r.total_tokens || 0, cache_read_tokens: r.cache_read_tokens || 0, reasoning_tokens: r.reasoning_tokens || 0, cost_usd: r.cost_usd || 0, errors: r.errors || 0 });
  }

  const agentRanking = (await env.DB.prepare(
    `SELECT agent, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens),0) AS completion_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors
     FROM usage ${where} GROUP BY agent ORDER BY total_tokens DESC LIMIT 10`
  )
    .bind(...args)
    .all()).results || [];

  const modelRanking = (await env.DB.prepare(
    `SELECT requested_model, provider, model, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens),0) AS completion_tokens, COALESCE(SUM(total_tokens),0) AS total_tokens,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(SUM(CASE WHEN status < 400 THEN completion_tokens ELSE 0 END),0) AS ok_completion_tokens,
            COALESCE(SUM(CASE WHEN status < 400 THEN latency_ms ELSE 0 END),0) AS ok_latency_ms,
            COALESCE(AVG(latency_ms),0) AS avg_latency_ms
     FROM usage ${where} GROUP BY requested_model, provider, model ORDER BY total_tokens DESC LIMIT 10`
  )
    .bind(...args)
    .all()).results || [];

  const keyRanking = (await env.DB.prepare(
    `SELECT key_id, key_name, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd
     FROM usage ${where} GROUP BY key_id, key_name ORDER BY requests DESC LIMIT 10`
  )
    .bind(...args)
    .all()).results || [];

  // 本月 / 今日额度（自然月第一天 00:00 UTC；今日按 UTC day）
  const now = new Date();
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthRow = await env.DB.prepare(
    `SELECT COUNT(*) AS monthRequests, COALESCE(SUM(total_tokens),0) AS monthTokens, COALESCE(SUM(cost_usd),0) AS monthSpendUSD FROM usage WHERE ts >= ?`
  ).bind(monthStart).first();
  const todayRow = await env.DB.prepare(
    `SELECT COALESCE(SUM(total_tokens),0) AS todayTokens FROM usage WHERE day = ?`
  ).bind(todayUTC()).first();

  const quota = buildQuota(cfg, monthRow || {}, todayRow || {});

  return {
    days,
    quota,
    totals: { ...kpiRow(totals), sessions: totals?.sessions || 0, agents: totals?.agents || 0 },
    trend,
    agentRanking: agentRanking.map((r) => ({ ...r, agent: r.agent || "未标注" })),
    modelRanking,
    keyRanking: keyRanking.map((r) => ({ ...r, key_name: r.key_name || "default", key_id: r.key_id || "default" })),
  };
}

function emptyQuota(cfg) {
  return buildQuota(cfg, {}, {});
}

function buildQuota(cfg, monthRow, todayRow) {
  const q = cfg?.settings?.quota || {};
  const budget = Number(q.monthlyBudgetUSD) || 0;
  const spend = Number(monthRow.monthSpendUSD) || 0;
  const remainingUSD = budget > 0 ? Math.max(0, Math.round((budget - spend) * 1e6) / 1e6) : null;
  const pct = budget > 0 ? Math.min(100, Math.round((spend / budget) * 1000) / 10) : null;
  return {
    monthlyBudgetUSD: budget,
    monthSpendUSD: Math.round(spend * 1e6) / 1e6,
    monthTokens: Number(monthRow.monthTokens) || 0,
    monthRequests: Number(monthRow.monthRequests) || 0,
    remainingUSD,
    pct,
    alertPct: Number(q.alertPct) || 80,
    dailyTokens: Number(q.dailyTokens) || 0,
    todayTokens: Number(todayRow.todayTokens) || 0,
  };
}

// 3.2 requests 扩展
export async function queryRequests(env, filters = {}) {
  if (!env.DB) return { requests: [], total: 0, kpis: kpiRow({}), byDay: [], byModel: [] };
  await ensureSchema(env);
  const ok = usageColsOk === true;
  const limit = Math.min(Math.max(parseInt(filters.limit, 10) || 100, 1), 500);
  const { where, args } = buildWhere(filters);

  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM usage ${where}`).bind(...args).first();
  const total = totalRow?.n || 0;

  const kpiRow_ = await env.DB.prepare(
    `SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(AVG(latency_ms),0) AS avg_latency_ms,
            COALESCE(SUM(CASE WHEN status < 400 THEN completion_tokens ELSE 0 END),0) AS ok_completion_tokens,
            COALESCE(SUM(CASE WHEN status < 400 THEN latency_ms ELSE 0 END),0) AS ok_latency_ms
     FROM usage ${where}`
  ).bind(...args).first();

  const cols = ok
    ? "ts, day, key_name, agent, session, endpoint, requested_model, provider, model, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms, cache_read_tokens, reasoning_tokens"
    : "ts, day, key_name, agent, session, endpoint, requested_model, provider, model, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms, 0 AS cache_read_tokens, 0 AS reasoning_tokens";
  const requests = (await env.DB.prepare(`SELECT ${cols} FROM usage ${where} ORDER BY id DESC LIMIT ?`).bind(...args, limit).all()).results || [];

  const byDay = (await env.DB.prepare(
    `SELECT day, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS total_tokens,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors
     FROM usage ${where} GROUP BY day ORDER BY day ASC`
  ).bind(...args).all()).results || [];

  const byModel = (await env.DB.prepare(
    `SELECT requested_model, provider, model, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens),0) AS completion_tokens, COALESCE(SUM(total_tokens),0) AS total_tokens,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(AVG(latency_ms),0) AS avg_latency_ms,
            COALESCE(SUM(CASE WHEN status < 400 THEN completion_tokens ELSE 0 END),0) AS ok_completion_tokens,
            COALESCE(SUM(CASE WHEN status < 400 THEN latency_ms ELSE 0 END),0) AS ok_latency_ms
     FROM usage ${where} GROUP BY requested_model, provider, model ORDER BY requests DESC LIMIT 50`
  ).bind(...args).all()).results || [];

  return { requests, total, kpis: kpiRow(kpiRow_), byDay, byModel };
}

// 3.3 sessions 列表
export async function listSessions(env, filters = {}) {
  if (!env.DB) return { sessions: [], totals: { sessions: 0, requests: 0, total_tokens: 0, cost_usd: 0 } };
  await ensureSchema(env);
  const ok = usageColsOk === true;
  const limit = Math.min(Math.max(parseInt(filters.limit, 10) || 100, 1), 500);
  const { where, args } = buildWhere({ ...filters, days: filters.days });
  const sessionWhere = where ? `${where} AND session IS NOT NULL AND session != ''` : "WHERE session IS NOT NULL AND session != ''";
  const rows = (await env.DB.prepare(
    `SELECT session, agent, COUNT(*) AS requests,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd,
            MIN(ts) AS first_ts, MAX(ts) AS last_ts,
            GROUP_CONCAT(DISTINCT requested_model) AS models
     FROM usage ${sessionWhere} GROUP BY session ORDER BY last_ts DESC LIMIT ?`
  ).bind(...args, limit).all()).results || [];
  const sessions = rows.map((r) => ({ ...r, models: (r.models || "").split(",").filter(Boolean).join(", ") }));
  const totalsRow = await env.DB.prepare(
    `SELECT COUNT(DISTINCT session) AS sessions, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd
     FROM usage ${sessionWhere}`
  ).bind(...args).first();
  return {
    sessions,
    totals: { sessions: totalsRow?.sessions || 0, requests: totalsRow?.requests || 0, total_tokens: totalsRow?.total_tokens || 0, cost_usd: totalsRow?.cost_usd || 0 },
  };
}

// 3.4 会话详情
export async function getSessionDetail(env, session, cfg) {
  if (!env.DB) return null;
  await ensureSchema(env);
  const ok = usageColsOk === true;
  const cols = ok
    ? "ts, day, key_name, agent, session, endpoint, requested_model, provider, model, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms, cache_read_tokens, reasoning_tokens"
    : "ts, day, key_name, agent, session, endpoint, requested_model, provider, model, category, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, error, latency_ms, 0 AS cache_read_tokens, 0 AS reasoning_tokens";
  const requests = (await env.DB.prepare(`SELECT ${cols} FROM usage WHERE session = ? ORDER BY id DESC LIMIT 100`).bind(session).all()).results || [];
  const routes = (await env.DB.prepare("SELECT id, ts, session, requested_model, provider, model, attempts, category FROM route_events WHERE session = ? ORDER BY id ASC").bind(session).all()).results || [];
  const parsedRoutes = routes.map((row) => {
    let attempts = null;
    try { attempts = row.attempts ? JSON.parse(row.attempts) : null; } catch {}
    return { ...row, attempts };
  });

  const summaryRow = await env.DB.prepare(
    `SELECT session, agent, COUNT(*) AS requests,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd, MIN(ts) AS first_ts, MAX(ts) AS last_ts,
            GROUP_CONCAT(DISTINCT requested_model) AS models
     FROM usage WHERE session = ? GROUP BY session`
  ).bind(session).first();

  const last = requests[0] || null;
  const model = last?.requested_model || last?.model || null;
  const windows = cfg?.settings?.models?.contextWindows || {};
  const window = windows[model] ?? windows.__default ?? 128000;
  const peak = Math.max(0, ...requests.map((r) => r.prompt_tokens || 0));
  const turns = requests.length;
  const totalTokens = requests.reduce((s, r) => s + (r.total_tokens || 0), 0);
  const context = {
    turns,
    peak_prompt_tokens: peak,
    total_tokens: totalTokens,
    model,
    window,
    pct: window > 0 ? Math.round(Math.min(100, peak / window * 100) * 100) / 100 : 0,
  };

  const summary = summaryRow
    ? { ...summaryRow, models: (summaryRow.models || "").split(",").filter(Boolean).join(", ") }
    : { session, agent: null, requests: 0, ok: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cache_read_tokens: 0, reasoning_tokens: 0, cost_usd: 0, first_ts: 0, last_ts: 0, models: "" };

  return { session, summary, requests, routes: parsedRoutes, context };
}

// 3.5 上下文占用
export async function getContextRows(env, cfg, days = 30) {
  if (!env.DB) return { defaultWindow: 128000, windows: cfg?.settings?.models?.contextWindows || {}, rows: [], summary: { sessions: 0, avg_pct: 0, near_limit: 0, max_pct: 0 } };
  await ensureSchema(env);
  const since = Date.now() - days * 86400000;
  const rows = (await env.DB.prepare(
    `SELECT session, agent, requested_model, COUNT(*) AS turns, MAX(prompt_tokens) AS peak_prompt_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens, MAX(ts) AS last_ts
     FROM usage WHERE session IS NOT NULL AND session != '' AND ts >= ?
     GROUP BY session ORDER BY last_ts DESC LIMIT 200`
  ).bind(since).all()).results || [];
  const windows = cfg?.settings?.models?.contextWindows || {};
  const defaultWindow = windows.__default ?? 128000;
  const out = rows.map((r) => {
    const model = r.requested_model || null;
    const window = windows[model] ?? defaultWindow;
    const pct = window > 0 ? Math.round(Math.min(100, (r.peak_prompt_tokens || 0) / window * 100) * 100) / 100 : 0;
    return { session: r.session, agent: r.agent || "未标注", model, turns: r.turns, peak_prompt_tokens: r.peak_prompt_tokens || 0, total_tokens: r.total_tokens || 0, window, pct, last_ts: r.last_ts };
  });
  const near = out.filter((r) => r.pct >= 80).length;
  const avgPct = out.length ? Math.round((out.reduce((s, r) => s + r.pct, 0) / out.length) * 100) / 100 : 0;
  const maxPct = out.reduce((m, r) => Math.max(m, r.pct), 0);
  return {
    defaultWindow,
    windows,
    rows: out,
    summary: { sessions: out.length, avg_pct: avgPct, near_limit: near, max_pct: maxPct },
  };
}

// 3.6 agents
export async function listAgents(env, days = 30) {
  if (!env.DB) return { agents: [], totals: { agents: 0, requests: 0, total_tokens: 0, cost_usd: 0 } };
  await ensureSchema(env);
  const ok = usageColsOk === true;
  const since = Date.now() - days * 86400000;
  const rows = (await env.DB.prepare(
    `SELECT agent, COUNT(*) AS requests,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
            COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
            COALESCE(SUM(total_tokens),0) AS total_tokens,
            ${sumCol("cache_read_tokens", ok)} AS cache_read_tokens, ${sumCol("reasoning_tokens", ok)} AS reasoning_tokens,
            COALESCE(SUM(cost_usd),0) AS cost_usd,
            COUNT(DISTINCT session) AS sessions, MIN(ts) AS first_ts, MAX(ts) AS last_ts,
            GROUP_CONCAT(DISTINCT requested_model) AS models
     FROM usage WHERE ts >= ? GROUP BY agent ORDER BY total_tokens DESC`
  ).bind(since).all()).results || [];
  const agents = rows.map((r) => ({ ...r, agent: r.agent || "未标注", models: (r.models || "").split(",").filter(Boolean).join(", ") }));
  const totalsRow = await env.DB.prepare(
    `SELECT COUNT(DISTINCT agent) AS agents, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd FROM usage WHERE ts >= ?`
  ).bind(since).first();
  return {
    agents,
    totals: { agents: totalsRow?.agents || 0, requests: totalsRow?.requests || 0, total_tokens: totalsRow?.total_tokens || 0, cost_usd: totalsRow?.cost_usd || 0 },
  };
}

// 3.7 routes/stats
export async function getRoutesStats(env, days = 7, day = null) {
  if (!env.DB) return { days: [], day: day || todayUTC(), daySummary: [], flows: [] };
  await ensureSchema(env);
  const dayList = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(todayUTC(Date.now() - i * 86400000));
  const activeDay = day || todayUTC();

  const dayRows = (await env.DB.prepare(
    `SELECT day, COUNT(*) AS requests, COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors FROM usage WHERE day IN (${dayList.map(() => "?").join(",")}) GROUP BY day`
  ).bind(...dayList).all()).results || [];
  const dayMap = new Map(dayRows.map((r) => [r.day, r]));
  const daySummary = dayList.map((d) => ({ day: d, requests: dayMap.get(d)?.requests || 0, errors: dayMap.get(d)?.errors || 0 }));

  const flows = (await env.DB.prepare(
    `SELECT requested_model AS "from", provider, model, COUNT(*) AS count,
            COALESCE(SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END),0) AS ok,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors
     FROM usage WHERE day = ? GROUP BY requested_model, provider, model ORDER BY count DESC`
  ).bind(activeDay).all()).results || [];

  return { days: dayList, day: activeDay, daySummary, flows };
}

// ---------------------------------------------------------------- Artifacts

export async function listArtifacts(env) {
  if (!env.DB) return [];
  await ensureSchema(env);
  try {
    const { results } = await env.DB.prepare("SELECT id, name, kind, mime, size, created_at FROM artifacts ORDER BY created_at DESC").all();
    return results || [];
  } catch {
    return [];
  }
}

export async function createArtifact(env, rec) {
  await ensureSchema(env);
  await env.DB.prepare(
    "INSERT INTO artifacts (id, name, kind, mime, size, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(rec.id, rec.name, rec.kind || null, rec.mime || null, rec.size, rec.content, rec.created_at)
    .run();
  return rec;
}

export async function getArtifact(env, id) {
  if (!env.DB) return null;
  await ensureSchema(env);
  try {
    return await env.DB.prepare("SELECT id, name, kind, mime, size, content, created_at FROM artifacts WHERE id = ?").bind(id).first();
  } catch {
    return null;
  }
}

export async function deleteArtifact(env, id) {
  if (!env.DB) return false;
  await ensureSchema(env);
  try {
    const r = await env.DB.prepare("DELETE FROM artifacts WHERE id = ?").bind(id).run();
    return (r.meta?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

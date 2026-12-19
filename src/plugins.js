// 插件目录、配置 schema、官方 Magpie 内置插件兼容映射
// 官方插件运行时（internal/pluginrt）以 Manifest{ID, API, Requires, Provides, Settings} 描述内置插件，
// 并以 plugins.yml 的 { preset, plugins: [{ id, enabled, config }] } 保存启停与配置。
// Cloudflare Worker 无法执行 Go/Bun 插件与本地进程，这里提供「云端可执行能力」的兼容映射、
// 官方插件 ID 别名、JSON Schema 校验以及 plugins.yml 等价 JSON 的导入/导出。

export const HOST_API = "1.0";

export const PLUGIN_CATALOG = [
  {
    id: "middleware",
    officialId: "middleware",
    name: "中间件规则引擎",
    category: "网关",
    description: "按模型/端点/密钥/Agent 匹配，转发前改写或拦截请求。",
    version: "1.0.0",
    source: "builtin",
    compat: "full",
    compatNote: "兼容官方 middleware 的请求前声明式规则。",
    available: true,
    configurable: false,
  },
  {
    id: "redaction",
    officialId: "redact",
    name: "敏感信息脱敏",
    category: "安全",
    description: "写入用量与错误信息时按脱敏规则替换敏感文本。",
    version: "1.0.0",
    source: "builtin",
    compat: "partial",
    compatNote: "规则 CRUD、在线测试与错误文本脱敏已支持；出向请求掩码与回复还原未接入。",
    available: true,
    configurable: false,
  },
  {
    id: "usage-meter",
    officialId: "usage",
    name: "用量计量",
    category: "观测",
    description: "把每次请求的 Token、费用与延迟写入 D1。",
    version: "1.0.0",
    source: "builtin",
    compat: "full",
    compatNote: "兼容官方 usage 的用量落库与统计口径。",
    available: true,
    configurable: false,
  },
  {
    id: "route-trace",
    officialId: "sessions",
    name: "路由追踪",
    category: "观测",
    description: "记录带会话头的路由决策与重试尝试。",
    version: "1.0.0",
    source: "builtin",
    compat: "partial",
    compatNote: "映射官方 sessions 的会话聚合入口；路由尝试记录字段与官方并非完全一致。",
    available: true,
    configurable: false,
  },
  {
    id: "rate-limit",
    officialId: "budget",
    name: "速率限制",
    category: "网关",
    description: "按网关密钥限制每分钟请求数（rpm），超限返回 429 与 Retry-After。",
    version: "1.0.0",
    source: "builtin",
    compat: "partial",
    compatNote: "映射官方 budget 的限流部分；周期 token/费用预算与预留模型尚未接入。",
    available: true,
    configurable: true,
    configSchema: {
      type: "object",
      properties: {
        rpm: {
          type: "integer",
          title: "速率限制（rpm，每分钟请求数）",
          description: "每个网关密钥每分钟最多允许的推理请求数。",
          minimum: 1,
          maximum: 100000,
          default: 120,
        },
      },
      required: ["rpm"],
    },
  },
  {
    id: "cache-hint",
    officialId: null,
    name: "缓存提示",
    category: "性能",
    description: "兼容占位（预留），当前未实现，不参与网关执行。",
    version: "0.1.0",
    source: "builtin",
    compat: "planned",
    compatNote: "预留项：尚未接入响应缓存建议头。",
    available: false,
    configurable: false,
  },
  {
    id: "github-discovery",
    officialId: null,
    name: "GitHub 免费资源发现",
    category: "生态",
    description: "自动通过 GitHub 搜索免费 AI API、OpenAI 兼容网关与跨应用 AI 插件/扩展。",
    version: "1.0.0",
    source: "builtin",
    compat: "full",
    compatNote: "GitHub 公共仓库搜索；结果只做索引展示，未验证可用性、额度与合规性。",
    available: true,
    configurable: false,
  },
];

// 官方 yetone/magpie plugins/* 内置插件 ID（Manifest.API = "^1"）
export const OFFICIAL_BUILTINS = [
  { id: "budget", label: "预算与限额", api: "^1", target: "rate-limit", compat: "partial", note: "rpm 限流已在网关执行；周期 token/费用预算与预留模型尚未接入。" },
  { id: "gateway", label: "网关核心", api: "^1", target: "core:gateway", compat: "full", note: "网关协议、上游转发、流式与重试为云端内置核心。" },
  { id: "groups", label: "路由组", api: "^1", target: "core:groups", compat: "partial", note: "路由组与回退/权重/轮询/节奏/分类模式已支持；官方组内 Seat 细节尚有差距。" },
  { id: "library", label: "资源库", api: "^1", target: "core:library", compat: "partial", note: "资源库 CRUD 已内置；网关注入与 skills/rules/MCP 等官方分类未接入。" },
  { id: "middleware", label: "中间件", api: "^1", target: "middleware", compat: "full", note: "请求前声明式规则（block/replace_text/set_system/set_param/delete_param/set_header）。" },
  { id: "otel", label: "OpenTelemetry 观测", api: "^1", target: null, compat: "unsupported", note: "云端暂无 OTLP/HTTP traces/metrics 导出。" },
  { id: "redact", label: "脱敏", api: "^1", target: "redaction", compat: "partial", note: "规则 CRUD、测试与错误文本脱敏已支持；出向请求掩码与回复还原未接入。" },
  { id: "rotation", label: "密钥轮换", api: "^1", target: "core:rotation", compat: "partial", note: "支持密钥轮换接口与轮询策略；自动轮换调度与阈值未接入。" },
  { id: "routing", label: "路由策略", api: "^1", target: "core:routing", compat: "partial", note: "支持 order/round_robin/least_used/pace 与组模式；官方部分排序策略未实现。" },
  { id: "search", label: "Web 搜索", api: "^1", target: null, compat: "unsupported", note: "无内置搜索工具或搜索 API 中继。" },
  { id: "sessions", label: "会话聚合", api: "^1", target: "route-trace", compat: "partial", note: "会话标识、用量聚合与路由事件已记录；与官方会话插件行为部分对齐。" },
  { id: "tools", label: "插件工具 MCP", api: "^1", target: null, compat: "unsupported", note: "无插件工具 MCP 暴露端点。" },
  { id: "usage", label: "用量统计", api: "^1", target: "usage-meter", compat: "full", note: "每次请求 Token、费用与延迟写入 D1。" },
  { id: "warmups", label: "预热任务", api: "^1", target: null, compat: "unsupported", note: "云端未实现预热任务调度。" },
];

const CATALOG_BY_ID = new Map(PLUGIN_CATALOG.map((p) => [p.id, p]));
const OFFICIAL_BY_ID = new Map(OFFICIAL_BUILTINS.map((o) => [o.id, o]));

export function resolvePluginId(input) {
  const id = typeof input === "string" ? input.trim() : "";
  if (!id) return null;
  if (CATALOG_BY_ID.has(id)) return id;
  const official = OFFICIAL_BY_ID.get(id);
  if (official && official.target && !official.target.startsWith("core:")) return official.target;
  return null;
}

export function getPluginEnabled(cfg, id) {
  switch (id) {
    case "middleware":
      return cfg?.plugins?.middleware?.enabled !== false;
    case "redaction":
      return cfg?.redaction?.enabled !== false;
    case "usage-meter":
      return cfg?.settings?.observability?.usageEnabled !== false;
    case "route-trace":
      return cfg?.settings?.observability?.routeTracing !== false;
    case "rate-limit":
      return cfg?.plugins?.["rate-limit"]?.enabled === true;
    case "cache-hint":
      return false;
    case "github-discovery":
      return cfg?.plugins?.["github-discovery"]?.enabled !== false;
    default:
      return false;
  }
}

export function getPluginConfig(cfg, id) {
  const p = CATALOG_BY_ID.get(id);
  if (!p || !p.configurable) return {};
  const defaults = {};
  for (const [key, prop] of Object.entries(p.configSchema?.properties || {})) {
    if (prop.default !== undefined) defaults[key] = prop.default;
  }
  const saved = cfg?.plugins?.[id]?.config;
  return { ...defaults, ...(saved && typeof saved === "object" ? saved : {}) };
}

export function pluginList(cfg) {
  return PLUGIN_CATALOG.map((p) => {
    const enabled = p.available === false ? false : getPluginEnabled(cfg, p.id);
    const out = {
      id: p.id,
      officialId: p.officialId,
      name: p.name,
      category: p.category,
      description: p.description,
      version: p.version,
      source: p.source,
      compat: p.compat,
      compatNote: p.compatNote,
      enabled,
      available: p.available !== false,
      configurable: !!p.configurable,
    };
    if (p.configurable) {
      out.config = getPluginConfig(cfg, p.id);
      out.schema = p.configSchema || null;
    }
    return out;
  });
}

function checkProp(prop, raw) {
  let v = raw;
  if (prop.type === "integer" || prop.type === "number") {
    if (typeof v === "string" && v.trim() !== "") v = Number(v);
    if (typeof v !== "number" || !Number.isFinite(v)) return { ok: false, error: `须为${prop.type === "integer" ? "整数" : "数字"}` };
    if (prop.type === "integer" && !Number.isInteger(v)) return { ok: false, error: "须为整数" };
    if (prop.minimum != null && v < prop.minimum) return { ok: false, error: `不能小于 ${prop.minimum}` };
    if (prop.maximum != null && v > prop.maximum) return { ok: false, error: `不能大于 ${prop.maximum}` };
  } else if (prop.type === "boolean") {
    if (typeof v !== "boolean") return { ok: false, error: "须为布尔值" };
  } else if (prop.type === "string") {
    if (typeof v !== "string") v = String(v);
    if (Array.isArray(prop.enum) && !prop.enum.includes(v)) return { ok: false, error: `须为 ${prop.enum.join(" / ")} 之一` };
  } else {
    return { ok: false, error: "不支持的配置类型" };
  }
  if (Array.isArray(prop.enum) && !prop.enum.includes(v)) return { ok: false, error: `须为 ${prop.enum.join(" / ")} 之一` };
  return { ok: true, value: v };
}

export function validatePluginConfig(id, input) {
  const p = CATALOG_BY_ID.get(id);
  if (!p) return { ok: false, errors: [`未知插件: ${id}`], ignored: [] };
  const raw = input === undefined || input === null ? {} : input;
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: ["配置必须是 JSON 对象"], ignored: [] };
  const schema = p.configSchema;
  if (!schema) {
    const ignored = Object.keys(raw);
    return ignored.length
      ? { ok: false, errors: [`插件 ${id} 没有可配置项`], ignored, nonConfigurable: true }
      : { ok: true, value: {}, ignored: [] };
  }
  const value = {};
  const errors = [];
  const ignored = [];
  const presentKeys = new Set();
  for (const key of Object.keys(raw)) {
    if (!(key in (schema.properties || {}))) ignored.push(key);
  }
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    const present = Object.prototype.hasOwnProperty.call(raw, key);
    if (present) presentKeys.add(key);
    const candidate = present ? raw[key] : prop.default;
    if (candidate === undefined) continue;
    const checked = checkProp(prop, candidate);
    if (!checked.ok) errors.push(`${prop.title || key}: ${checked.error}`);
    else value[key] = checked.value;
  }
  for (const key of schema.required || []) {
    if (!presentKeys.has(key) && !(key in value)) errors.push(`缺少必填配置项: ${key}`);
  }
  if (errors.length) return { ok: false, errors, ignored };
  return { ok: true, value, ignored };
}

// 将官方插件 id / 我方插件 id 统一应用到配置；返回 { ok, status?, error?, pluginId?, ignored? }
export function applyPluginUpdate(cfg, idOrAlias, body = {}) {
  const id = resolvePluginId(idOrAlias);
  if (!id) return { ok: false, status: 404, error: "plugin not found" };
  const p = CATALOG_BY_ID.get(id);
  const enabled = body && body.enabled !== undefined ? !!body.enabled : undefined;
  if (p.available === false && enabled === true) {
    return { ok: false, status: 400, error: "plugin is reserved and cannot be enabled" };
  }
  if (!cfg.plugins || typeof cfg.plugins !== "object") cfg.plugins = {};
  if (!cfg.settings) cfg.settings = {};
  if (!cfg.settings.observability) cfg.settings.observability = {};

  let nextConfig;
  let ignored = [];
  if (body && body.config !== undefined) {
    const checked = validatePluginConfig(id, body.config);
    if (!checked.ok) {
      if (checked.nonConfigurable) {
        ignored = checked.ignored || [];
      } else {
        return { ok: false, status: 400, error: checked.errors.join("; "), errors: checked.errors };
      }
    } else {
      nextConfig = checked.value;
      ignored = checked.ignored || [];
    }
  }

  switch (id) {
    case "middleware":
      cfg.plugins.middleware = { ...(cfg.plugins.middleware || {}), ...(enabled !== undefined ? { enabled } : {}) };
      break;
    case "redaction":
      if (!cfg.redaction || typeof cfg.redaction !== "object") cfg.redaction = {};
      cfg.redaction.enabled = enabled !== undefined ? enabled : cfg.redaction.enabled !== false;
      break;
    case "usage-meter":
      cfg.settings.observability.usageEnabled = enabled !== undefined ? enabled : cfg.settings.observability.usageEnabled !== false;
      break;
    case "route-trace":
      cfg.settings.observability.routeTracing = enabled !== undefined ? enabled : cfg.settings.observability.routeTracing !== false;
      break;
    case "rate-limit": {
      const existing = getPluginConfig(cfg, id);
      cfg.plugins[id] = {
        ...(cfg.plugins[id] || {}),
        ...(enabled !== undefined ? { enabled } : {}),
        config: nextConfig !== undefined ? nextConfig : existing,
      };
      break;
    }
    case "cache-hint":
      cfg.plugins[id] = { ...(cfg.plugins[id] || {}), enabled: false };
      break;
    default:
      cfg.plugins[id] = {
        ...(cfg.plugins[id] || {}),
        ...(enabled !== undefined ? { enabled: enabled === true } : {}),
        ...(nextConfig !== undefined ? { config: nextConfig } : {}),
      };
  }
  return { ok: true, pluginId: id, ignored };
}

export function getRpmLimit(cfg) {
  if (!cfg?.plugins?.["rate-limit"]?.enabled) return null;
  const checked = validatePluginConfig("rate-limit", cfg.plugins["rate-limit"].config || {});
  return checked.ok ? checked.value.rpm : 120;
}

// 官方 pluginrt API 为 caret 范围（如 ^1、^1.0）：同 major，且 minor 不高于宿主 1.0
export function apiCompatible(range) {
  if (range === undefined || range === null) return true;
  const s = String(range).trim();
  if (!s || s === "*") return true;
  const m = /^(\^?)(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(s);
  if (!m) return false;
  const major = Number(m[2]);
  const minor = m[3] === undefined ? null : Number(m[3]);
  if (major !== 1) return false;
  if (minor === null) return true;
  return minor <= 0;
}

export function compatReport(cfg) {
  const recordedRows = (cfg.pluginCompat && cfg.pluginCompat.rows) || {};
  const official = OFFICIAL_BUILTINS.map((o) => {
    let enabled = false;
    let config = {};
    let controllable = false;
    if (o.target && o.target.startsWith("core:")) {
      enabled = true;
      controllable = false;
    } else if (o.target) {
      const targetPlugin = CATALOG_BY_ID.get(o.target);
      if (targetPlugin) {
        enabled = targetPlugin.available === false ? false : getPluginEnabled(cfg, o.target);
        config = getPluginConfig(cfg, o.target);
        controllable = targetPlugin.available !== false;
      }
    }
    const row = recordedRows[o.id];
    return {
      ...o,
      enabled,
      config,
      controllable,
      recorded: Boolean(row),
      recordedEnabled: row ? row.enabled !== false : null,
      importedAt: row?.importedAt || null,
    };
  });
  const summary = {
    total: official.length,
    full: official.filter((o) => o.compat === "full").length,
    partial: official.filter((o) => o.compat === "partial").length,
    unsupported: official.filter((o) => o.compat === "unsupported").length,
    enabled: official.filter((o) => o.enabled).length,
  };
  const exportObj = {
    preset: cfg.pluginCompat?.preset || "all",
    plugins: official.map((o) => ({
      id: o.id,
      enabled: o.compat === "unsupported" ? false : o.enabled,
      ...(Object.keys(o.config || {}).length ? { config: o.config } : {}),
    })),
  };
  return {
    hostApi: HOST_API,
    summary,
    official,
    export: exportObj,
    imports: Array.isArray(cfg.pluginCompat?.imports) ? cfg.pluginCompat.imports : [],
  };
}

function normalizeRows(payload) {
  if (Array.isArray(payload)) return { preset: null, rows: payload, api: undefined };
  if (!payload || typeof payload !== "object") return null;
  if (payload.manifest && typeof payload.manifest === "object") {
    return { preset: null, rows: [payload.manifest], api: payload.api };
  }
  if (Array.isArray(payload.plugins)) return { preset: payload.preset || null, rows: payload.plugins, api: payload.api };
  if (typeof payload.id === "string") return { preset: null, rows: [payload], api: payload.api };
  return null;
}

// 导入官方 plugins.yml 的 JSON 等价结构：{ preset, plugins: [{ id, enabled, config, api? }] }
export function importOfficialPlugins(cfg, payload) {
  const parsed = normalizeRows(payload);
  if (!parsed) return { ok: false, status: 400, error: "无法识别的插件配置：需要 { preset, plugins: [...] }、单个 manifest 或数组" };
  if (parsed.preset !== null && parsed.preset !== undefined && parsed.preset !== "" && !["all", "essentials"].includes(parsed.preset)) {
    return { ok: false, status: 400, error: `未知 preset: ${parsed.preset}（仅支持 all / essentials）` };
  }
  if (!cfg.plugins || typeof cfg.plugins !== "object") cfg.plugins = {};
  if (!cfg.pluginCompat || typeof cfg.pluginCompat !== "object") cfg.pluginCompat = {};
  if (!cfg.pluginCompat.rows || typeof cfg.pluginCompat.rows !== "object") cfg.pluginCompat.rows = {};
  if (!Array.isArray(cfg.pluginCompat.imports)) cfg.pluginCompat.imports = [];

  const applied = [];
  const recorded = [];
  const skipped = [];
  const ignored = [];
  const now = new Date().toISOString();

  for (let i = 0; i < parsed.rows.length; i++) {
    const raw = parsed.rows[i];
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id.trim()) {
      skipped.push({ index: i, id: raw?.id || null, reason: "缺少插件 id" });
      continue;
    }
    const requestedId = raw.id.trim();
    let officialId = OFFICIAL_BY_ID.has(requestedId) ? requestedId : null;
    if (!officialId) {
      const catalogEntry = CATALOG_BY_ID.get(requestedId) || CATALOG_BY_ID.get(resolvePluginId(requestedId));
      if (catalogEntry && catalogEntry.officialId) officialId = catalogEntry.officialId;
    }
    const official = officialId ? OFFICIAL_BY_ID.get(officialId) : null;
    if (!official) {
      skipped.push({ id: requestedId, reason: "未知插件 id" });
      continue;
    }
    const api = raw.api !== undefined ? raw.api : parsed.api;
    if (!apiCompatible(api)) {
      skipped.push({ id: requestedId, officialId, reason: `API 不兼容（要求 ^1，实际 ${api}）` });
      continue;
    }
    if (official.compat === "unsupported" || !official.target) {
      skipped.push({ id: requestedId, officialId, reason: "当前云端版本未支持" });
      continue;
    }
    if (official.target.startsWith("core:")) {
      const row = { enabled: raw.enabled !== false, importedAt: now };
      cfg.pluginCompat.rows[officialId] = row;
      recorded.push({ id: requestedId, officialId, target: official.target, enabled: row.enabled, note: "核心能力始终启用，仅记录官方启停意图" });
      continue;
    }
    const body = {};
    if (raw.enabled !== undefined) body.enabled = raw.enabled !== false;
    if (raw.config !== undefined) body.config = raw.config;
    const res = applyPluginUpdate(cfg, official.target, body);
    if (!res.ok) {
      skipped.push({ id: requestedId, officialId, reason: res.error || "应用失败" });
      continue;
    }
    if (res.ignored && res.ignored.length) ignored.push({ officialId, keys: res.ignored });
    applied.push({ id: requestedId, officialId, target: official.target, enabled: getPluginEnabled(cfg, official.target), config: getPluginConfig(cfg, official.target) });
  }

  if (parsed.preset === "all" || parsed.preset === "essentials") cfg.pluginCompat.preset = parsed.preset;
  cfg.pluginCompat.hostApi = HOST_API;
  cfg.pluginCompat.updatedAt = now;
  const summary = { applied: applied.length, recorded: recorded.length, skipped: skipped.length, ignored: ignored.length };
  cfg.pluginCompat.imports = [{ at: now, preset: cfg.pluginCompat.preset || "all", summary }, ...cfg.pluginCompat.imports].slice(0, 10);
  return { ok: true, preset: cfg.pluginCompat.preset || "all", applied, recorded, skipped, ignored, summary };
}
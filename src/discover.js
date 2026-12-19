// GitHub 免费 AI 资源发现：按预设/关键词搜索公开仓库，结果只做索引与展示，不自动安装或信任。

export const DISCOVER_PRESETS = [
  {
    id: "free-api",
    category: "api",
    label: "免费 AI API",
    description: "GitHub 上的免费 LLM API 清单与聚合目录",
    query: '"free llm api" in:name,description stars:>20',
  },
  {
    id: "gateway",
    category: "api",
    label: "OpenAI 兼容网关",
    description: "可自托管的 OpenAI/Claude/Gemini 兼容网关",
    query: "openai compatible gateway in:name,description stars:>100",
  },
  {
    id: "ai-plugin",
    category: "plugin",
    label: "跨应用 AI 插件",
    description: "适用于 Claude Code、Codex、ChatGPT、OpenCode 等工具的插件",
    query: "topic:ai-plugin stars:>20",
  },
  {
    id: "client-ext",
    category: "plugin",
    label: "客户端扩展",
    description: "SillyTavern 等 AI 客户端的社区扩展",
    query: "topic:sillytavern-extension stars:>20",
  },
  {
    id: "mcp",
    category: "plugin",
    label: "MCP 插件/服务",
    description: "Model Context Protocol 服务器与工具",
    query: "topic:mcp-server stars:>100",
  },
];

const PRESET_BY_ID = new Map(DISCOVER_PRESETS.map((p) => [p.id, p]));
const CACHE_TTL = 1800;
const MAX_QUERY_LENGTH = 160;

export function discoverPresets() {
  return DISCOVER_PRESETS.map((p) => ({ ...p }));
}

export function buildDiscoveryQuery(presetId, customQuery) {
  const custom = String(customQuery || "").trim().slice(0, MAX_QUERY_LENGTH);
  if (custom) return custom;
  const preset = PRESET_BY_ID.get(presetId) || DISCOVER_PRESETS[0];
  return preset.query;
}

function hashKey(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function safeHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export function normalizeRepo(item, category) {
  if (!item || typeof item !== "object") return null;
  const fullName = String(item.full_name || "").trim();
  const url = safeHttpUrl(item.html_url);
  if (!fullName || !url) return null;
  const topics = Array.isArray(item.topics) ? item.topics.filter((t) => typeof t === "string").slice(0, 8) : [];
  const desc = String(item.description || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const text = (fullName + " " + desc + " " + topics.join(" ")).toLowerCase();
  const freeHint = /free|免费|no[\s-]?card|free[\s-]?tier|额度|试用/.test(text);
  const licenseRaw = item.license && typeof item.license === "object" ? item.license.spdx_id || item.license.name : null;
  const license = licenseRaw && licenseRaw !== "NOASSERTION" ? String(licenseRaw) : null;
  return {
    id: item.id || null,
    fullName,
    name: item.name || fullName.split("/").slice(-1)[0],
    owner: item.owner?.login || fullName.split("/")[0],
    url,
    homepage: safeHttpUrl(item.homepage),
    description: desc,
    stars: Number(item.stargazers_count) || 0,
    forks: Number(item.forks_count) || 0,
    language: item.language || null,
    license,
    topics,
    freeHint,
    archived: !!item.archived,
    updatedAt: item.pushed_at || item.updated_at || null,
    category: category || null,
  };
}

export async function discoverGitHub(env, url, fetchImpl = fetch) {
  const presetId = url.searchParams.get("preset") || "free-api";
  const custom = (url.searchParams.get("q") || "").trim();
  const preset = PRESET_BY_ID.get(presetId);
  if (!preset && !custom) {
    return { ok: false, status: 400, error: "未知发现预设" };
  }
  const category = preset ? preset.category : url.searchParams.get("category") === "plugin" ? "plugin" : "api";
  const query = buildDiscoveryQuery(presetId, custom);
  const perPage = Math.min(Math.max(parseInt(url.searchParams.get("per_page") || "12", 10) || 12, 6), 20);
  const page = Math.min(Math.max(parseInt(url.searchParams.get("page") || "1", 10) || 1, 1), 5);
  const refresh = url.searchParams.get("refresh") === "1";
  const cacheKey = `ghdisc:v1:${hashKey(`${query}:${perPage}:${page}`)}`;
  const meta = {
    presets: discoverPresets(),
    preset: preset?.id || null,
    category,
    query,
    page,
    perPage,
  };

  if (env?.KV && !refresh) {
    try {
      const cached = await env.KV.get(cacheKey);
      if (cached) {
        try {
          return { ...JSON.parse(cached), ...meta, cached: true };
        } catch {}
      }
    } catch {}
  }

  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "cf-magpie-github-discovery",
    "x-github-api-version": "2022-11-28",
  };
  if (env?.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const apiUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${perPage}&page=${page}`;
  let resp;
  try {
    const init = { method: "GET", headers };
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(9000);
    resp = await fetchImpl(apiUrl, init);
  } catch (err) {
    return { ...meta, ok: false, status: 502, error: `无法访问 GitHub：${String(err?.message || err).slice(0, 160)}` };
  }
  let data = null;
  try {
    data = await resp.json();
  } catch {}
  if (!resp.ok || !data) {
    const rateLimited = resp.status === 403 || resp.status === 429;
    if (rateLimited) {
      return {
        ...meta,
        ok: false,
        status: 429,
        rateLimited: true,
        error: "GitHub 搜索 API 已限流，请稍后再试；配置 GITHUB_TOKEN Secret 可提高限额",
        hint: "在 Cloudflare Worker 设置 GITHUB_TOKEN Secret（GitHub 只读 PAT 即可）",
      };
    }
    const detail = data && typeof data.message === "string" ? data.message.slice(0, 160) : "";
    return { ...meta, ok: false, status: 502, error: `GitHub 搜索失败（HTTP ${resp.status}）${detail ? "：" + detail : ""}` };
  }
  const rawItems = Array.isArray(data.items) ? data.items : [];
  const results = rawItems.map((it) => normalizeRepo(it, category)).filter(Boolean);
  const payload = {
    ...meta,
    ok: true,
    total: Number(data.total_count) || results.length,
    results,
    cached: false,
    hasToken: Boolean(env?.GITHUB_TOKEN),
    fetchedAt: new Date().toISOString(),
    rate: {
      limit: resp.headers?.get?.("x-ratelimit-limit") || null,
      remaining: resp.headers?.get?.("x-ratelimit-remaining") || null,
      reset: resp.headers?.get?.("x-ratelimit-reset") || null,
    },
  };
  if (env?.KV) {
    try {
      await env.KV.put(cacheKey, JSON.stringify(payload), { expirationTtl: CACHE_TTL });
    } catch {}
  }
  return payload;
}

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

/* ------------------------------------------------------------------ *
 * 免费供应商提取：从 GitHub 免费 API 清单仓库的 README 中解析供应商线索
 * 只做结构化提取与展示，不验证接口可用性、额度或合规性。
 * ------------------------------------------------------------------ */

const MAX_README_CHARS = 240000;
const MAX_EXTRACTED_PROVIDERS = 120;
const MAX_MODELS_PER_PROVIDER = 12;
const GENERIC_TABLE_NAMES = /^(if you want|provider|providers|platform|platforms|name|model|models|tool|tools|use|key models|free models|free limits?|sign[- ]?up|类型|平台|供应商|模型|工具)$/i;
const GENERIC_HEADINGS = /^(contents|table of contents|provider apis?|inference providers?|why |how |quick |best |top |sponsor|license|contributing|related|star history|acknowledg|provider directory|renewable credits?|one[- ]time|trial|faq|notes?|disclaimer|目录|赞助|贡献|许可|本地|说明)/i;
const BLOCKED_HOSTS = new Set([
  "github.com", "raw.githubusercontent.com", "gist.github.com", "shields.io", "badgen.net",
  "awesome.re", "opencollective.com", "img.shields.io", "star-history.com", "translate.google.com",
]);

function decodeHtml(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#x2F;/gi, "/");
}

function stripMd(s) {
  return decodeHtml(String(s || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<sub[^>]*>[\s\S]*?<\/sub>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|#)[^)]*\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/[*_~]{1,3}/g, "")
    .replace(/\s+/g, " ").trim());
}

function firstHttpUrl(raw) {
  const s = String(raw || "");
  const bt = s.match(/`(https?:\/\/[^`\s]+)`/);
  if (bt) return safeHttpUrl(bt[1]);
  const m = s.match(/https?:\/\/[^\s<>"')\]]+/);
  return m ? safeHttpUrl(m[0].replace(/[.,;:]+$/, "")) : null;
}

function extractLinks(raw) {
  const out = [];
  const s = String(raw || "");
  const mdRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let m;
  while ((m = mdRe.exec(s))) out.push({ text: stripMd(m[1]), url: safeHttpUrl(m[2]) });
  const htmlRe = /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = htmlRe.exec(s))) out.push({ text: stripMd(m[2]), url: safeHttpUrl(m[1]) });
  return out.filter((l) => l.url);
}

function providerNameFromCell(cell) {
  const raw = String(cell || "");
  const links = extractLinks(raw);
  let name = "";
  const primary = links.find((l) => !/get\s*(api\s*)?key|api\s*key|details|→|注册|获取/i.test(l.text || ""));
  if (primary) name = primary.text;
  else name = stripMd(raw.replace(/<br\s*\/?>/gi, " ").replace(/<sub[^>]*>[\s\S]*?<\/sub>/gi, " "));
  name = stripMd(name)
    .replace(/^\s*[^\p{L}\p{N}]+/u, "")
    .replace(/\s*[·•|].*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length > 64) name = name.slice(0, 64).trim();
  return name;
}

function keyLinkFromCell(cell, providerUrl) {
  const links = extractLinks(cell);
  for (const l of links) {
    if (l.url === providerUrl) continue;
    if (/key|token|密钥|注册|sign|console|dashboard|platform|api-keys?/i.test(l.text + " " + l.url)) return l.url;
  }
  for (const l of links) {
    if (l.url !== providerUrl && !BLOCKED_HOSTS.has(new URL(l.url).hostname)) return l.url;
  }
  return null;
}

function cleanProviderUrl(url) {
  if (!url) return null;
  try {
    const h = new URL(url).hostname.toLowerCase();
    if (BLOCKED_HOSTS.has(h) || h.endsWith(".github.io")) return null;
  } catch { return null; }
  return url;
}

function looksLikeProviderName(name) {
  if (!name || name.length < 2 || name.length > 64) return false;
  if (GENERIC_TABLE_NAMES.test(name)) return false;
  if (/^(if you want|see provider|details|get key|view|open|visit)$/i.test(name)) return false;
  if (/^[\d\s.,%$€£+-]+$/.test(name)) return false;
  if (name.includes("http://") || name.includes("https://")) return false;
  return true;
}

function parseBaseUrlCell(cell) {
  const s = String(cell || "").trim();
  const urls = [];
  const btRe = /`(https?:\/\/[^`\s]+)`/g;
  let m;
  while ((m = btRe.exec(s))) {
    const u = safeHttpUrl(m[1]);
    if (u) urls.push(u);
  }
  if (!urls.length) {
    // 仅接受裸 URL 或 HTML 文本里的裸 URL，不把文档链接误当 API 端点
    const plain = stripMd(s).trim();
    if (/^https?:\/\/\S+$/i.test(plain)) {
      const u = safeHttpUrl(plain);
      if (u) urls.push(u);
    }
  }
  for (const u of urls) {
    // 带 {account_id} 等占位符的端点不能直接接入（含 URL 编码后的 %7B/%7D）
    if (/[{}]|%7b|%7d/i.test(u)) continue;
    return u;
  }
  return null;
}

function extractBacktickedModels(cell) {
  const out = [];
  const re = /`([^`\n]{1,80})`/g;
  let m;
  while ((m = re.exec(String(cell || "")))) {
    const t = m[1].trim();
    if (!t || /\s/.test(t) || !/[a-zA-Z]/.test(t)) continue;
    out.push(t);
  }
  return out;
}

function splitTableRow(line) {
  let s = String(line || "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isTableSeparator(line) {
  const s = String(line || "").trim();
  return s.includes("|") && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(s);
}

function providerKey(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
}

export function providerSlugFromName(name) {
  let s = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) s = "free-" + hashKey(String(name || "provider"));
  return s.slice(0, 36).replace(/-+$/g, "") || "free-provider";
}

function candidateTags(c, baseUrl) {
  const tags = ["GitHub发现", "免费线索"];
  const text = `${c.notes || ""} ${c.modelsHint || ""}`.toLowerCase();
  if (/anonymous|no\s+key|keyless|无需\s*key|无需密钥|免注册/.test(text)) tags.push("免Key线索");
  else tags.push("需Key");
  if (baseUrl && /openai|\/v1\b|\/compatible\b/i.test(baseUrl)) tags.push("OpenAI兼容");
  if (c.name && /router|gateway|hub|openrouter/i.test(c.name + " " + (c.notes || ""))) tags.push("聚合");
  return [...new Set(tags)];
}

function mergeCandidate(map, name, patch, repo, evidence) {
  if (!looksLikeProviderName(name)) return null;
  const key = providerKey(name);
  if (!key) return null;
  let c = map.get(key);
  if (!c) {
    const slugBase = providerSlugFromName(name);
    let slug = slugBase;
    let n = 2;
    const used = new Set([...map.values()].map((x) => x.id));
    while (used.has(slug)) slug = `${slugBase.slice(0, 30)}-${n++}`;
    c = {
      id: slug, name, url: null, keyUrl: null, baseUrl: null,
      models: [], modelsHint: "", notes: "", quota: "",
      evidence: [], sources: [],
      repoStars: 0, repoUrl: null, sourceRepo: repo.fullName, sourceUrl: repo.url,
    };
    map.set(key, c);
  }
  const betterUrl = (cur, next) => {
    if (!next) return cur;
    if (!cur) return next;
    try {
      const ch = new URL(cur).hostname, nh = new URL(next).hostname;
      if (ch === "go.manifest.build" && nh !== "go.manifest.build") return next;
    } catch {}
    return cur;
  };
  if (patch.url) {
    const u = cleanProviderUrl(patch.url);
    if (u) c.url = betterUrl(c.url, u);
  }
  if (patch.keyUrl && !c.keyUrl) c.keyUrl = cleanProviderUrl(patch.keyUrl);
  if (patch.baseUrl) {
    const b = safeHttpUrl(patch.baseUrl);
    if (b && !/[{}]|%7b|%7d/i.test(b)) {
      if (!c.baseUrl) c.baseUrl = b;
      else if (patch.preferBase) c.baseUrl = b;
    }
  }
  if (Array.isArray(patch.models)) {
    for (const m of patch.models) {
      if (typeof m !== "string" || !m || m.length > 80) continue;
      if (!c.models.includes(m) && c.models.length < MAX_MODELS_PER_PROVIDER) c.models.push(m);
    }
  }
  if (patch.modelsHint && (!c.modelsHint || patch.modelsHint.length > c.modelsHint.length)) c.modelsHint = String(patch.modelsHint).slice(0, 120);
  if (patch.notes) {
    const note = String(patch.notes).replace(/\s+/g, " ").trim().slice(0, 220);
    if (note && !c.notes.includes(note)) c.notes = c.notes ? `${c.notes} · ${note}`.slice(0, 340) : note;
  }
  if (patch.quota && !c.quota) c.quota = String(patch.quota).slice(0, 120);
  if (evidence && !c.evidence.includes(evidence)) c.evidence.push(evidence);
  if (!c.sources.some((s) => s.repo === repo.fullName)) {
    c.sources.push({ repo: repo.fullName, url: repo.url, stars: repo.stars || 0 });
  }
  if ((repo.stars || 0) > c.repoStars) {
    c.repoStars = repo.stars || 0;
    c.repoUrl = repo.url;
    c.sourceRepo = repo.fullName;
    c.sourceUrl = repo.url;
  }
  return c;
}

function collectModelIdsFromCell(idCell) {
  let ids = extractBacktickedModels(idCell);
  if (!ids.length) {
    const raw = stripMd(idCell).trim();
    if (/^[a-zA-Z0-9@][\w./:@-]{2,78}$/.test(raw) && /[/\-:]/.test(raw)) ids = [raw];
  }
  return ids;
}

function scanTables(lines, map, repo) {
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].includes("|") || !isTableSeparator(lines[i + 1])) continue;
    const header = splitTableRow(lines[i]);
    const headerPlain = header.map((h) => stripMd(h));
    const providerCol = headerPlain.findIndex((h) => /^(provider|providers|platform|platforms|name|服务商|供应商|平台|名称)(\s*[·|/].*)?$/i.test(h));
    if (providerCol < 0) continue;
    const baseCol = headerPlain.findIndex((h) => /base\s*url|api\s*url|api\s*endpoint|接口地址|兼容地址|openai.*url/i.test(h));
    const keyCol = headerPlain.findIndex((h) => /get\s*(api\s*)?key|api\s*key|密钥|注册|sign[- ]?up/i.test(h));
    const modelIdCol = headerPlain.findIndex((h) => /model\s*id|模型\s*id/i.test(h));
    const modelNameCol = headerPlain.findIndex((h) => /model\s*name|模型名称/i.test(h));
    const modelsCol = headerPlain.findIndex((h) => /free\s*models|key\s*models|best\s*free\s*model|模型数量|免费模型/i.test(h));
    const noteCols = headerPlain.map((h, idx) => ({ h, idx })).filter((x) =>
      x.idx !== providerCol && x.idx !== baseCol && x.idx !== keyCol && x.idx !== modelIdCol && x.idx !== modelNameCol && x.idx !== modelsCol
      && /free|limit|credit|rate|card|context|modality|quota|note|备注|额度|限额|价格|要求/i.test(x.h)).map((x) => x.idx);
    const isQuickRef = baseCol >= 0;
    const isModelTable = modelIdCol >= 0 || modelNameCol >= 0;
    let lastKey = null;

    let j = i + 2;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (!line.includes("|")) break;
      if (isTableSeparator(line)) continue;
      const cells = splitTableRow(line);
      if (cells.length < Math.max(2, header.length - 1)) continue;
      const rawProvider = cells[providerCol] || "";
      const name = providerNameFromCell(rawProvider);
      if (!looksLikeProviderName(name)) {
        if (isModelTable && lastKey && !name) {
          const prev = map.get(lastKey);
          if (prev) {
            const idCell = cells[modelIdCol >= 0 ? modelIdCol : modelNameCol] || "";
            for (const m of collectModelIdsFromCell(idCell)) {
              if (!prev.models.includes(m) && prev.models.length < MAX_MODELS_PER_PROVIDER) prev.models.push(m);
            }
          }
        }
        continue;
      }
      const provLinks = extractLinks(rawProvider);
      const pUrl = cleanProviderUrl(provLinks.find((l) => !/get\s*(api\s*)?key|api\s*key|details|→/i.test(l.text))?.url || provLinks[0]?.url);
      const keyUrl = keyLinkFromCell(cells[keyCol] || rawProvider, pUrl);
      const patch = { url: pUrl || null, keyUrl: keyUrl || null, preferBase: false };

      if (isQuickRef) {
        patch.baseUrl = parseBaseUrlCell(cells[baseCol] || "");
        patch.preferBase = true;
        const cellPlain = stripMd(rawProvider);
        if (/no card|无需信用卡|免卡/i.test(cellPlain)) patch.notes = "无需信用卡";
        else if (/card required|需要信用卡/i.test(cellPlain)) patch.notes = "需要信用卡";
        else if (/phone|手机/i.test(cellPlain)) patch.notes = "手机验证";
        else if (/email|邮箱/i.test(cellPlain)) patch.notes = "邮箱注册";
        mergeCandidate(map, name, patch, repo, "README Base URL 表");
      } else if (isModelTable) {
        const idCell = cells[modelIdCol >= 0 ? modelIdCol : modelNameCol] || "";
        patch.models = collectModelIdsFromCell(idCell);
        if (noteCols.length) {
          const noteParts = noteCols.map((idx) => stripMd(cells[idx] || "")).filter((t) => t && t !== "—" && t !== "-");
          if (noteParts.length) patch.notes = noteParts.join(" · ").slice(0, 160);
        }
        mergeCandidate(map, name, patch, repo, "README 模型表");
      } else {
        if (modelsCol >= 0) patch.modelsHint = stripMd(cells[modelsCol] || "").slice(0, 90);
        if (noteCols.length) {
          const noteParts = noteCols.map((idx) => stripMd(cells[idx] || "")).filter((t) => t && t !== "—" && t !== "-");
          if (noteParts.length) patch.notes = noteParts.join(" · ").slice(0, 160);
        }
        if (patch.modelsHint && /^\d+\+?$/.test(patch.modelsHint.trim())) patch.modelsHint = patch.modelsHint.trim() + " 个免费模型";
        mergeCandidate(map, name, patch, repo, "README 供应商目录");
      }
      lastKey = providerKey(name);
    }
    i = j - 1;
  }
}

/**
 * 从 README Markdown 中提取免费 API 供应商线索。
 * 支持三类常见结构：Provider 目录表格、Base URL 速查表、按供应商分节的 awesome 列表。
 */
export function extractProvidersFromReadme(markdown, repo = { fullName: "unknown/repo", url: "https://github.com/unknown/repo", stars: 0 }) {
  const md = String(markdown || "").slice(0, MAX_README_CHARS);
  if (!md.trim()) return [];
  const lines = md.split(/\r?\n/);
  const map = new Map();
  const normalizedRepo = {
    fullName: repo.fullName || "unknown/repo",
    url: repo.url || "https://github.com/" + (repo.fullName || "unknown/repo"),
    stars: Number(repo.stars) || 0,
  };

  // 1) 分节扫描：### [Provider](url) 标题 + Base URL 行 + 模型表
  let current = null;
  let currentLevel = 0;
  let currentHasCompat = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hm = line.match(/^(#{2,4})\s+(.+?)\s*$/);
    if (hm) {
      const level = hm[1].length;
      const titleRaw = hm[2];
      const links = extractLinks(titleRaw);
      const headingText = stripMd(titleRaw);
      const first = links.find((l) => cleanProviderUrl(l.url));
      const bodyPeek = lines.slice(i + 1, Math.min(lines.length, i + 9)).join("\n");
      const hasEndpointNearby = /(?:base\s*url|api\s*(?:base|endpoint)|接口地址|api\s*地址)[^\n]{0,80}https?:\/\//i.test(bodyPeek);
      const isProviderHeading = !GENERIC_HEADINGS.test(headingText) && headingText.length >= 2
        && ((first && !/sponsor|badge|license|contribut/i.test(headingText)) || hasEndpointNearby);
      if (isProviderHeading) {
        const name = providerNameFromCell(titleRaw);
        if (looksLikeProviderName(name)) {
          current = { name };
          currentLevel = level;
          currentHasCompat = false;
          mergeCandidate(map, name, { url: cleanProviderUrl(first?.url) }, normalizedRepo, "README 分节");
        } else current = null;
      } else if (level <= currentLevel) {
        current = null; currentLevel = 0;
      }
      continue;
    }
    if (!current) continue;
    // Base URL 行
    if (!line.trim().startsWith("|")) {
      const baseMatch = line.match(/([^\n]*?)(?:openai[\s-]*compatible\s+)?(?:base\s*url|api\s*(?:base|endpoint)|接口地址|api\s*地址)[^\n:：]*[:：]\s*([^\n]+)/i);
      if (baseMatch) {
        const label = baseMatch[1] + " " + baseMatch[0].split(/[:：]/)[0];
        const url = firstHttpUrl(baseMatch[2]) || parseBaseUrlCell(baseMatch[2]);
        if (url) {
          const compat = /openai[\s-]*compatible|兼容/i.test(label + " " + line);
          mergeCandidate(map, current.name, { baseUrl: url, preferBase: compat && !currentHasCompat }, normalizedRepo, "README 分节");
          if (compat) currentHasCompat = true;
        }
        continue;
      }
      const plain = stripMd(line.replace(/^\s*[-*]\s+/, ""));
      if (/^\s*[-*]?\s*[A-Za-z\u4e00-\u9fa5]/.test(line) && !line.trim().startsWith("```")
        && plain.length >= 18 && /free|免费|rpm|rpd|token|limit|credit|quota|额度|限额|no card|无需信用卡/i.test(plain)) {
        mergeCandidate(map, current.name, { notes: plain }, normalizedRepo, "README 分节");
      }
      continue;
    }
    // 分节下的模型表
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitTableRow(line);
      const firstCol = stripMd(header[0] || "");
      if (/model\s*(name|id)|模型名称|模型\s*id/i.test(firstCol)) {
        let j = i + 2;
        for (; j < lines.length && lines[j].includes("|"); j++) {
          if (isTableSeparator(lines[j])) continue;
          const cells = splitTableRow(lines[j]);
          if (!cells.length) continue;
          for (const m of collectModelIdsFromCell(cells[0])) {
            mergeCandidate(map, current.name, { models: [m] }, normalizedRepo, "README 模型表");
          }
        }
        i = j - 1;
      }
    }
  }

  // 2) 表格扫描：Provider 目录、Base URL 速查表、模型表
  scanTables(lines, map, normalizedRepo);

  const list = [...map.values()].filter((c) => looksLikeProviderName(c.name));
  for (const c of list) {
    c.tags = candidateTags(c, c.baseUrl);
    let score = 32;
    if (c.baseUrl) score += 34;
    if (c.keyUrl) score += 8;
    if (c.models.length) score += 8;
    if (c.notes) score += 6;
    score += Math.min(12, Math.max(0, c.sources.length - 1) * 6);
    if (c.evidence.includes("README Base URL 表") || c.evidence.includes("README 分节")) score += 4;
    c.confidence = Math.min(99, score);
    c.hasBaseUrl = Boolean(c.baseUrl);
    c.modelCount = c.models.length;
  }
  return list.sort((a, b) => (Number(b.hasBaseUrl) - Number(a.hasBaseUrl)) || (b.confidence - a.confidence) || (b.sources.length - a.sources.length) || a.name.localeCompare(b.name));
}

const PROVIDER_ALIASES = [
  [/google|gemini/i, "google"], [/cloudflare|workers\s*ai/i, "workers-ai"], [/zhipu|bigmodel|z\s*\.?\s*ai|智谱/i, "zhipu"],
  [/xai|grok/i, "xai"], [/alibaba|qwen|dashscope|阿里/i, "dashscope"], [/moonshot|kimi/i, "moonshot"],
  [/silicon\s*flow|硅基流动/i, "siliconflow"], [/ovh/i, "ovhcloud"], [/openrouter/i, "openrouter"],
  [/groq/i, "groq"], [/cerebras/i, "cerebras"], [/mistral/i, "mistral"], [/cohere/i, "cohere"],
  [/deepseek/i, "deepseek"], [/together/i, "together"], [/fireworks/i, "fireworks"], [/deepinfra/i, "deepinfra"],
  [/nvidia/i, "nvidia"], [/hugging\s*face/i, "huggingface"], [/novita/i, "novita"], [/nebius/i, "nebius"],
  [/sambanova/i, "sambanova"], [/hyperbolic/i, "hyperbolic"], [/scaleway/i, "scaleway"], [/chutes/i, "chutes"],
  [/perplexity/i, "perplexity"], [/minimax/i, "minimax"], [/qianfan|baidu|百度/i, "qianfan"], [/hunyuan|tencent|腾讯/i, "hunyuan"],
  [/openai/i, "openai"], [/anthropic|claude/i, "anthropic"], [/kluster/i, "kluster"], [/featherless/i, "featherless"],
  [/lambda/i, "lambda"], [/pollinations/i, "pollinations"],
];

export function matchExistingProvider(candidate, existingProviders = []) {
  const list = Array.isArray(existingProviders) ? existingProviders : [];
  if (!list.length) return null;
  const byId = new Map(list.map((p) => [String(p.id || "").toLowerCase(), p.id]));
  if (byId.has(candidate.id)) return byId.get(candidate.id);
  if (byId.has(candidate.slug)) return byId.get(candidate.slug);
  // 域名匹配最可靠
  if (candidate.baseUrl) {
    try {
      const host = new URL(candidate.baseUrl).hostname.toLowerCase();
      for (const p of list) {
        if (!p.baseUrl) continue;
        try {
          if (new URL(p.baseUrl).hostname.toLowerCase() === host) return p.id;
        } catch {}
      }
    } catch {}
  }
  for (const [re, id] of PROVIDER_ALIASES) {
    if (re.test(candidate.name || "") && byId.has(id.toLowerCase())) return byId.get(id.toLowerCase());
  }
  const nk = providerKey(candidate.name);
  for (const p of list) if (providerKey(p.id) === nk) return p.id;
  return null;
}

function rootDomain(host) {
  const h = String(host || "").toLowerCase().replace(/^www\./, "");
  const parts = h.split(".");
  if (parts.length <= 2) return h;
  const last2 = parts.slice(-2).join(".");
  if (/^(co|com|org|net|edu|gov|ac)\.[a-z]{2}$/.test(last2)) return parts.slice(-3).join(".");
  return last2;
}

function baseHostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

function mergeAcrossRepos(acc, candidate, repo) {
  const key = providerKey(candidate.name);
  if (!key) return;
  let c = acc.get(key);
  if (!c) {
    // 跨仓库同名/同域名/前缀名称的供应商合并，避免 Kilo Code 与 Kilo AI Gateway 重复
    const candHost = baseHostOf(candidate.baseUrl);
    const candRoot = candHost ? rootDomain(candHost) : "";
    for (const existing of acc.values()) {
      const existingHost = baseHostOf(existing.baseUrl);
      const sameHost = candHost && existingHost && (candHost === existingHost || candRoot === rootDomain(existingHost));
      const existingKey = providerKey(existing.name);
      const prefixName = key.length >= 4 && existingKey.length >= 4 && (key.startsWith(existingKey) || existingKey.startsWith(key));
      if (sameHost || prefixName) { c = existing; break; }
    }
  }
  if (!c) {
    c = { ...candidate, slug: candidate.id, models: [...candidate.models], evidence: [...candidate.evidence], sources: [...candidate.sources], _keys: [key] };
    acc.set(key, c);
    return;
  }
  // 合并不同仓库的同名供应商，保留更完整的数据
  c.sources = [...c.sources, ...candidate.sources.filter((s) => !c.sources.some((x) => x.repo === s.repo))];
  c.evidence = [...new Set([...c.evidence, ...candidate.evidence])];
  for (const m of candidate.models) if (!c.models.includes(m) && c.models.length < MAX_MODELS_PER_PROVIDER) c.models.push(m);
  if (!c.baseUrl && candidate.baseUrl) c.baseUrl = candidate.baseUrl;
  if (!c.keyUrl && candidate.keyUrl) c.keyUrl = candidate.keyUrl;
  if (!c.url && candidate.url) c.url = candidate.url;
  if (!c.modelsHint && candidate.modelsHint) c.modelsHint = candidate.modelsHint;
  if (candidate.notes && !c.notes.includes(candidate.notes)) c.notes = c.notes ? `${c.notes} · ${candidate.notes}`.slice(0, 360) : candidate.notes;
  if (candidate.repoStars > c.repoStars) {
    c.repoStars = candidate.repoStars;
    c.repoUrl = repo.url;
    c.sourceRepo = repo.fullName;
    c.sourceUrl = repo.url;
  }
  c.confidence = Math.min(99, Math.max(c.confidence, candidate.confidence) + 3);
  c.hasBaseUrl = Boolean(c.baseUrl);
  c.modelCount = c.models.length;
  c.tags = candidateTags(c, c.baseUrl);
}

export async function discoverProviders(env, url, cfg = {}, fetchImpl = fetch) {
  const presetId = url.searchParams.get("preset") || "free-api";
  const custom = (url.searchParams.get("q") || "").trim();
  let preset = PRESET_BY_ID.get(presetId);
  // 供应商提取只针对 API 类发现；插件/扩展预设自动回落到免费 API 预设
  if (!custom && (!preset || preset.category !== "api")) preset = PRESET_BY_ID.get("free-api");
  const query = buildDiscoveryQuery(preset?.id || "free-api", custom);
  const maxRepos = Math.min(Math.max(parseInt(url.searchParams.get("repos") || "4", 10) || 4, 1), 6);
  const refresh = url.searchParams.get("refresh") === "1";
  const cacheKey = `ghprov:v1:${hashKey(`${query}:${maxRepos}`)}`;
  const meta = { query, preset: preset?.id || null, maxRepos };

  const finalize = (out) => {
    let providers = (out.providers || []).map((p) => {
      const existingId = matchExistingProvider(p, cfg.providers);
      const tags = [...new Set([...(p.tags || []), ...(existingId ? ["已存在"] : [])])];
      return { ...p, existingId: existingId || null, existing: Boolean(existingId), tags };
    });
    // 多个别名指向同一家已存在供应商时，仅保留信息最完整的一条
    const bestExisting = new Map();
    for (const p of providers) {
      if (!p.existingId) continue;
      const cur = bestExisting.get(p.existingId);
      const score = (x) => (Number(x.hasBaseUrl) * 10 + (x.confidence || 0) + (x.models?.length || 0) + (x.notes ? 2 : 0));
      if (!cur || score(p) > score(cur)) bestExisting.set(p.existingId, p);
    }
    providers = providers.filter((p) => !p.existingId || bestExisting.get(p.existingId) === p);
    return { ...out, ...meta, total: providers.length, providers };
  };

  if (env?.KV && !refresh) {
    try {
      const cached = await env.KV.get(cacheKey);
      if (cached) {
        try { return finalize({ ...JSON.parse(cached), cached: true }); } catch {}
      }
    } catch {}
  }

  const searchUrl = new URL("https://example.local/admin/api/plugins/discover");
  searchUrl.searchParams.set("preset", preset?.id || "free-api");
  if (custom) searchUrl.searchParams.set("q", custom);
  searchUrl.searchParams.set("per_page", String(Math.max(maxRepos, 10)));
  const search = await discoverGitHub(env, searchUrl, fetchImpl);
  if (!search.ok) {
    return { ...meta, ok: false, status: search.status || 502, error: search.error || "GitHub 搜索失败", rateLimited: search.rateLimited, hint: search.hint };
  }
  const repoList = (search.results || []).filter((r) => r.category === "api").slice(0, maxRepos);
  if (!repoList.length) {
    return finalize({ ok: true, total: 0, providers: [], scannedRepos: [], cached: false, fetchedAt: new Date().toISOString(), hasToken: Boolean(env?.GITHUB_TOKEN) });
  }

  const headers = {
    accept: "application/vnd.github.raw+json",
    "user-agent": "cf-magpie-github-discovery",
    "x-github-api-version": "2022-11-28",
  };
  if (env?.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;

  const scannedRepos = await Promise.all(repoList.map(async (repo) => {
    const readmeUrl = `https://api.github.com/repos/${repo.fullName}/readme`;
    try {
      const init = { method: "GET", headers };
      if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(9000);
      const resp = await fetchImpl(readmeUrl, init);
      if (!resp.ok) return { fullName: repo.fullName, url: repo.url, ok: false, error: `README HTTP ${resp.status}`, providerCount: 0, candidates: [] };
      const text = (await resp.text()).slice(0, MAX_README_CHARS);
      const candidates = extractProvidersFromReadme(text, repo);
      return { fullName: repo.fullName, url: repo.url, ok: true, providerCount: candidates.length, candidates };
    } catch (err) {
      return { fullName: repo.fullName, url: repo.url, ok: false, error: String(err?.message || err).slice(0, 120), providerCount: 0, candidates: [] };
    }
  }));

  const acc = new Map();
  for (const sr of scannedRepos) {
    const repo = repoList.find((r) => r.fullName === sr.fullName);
    for (const c of sr.candidates || []) mergeAcrossRepos(acc, c, repo);
  }
  let providers = [...acc.values()];
  // 有 Base URL 的排前面，其次综合置信度 / 多仓库收录 / 星标
  providers.sort((a, b) =>
    (Number(b.hasBaseUrl) - Number(a.hasBaseUrl)) || (b.confidence - a.confidence) ||
    (b.sources.length - a.sources.length) || (b.repoStars - a.repoStars) || a.name.localeCompare(b.name)
  );
  providers = providers.slice(0, MAX_EXTRACTED_PROVIDERS).map(({ _keys, ...rest }) => rest);

  const payload = {
    ok: true,
    query,
    preset: preset?.id || null,
    total: providers.length,
    providers,
    scannedRepos: scannedRepos.map(({ candidates, ...rest }) => rest),
    cached: false,
    hasToken: Boolean(env?.GITHUB_TOKEN),
    fetchedAt: new Date().toISOString(),
  };
  if (env?.KV) {
    try { await env.KV.put(cacheKey, JSON.stringify(payload), { expirationTtl: CACHE_TTL }); } catch {}
  }
  return finalize(payload);
}

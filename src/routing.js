// 路由：多提供商/多 Key、路由组模式（fallback / weighted / round_robin / pace / smart）、网关密钥模型白名单
import { nextCounter, getTodayCounts, getTodayKeyCounts } from "./store.js";

const PREFIX_HINTS = [
  [/^claude-/, "anthropic"],
  [/^gpt-|^o[134]-|^chatgpt-/i, "openai"],
  [/^gemini-/, "google"],
  [/^deepseek-/, "deepseek"],
  [/^@cf\//, "workers-ai"],
  [/^bge-|^flux-/, "workers-ai"],
];

export function getProviderKeys(provider, env) {
  const keys = [];
  if (Array.isArray(provider.keys)) {
    provider.keys.forEach((value, i) => {
      if (value) keys.push({ value, index: i });
    });
  }
  if (!keys.length && provider.apiKeyEnv && env[provider.apiKeyEnv]) {
    keys.push({ value: env[provider.apiKeyEnv], index: 0 });
  }
  if (!keys.length && provider.keyless === true) {
    keys.push({ value: "", index: 0 });
  }
  if (!keys.length && provider.protocol === "workers-ai" && env.CF_API_TOKEN) {
    keys.push({ value: env.CF_API_TOKEN, index: 0 });
  }
  return keys;
}

export function isProviderReady(provider, env) {
  return Boolean(provider && provider.enabled !== false && getProviderKeys(provider, env).length > 0);
}

// 按 keyStrategy 给同一提供商的多个 Key 排序（order / round_robin / least_used）
export async function orderProviderKeys(provider, env) {
  const keys = getProviderKeys(provider, env);
  if (keys.length <= 1) return keys;
  const strategy = provider.keyStrategy || "order";
  if (strategy === "round_robin") {
    const n = await nextCounter(env, `rrkey:${provider.id}`);
    const s = (n - 1) % keys.length;
    return [...keys.slice(s), ...keys.slice(0, s)];
  }
  if (strategy === "least_used" || strategy === "usage" || strategy === "pace") {
    const counts = await getTodayKeyCounts(env, provider.id);
    return [...keys].sort((a, b) => (counts.get(a.index) || 0) - (counts.get(b.index) || 0) || a.index - b.index);
  }
  return keys;
}

function matchProviderModel(name, cfg) {
  const slash = name.indexOf("/");
  if (slash > 0) {
    const prefix = name.slice(0, slash);
    const p = cfg.providers.find((x) => x.id === prefix);
    if (p) return isProviderReady(p, cfg.env) ? { provider: p, model: name.slice(slash + 1) } : null;
  }
  for (const p of cfg.providers) {
    if (isProviderReady(p, cfg.env) && Array.isArray(p.models) && p.models.includes(name)) {
      return { provider: p, model: name };
    }
  }
  for (const [re, pid] of PREFIX_HINTS) {
    if (re.test(name)) {
      const p = cfg.providers.find((x) => x.id === pid);
      if (p && isProviderReady(p, cfg.env)) return { provider: p, model: name };
    }
  }
  const wildcards = cfg.providers.filter((p) => p.models === "*" && isProviderReady(p, cfg.env));
  if (wildcards.length === 1) return { provider: wildcards[0], model: name };
  return null;
}

function toItem(x) {
  if (typeof x === "string") return { target: x, weight: 1 };
  return { target: x?.target || x?.model, weight: Number(x?.weight) > 0 ? Number(x.weight) : 1 };
}

function resolveName(name, cfg, seen) {
  const empty = { mode: "fallback", candidates: [], categories: null, classifier: null, group: null };
  if (!name || seen.has(name)) return empty;
  const nextSeen = new Set(seen);
  nextSeen.add(name);

  const alias = cfg.routes.aliases?.[name];
  if (alias) return resolveName(alias, cfg, nextSeen);

  const group = cfg.routes.groups?.[name];
  if (group !== undefined) {
    // 2.3 路由组开关：对象型组 enabled === false → 空候选，走现有无候选错误路径
    if (!Array.isArray(group) && group && typeof group === "object" && group.enabled === false) {
      return { mode: "fallback", candidates: [], categories: null, classifier: null, group: name };
    }
    let mode = "fallback";
    let items = [];
    let categories = null;
    let classifier = null;
    if (Array.isArray(group)) items = group.map(toItem);
    else if (group && typeof group === "object") {
      mode = group.mode || "fallback";
      items = (group.targets || group.items || []).map(toItem);
      classifier = group.classifier || null;
      if (group.categories && typeof group.categories === "object") {
        categories = {};
        for (const [cat, list] of Object.entries(group.categories)) {
          const names = Array.isArray(list) ? list : [list];
          const expanded = names.flatMap((n) => {
            if (cfg.routes.groups?.[n] !== undefined || cfg.routes.aliases?.[n]) {
              return resolveName(n, cfg, nextSeen).candidates;
            }
            const pm = matchProviderModel(n, cfg);
            return pm ? [{ ...pm, weight: 1 }] : [];
          });
          categories[cat] = expanded.map((c) => ({ ...c, weight: c.weight || 1 }));
        }
      }
    }
    const candidates = [];
    for (const item of items) {
      if (!item.target) continue;
      if (cfg.routes.groups?.[item.target] !== undefined || cfg.routes.aliases?.[item.target]) {
        const sub = resolveName(item.target, cfg, nextSeen);
        for (const c of sub.candidates) candidates.push({ ...c, weight: (c.weight || 1) * item.weight });
      } else {
        const pm = matchProviderModel(item.target, cfg);
        if (pm) candidates.push({ ...pm, weight: item.weight });
      }
    }
    return { mode, candidates, categories, classifier, group: name };
  }

  const pm = matchProviderModel(name, cfg);
  return { mode: "fallback", candidates: pm ? [{ ...pm, weight: 1 }] : [], categories: null, classifier: null, group: null };
}

// 返回 { requestedModel, mode, group, classifier, categories, candidates:[{provider, model, weight}] }
export function resolveRoute(modelName, cfg) {
  const plan = resolveName(modelName, cfg, new Set());
  return { ...plan, requestedModel: modelName };
}

function weightedPick(cands) {
  const total = cands.reduce((s, c) => s + (c.weight || 1), 0);
  let r = Math.random() * total;
  for (let i = 0; i < cands.length; i++) {
    r -= cands[i].weight || 1;
    if (r < 0) {
      const rest = cands.filter((_, j) => j !== i);
      return [cands[i], ...rest];
    }
  }
  return cands;
}

// 非 smart 模式：按 mode 把候选排成尝试顺序（fallback 保持原顺序）
export async function orderCandidates(plan, env) {
  const cands = [...(plan.candidates || [])];
  if (cands.length <= 1) return cands;
  switch (plan.mode) {
    case "weighted":
    case "ab":
      return weightedPick(cands);
    case "round_robin": {
      const n = await nextCounter(env, `rr:${plan.group || plan.requestedModel}`);
      const s = (n - 1) % cands.length;
      return [...cands.slice(s), ...cands.slice(0, s)];
    }
    case "pace": {
      const counts = await getTodayCounts(env, plan.requestedModel);
      return cands
        .map((c) => ({ c, score: ((counts.get(`${c.provider.id}/${c.model}`) || 0) + 1) / (c.weight || 1) }))
        .sort((a, b) => a.score - b.score)
        .map((x) => x.c);
    }
    default:
      return cands;
  }
}

// smart 模式：根据分类结果取对应候选链（缺省走 default 或全部候选）
export function pickByCategory(plan, category) {
  const cats = plan.categories || {};
  let list = null;
  if (category && Array.isArray(cats[category]) && cats[category].length) list = cats[category];
  if (!list && Array.isArray(cats.default) && cats.default.length) list = cats.default;
  if (!list) list = plan.candidates || [];
  return list.map((c) => ({ ...c, weight: c.weight || 1 }));
}

export function modelAllowed(keyObj, modelName) {
  const pats = Array.isArray(keyObj?.models) && keyObj.models.length ? keyObj.models : ["*"];
  return pats.some((p) => {
    if (p === "*") return true;
    if (p === modelName) return true;
    if (p.endsWith("*")) return modelName.startsWith(p.slice(0, -1));
    return false;
  });
}

// 从规范请求里取最后一条用户文本（给意图分类器/中间件用）
export function lastUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.filter((p) => p.type === "text").map((p) => p.text || "").join("\n");
  }
  return "";
}
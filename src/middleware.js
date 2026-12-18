// 中间件：按条件改写规范请求（等价于 Magpie 的网关中间件，声明式规则）
// 规则形如 { id, enabled, match: { models, endpoints, keys, agents }, actions: [{type, ...}] }
import { contentToText } from "./translate.js";

function matchAny(value, patterns) {
  if (!patterns) return true;
  const list = Array.isArray(patterns) ? patterns : [patterns];
  if (!list.length) return true;
  return list.some((p) => {
    if (p === "*") return true;
    if (p === value) return true;
    if (typeof p === "string" && p.endsWith("*")) return String(value || "").startsWith(p.slice(0, -1));
    return false;
  });
}

function matches(cond, ctx) {
  if (!cond) return true;
  if (!matchAny(ctx.model, cond.models || cond.model)) return false;
  if (!matchAny(ctx.endpoint, cond.endpoints || cond.endpoint)) return false;
  if (cond.keys || cond.key) {
    const pats = cond.keys || cond.key;
    const list = Array.isArray(pats) ? pats : [pats];
    if (!list.some((p) => p === "*" || p === ctx.keyId || p === ctx.keyName)) return false;
  }
  if (!matchAny(ctx.agent, cond.agents || cond.agent)) return false;
  return true;
}

function forEachText(messages, fn) {
  for (const m of messages || []) {
    if (typeof m.content === "string") m.content = fn(m.content, m);
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p && p.type === "text" && typeof p.text === "string") p.text = fn(p.text, m);
      }
    }
  }
}

function setPath(obj, path, value) {
  const parts = String(path).split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function deletePath(obj, path) {
  const parts = String(path).split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur?.[parts[i]]) return;
    cur = cur[parts[i]];
  }
  delete cur?.[parts[parts.length - 1]];
}

function compileRegex(pattern, flags = "g") {
  try {
    return new RegExp(pattern, flags.includes("g") ? flags : flags + "g");
  } catch {
    return null;
  }
}

export function applyMiddleware(cfg, canonical, ctx) {
  const body = canonical;
  const applied = [];
  for (const rule of cfg.middleware || []) {
    if (!rule || rule.enabled === false) continue;
    if (!matches(rule.match, ctx)) continue;
    for (const act of rule.actions || []) {
      switch (act.type) {
        case "block": {
          let hit = false;
          forEachText(body.messages, (text) => {
            const re = compileRegex(act.pattern, act.flags || "i");
            if (re && re.test(text)) hit = true;
            return text;
          });
          if (hit) {
            return { blocked: { status: act.status || 400, message: act.message || "blocked by middleware", rule: rule.id }, canonical: body, applied };
          }
          break;
        }
        case "replace_text": {
          forEachText(body.messages, (text) => {
            const re = compileRegex(act.pattern, act.flags || "g");
            if (!re) return text;
            return text.replace(re, act.replacement ?? "");
          });
          break;
        }
        case "set_system": {
          const text = act.text || "";
          const mode = act.mode || "append";
          const sys = (body.messages || []).find((m) => m.role === "system" || m.role === "developer");
          if (!sys) {
            body.messages = [{ role: "system", content: text }, ...(body.messages || [])];
          } else if (mode === "replace") {
            sys.content = text;
          } else if (Array.isArray(sys.content)) {
            if (mode === "prepend") sys.content.unshift({ type: "text", text });
            else sys.content.push({ type: "text", text });
          } else {
            const base = contentToText(sys.content);
            sys.content = mode === "prepend" ? `${text}\n${base}` : base ? `${base}\n${text}` : text;
          }
          break;
        }
        case "set_param":
          setPath(body, act.name || act.path, act.value);
          break;
        case "delete_param":
          deletePath(body, act.name || act.path);
          break;
        case "set_header":
          // 通过 body.__upstreamHeaders 透传给上游（上游构建时会合入 headers）
          body.__upstreamHeaders = { ...(body.__upstreamHeaders || {}), [act.name]: act.value };
          break;
        default:
          break;
      }
      applied.push(rule.id || act.type);
    }
  }
  return { blocked: null, canonical: body, applied };
}
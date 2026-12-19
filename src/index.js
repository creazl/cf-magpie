// cf-magpie：用 Cloudflare Worker 复刻 Magpie 的云侧能力
// 入口：OpenAI Chat / Responses、Anthropic Messages、Google Gemini、Ollama 兼容、多模态端点、用量查询、管理面板
import { json, errorJson, anthropicError, newId, withCors, sseResponse, corsHeaders } from "./util.js";
import {
  loadConfig,
  recordUsage,
  recordRouteEvent,
  getKeySpend,
  getUsageSummary,
  getRecentRequests,
  getRouteEvent,
  todayUTC,
} from "./store.js";
import { resolveRoute, orderCandidates, pickByCategory, orderProviderKeys, modelAllowed, lastUserText, isProviderReady } from "./routing.js";
import { callWithFallback, buildEmbeddings, buildImages, buildSpeech } from "./upstream.js";
import { applyMiddleware } from "./middleware.js";
import { getRpmLimit } from "./plugins.js";
import { handleAdmin } from "./admin.js";
import {
  anthropicToCanonical,
  canonicalToAnthropic,
  anthropicRespToCanonical,
  anthropicStopFromOpenAI,
  canonicalToGemini,
  geminiToCanonical,
  geminiRespToCanonical,
  responsesToCanonical,
  canonicalToResponses,
  estimateTokens,
  safeParseJson,
} from "./translate.js";
import {
  openAIStreamToCanonical,
  anthropicStreamToCanonical,
  geminiStreamToCanonical,
  canonicalToOpenAIStream,
  canonicalToAnthropicStream,
  canonicalToGeminiStream,
  canonicalToResponsesStream,
} from "./stream.js";

const VERSION = "0.4.1";
const KEY_ROTATE_FAILURE = new Set([401, 403, 408, 429, 500, 502, 503, 504, 529]);

export default {
  async fetch(request, env) {
    try {
      const resp = await route(request, env);
      return withCors(resp);
    } catch (err) {
      return withCors(errorJson(`internal error: ${err?.message || err}`, 500, "api_error"));
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });

  if (path === "/" || path === "/api/hello") {
    return json({
      name: "magpie",
      version: VERSION,
      implementation: "cf-magpie",
      endpoints: [
        "POST /v1/chat/completions",
        "POST /v1/responses",
        "POST /v1/messages",
        "POST /v1/messages/count_tokens",
        "POST /v1beta/models/{model}:generateContent",
        "POST /v1beta/models/{model}:streamGenerateContent",
        "POST /v1/embeddings",
        "POST /v1/images/generations",
        "POST /v1/audio/speech",
        "POST /v1/audio/transcriptions",
        "GET /v1/models",
        "GET /v1beta/models",
        "GET /api/tags",
        "POST /api/show",
        "GET /v1/magpie/usage",
        "GET /v1/magpie/usage/requests",
        "GET /v1/magpie/route",
        "GET /admin",
      ],
    });
  }

  // 管理控制台与配置 API（独立 ADMIN_KEY 鉴权）
  if (path === "/admin" || path.startsWith("/admin/")) return handleAdmin(request, env, url);

  const cfg = await loadConfig(env);

  // 网关鉴权
  const keyStr =
    (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim() ||
    request.headers.get("x-api-key") ||
    request.headers.get("x-goog-api-key") ||
    url.searchParams.get("key") ||
    "";
  const keyObj = findGatewayKey(keyStr, cfg, env);
  if (!keyObj) {
    if (path.startsWith("/v1/messages")) return anthropicError("invalid or missing gateway key", 401, "authentication_error");
    return errorJson("invalid or missing gateway key", 401, "authentication_error");
  }
  const keyErr = validateKey(keyObj);
  if (keyErr) {
    if (path.startsWith("/v1/messages")) return anthropicError(keyErr, 401, "authentication_error");
    return errorJson(keyErr, 401, "authentication_error");
  }

  // 速率限制插件：按网关密钥、按分钟窗口计数（KV TTL 自动过期）
  if (request.method === "POST" && !path.startsWith("/v1/magpie/") && path !== "/api/show" && path !== "/v1/messages/count_tokens") {
    const rpm = getRpmLimit(cfg);
    if (rpm) {
      const limited = await checkRateLimit(env, keyObj, rpm);
      if (limited) {
        const msg = `rate limit exceeded for key "${keyObj.name}" (${rpm} rpm)`;
        const headers = {
          "retry-after": String(limited.retryAfter),
          "x-ratelimit-limit": String(rpm),
          "x-ratelimit-remaining": "0",
        };
        if (path.startsWith("/v1/messages")) return json({ type: "error", error: { type: "rate_limit_error", message: msg } }, 429, headers);
        return json({ error: { message: msg, type: "rate_limit_error", retry_after: limited.retryAfter } }, 429, headers);
      }
    }
  }

  // ---- 模型目录
  if (path === "/v1/models" && request.method === "GET") {
    const data = listAllModels(cfg)
      .filter((m) => modelAllowed(keyObj, m.id))
      .map((m) => ({ id: m.id, object: "model", created: 1735689600, owned_by: m.owned_by }));
    return json({ object: "list", data });
  }
  if (path === "/v1beta/models" && request.method === "GET") {
    return json({
      models: listAllModels(cfg)
        .filter((m) => modelAllowed(keyObj, m.id))
        .map((m) => ({ name: `models/${m.id}`, displayName: m.id, supportedGenerationMethods: ["generateContent", "streamGenerateContent"] })),
    });
  }

  // ---- Ollama 兼容
  if (path === "/api/version" && request.method === "GET") return json({ version: VERSION });
  if (path === "/api/tags" && request.method === "GET") {
    return json({
      models: listAllModels(cfg)
        .filter((m) => modelAllowed(keyObj, m.id))
        .map((m) => ({
          name: m.id,
          model: m.id,
          modified_at: new Date().toISOString(),
          size: 0,
          digest: "cfmagpie000000000000000000000000000000000000000000000000000000000000",
          details: { parent_model: "", format: "magpie", family: "magpie", families: ["magpie"], parameter_size: "", quantization_level: "" },
        })),
    });
  }
  if (path === "/api/show" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    const name = body?.name || body?.model;
    const found = listAllModels(cfg).find((m) => m.id === name);
    if (!found) return json({ error: "model not found" }, 404);
    return json({
      modelfile: "",
      parameters: "",
      template: "",
      details: { format: "magpie", family: "magpie", families: ["magpie"], parameter_size: "", quantization_level: "" },
      model_info: { "general.architecture": "magpie" },
      capabilities: ["completion", "tools"],
    });
  }

  if ((path === "/api/chat" || path === "/api/generate") && request.method === "POST") {
    return handleOllamaChat(request, cfg, env, keyObj, path === "/api/generate");
  }

  // ---- Magpie 风格用量与路由追踪
  if (path === "/v1/magpie/usage" && request.method === "GET") {
    const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1), 90);
    const summary = await getUsageSummary(env, keyObj.id, days);
    return json({ key: { id: keyObj.id, name: keyObj.name }, ...(summary || { days, totals: {}, byModel: [], byDay: [], byKey: [], byAgent: [] }) });
  }
  if (path === "/v1/magpie/usage/requests" && request.method === "GET") {
    const limit = parseInt(url.searchParams.get("limit") || "50", 10) || 50;
    return json({ requests: await getRecentRequests(env, keyObj.id, limit) });
  }
  if (path === "/v1/magpie/route" && request.method === "GET") {
    return handleRouteQuery(url, env, keyObj);
  }

  if (path === "/v1/messages/count_tokens" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body) return anthropicError("invalid JSON body", 400);
    return json({ input_tokens: estimateTokens(body) });
  }

  // ---- 协议入口
  if (path === "/v1/chat/completions" && request.method === "POST") return handleOpenAIChat(request, cfg, env, keyObj);
  if (path === "/v1/messages" && request.method === "POST") return handleAnthropic(request, cfg, env, keyObj);
  if (path === "/v1/responses" && request.method === "POST") return handleResponses(request, cfg, env, keyObj);
  if (path === "/v1/embeddings" && request.method === "POST") return handleEmbeddings(request, cfg, env, keyObj);

  const gm = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/.exec(path);
  if (gm && request.method === "POST") return handleGemini(request, cfg, env, keyObj, decodeURIComponent(gm[1]), gm[2], url);

  if (path === "/v1/images/generations" && request.method === "POST") return handleImages(request, cfg, env, keyObj);
  if (path === "/v1/audio/speech" && request.method === "POST") return handleSpeech(request, cfg, env, keyObj);
  if (path === "/v1/audio/transcriptions" && request.method === "POST") return handleTranscriptions(request, cfg, env, keyObj);

  return errorJson(`route not found: ${request.method} ${path}`, 404, "not_found");
}

// ---------------------------------------------------------------- 鉴权与基础工具

function findGatewayKey(keyStr, cfg, env) {
  if (!keyStr) return null;
  const hit = (cfg.keys || []).find((k) => k.key === keyStr);
  if (hit) return hit;
  const envKeys = (env.GATEWAY_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (envKeys.includes(keyStr)) return { id: "env", name: "env", key: keyStr, models: ["*"], enabled: true };
  return null;
}

function validateKey(k) {
  if (k.enabled === false) return "gateway key disabled";
  if (k.expiresAt) {
    const t = new Date(k.expiresAt).getTime();
    if (!Number.isNaN(t) && t < Date.now()) return "gateway key expired";
  }
  return null;
}

async function checkRateLimit(env, keyObj, rpm) {
  if (!env?.KV || !rpm) return null;
  const now = Date.now();
  const bucket = Math.floor(now / 60000);
  const cacheKey = `rpm:${keyObj.id}:${bucket}`;
  let count = 0;
  try {
    count = Number(await env.KV.get(cacheKey)) || 0;
  } catch {}
  if (count >= rpm) {
    const retryAfter = Math.max(1, Math.ceil((60000 - (now % 60000)) / 1000));
    return { limit: rpm, remaining: 0, retryAfter };
  }
  try {
    await env.KV.put(cacheKey, String(count + 1), { expirationTtl: 180 });
  } catch {}
  return null;
}

function listAllModels(cfg) {
  const out = [];
  for (const p of cfg.providers || []) {
    if (!isProviderReady(p, cfg.env)) continue;
    const models = Array.isArray(p.models) ? p.models : ["*"];
    for (const m of models) out.push({ id: `${p.id}/${m}`, owned_by: p.id });
  }
  for (const name of Object.keys(cfg.routes?.groups || {})) out.push({ id: name, owned_by: "magpie" });
  for (const name of Object.keys(cfg.routes?.aliases || {})) out.push({ id: name, owned_by: "magpie" });
  return out;
}

function agentOf(request) {
  return request.headers.get("x-magpie-agent") || (request.headers.get("user-agent") || "unknown").split(/[\s/]/)[0] || "unknown";
}

function sessionOf(request, body) {
  return request.headers.get("x-magpie-session") || body?.metadata?.session_id || null;
}

function extractErrMsg(text, status) {
  let msg = text || `upstream error (${status})`;
  try {
    const j = JSON.parse(text);
    msg = j.error?.message || j.message || msg;
  } catch {}
  return String(msg).slice(0, 1000);
}

function serveHeaders(r, pre) {
  const h = { "x-magpie-provider": r.provider.id, "x-magpie-model": r.model };
  if (pre?.category) h["x-magpie-category"] = pre.category;
  return h;
}

async function* tapUsage(gen, onDone) {
  let usage = null;
  try {
    for await (const c of gen) {
      if (c.usage) usage = c.usage;
      yield c;
    }
  } finally {
    try {
      await onDone(usage);
    } catch {}
  }
}

// 前置检查：模型白名单 → 消费上限 → 中间件 → 路由解析（含 smart 分类）
async function runPreflight({ request, env, cfg, keyObj, canonical, requestedModel, endpoint }) {
  if (!modelAllowed(keyObj, requestedModel)) {
    return { error: { status: 403, message: `key "${keyObj.name}" is not allowed to use model: ${requestedModel}`, type: "permission_error" } };
  }
  if (keyObj.maxSpendUSD != null) {
    const spent = await getKeySpend(env, keyObj.id);
    if (spent >= keyObj.maxSpendUSD) {
      return { error: { status: 429, message: `spend limit exceeded for key "${keyObj.name}" ($${Number(spent).toFixed(4)} / $${keyObj.maxSpendUSD})`, type: "insufficient_quota" } };
    }
  }
  const agent = agentOf(request);
  // 2.4 中间件插件开关：plugins.middleware.enabled !== false 时才执行规则引擎
  let mw = { canonical, blocked: null };
  if (cfg.plugins?.middleware?.enabled !== false) {
    mw = applyMiddleware(cfg, canonical, { endpoint, model: requestedModel, keyId: keyObj.id, keyName: keyObj.name, agent });
  }
  if (mw.blocked) return { error: { status: mw.blocked.status, message: mw.blocked.message, type: "middleware_blocked" } };

  const plan = resolveRoute(requestedModel, cfg);
  if (!plan.candidates.length && !plan.categories) {
    return { error: { status: 404, message: `no available provider for model: ${requestedModel}`, type: "model_not_found" } };
  }
  let ordered = plan.candidates;
  let category = null;
  if (plan.mode === "smart") {
    category = await classifyIntent(cfg, env, lastUserText(mw.canonical.messages), plan.categories, plan.classifier);
    ordered = pickByCategory(plan, category);
  } else {
    ordered = await orderCandidates(plan, env);
  }
  if (!ordered.length) return { error: { status: 404, message: `no available provider for model: ${requestedModel}`, type: "model_not_found" } };
  return { canonical: mw.canonical, ordered, category, agent, mode: plan.mode, error: null };
}

async function classifyIntent(cfg, env, text, categories, classifierModel) {
  const cats = categories || {};
  const names = Object.keys(cats).filter((k) => k !== "default");
  if (!names.length) return cats.default ? "default" : null;
  const model = classifierModel || cfg.intentClassifier;
  if (!model || !text) return cats.default ? "default" : null;
  const plan = resolveRoute(model, cfg);
  if (!plan.candidates.length) return cats.default ? "default" : null;
  const cands = plan.mode === "smart" ? plan.candidates : await orderCandidates(plan, env);
  if (!cands.length) return cats.default ? "default" : null;
  const canonical = {
    model,
    stream: false,
    max_tokens: 8,
    temperature: 0,
    messages: [
      { role: "system", content: `You are a request router. Classify the user's latest message into exactly one of these categories: ${names.join(", ")}. Reply with only the category name in lowercase, nothing else.` },
      { role: "user", content: String(text).slice(0, 2000) },
    ],
  };
  try {
    const r = await callWithFallback(cands, canonical, { stream: false, cfg, env });
    if (!r.ok) return cats.default ? "default" : null;
    const data = await r.resp.json();
    const out = upstreamJsonToCanonical(r, data, model);
    const raw = String(out.choices?.[0]?.message?.content || "").toLowerCase();
    const hit = names.find((n) => raw.includes(n.toLowerCase()));
    return hit || (cats.default ? "default" : names[0]);
  } catch {
    return cats.default ? "default" : null;
  }
}

// ---------------------------------------------------------------- 上游响应归一

function upstreamJsonToCanonical(r, data, requestedModel) {
  if (r.provider.protocol === "anthropic") return anthropicRespToCanonical(data, requestedModel);
  if (r.provider.protocol === "gemini") return geminiRespToCanonical(data, requestedModel);
  const out = { ...data, model: requestedModel };
  if (Array.isArray(out.choices)) {
    for (const c of out.choices) {
      if (!c.message) c.message = { role: "assistant", content: "" };
      if (c.message.content === undefined) c.message.content = null;
    }
  }
  return out;
}

function upstreamStreamToCanonical(r, ctx) {
  if (r.provider.protocol === "anthropic") return anthropicStreamToCanonical(r.resp.body, ctx);
  if (r.provider.protocol === "gemini") return geminiStreamToCanonical(r.resp.body, ctx);
  return openAIStreamToCanonical(r.resp.body);
}

// ---------------------------------------------------------------- OpenAI Chat

async function handleOpenAIChat(request, cfg, env, keyObj) {
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.messages)) return errorJson("messages is required", 400);
  const model = body.model || cfg.defaultModel || env.DEFAULT_MODEL;
  const endpoint = "/v1/chat/completions";
  const pre = await runPreflight({ request, env, cfg, keyObj, canonical: body, requestedModel: model, endpoint });
  if (pre.error) return errorJson(pre.error.message, pre.error.status, pre.error.type);

  const stream = Boolean(body.stream);
  const session = sessionOf(request, body);
  const startedAt = Date.now();
  const base = { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: pre.agent, session, endpoint, requested_model: model, category: pre.category };
  const r = await callWithFallback(pre.ordered, pre.canonical, { stream, cfg, env, request });
  if (!r.ok) {
    await recordUsage(env, cfg, { ...base, provider: r.provider, model: r.model, provider_key_idx: r.keyIdx ?? null, status: r.status, error: r.text, latency_ms: Date.now() - startedAt });
    return errorJson(extractErrMsg(r.text, r.status), r.status || 502, "upstream_error");
  }
  const done = (usage) =>
    Promise.all([
      recordUsage(env, cfg, { ...base, provider: r.provider.id, model: r.model, provider_key_idx: r.keyIdx, usage: usage || {}, status: 200, latency_ms: Date.now() - startedAt }),
      recordRouteEvent(env, { ts: startedAt, session, requested_model: model, provider: r.provider.id, model: r.model, attempts: r.attempts, category: pre.category }, cfg),
    ]);

  if (!stream) {
    const data = await r.resp.json().catch(() => null);
    if (!data) return errorJson("invalid upstream JSON", 502, "upstream_error");
    const canonicalResp = upstreamJsonToCanonical(r, data, model);
    await done(canonicalResp.usage || {});
    return json(canonicalResp, 200, serveHeaders(r, pre));
  }
  const ctx = { id: newId("chatcmpl-"), created: Math.floor(Date.now() / 1000), model };
  const tapped = tapUsage(upstreamStreamToCanonical(r, ctx), done);
  return sseResponse(canonicalToOpenAIStream(tapped, ctx), serveHeaders(r, pre));
}

// ---------------------------------------------------------------- Ollama 兼容（/api/chat、/api/generate）

async function handleOllamaChat(request, cfg, env, keyObj, isGenerate) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "invalid JSON body" }, 400);
  const model = body.model || cfg.defaultModel || env.DEFAULT_MODEL;
  let messages;
  if (isGenerate) {
    messages = [];
    if (body.system) messages.push({ role: "system", content: String(body.system) });
    messages.push({ role: "user", content: String(body.prompt ?? body.input ?? "") });
  } else if (Array.isArray(body.messages)) {
    messages = body.messages.map((m) => ({
      role: m.role || "user",
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
    }));
  } else {
    return json({ error: "messages is required" }, 400);
  }
  const opts = body.options && typeof body.options === "object" ? body.options : {};
  const canonical = { model, messages, stream: false };
  if (opts.temperature != null) canonical.temperature = opts.temperature;
  if (opts.top_p != null) canonical.top_p = opts.top_p;
  if (opts.num_predict != null) canonical.max_tokens = opts.num_predict;
  if (opts.seed != null) canonical.seed = opts.seed;
  if (opts.stop != null) canonical.stop = opts.stop;

  const headers = new Headers(request.headers);
  const synth = new Request("https://internal/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(canonical) });
  const resp = await handleOpenAIChat(synth, cfg, env, keyObj);
  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data || data.error) {
    return json({ error: data?.error?.message || "upstream error" }, resp.status || 502);
  }
  const msg = data.choices?.[0]?.message || {};
  const content = msg.content || "";
  const u = data.usage || {};
  const created_at = new Date().toISOString();
  const prompt_eval_count = u.prompt_tokens || 0;
  const eval_count = u.completion_tokens || 0;
  const outHeaders = {};
  for (const h of ["x-magpie-provider", "x-magpie-model", "x-magpie-category"]) {
    const v = resp.headers.get(h);
    if (v) outHeaders[h] = v;
  }
  const doneLine = isGenerate
    ? { model, created_at, response: content, done: true, done_reason: "stop", prompt_eval_count, eval_count }
    : { model, created_at, message: { role: "assistant", content, ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) }, done: true, done_reason: "stop", prompt_eval_count, eval_count };
  if (!body.stream) return json(doneLine, 200, outHeaders);
  const first = isGenerate
    ? { model, created_at, response: content, done: false }
    : { model, created_at, message: { role: "assistant", content }, done: false };
  return new Response(JSON.stringify(first) + "\n" + JSON.stringify(doneLine) + "\n", {
    status: 200,
    headers: { "content-type": "application/x-ndjson; charset=utf-8", ...outHeaders },
  });
}

// ---------------------------------------------------------------- Anthropic Messages

function canonicalToAnthropicResponse(resp, model) {
  const choice = resp.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];
  if (msg.content) content.push({ type: "text", text: msg.content });
  for (const tc of msg.tool_calls || []) {
    content.push({ type: "tool_use", id: tc.id || newId("toolu_"), name: tc.function?.name || "tool", input: safeParseJson(tc.function?.arguments) });
  }
  const u = resp.usage || {};
  return {
    id: resp.id && String(resp.id).startsWith("msg_") ? resp.id : newId("msg_"),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: anthropicStopFromOpenAI(choice.finish_reason),
    stop_sequence: null,
    usage: { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 },
  };
}

async function handleAnthropic(request, cfg, env, keyObj) {
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.messages)) return anthropicError("messages is required", 400);
  const model = body.model || cfg.defaultModel || env.DEFAULT_MODEL;
  const endpoint = "/v1/messages";
  const canonical = anthropicToCanonical(body);
  const pre = await runPreflight({ request, env, cfg, keyObj, canonical, requestedModel: model, endpoint });
  if (pre.error) return anthropicError(pre.error.message, pre.error.status, pre.error.status === 403 ? "permission_error" : "invalid_request_error");

  const stream = Boolean(body.stream);
  const session = sessionOf(request, body);
  const startedAt = Date.now();
  const base = { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: pre.agent, session, endpoint, requested_model: model, category: pre.category };
  const r = await callWithFallback(pre.ordered, pre.canonical, { stream, cfg, env, request });
  if (!r.ok) {
    await recordUsage(env, cfg, { ...base, provider: r.provider, model: r.model, provider_key_idx: r.keyIdx ?? null, status: r.status, error: r.text, latency_ms: Date.now() - startedAt });
    return anthropicError(extractErrMsg(r.text, r.status), r.status || 502, "api_error");
  }
  const done = (usage) =>
    Promise.all([
      recordUsage(env, cfg, { ...base, provider: r.provider.id, model: r.model, provider_key_idx: r.keyIdx, usage: usage || {}, status: 200, latency_ms: Date.now() - startedAt }),
      recordRouteEvent(env, { ts: startedAt, session, requested_model: model, provider: r.provider.id, model: r.model, attempts: r.attempts, category: pre.category }, cfg),
    ]);

  if (!stream) {
    const data = await r.resp.json().catch(() => null);
    if (!data) return anthropicError("invalid upstream JSON", 502, "api_error");
    const canonicalResp = upstreamJsonToCanonical(r, data, model);
    await done(canonicalResp.usage || {});
    return json(canonicalToAnthropicResponse(canonicalResp, model), 200, serveHeaders(r, pre));
  }
  const ctx = { id: newId("msg_"), created: Math.floor(Date.now() / 1000), model };
  const tapped = tapUsage(upstreamStreamToCanonical(r, ctx), done);
  return sseResponse(canonicalToAnthropicStream(tapped, ctx), serveHeaders(r, pre));
}

// ---------------------------------------------------------------- OpenAI Responses

async function handleResponses(request, cfg, env, keyObj) {
  const body = await request.json().catch(() => null);
  if (!body) return errorJson("invalid JSON body", 400);
  const model = body.model || cfg.defaultModel || env.DEFAULT_MODEL;
  const endpoint = "/v1/responses";
  const canonical = responsesToCanonical({ ...body, model });
  const pre = await runPreflight({ request, env, cfg, keyObj, canonical, requestedModel: model, endpoint });
  if (pre.error) return errorJson(pre.error.message, pre.error.status, pre.error.type);

  const stream = Boolean(body.stream);
  const session = sessionOf(request, body);
  const startedAt = Date.now();
  const base = { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: pre.agent, session, endpoint, requested_model: model, category: pre.category };
  const r = await callWithFallback(pre.ordered, pre.canonical, { stream, cfg, env, request });
  if (!r.ok) {
    await recordUsage(env, cfg, { ...base, provider: r.provider, model: r.model, provider_key_idx: r.keyIdx ?? null, status: r.status, error: r.text, latency_ms: Date.now() - startedAt });
    return errorJson(extractErrMsg(r.text, r.status), r.status || 502, "upstream_error");
  }
  const done = (usage) =>
    Promise.all([
      recordUsage(env, cfg, { ...base, provider: r.provider.id, model: r.model, provider_key_idx: r.keyIdx, usage: usage || {}, status: 200, latency_ms: Date.now() - startedAt }),
      recordRouteEvent(env, { ts: startedAt, session, requested_model: model, provider: r.provider.id, model: r.model, attempts: r.attempts, category: pre.category }, cfg),
    ]);

  if (!stream) {
    const data = await r.resp.json().catch(() => null);
    if (!data) return errorJson("invalid upstream JSON", 502, "upstream_error");
    const canonicalResp = upstreamJsonToCanonical(r, data, model);
    await done(canonicalResp.usage || {});
    return json(canonicalToResponses(canonicalResp, model, body), 200, serveHeaders(r, pre));
  }
  const ctx = { id: newId("resp_"), created: Math.floor(Date.now() / 1000), model };
  const tapped = tapUsage(upstreamStreamToCanonical(r, ctx), done);
  return sseResponse(canonicalToResponsesStream(tapped, ctx), serveHeaders(r, pre));
}

// ---------------------------------------------------------------- Gemini

function canonicalToGeminiResponse(resp, model) {
  const choice = resp.choices?.[0] || {};
  const msg = choice.message || {};
  const parts = [];
  if (msg.content) parts.push({ text: msg.content });
  for (const tc of msg.tool_calls || []) {
    parts.push({ functionCall: { name: tc.function?.name || "tool", args: safeParseJson(tc.function?.arguments) } });
  }
  if (!parts.length) parts.push({ text: "" });
  const u = resp.usage || {};
  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: choice.finish_reason === "length" ? "MAX_TOKENS" : choice.finish_reason === "content_filter" ? "SAFETY" : "STOP",
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: u.prompt_tokens || 0,
      candidatesTokenCount: u.completion_tokens || 0,
      totalTokenCount: u.total_tokens || 0,
    },
    modelVersion: model,
  };
}

async function handleGemini(request, cfg, env, keyObj, model, action, url) {
  const body = await request.json().catch(() => null);
  if (!body) return errorJson("invalid JSON body", 400);
  const stream = action === "streamGenerateContent" || url.searchParams.get("alt") === "sse";
  const endpoint = stream ? "/v1beta/models:streamGenerateContent" : "/v1beta/models:generateContent";
  const canonical = geminiToCanonical(model, { ...body, __action: action });
  const pre = await runPreflight({ request, env, cfg, keyObj, canonical, requestedModel: model, endpoint });
  if (pre.error) return errorJson(pre.error.message, pre.error.status, pre.error.type);

  const session = sessionOf(request, body);
  const startedAt = Date.now();
  const base = { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: pre.agent, session, endpoint, requested_model: model, category: pre.category };
  const r = await callWithFallback(pre.ordered, pre.canonical, { stream, cfg, env, request });
  if (!r.ok) {
    await recordUsage(env, cfg, { ...base, provider: r.provider, model: r.model, provider_key_idx: r.keyIdx ?? null, status: r.status, error: r.text, latency_ms: Date.now() - startedAt });
    return errorJson(extractErrMsg(r.text, r.status), r.status || 502, "upstream_error");
  }
  const done = (usage) =>
    Promise.all([
      recordUsage(env, cfg, { ...base, provider: r.provider.id, model: r.model, provider_key_idx: r.keyIdx, usage: usage || {}, status: 200, latency_ms: Date.now() - startedAt }),
      recordRouteEvent(env, { ts: startedAt, session, requested_model: model, provider: r.provider.id, model: r.model, attempts: r.attempts, category: pre.category }, cfg),
    ]);

  if (!stream) {
    const data = await r.resp.json().catch(() => null);
    if (!data) return errorJson("invalid upstream JSON", 502, "upstream_error");
    const canonicalResp = upstreamJsonToCanonical(r, data, model);
    await done(canonicalResp.usage || {});
    return json(canonicalToGeminiResponse(canonicalResp, model), 200, serveHeaders(r, pre));
  }
  const ctx = { id: newId("gemini-"), created: Math.floor(Date.now() / 1000), model };
  const tapped = tapUsage(upstreamStreamToCanonical(r, ctx), done);
  return sseResponse(canonicalToGeminiStream(tapped, ctx), serveHeaders(r, pre));
}

// ---------------------------------------------------------------- 用量 / 路由查询

async function handleRouteQuery(url, env, keyObj) {
  const session = url.searchParams.get("session");
  if (!session) return errorJson("session is required", 400);
  const after = parseInt(url.searchParams.get("after") || "0", 10) || 0;
  const wait = Math.min(Math.max(parseInt(url.searchParams.get("wait") || "0", 10) || 0, 0), 10);
  let ev = await getRouteEvent(env, session, after);
  const deadline = Date.now() + wait * 1000;
  while (!ev && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    ev = await getRouteEvent(env, session, after);
  }
  if (!ev) return json({ session, route: null });
  return json({
    session,
    id: ev.id,
    ts: ev.ts,
    requested_model: ev.requested_model,
    provider: ev.provider,
    model: ev.model,
    attempts: ev.attempts,
    category: ev.category,
  });
}

// ---------------------------------------------------------------- 多模态

function b64FromArrayBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}

function binaryFromBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function simplePreflight(keyObj, model, cfg, env) {
  if (!modelAllowed(keyObj, model)) return { status: 403, message: `key "${keyObj.name}" is not allowed to use model: ${model}`, type: "permission_error" };
  return null;
}

async function handleEmbeddings(request, cfg, env, keyObj) {
  const body = await request.json().catch(() => null);
  if (!body || body.input == null) return errorJson("input is required", 400);
  const model = body.model;
  if (!model) return errorJson("model is required", 400);
  const err = simplePreflight(keyObj, model, cfg, env);
  if (err) return errorJson(err.message, err.status, err.type);
  if (keyObj.maxSpendUSD != null) {
    const spent = await getKeySpend(env, keyObj.id);
    if (spent >= keyObj.maxSpendUSD) return errorJson("spend limit exceeded", 429, "insufficient_quota");
  }
  const plan = resolveRoute(model, cfg);
  let cands = plan.candidates;
  if (plan.mode !== "smart") cands = await orderCandidates(plan, env);
  if (!cands.length) return errorJson(`no available provider for model: ${model}`, 404, "model_not_found");

  const startedAt = Date.now();
  let lastErr = { status: 502, text: "no candidate" };
  for (const cand of cands) {
    const keys = await orderProviderKeys(cand.provider, env);
    for (const k of keys) {
      const req = buildEmbeddings(cand.provider, cand.model, body, cfg, k.value);
      if (!req) {
        lastErr = { status: 400, text: `provider ${cand.provider.id} does not support embeddings` };
        break;
      }
      try {
        const resp = await fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.payload) });
        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          lastErr = { status: resp.status, text };
          if (KEY_ROTATE_FAILURE.has(resp.status)) continue;
          break;
        }
        let data = await resp.json();
        if (cand.provider.protocol === "gemini") {
          const vals = data.embedding?.values || data.embeddings?.[0]?.values || [];
          const tokens = estimateTokens(body.input);
          data = { object: "list", data: [{ object: "embedding", index: 0, embedding: vals }], model, usage: { prompt_tokens: tokens, total_tokens: tokens } };
        } else {
          data = { ...data, model };
        }
        const usage = data.usage || {};
        await recordUsage(env, cfg, {
          ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: agentOf(request), endpoint: "/v1/embeddings", requested_model: model,
          provider: cand.provider.id, model: cand.model, provider_key_idx: k.index, usage: { prompt_tokens: usage.prompt_tokens || 0, completion_tokens: 0, total_tokens: usage.total_tokens || usage.prompt_tokens || 0 },
          status: 200, latency_ms: Date.now() - startedAt,
        });
        return json(data, 200, { "x-magpie-provider": cand.provider.id, "x-magpie-model": cand.model });
      } catch (e) {
        lastErr = { status: 502, text: String(e?.message || e) };
        continue;
      }
    }
  }
  await recordUsage(env, cfg, { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: agentOf(request), endpoint: "/v1/embeddings", requested_model: model, provider: lastErr.provider || null, model: lastErr.model || null, status: lastErr.status, error: lastErr.text, latency_ms: Date.now() - startedAt });
  return errorJson(extractErrMsg(lastErr.text, lastErr.status), lastErr.status || 502, "upstream_error");
}

async function handleImages(request, cfg, env, keyObj) {
  const body = await request.json().catch(() => null);
  if (!body || !body.prompt) return errorJson("prompt is required", 400);
  const model = body.model || cfg.imageModel || "workers-ai/@cf/black-forest-labs/flux-1-schnell";
  const err = simplePreflight(keyObj, model, cfg, env);
  if (err) return errorJson(err.message, err.status, err.type);
  const plan = resolveRoute(model, cfg);
  const cands = plan.mode === "smart" ? plan.candidates : await orderCandidates(plan, env);
  if (!cands.length) return errorJson(`no available provider for model: ${model}`, 404, "model_not_found");

  const startedAt = Date.now();
  let lastErr = { status: 502, text: "no candidate" };
  for (const cand of cands) {
    const keys = await orderProviderKeys(cand.provider, env);
    for (const k of keys) {
      const req = buildImages(cand.provider, cand.model, body, cfg, k.value);
      try {
        const resp = await fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.payload) });
        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          lastErr = { status: resp.status, text };
          if (KEY_ROTATE_FAILURE.has(resp.status)) continue;
          break;
        }
        let out;
        if (req.workersAI) {
          const ct = resp.headers.get("content-type") || "";
          let b64 = null;
          if (ct.includes("application/json")) {
            const j = await resp.json();
            b64 = j.result?.image || j.image || j.result?.images?.[0] || null;
          } else {
            b64 = b64FromArrayBuffer(await resp.arrayBuffer());
          }
          if (!b64) {
            lastErr = { status: 502, text: "workers-ai image response has no image data" };
            break;
          }
          out = { created: Math.floor(Date.now() / 1000), data: [{ b64_json: b64 }], model };
        } else {
          out = await resp.json();
          out.model = model;
        }
        await recordUsage(env, cfg, { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: agentOf(request), endpoint: "/v1/images/generations", requested_model: model, provider: cand.provider.id, model: cand.model, provider_key_idx: k.index, status: 200, latency_ms: Date.now() - startedAt });
        return json(out, 200, { "x-magpie-provider": cand.provider.id, "x-magpie-model": cand.model });
      } catch (e) {
        lastErr = { status: 502, text: String(e?.message || e) };
        continue;
      }
    }
  }
  await recordUsage(env, cfg, { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: agentOf(request), endpoint: "/v1/images/generations", requested_model: model, status: lastErr.status, error: lastErr.text, latency_ms: Date.now() - startedAt });
  return errorJson(extractErrMsg(lastErr.text, lastErr.status), lastErr.status || 502, "upstream_error");
}

async function handleSpeech(request, cfg, env, keyObj) {
  const body = await request.json().catch(() => null);
  if (!body || !body.input) return errorJson("input is required", 400);
  const model = body.model || cfg.speechModel || "workers-ai/@cf/deepgram/aura-1";
  const err = simplePreflight(keyObj, model, cfg, env);
  if (err) return errorJson(err.message, err.status, err.type);
  const plan = resolveRoute(model, cfg);
  const cands = plan.mode === "smart" ? plan.candidates : await orderCandidates(plan, env);
  if (!cands.length) return errorJson(`no available provider for model: ${model}`, 404, "model_not_found");

  const startedAt = Date.now();
  let lastErr = { status: 502, text: "no candidate" };
  for (const cand of cands) {
    const keys = await orderProviderKeys(cand.provider, env);
    for (const k of keys) {
      const req = buildSpeech(cand.provider, cand.model, body, cfg, k.value);
      try {
        const resp = await fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.payload) });
        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          lastErr = { status: resp.status, text };
          if (KEY_ROTATE_FAILURE.has(resp.status)) continue;
          break;
        }
        const ct = resp.headers.get("content-type") || "audio/mpeg";
        let audioResp;
        if (ct.includes("application/json")) {
          const j = await resp.json();
          const b64 = j.result?.audio || j.audio || null;
          if (!b64) {
            lastErr = { status: 502, text: "workers-ai speech response has no audio data" };
            break;
          }
          audioResp = new Response(binaryFromBase64(b64), { status: 200, headers: { "content-type": "audio/mpeg" } });
        } else {
          audioResp = new Response(resp.body, { status: 200, headers: { "content-type": ct } });
        }
        await recordUsage(env, cfg, { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: agentOf(request), endpoint: "/v1/audio/speech", requested_model: model, provider: cand.provider.id, model: cand.model, provider_key_idx: k.index, status: 200, latency_ms: Date.now() - startedAt });
        const h = new Headers(audioResp.headers);
        h.set("x-magpie-provider", cand.provider.id);
        h.set("x-magpie-model", cand.model);
        return new Response(audioResp.body, { status: 200, headers: h });
      } catch (e) {
        lastErr = { status: 502, text: String(e?.message || e) };
        continue;
      }
    }
  }
  return errorJson(extractErrMsg(lastErr.text, lastErr.status), lastErr.status || 502, "upstream_error");
}

async function handleTranscriptions(request, cfg, env, keyObj) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return errorJson("multipart/form-data is required", 400);
  }
  const rawModel = form.get("model");
  if (!rawModel) return errorJson("model is required", 400);
  const model = String(rawModel);
  const err = simplePreflight(keyObj, model, cfg, env);
  if (err) return errorJson(err.message, err.status, err.type);
  const plan = resolveRoute(model, cfg);
  const cands = plan.mode === "smart" ? plan.candidates : await orderCandidates(plan, env);
  if (!cands.length) return errorJson(`no available provider for model: ${model}`, 404, "model_not_found");

  const startedAt = Date.now();
  let lastErr = { status: 502, text: "no candidate" };
  for (const cand of cands) {
    if (cand.provider.protocol !== "openai") {
      lastErr = { status: 400, text: `provider ${cand.provider.id} does not support /v1/audio/transcriptions passthrough` };
      continue;
    }
    const keys = await orderProviderKeys(cand.provider, env);
    const base = (cand.provider.baseUrl || `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/${cand.provider.id}`).replace(/\/+$/, "");
    const url = `${base}/audio/transcriptions`;
    for (const k of keys) {
      try {
        const fd = new FormData();
        for (const [key, value] of form.entries()) {
          if (key === "model") fd.append("model", cand.model);
          else fd.append(key, value);
        }
        const resp = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${k.value}`, ...(cand.provider.headers || {}) }, body: fd });
        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          lastErr = { status: resp.status, text };
          if (KEY_ROTATE_FAILURE.has(resp.status)) continue;
          break;
        }
        const data = await resp.json().catch(() => null);
        if (!data) {
          lastErr = { status: 502, text: "invalid upstream JSON" };
          break;
        }
        await recordUsage(env, cfg, { ts: startedAt, key_id: keyObj.id, key_name: keyObj.name, agent: agentOf(request), endpoint: "/v1/audio/transcriptions", requested_model: model, provider: cand.provider.id, model: cand.model, provider_key_idx: k.index, status: 200, latency_ms: Date.now() - startedAt });
        return json(data, 200, { "x-magpie-provider": cand.provider.id, "x-magpie-model": cand.model });
      } catch (e) {
        lastErr = { status: 502, text: String(e?.message || e) };
        continue;
      }
    }
  }
  return errorJson(extractErrMsg(lastErr.text, lastErr.status), lastErr.status || 502, "upstream_error");
}
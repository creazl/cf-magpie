// 上游调用：按候选链 × Key 池依次尝试，自动故障转移
import { orderProviderKeys } from "./routing.js";
import { canonicalToAnthropic, canonicalToGemini } from "./translate.js";

function cleanBody(body) {
  const { __upstreamModel, __upstreamHeaders, __action, ...rest } = body || {};
  return rest;
}


// Workers AI 的多数文本模型只接受字符串 messages[].content；Chatbox / AI SDK 等客户端常发 OpenAI 内容分片数组。
// 在发给 Workers AI 前把纯文本分片折叠为字符串，并兼容 developer 角色与 max_completion_tokens。
export function normalizeWorkersAIContent(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content)) {
    const parts = content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof part.text === "string") return part.text;
      return "";
    });
    return parts.filter((x) => x !== "").join("\n");
  }
  if (typeof content === "object" && typeof content.text === "string") return content.text;
  return String(content);
}

export function buildWorkersAIChatPayload(clean, model, stream) {
  const payload = { ...clean, model, stream };
  if (Array.isArray(clean.messages)) {
    payload.messages = clean.messages.map((m) => {
      if (!m || typeof m !== "object") return m;
      const next = { ...m };
      if (next.role === "developer") next.role = "system";
      next.content = normalizeWorkersAIContent(next.content);
      return next;
    });
  }
  if (payload.max_completion_tokens != null) {
    if (payload.max_tokens == null) payload.max_tokens = payload.max_completion_tokens;
    delete payload.max_completion_tokens;
  }
  if (stream) payload.stream_options = { include_usage: true };
  return payload;
}

export function buildUpstream(provider, model, body, stream, cfg, keyValue) {
  const base = (provider.baseUrl || "").replace(/\/+$/, "");
  const extraHeaders = { ...(provider.headers || {}), ...(body.__upstreamHeaders || {}) };
  const clean = cleanBody(body);

  if (provider.protocol === "anthropic") {
    const url = `${base || `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/anthropic`}/v1/messages`;
    const payload = canonicalToAnthropic({ ...body, __upstreamModel: model }, { defaultMaxTokens: provider.maxTokens || 8192 });
    return {
      url,
      headers: {
        "x-api-key": keyValue,
        "anthropic-version": provider.anthropicVersion || "2023-06-01",
        "content-type": "application/json",
        ...extraHeaders,
      },
      payload,
    };
  }

  if (provider.protocol === "gemini") {
    const prefix = base || `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/google-ai-studio`;
    const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
    const url = `${prefix}/v1beta/models/${encodeURIComponent(model)}:${action}`;
    const payload = canonicalToGemini(clean);
    return { url, headers: { "x-goog-api-key": keyValue, "content-type": "application/json", ...extraHeaders }, payload };
  }

  if (provider.protocol === "workers-ai") {
    const url = base || `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/ai/v1/chat/completions`;
    const payload = buildWorkersAIChatPayload(clean, model, stream);
    return {
      url,
      headers: {
        authorization: `Bearer ${keyValue}`,
        "content-type": "application/json",
        "cf-aig-gateway-id": cfg.gatewayId,
        ...extraHeaders,
      },
      payload,
    };
  }

  // openai 兼容协议
  const url = `${base || `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/${provider.id}`}/chat/completions`;
  const payload = { ...clean, model, stream };
  if (stream && provider.streamUsage !== false) payload.stream_options = { include_usage: true };
  const headers = { "content-type": "application/json", ...extraHeaders };
  if (keyValue) headers.authorization = `Bearer ${keyValue}`;
  return { url, headers, payload };
}

const KEY_FAILURE = new Set([401, 402, 403, 408, 429, 500, 502, 503, 504, 529]);
const MODEL_FAILURE_RE = /no such model|model.*(not|doesn'?t|does not).*(exist|found|available|support)|unknown model|not found|invalid model/i;

function isModelFailure(status, text) {
  if (status === 404) return true;
  if (status === 400 || status === 422) return MODEL_FAILURE_RE.test(text || "");
  return false;
}

export async function callWithFallback(candidates, body, { stream, cfg, env, request }) {
  let lastErr = null;
  const attempts = [];
  for (const cand of candidates) {
    const { provider, model } = cand;
    const keys = await orderProviderKeys(provider, env);
    if (!keys.length) {
      attempts.push({ provider: provider.id, model, error: "no key" });
      continue;
    }
    for (const k of keys) {
      try {
        const { url, headers, payload } = buildUpstream(provider, model, body, stream, cfg, k.value);
        const init = { method: "POST", headers, body: JSON.stringify(payload) };
        if (request?.signal) init.signal = request.signal;
        const resp = await fetch(url, init);
        if (resp.ok) return { ok: true, resp, provider, model, keyIdx: k.index, attempts };
        let text = "";
        try {
          text = await resp.text();
        } catch {}
        lastErr = { status: resp.status, text: text.slice(0, 2000), provider: provider.id, model, keyIdx: k.index };
        attempts.push({ provider: provider.id, model, keyIdx: k.index, status: resp.status });
        if (KEY_FAILURE.has(resp.status)) continue; // 换下一把 Key / 下一个候选
        if (isModelFailure(resp.status, text)) break; // 换下一个候选
        return { ok: false, ...lastErr, attempts };
      } catch (err) {
        lastErr = { status: 502, text: String(err?.message || err), provider: provider.id, model, keyIdx: k.index };
        attempts.push({ provider: provider.id, model, keyIdx: k.index, error: lastErr.text.slice(0, 300) });
        continue;
      }
    }
  }
  return { ok: false, ...(lastErr || { status: 502, text: "no candidate" }), attempts };
}

// ---------------------------------------------------------------- 多模态请求构建

export function buildEmbeddings(provider, model, body, cfg, keyValue) {
  const base = (provider.baseUrl || "").replace(/\/+$/, "");
  const extraHeaders = { ...(provider.headers || {}) };
  if (provider.protocol === "workers-ai") {
    return {
      url: base || `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/ai/v1/embeddings`,
      headers: {
        authorization: `Bearer ${keyValue}`,
        "content-type": "application/json",
        "cf-aig-gateway-id": cfg.gatewayId,
        ...extraHeaders,
      },
      payload: { model, input: body.input, ...(body.encoding_format ? { encoding_format: body.encoding_format } : {}) },
    };
  }
  if (provider.protocol === "gemini") {
    const prefix = base || `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/google-ai-studio`;
    const text = Array.isArray(body.input) ? body.input.join("\n") : String(body.input ?? "");
    return {
      url: `${prefix}/v1beta/models/${encodeURIComponent(model)}:embedContent`,
      headers: { "x-goog-api-key": keyValue, "content-type": "application/json", ...extraHeaders },
      payload: { model: `models/${model}`, content: { parts: [{ text }] } },
    };
  }
  if (provider.protocol === "anthropic") return null;
  return {
    url: `${base || `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/${provider.id}`}/embeddings`,
    headers: { authorization: `Bearer ${keyValue}`, "content-type": "application/json", ...extraHeaders },
    payload: { ...body, model },
  };
}

export function buildImages(provider, model, body, cfg, keyValue) {
  const base = (provider.baseUrl || "").replace(/\/+$/, "");
  const extraHeaders = { ...(provider.headers || {}) };
  if (provider.protocol === "workers-ai") {
    return {
      url: `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/ai/run/${model}`,
      headers: { authorization: `Bearer ${keyValue}`, "content-type": "application/json", ...extraHeaders },
      payload: {
        prompt: body.prompt,
        ...(body.steps ? { steps: body.steps } : {}),
        ...(body.width ? { width: body.width } : {}),
        ...(body.height ? { height: body.height } : {}),
        ...(body.guidance ? { guidance: body.guidance } : {}),
        ...(body.seed ? { seed: body.seed } : {}),
      },
      workersAI: true,
    };
  }
  return {
    url: `${base}/images/generations`,
    headers: { authorization: `Bearer ${keyValue}`, "content-type": "application/json", ...extraHeaders },
    payload: { ...body, model },
  };
}

export function buildSpeech(provider, model, body, cfg, keyValue) {
  const base = (provider.baseUrl || "").replace(/\/+$/, "");
  const extraHeaders = { ...(provider.headers || {}) };
  if (provider.protocol === "workers-ai") {
    return {
      url: `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/ai/run/${model}`,
      headers: { authorization: `Bearer ${keyValue}`, "content-type": "application/json", ...extraHeaders },
      payload: { text: body.input ?? body.text ?? "", ...(body.voice ? { speaker: body.voice } : {}), ...(body.speed ? { speed: body.speed } : {}) },
      workersAI: true,
    };
  }
  return {
    url: `${base}/audio/speech`,
    headers: { authorization: `Bearer ${keyValue}`, "content-type": "application/json", ...extraHeaders },
    payload: { ...body, model },
  };
}
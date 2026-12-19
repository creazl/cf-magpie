import test from "node:test";
import assert from "node:assert/strict";
import { resolveRoute, orderCandidates, pickByCategory, modelAllowed, getProviderKeys, isProviderReady, orderProviderKeys } from "../src/routing.js";
import { applyMiddleware } from "../src/middleware.js";
import { computeCost, normalizeConfig, todayUTC } from "../src/store.js";

function makeCfg(extra = {}) {
  const env = { CF_API_TOKEN: "cf-token" };
  const cfg = normalizeConfig({
    providers: [
      { id: "workers-ai", protocol: "workers-ai", models: ["@cf/qwen/qwen2.5-coder-32b-instruct", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"], keys: [], enabled: true },
      { id: "openai", protocol: "openai", baseUrl: "https://example.com/openai", models: "*", keys: ["sk-a", "sk-b", "sk-c"], keyStrategy: "round_robin", enabled: true },
      { id: "anthropic", protocol: "anthropic", models: "*", apiKeyEnv: "ANTHROPIC_API_KEY", keys: [], enabled: true },
      { id: "off", protocol: "openai", models: "*", keys: ["x"], enabled: false },
    ],
    routes: {
      groups: {
        fast: ["workers-ai/@cf/qwen/qwen2.5-coder-32b-instruct", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
        ab: { mode: "weighted", targets: [{ target: "workers-ai/@cf/qwen/qwen2.5-coder-32b-instruct", weight: 70 }, { target: "openai/gpt-4.1-mini", weight: 30 }] },
        auto: {
          mode: "smart",
          classifier: "workers-ai/@cf/qwen/qwen2.5-coder-32b-instruct",
          categories: { coding: ["openai/gpt-4.1-mini"], chat: ["workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast"], default: ["fast"] },
        },
      },
      aliases: { haiku: "anthropic/claude-haiku-4-5", fastest: "fast" },
    },
    keys: [],
    middleware: [],
    pricing: { "openai/gpt-4.1-mini": { in: 0.4, out: 1.6 } },
    ...extra,
  });
  Object.defineProperty(cfg, "env", { value: env, enumerable: false, configurable: true });
  return cfg;
}

test("resolveRoute：数组组、前缀模型、别名、禁用提供商", () => {
  const cfg = makeCfg();
  const fast = resolveRoute("fast", cfg);
  assert.equal(fast.mode, "fallback");
  assert.equal(fast.candidates.length, 2);
  assert.equal(fast.candidates[0].provider.id, "workers-ai");
  assert.equal(fast.candidates[1].model, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");

  const pm = resolveRoute("openai/gpt-4.1-mini", cfg);
  assert.equal(pm.candidates[0].model, "gpt-4.1-mini");

  const alias = resolveRoute("haiku", cfg);
  // anthropic 没有配置密钥 → 不可用
  assert.equal(alias.candidates.length, 0);

  const bare = resolveRoute("claude-sonnet-4-5", cfg);
  // anthropic 无 key → 兜底到唯一的通配提供商 openai
  assert.equal(bare.candidates.length, 1);
  assert.equal(bare.candidates[0].provider.id, "openai");

  const off = resolveRoute("off/anything", cfg);
  assert.equal(off.candidates.length, 0);

  const fastest = resolveRoute("fastest", cfg);
  assert.equal(fastest.candidates.length, 2);
});

test("resolveRoute：weighted 与 smart 分类结构", () => {
  const cfg = makeCfg();
  const ab = resolveRoute("ab", cfg);
  assert.equal(ab.mode, "weighted");
  assert.equal(ab.candidates.length, 2);
  assert.equal(ab.candidates[0].weight, 70);
  assert.equal(ab.candidates[1].weight, 30);

  const auto = resolveRoute("auto", cfg);
  assert.equal(auto.mode, "smart");
  assert.equal(auto.categories.coding[0].provider.id, "openai");
  assert.equal(auto.categories.chat[0].model, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  // default 里是嵌套组 fast，应被展开成两个候选
  assert.equal(auto.categories.default.length, 2);

  assert.equal(pickByCategory(auto, "coding")[0].provider.id, "openai");
  assert.equal(pickByCategory(auto, "unknown")[0].provider.id, "workers-ai");
});

test("orderCandidates：fallback 保持顺序，weighted 是合法排列", async () => {
  const cfg = makeCfg();
  const env = { CF_API_TOKEN: "x" };
  const fast = resolveRoute("fast", cfg);
  const ordered = await orderCandidates(fast, env);
  assert.deepEqual(ordered.map((c) => c.model), fast.candidates.map((c) => c.model));

  const ab = resolveRoute("ab", cfg);
  let seenA = 0;
  for (let i = 0; i < 200; i++) {
    const o = await orderCandidates(ab, env);
    assert.equal(o.length, 2);
    if (o[0].provider.id === "openai") seenA++;
  }
  // 30% 概率选 openai，200 次里应远小于一半
  assert.ok(seenA > 10 && seenA < 120, `unexpected weighted distribution: ${seenA}/200`);
});

test("多 Key 与 keyStrategy", async () => {
  const cfg = makeCfg({ providers: [{ id: "openai", protocol: "openai", models: "*", keys: ["sk-a", "sk-b", "sk-c"], keyStrategy: "round_robin", enabled: true }] });
  const env = { CF_API_TOKEN: "x" };
  const p = cfg.providers[0];
  assert.equal(getProviderKeys(p, env).length, 3);
  assert.equal(isProviderReady(p, env), true);
  const a = await orderProviderKeys(p, env);
  assert.equal(a.length, 3);
  assert.deepEqual(new Set(a.map((k) => k.value)), new Set(["sk-a", "sk-b", "sk-c"]));
});

test("modelAllowed 白名单匹配", () => {
  const k = { models: ["fast", "openai/*"] };
  assert.equal(modelAllowed(k, "fast"), true);
  assert.equal(modelAllowed(k, "openai/gpt-4.1"), true);
  assert.equal(modelAllowed(k, "anthropic/claude-sonnet-4-5"), false);
  assert.equal(modelAllowed({ models: ["*"] }, "anything"), true);
  assert.equal(modelAllowed({}, "anything"), true);
  assert.equal(modelAllowed({ models: [] }, "x"), true);
});

test("中间件：替换、追加 system、改参数、阻断", () => {
  const base = () => ({
    model: "fast",
    messages: [{ role: "user", content: "my key is sk-secret-12345 please help" }],
    temperature: 0.9,
  });
  const cfg = makeCfg({
    middleware: [
      { id: "redact", actions: [{ type: "replace_text", pattern: "sk-secret-\\d+", replacement: "[REDACTED]" }] },
      { id: "sys", match: { models: ["fast"] }, actions: [{ type: "set_system", text: "Always answer in Chinese." }, { type: "set_param", name: "temperature", value: 0.2 }] },
    ],
  });
  const ctx = { endpoint: "/v1/chat/completions", model: "fast", keyId: "default", keyName: "default", agent: "curl" };
  const out = applyMiddleware(cfg, base(), ctx);
  assert.equal(out.blocked, null);
  assert.equal(out.canonical.messages[0].role, "system");
  assert.equal(out.canonical.messages[0].content, "Always answer in Chinese.");
  assert.equal(out.canonical.messages[1].content, "my key is [REDACTED] please help");
  assert.equal(out.canonical.temperature, 0.2);

  const blockCfg = makeCfg({ middleware: [{ id: "block", actions: [{ type: "block", pattern: "secret", message: "no secrets" }] }] });
  const blocked = applyMiddleware(blockCfg, base(), ctx);
  assert.equal(blocked.blocked.message, "no secrets");
  assert.equal(blocked.blocked.status, 400);

  // 条件不匹配时不生效
  const other = applyMiddleware(cfg, base(), { ...ctx, model: "other", endpoint: "/v1/messages" });
  assert.equal(other.canonical.messages[0].role, "user");
});

test("费用计算与日期", () => {
  const cfg = makeCfg();
  const c = computeCost(cfg, "openai", "gpt-4.1-mini", { prompt_tokens: 1000, completion_tokens: 500 });
  assert.ok(Math.abs(c - (1000 / 1e6) * 0.4 - (500 / 1e6) * 1.6) < 1e-9);
  assert.equal(computeCost(cfg, "workers-ai", "x", { prompt_tokens: 1000, completion_tokens: 1000 }), 0);
  assert.match(todayUTC(), /^\d{4}-\d{2}-\d{2}$/);
});
test("getProviderKeys：keyless 供应商无需密钥即可就绪，有 Key 时优先使用 Key", () => {
  const env = {};
  const keyless = { protocol: "openai", keyless: true, keys: [] };
  assert.equal(isProviderReady(keyless, env), true);
  assert.equal(getProviderKeys(keyless, env)[0].value, "");
  const withKey = { protocol: "openai", keyless: true, keys: ["sk-real"] };
  assert.equal(getProviderKeys(withKey, env)[0].value, "sk-real");
  assert.equal(isProviderReady({ protocol: "openai", keyless: true, enabled: false }, env), false);
});

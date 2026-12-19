import test from "node:test";
import assert from "node:assert/strict";
import { buildUpstream, normalizeWorkersAIContent, buildWorkersAIChatPayload } from "../src/upstream.js";

test("Workers AI：OpenAI 内容分片数组折叠为字符串", () => {
  assert.equal(normalizeWorkersAIContent([{ type: "text", text: "hi" }]), "hi");
  assert.equal(normalizeWorkersAIContent([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "a\nb");
  assert.equal(normalizeWorkersAIContent("plain"), "plain");
  assert.equal(normalizeWorkersAIContent(null), "");
});

test("Workers AI：developer 角色与 max_completion_tokens 兼容，且不修改原对象", () => {
  const body = {
    model: "fast",
    stream: true,
    max_completion_tokens: 512,
    messages: [
      { role: "developer", content: [{ type: "text", text: "You are helpful." }] },
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "ok" },
    ],
  };
  const payload = buildWorkersAIChatPayload(body, "@cf/model", true);
  assert.equal(payload.model, "@cf/model");
  assert.equal(payload.max_tokens, 512);
  assert.equal(payload.max_completion_tokens, undefined);
  assert.equal(payload.messages[0].role, "system");
  assert.equal(payload.messages[0].content, "You are helpful.");
  assert.equal(payload.messages[1].content, "hi");
  assert.equal(payload.messages[2].content, "");
  assert.equal(payload.messages[2].tool_calls.length, 1);
  assert.equal(payload.messages[3].content, "ok");
  assert.deepEqual(payload.stream_options, { include_usage: true });
  // 原请求不被就地改写
  assert.equal(body.messages[0].role, "developer");
  assert.equal(body.max_completion_tokens, 512);
});

test("buildUpstream：workers-ai 使用归一化 payload，openai 保持原样", () => {
  const cfg = { accountId: "acc", gatewayId: "magpie" };
  const body = { model: "fast", stream: false, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
  const w = buildUpstream({ id: "workers-ai", protocol: "workers-ai" }, "@cf/meta/llama-3.3-70b-instruct-fp8-fast", body, false, cfg, "cf-token");
  assert.match(w.url, /api\.cloudflare\.com\/client\/v4\/accounts\/acc\/ai\/v1\/chat\/completions/);
  assert.equal(w.payload.model, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  assert.equal(w.payload.messages[0].content, "hi");
  assert.equal(w.headers.authorization, "Bearer cf-token");

  const o = buildUpstream({ id: "openai", protocol: "openai", baseUrl: "https://example.com/v1" }, "gpt-4o-mini", body, false, cfg, "sk-test");
  assert.deepEqual(o.payload.messages[0].content, [{ type: "text", text: "hi" }]);
});

test("buildUpstream：keyless openai 供应商不发送 Authorization 头", () => {
  const cfg = { accountId: "acc", gatewayId: "magpie" };
  const body = { model: "free", stream: false, messages: [{ role: "user", content: "hi" }] };
  const r = buildUpstream({ id: "pollinations", protocol: "openai", baseUrl: "https://text.pollinations.ai/openai" }, "openai-fast", body, false, cfg, "");
  assert.equal(r.headers.authorization, undefined);
  assert.equal(r.headers["content-type"], "application/json");
  assert.equal(r.url, "https://text.pollinations.ai/openai/chat/completions");
});

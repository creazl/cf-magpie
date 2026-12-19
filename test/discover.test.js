import test from "node:test";
import assert from "node:assert/strict";
import { DISCOVER_PRESETS, buildDiscoveryQuery, discoverGitHub, normalizeRepo } from "../src/discover.js";

function makeKV() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, v); },
    store,
  };
}

function mockResp(body, { ok = true, status = 200, headers = {} } = {}) {
  return { ok, status, headers: new Headers(headers), async json() { return body; } };
}

test("发现预设：包含免费 API 与跨应用插件，自定义查询优先", () => {
  assert.ok(DISCOVER_PRESETS.length >= 4);
  assert.ok(DISCOVER_PRESETS.some((p) => p.category === "api"));
  assert.ok(DISCOVER_PRESETS.some((p) => p.id === "ai-plugin"));
  assert.ok(DISCOVER_PRESETS.some((p) => p.id === "mcp"));
  assert.match(buildDiscoveryQuery("free-api", ""), /free llm api/i);
  assert.equal(buildDiscoveryQuery("free-api", "  topic:foo  "), "topic:foo");
});

test("仓库归一化：保留星标/协议/topics，过滤非 http 链接", () => {
  const r = normalizeRepo({
    id: 1,
    full_name: "demo/free-api",
    html_url: "https://github.com/demo/free-api",
    homepage: "javascript:alert(1)",
    description: "Free LLM API resources",
    stargazers_count: 42,
    forks_count: 3,
    language: "Go",
    license: { spdx_id: "MIT" },
    topics: ["free-llm-api"],
    pushed_at: "2026-12-01T00:00:00Z",
  }, "api");
  assert.equal(r.fullName, "demo/free-api");
  assert.equal(r.homepage, null);
  assert.equal(r.license, "MIT");
  assert.equal(r.stars, 42);
  assert.equal(r.freeHint, true);
  assert.equal(r.category, "api");
  assert.equal(normalizeRepo({ full_name: "x/y", html_url: "ftp://bad" }), null);
});

test("GitHub 发现：调用搜索 API、带 Token、归一化并写入缓存", async () => {
  const kv = makeKV();
  let calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return mockResp({
      total_count: 1,
      items: [{
        id: 7,
        full_name: "acme/free-llm-api",
        html_url: "https://github.com/acme/free-llm-api",
        description: "free API list",
        stargazers_count: 99,
        topics: ["free-llm-api"],
      }],
    }, { headers: { "x-ratelimit-remaining": "9" } });
  };
  const env = { KV: kv, GITHUB_TOKEN: "gh-token" };
  const url = new URL("https://example.com/admin/api/plugins/discover?preset=free-api");
  const out = await discoverGitHub(env, url, fetchImpl);
  assert.equal(out.ok, true);
  assert.equal(out.cached, false);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].fullName, "acme/free-llm-api");
  assert.equal(out.hasToken, true);
  assert.equal(out.presets.length, DISCOVER_PRESETS.length);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.github\.com\/search\/repositories\?q=/);
  assert.equal(calls[0].headers.authorization, "Bearer gh-token");

  const again = await discoverGitHub(env, url, fetchImpl);
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);

  const refreshed = await discoverGitHub(env, new URL("https://example.com/admin/api/plugins/discover?preset=free-api&refresh=1"), fetchImpl);
  assert.equal(refreshed.cached, false);
  assert.equal(calls.length, 2);
});

test("GitHub 发现：限流返回 429 与提示，不写缓存", async () => {
  const kv = makeKV();
  let called = 0;
  const fetchImpl = async () => { called++; return mockResp({ message: "rate limit" }, { ok: false, status: 403 }); };
  const out = await discoverGitHub({ KV: kv }, new URL("https://example.com/admin/api/plugins/discover?preset=ai-plugin"), fetchImpl);
  assert.equal(out.ok, false);
  assert.equal(out.rateLimited, true);
  assert.equal(out.status, 429);
  assert.match(out.hint, /GITHUB_TOKEN/);
  assert.equal(kv.store.size, 0);
  assert.equal(called, 1);
});

test("GitHub 发现：自定义关键词覆盖预设查询", async () => {
  let seen = "";
  const fetchImpl = async (url) => {
    seen = url;
    return mockResp({ total_count: 0, items: [] });
  };
  const out = await discoverGitHub({}, new URL("https://example.com/admin/api/plugins/discover?preset=free-api&q=topic%3Achatbox-ai"), fetchImpl);
  assert.equal(out.ok, true);
  assert.equal(out.query, "topic:chatbox-ai");
  assert.match(decodeURIComponent(seen), /q=topic:chatbox-ai/);
});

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

import { extractProvidersFromReadme, discoverProviders, matchExistingProvider } from "../src/discover.js";

test("README 提取：解析 Provider 目录、Base URL 表与模型表", () => {
  const md = `
# Free APIs

## Provider Directory
| Provider | Free Models | Credit Card? | Max Context | Get API Key |
|---|---|---|---|---|
| **Groq** | 9 | No | 131K | <a href="https://console.groq.com/keys">→</a> |
| **NewCloud AI** | 3 | Registration | 128K | <a href="https://newcloud.example/keys">→</a> |

## Quick Reference
| Provider | Base URL | Get API Key |
|---|---|---|
| Groq | \`https://api.groq.com/openai/v1\` | [Get Key](https://console.groq.com/keys) |
| NewCloud AI | \`https://api.newcloud.example/v1\` | [Get Key](https://newcloud.example/keys) |
| Placeholder AI | \`https://api.example.com/accounts/{account_id}/v1\` | - |

## Best Free Models
| Provider | Best Free Model | Model ID |
|---|---|---|
| Groq | GPT OSS 120B | \`openai/gpt-oss-120b\` |
|  | GPT OSS 20B | \`openai/gpt-oss-20b\` |
| NewCloud AI | Cloud Large | \`newcloud/cloud-large\` |
`;
  const list = extractProvidersFromReadme(md, { fullName: "demo/free", url: "https://github.com/demo/free", stars: 50 });
  const groq = list.find((x) => x.name === "Groq");
  assert.ok(groq);
  assert.equal(groq.baseUrl, "https://api.groq.com/openai/v1");
  assert.equal(groq.keyUrl, "https://console.groq.com/keys");
  assert.deepEqual(groq.models, ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
  assert.equal(groq.hasBaseUrl, true);
  const nc = list.find((x) => x.name === "NewCloud AI");
  assert.ok(nc);
  assert.equal(nc.baseUrl, "https://api.newcloud.example/v1");
  assert.ok(nc.tags.includes("GitHub发现"));
  assert.ok(nc.tags.includes("需Key"));
  assert.equal(list.find((x) => x.name === "Placeholder AI").baseUrl, null);
});

test("README 提取：解析 awesome 分节与 OpenAI 兼容 Base URL 优先", () => {
  const md = `
## Provider APIs
### [Demo Provider](https://demo.example) 🇺🇸

Permanent free tier, no credit card. 10 RPM.

Native API base URL: \`https://api.demo.example/v2\`
OpenAI-compatible base URL: \`https://api.demo.example/v1\`

| Model Name | Context | Modality |
|---|---|---|
| \`demo/demo-1\` | 128K | Text |
| \`demo/demo-2\` | 128K | Text |

### [Empty Provider](https://github.com/bad/repo)
Just a link, not a hosted API.
`;
  const list = extractProvidersFromReadme(md, { fullName: "demo/awesome", url: "https://github.com/demo/awesome", stars: 9 });
  const d = list.find((x) => x.name === "Demo Provider");
  assert.ok(d);
  assert.equal(d.baseUrl, "https://api.demo.example/v1");
  assert.deepEqual(d.models, ["demo/demo-1", "demo/demo-2"]);
  assert.match(d.notes, /Permanent free tier/);
  assert.equal(list.find((x) => x.name === "Empty Provider"), undefined);
});

test("免费供应商发现：搜索仓库、拉取 README 并匹配已存在供应商", async () => {
  const kv = makeKV();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (String(url).includes("/search/repositories")) {
      return mockResp({
        total_count: 1,
        items: [{ id: 1, full_name: "demo/free-api", html_url: "https://github.com/demo/free-api", description: "free llm api", stargazers_count: 100, topics: ["free-llm-api"] }],
      });
    }
    if (String(url).endsWith("/repos/demo/free-api/readme")) {
      return {
        ok: true, status: 200,
        headers: new Headers(),
        async text() {
          return `| Provider | Base URL |\n|---|---|\n| Groq | \`https://api.groq.com/openai/v1\` |\n| BrandNew AI | \`https://api.brandnew.example/v1\` |`;
        },
      };
    }
    throw new Error("unexpected url " + url);
  };
  const env = { KV: kv, GITHUB_TOKEN: "gh-token" };
  const cfg = { providers: [{ id: "groq", baseUrl: "https://api.groq.com/openai/v1" }] };
  const out = await discoverProviders(env, new URL("https://example.com/admin/api/plugins/discover/providers?preset=free-api"), cfg, fetchImpl);
  assert.equal(out.ok, true);
  assert.equal(out.providers.length, 2);
  const groq = out.providers.find((p) => p.name === "Groq");
  assert.equal(groq.existing, true);
  assert.equal(groq.existingId, "groq");
  const fresh = out.providers.find((p) => p.name === "BrandNew AI");
  assert.equal(fresh.existing, false);
  assert.equal(fresh.baseUrl, "https://api.brandnew.example/v1");
  assert.equal(calls.filter((u) => String(u).includes("/readme")).length, 1);

  const again = await discoverProviders(env, new URL("https://example.com/admin/api/plugins/discover/providers?preset=free-api"), cfg, fetchImpl);
  assert.equal(again.cached, true);
  assert.equal(calls.filter((u) => String(u).includes("/readme")).length, 1);
  assert.equal(matchExistingProvider({ id: "google-ai-studio", name: "Google AI Studio" }, [{ id: "google" }]), "google");
});

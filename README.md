# cf-magpie (v0.5.2)

用 Cloudflare Worker 复刻 Magpie 的「云端 AI 网关」：一个地址同时提供 OpenAI Chat、OpenAI Responses、Anthropic Messages、Google Gemini 四种聊天协议、OpenAI 多模态端点与 Ollama 兼容端点；后端可接 Workers AI 或自带 API Key 的多家模型，并带多 Key 池、路由组（回退 / 加权 / 轮询 / 节奏 / 智能）、中间件、密钥分级限额、用量统计与路由追踪。

- Worker 名：`cf-magpie`
- 部署形态：Cloudflare Workers + KV + D1（可选 Cloudflare AI Gateway）
- 管理面板：`https://<你的 Worker 域名>/admin`（输入 `ADMIN_KEY` 登录），对齐官方 Magpie 信息架构：左侧导航「使用：Agent / 会话 / 资源库 / Artifacts」「模型：供应商 / 路由 / 路由组 / 网关」「观测：用量（概览 / 请求 / 会话 / 上下文）/ 脱敏」「扩展：插件」「设置：常规 / 额度 / 网络与共享 / 模型 / 隐私 / 可观测性 / 同步与备份 / 关于」。概览含额度卡 + Token / 缓存读取 / 推理 / 调用次数 / 费用 KPI + 趋势 + AGENT/模型排行；请求页支持状态 / 密钥 / Agent / 搜索筛选、KPI、多指标图、模型速度、90 天热力图与 CSV 导出；供应商为紧凑列表行（行内展开编辑）；路由为按天切换的 SVG 实时流向图；路由组为卡片 + 启用开关；网关含运行状态、局域网共享、接入地址、模型清单与密钥管理；脱敏支持规则 CRUD 与在线测试；插件可启停、编辑中间件规则，并内置「GitHub 免费资源发现」插件自动搜索免费 AI API 与跨应用 AI 插件，可在发现卡片把 OpenAI 兼容 API 添加为供应商并一键加入路由组（支持 keyless 公开端点），并可从清单仓库 README 自动提取「免费供应商」（Base URL、Key 链接、模型线索、免费额度备注），逐个或批量加入供应商；设置支持额度、上下文窗口、隐私/可观测性策略、配置导出导入与完整配置 JSON；供应商支持标签（如免Key / 需Key / 免费额度 / 国内直连 / 推理 / 视觉）与 keyless 公开端点；`/v1/models` 只列出已启用且已就绪的供应商模型。支持深色模式。
- 绑定：KV `KV`（配置，key = `config`）、D1 `DB`（`usage` / `route_events` / `counters`）
- 本地密钥文件：`.gateway_key`、`.admin_key`、`.dev.vars` 均已加入 `.gitignore`，请勿提交真实密钥

## 端点一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/hello` | 健康检查（无需密钥） |
| GET | `/v1/models`、`/v1beta/models` | OpenAI / Gemini 风格模型列表（含路由组） |
| POST | `/v1/chat/completions` | OpenAI Chat Completions（流式/非流式） |
| POST | `/v1/responses` | OpenAI Responses API（流式/非流式） |
| POST | `/v1/messages`、`/v1/messages/count_tokens` | Anthropic Messages（流式/非流式）与 token 估算 |
| POST | `/v1beta/models/{model}:generateContent`、`:streamGenerateContent?alt=sse` | Gemini |
| POST | `/v1/embeddings` | 向量嵌入（`workers-ai/@cf/baai/bge-m3`） |
| POST | `/v1/images/generations` | 图像生成（`workers-ai/@cf/black-forest-labs/flux-1-schnell`） |
| POST | `/v1/audio/speech` | 语音合成（`workers-ai/@cf/deepgram/aura-1`，支持 `voice` → speaker） |
| POST | `/v1/audio/transcriptions` | 语音转写（仅 OpenAI 协议提供商） |
| GET | `/api/version`、`/api/tags` | Ollama 兼容 |
| POST | `/api/show`、`/api/chat`、`/api/generate` | Ollama 兼容 |
| GET | `/v1/magpie/usage`、`/v1/magpie/usage/requests` | 当前密钥的用量汇总 / 最近请求 |
| GET | `/v1/magpie/route?session=<id>` | 按会话追踪路由决策与尝试记录 |
| GET/PUT | `/admin/api/config` | 读取 / 更新完整配置（头 `x-admin-key`） |
| POST/DELETE | `/admin/api/keys`、`/admin/api/keys/{id}` | 新建 / 删除网关密钥 |
| GET / DELETE | `/admin/api/usage`、`/admin/api/requests` | 全局用量汇总（含速度 / 成功率字段）/ 最近请求（支持 days/status/key/agent/provider/model/q 筛选，返回 kpis/byDay/byModel）；DELETE 清空用量与路由记录 |
| GET | `/admin/api/overview?days=` | 概览：额度卡、totals、趋势、AGENT/模型/密钥排行 |
| GET | `/admin/api/sessions`、`/admin/api/sessions/{id}`、`/admin/api/agents`、`/admin/api/context` | 会话列表/详情、Agent 汇总、上下文窗口占用估算 |
| GET | `/admin/api/routes/stats?days=&day=` | 按天路由流向聚合（请求模型 → 供应商/实际模型） |
| GET | `/admin/api/gateway/status` | 网关运行状态、接入地址、模型清单、局域网共享信息 |
| GET/PUT | `/admin/api/settings`、`/admin/api/redaction`、`/admin/api/plugins` | 设置分节保存、脱敏规则与测试（`POST /admin/api/redaction/test`）、插件启停与 schema 校验 |
| GET | `/admin/api/plugins/compat` | 官方 Magpie 内置插件（14 个、Host API `^1`）兼容映射清单、统计与 `plugins.yml` 等价导出 JSON |
| GET | `/admin/api/plugins/discover` | GitHub 免费资源发现（预设 `free-api` / `gateway` / `ai-plugin` / `client-ext` / `mcp`，或自定义 `q`；结果缓存 30 分钟） |
| GET | `/admin/api/plugins/discover/providers` | 从发现结果的 README 提取免费供应商线索（Provider 目录、Base URL 表、模型表与 awesome 分节；缓存 30 分钟，返回已存在供应商匹配） |
| POST | `/admin/api/plugins/compat/import` | 导入官方 `plugins.yml` 的 JSON 等价结构（`{ preset, plugins: [...] }`、单 manifest 或数组），未知/不支持/API 不兼容项返回跳过原因 |
| GET/POST/PUT/DELETE | `/admin/api/resources`、`/admin/api/artifacts` | 资源库与 Artifacts（配置/用量快照） |
| GET | `/admin/assets/{core,usage,models,workspace,settings}.js` | 控制台前端脚本（文本模块，`src/client/*.client.js`） |
| GET | `/admin/api/routes?limit=` | 最近路由决策（会话、请求模型、实际路由、类别、重试尝试） |
| POST | `/admin/api/keys/{id}/rotate` | 轮换网关密钥值（旧值立即失效） |

鉴权：`Authorization: Bearer <key>`、`x-api-key: <key>`、`x-goog-api-key: <key>` 或 `?key=<key>` 任选其一（Ollama 端点同样需要带密钥）。响应头 `x-magpie-provider` / `x-magpie-model` / `x-magpie-category` 标明实际路由结果。

## 配置（KV `config`）

首次请求时由 `wrangler.toml` 的 `PROVIDERS` / `ROUTES` / `GATEWAY_KEYS` 引导写入 KV，之后以 KV 为准，可在 `/admin` 或 `PUT /admin/api/config` 修改。

- `providers[]`：`id`、`protocol`（`workers-ai` / `openai` / `anthropic` / `google` / `gemini`）、`models[]` 或 `"*"`、`keys[]`（多 Key 池）、`keyStrategy`（`order` / `round_robin` / `least_used`）、`baseUrl`、`headers`、`pricing`、`enabled`
- `routes`：`{ "groups": { "组名": [...] | { mode, targets, categories, classifier } }, "aliases": {} }`
  - 组模式：`fallback`（默认，按序回退）、`weighted`（按权重灰度，如 `ab` 70/30）、`round_robin`（轮询，`rr`）、`pace`（配额节奏，`paced`）、`smart`（分类器，`auto`：coding→qwen、chat→llama）
  - 组内用 `"模型"` 或 `"provider/模型"`；`fast` 为 workers-ai 两模型回退组
- `keys[]`：网关密钥 `{ id, name, key, models[], enabled, expiresAt?, maxSpendUSD? }`
- `middleware[]`：`{ id, enabled, match: { models, endpoints, keys, agents }, actions[] }`，动作支持 `block`、`replace_text`、`set_system`、`set_param`、`delete_param`、`set_header`
- `pricing`：按 `"provider/model": { "in": 每百万输入 token 美元, "out": 每百万输出 token 美元 }` 计费；配合 `maxSpendUSD` 做消费上限

## 路由与多 Key

- 模型名可写 `provider/model` 显式指定；裸模型名按各提供商 `models` 列表或前缀（`claude-` / `gpt-` / `gemini-` / `deepseek-` / `@cf/`）匹配
- 候选按组模式排序后逐个尝试；同一提供商按 `keyStrategy` 轮转 Key
- 上游返回 401/403/408/429/5xx 时自动换下一把 Key / 下一个候选；404 或模型不存在类 400 时换下一个候选

## 用量与追踪

- 每次调用写入 D1 `usage`（密钥、agent、端点、请求模型、实际提供商/模型、Key 序号、token、费用、状态码、耗时）
- 带 `X-Magpie-Session: <id>` 的请求会记录路由事件，可用 `GET /v1/magpie/route?session=<id>` 回看尝试过程
- 用量查询：`GET /v1/magpie/usage?days=7`（当前密钥）、`GET /admin/api/usage?days=7`（全局）

## 开发与部署

```bash
# 单测（协议转换 / 流式解析 / 路由 / 插件兼容 / GitHub 发现与免费供应商提取，共 39 项）
node --test

# 1) 创建资源并替换 wrangler.toml 里的占位符（account_id / KV id / D1 database_id）
npx wrangler kv namespace create KV
npx wrangler d1 create cf-magpie
# 2) 写入 Secret（本地调试可放到 .dev.vars，参考 .dev.vars.example）
npx wrangler secret put ADMIN_KEY
npx wrangler secret put GATEWAY_KEYS
npx wrangler secret put CF_API_TOKEN    # 可选：Workers AI 调用
npx wrangler secret put GITHUB_TOKEN    # 可选：GitHub 公共搜索限额提升（只读 PAT 即可）
# 3) 部署
npx wrangler deploy
```

本地端到端验证脚本：`node scripts/verify-admin.mjs <BASE_URL> <ADMIN_KEY>`、`node scripts/verify-responsive.mjs <BASE_URL> <ADMIN_KEY>`（需要 Playwright 与 Chromium；可用 `CHROME_PATH` 指定浏览器）。

安全约定：`ADMIN_KEY` 只用于登录管理后台，必须与任何网关 API Key（`GATEWAY_KEYS` 或配置里的 `keys[]`）不同；网关 API Key 采用 OpenAI 通用格式 `sk-...`，可在 `/admin` → 网关页新建、编辑、轮换或删除。

Secret：`ADMIN_KEY`、`GATEWAY_KEYS`（引导默认密钥）、`CF_API_TOKEN`（Workers AI 调用）、`GITHUB_TOKEN`（可选，GitHub 搜索限流提升）。模型全部走 Workers AI 内置 Key，无需额外第三方 Key；要接 OpenAI/Anthropic 等，在配置里给对应提供商填 `keys` 或设置 `apiKeyEnv` 指向的 secret 即可。

## 已验证（2026-12-17）

- 对话：OpenAI / Anthropic / Responses / Gemini 四协议非流式与 OpenAI、Anthropic 流式均通过（模型 `fast`）
- 路由组：`ab` 加权 6 次 ≈ 70/30；`rr` 严格交替 qwen/llama；`paced` 交替；`auto` 分类 coding→qwen、chat→llama
- 多 Key：`fast` 提供商首 Key 失效（401）后自动换第二把 Key 成功，路由事件记录 `keyIdx:0 status:401`
- 密钥：无效 401、过期 401、模型白名单 403、超过 `maxSpendUSD` 429
- 中间件：`block` 返回 400 `middleware_blocked`；`replace_text` 将 `secretword` 改写为 `REDACTED`
- 多模态：embeddings（bge-m3，1024 维）、images（flux-1-schnell，返回 `b64_json`）、speech（aura-1，返回 MP3）
- 其他：Ollama `/api/tags` `/api/show` `/api/version`、用量统计 `/v1/magpie/usage`、路由追踪、`/admin` 页面（200）与管理 API

## 已知限制

- 部分网络环境下 `workers.dev` 域名可能不可用，建议绑定自定义域名
- 语音转写 `/v1/audio/transcriptions` 仅支持 OpenAI 协议提供商，当前未配置该提供商 Key，未实测
- Workers AI 的 `aura-1` 用 `voice` 参数时映射为 `speaker`（如 `asteria` / `angus`）
- 第三方提供商需自行配置 Key；目前所有实测均基于 workers-ai

## 开源协议

MIT License，见 [LICENSE](LICENSE)。

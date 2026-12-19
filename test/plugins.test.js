import test from "node:test";
import assert from "node:assert/strict";
import { normalizeConfig } from "../src/store.js";
import {
  HOST_API,
  PLUGIN_CATALOG,
  OFFICIAL_BUILTINS,
  pluginList,
  validatePluginConfig,
  applyPluginUpdate,
  importOfficialPlugins,
  getRpmLimit,
  apiCompatible,
  compatReport,
} from "../src/plugins.js";

function makeCfg(extra = {}) {
  return normalizeConfig({
    plugins: {},
    redaction: { enabled: true, rules: [] },
    settings: { observability: { usageEnabled: true, routeTracing: true } },
    ...extra,
  });
}

test("插件目录：包含 7 个内置项与官方兼容元数据", () => {
  const cfg = makeCfg();
  const list = pluginList(cfg);
  assert.equal(list.length, 7);
  assert.equal(list.find((p) => p.id === "github-discovery").enabled, true);
  assert.equal(list.find((p) => p.id === "rate-limit").officialId, "budget");
  assert.equal(list.find((p) => p.id === "cache-hint").available, false);
  assert.equal(list.find((p) => p.id === "middleware").compat, "full");
  assert.ok(list.find((p) => p.id === "rate-limit").schema.properties.rpm);
  assert.equal(HOST_API, "1.0");
  assert.equal(OFFICIAL_BUILTINS.length, 14);
});

test("配置 schema：rpm 默认 120，拒绝非法值并忽略未知项", () => {
  const def = validatePluginConfig("rate-limit", {});
  assert.equal(def.ok, true);
  assert.equal(def.value.rpm, 120);

  const ok = validatePluginConfig("rate-limit", { rpm: "60", unknownField: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.rpm, 60);
  assert.deepEqual(ok.ignored, ["unknownField"]);

  const zero = validatePluginConfig("rate-limit", { rpm: 0 });
  assert.equal(zero.ok, false);
  const float = validatePluginConfig("rate-limit", { rpm: 1.5 });
  assert.equal(float.ok, false);
  const bad = validatePluginConfig("rate-limit", { rpm: "abc" });
  assert.equal(bad.ok, false);
});

test("插件更新：支持官方 ID 别名与各开关映射", () => {
  const cfg = makeCfg();
  assert.equal(applyPluginUpdate(cfg, "redact", { enabled: false }).pluginId, "redaction");
  assert.equal(cfg.redaction.enabled, false);

  assert.equal(applyPluginUpdate(cfg, "usage", { enabled: false }).pluginId, "usage-meter");
  assert.equal(cfg.settings.observability.usageEnabled, false);

  assert.equal(applyPluginUpdate(cfg, "sessions", { enabled: false }).pluginId, "route-trace");
  assert.equal(cfg.settings.observability.routeTracing, false);

  assert.equal(applyPluginUpdate(cfg, "budget", { enabled: true, config: { rpm: 30 } }).pluginId, "rate-limit");
  assert.equal(getRpmLimit(cfg), 30);

  const reserved = applyPluginUpdate(cfg, "cache-hint", { enabled: true });
  assert.equal(reserved.ok, false);
  assert.equal(reserved.status, 400);

  const invalid = applyPluginUpdate(cfg, "rate-limit", { config: { rpm: -1 } });
  assert.equal(invalid.ok, false);
});

test("速率限制开关：默认关闭，启用后返回 rpm", () => {
  const cfg = makeCfg();
  assert.equal(getRpmLimit(cfg), null);
  applyPluginUpdate(cfg, "rate-limit", { enabled: true });
  assert.equal(getRpmLimit(cfg), 120);
  applyPluginUpdate(cfg, "rate-limit", { config: { rpm: 45 } });
  assert.equal(getRpmLimit(cfg), 45);
  applyPluginUpdate(cfg, "rate-limit", { enabled: false });
  assert.equal(getRpmLimit(cfg), null);
});

test("API 兼容范围：caret ^1 / ^1.0 可用，^1.2 与 ^2 不可用", () => {
  assert.equal(apiCompatible("^1"), true);
  assert.equal(apiCompatible("^1.0"), true);
  assert.equal(apiCompatible("1.0"), true);
  assert.equal(apiCompatible("^1.2"), false);
  assert.equal(apiCompatible("^2"), false);
  assert.equal(apiCompatible("garbage"), false);
});

test("官方 plugins.yml JSON 导入：应用映射、记录核心、跳过不支持/未知/不兼容", () => {
  const cfg = makeCfg();
  const res = importOfficialPlugins(cfg, {
    preset: "all",
    plugins: [
      { id: "redact", enabled: false, api: "^1" },
      { id: "usage", enabled: true },
      { id: "budget", enabled: true, config: { rpm: 60, extra: 1 } },
      { id: "middleware", enabled: false },
      { id: "groups", enabled: false },
      { id: "otel", enabled: true },
      { id: "unknown-plugin", enabled: true },
      { id: "search", enabled: true, api: "^2" },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.summary.applied, 4);
  assert.equal(res.summary.recorded, 1);
  assert.equal(res.summary.skipped, 3);
  assert.equal(res.summary.ignored, 1);
  assert.equal(cfg.redaction.enabled, false);
  assert.equal(cfg.plugins.middleware.enabled, false);
  assert.equal(getRpmLimit(cfg), 60);
  assert.equal(cfg.pluginCompat.rows.groups.enabled, false);
  assert.equal(cfg.pluginCompat.preset, "all");
  assert.equal(cfg.pluginCompat.imports.length, 1);
  assert.ok(res.skipped.some((x) => x.id === "otel"));
  assert.ok(res.skipped.some((x) => x.id === "unknown-plugin"));
  assert.ok(res.skipped.some((x) => x.id === "search" && /API/.test(x.reason)));
});

test("兼容报告：统计 14 个官方内置项并导出官方格式 JSON", () => {
  const cfg = makeCfg();
  applyPluginUpdate(cfg, "rate-limit", { enabled: true, config: { rpm: 90 } });
  const report = compatReport(cfg);
  assert.equal(report.summary.total, 14);
  assert.equal(report.summary.full + report.summary.partial + report.summary.unsupported, 14);
  assert.equal(report.hostApi, "1.0");
  assert.equal(report.export.preset, "all");
  assert.equal(report.export.plugins.length, 14);
  const budget = report.export.plugins.find((p) => p.id === "budget");
  assert.equal(budget.enabled, true);
  assert.equal(budget.config.rpm, 90);
  const otel = report.export.plugins.find((p) => p.id === "otel");
  assert.equal(otel.enabled, false);
});

test("非法导入载荷：拒绝未知 preset 与无法识别结构", () => {
  const cfg = makeCfg();
  assert.equal(importOfficialPlugins(cfg, { preset: "weird", plugins: [] }).ok, false);
  assert.equal(importOfficialPlugins(cfg, { foo: "bar" }).ok, false);
  assert.equal(importOfficialPlugins(cfg, null).ok, false);
});
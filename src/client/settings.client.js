// settings.client.js — 设置模块（常规 / 额度 / 网络与共享 / 模型 / 隐私 / 可观测性 / 同步与备份 / 关于）
// 纯浏览器经典脚本：IIFE，无 import/export，通过 window.MPA.registerView 注册。
(function () {
  "use strict";

  if (!window.MPA) return;
  var MPA = window.MPA;
  var esc = MPA.esc;

  var SUBS = ["general", "quota", "network", "models", "privacy", "observability", "sync", "about"];
  var TITLES = {
    general: "常规",
    quota: "额度",
    network: "网络与共享",
    models: "模型",
    privacy: "隐私",
    observability: "可观测性",
    sync: "同步与备份",
    about: "关于"
  };

  // 与 spec §2.1 一致的默认值，用于输入框兜底（不回写 KV，PUT 时持久化）
  var DEFAULTS = {
    general: { name: "magpie", defaultModel: "fast", timezone: "Asia/Shanghai", language: "zh-CN" },
    quota: { monthlyBudgetUSD: 0, dailyTokens: 0, alertPct: 80, defaultKeyMaxSpendUSD: 0 },
    network: { publicBaseUrl: "", lanShare: false, corsOrigins: "*" },
    models: { contextWindows: {}, fallbackGroup: "fast" },
    privacy: { logContent: false, redactionEnabled: true, retentionDays: 90, maskKeys: true },
    observability: { usageEnabled: true, routeTracing: true, sampleRate: 1, logLevel: "info" }
  };

  var cache = { settings: null, about: null };

  function root() { return document.getElementById("view-settings"); }
  function byId(id) { return document.getElementById(id); }

  function section(name) {
    var base = Object.assign({}, DEFAULTS[name] || {});
    var cur = (cache.settings && cache.settings[name]) || {};
    return Object.assign(base, cur);
  }

  async function loadSettings() {
    var res = await MPA.api("/admin/api/settings");
    cache.settings = res.settings || {};
    cache.about = res.about || {};
    return res;
  }

  // ---------- 输入值类型转换与校验 ----------
  function numField(raw, label, opts) {
    opts = opts || {};
    var s = String(raw == null ? "" : raw).trim();
    if (s === "") throw new Error(label + "不能为空");
    var n = Number(s);
    if (!isFinite(n)) throw new Error(label + "必须是数字");
    if (opts.min !== undefined && n < opts.min) throw new Error(label + "不能小于 " + opts.min);
    if (opts.max !== undefined && n > opts.max) throw new Error(label + "不能大于 " + opts.max);
    return n;
  }

  function intField(raw, label, opts) {
    var n = numField(raw, label, opts);
    if (Math.floor(n) !== n) throw new Error(label + "必须是整数");
    return n;
  }

  async function saveSection(sectionName, value) {
    var res = await MPA.api("/admin/api/settings", { method: "PUT", body: { section: sectionName, value: value } });
    if (res && res.settings) {
      cache.settings = res.settings;
      if (MPA.state && MPA.state.cfg) MPA.state.cfg.settings = res.settings;
    }
    MPA.toast("已保存");
  }

  function fmtSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(2) + " MB";
  }

  function kpi(k, v, d) {
    return '<div class="kpi"><div class="v">' + esc(v) + "</div><div class=\"k\">" + esc(k) + "</div><div class=\"d\">" + esc(d || "") + "</div></div>";
  }

  // ---------- general 常规 ----------
  function renderGeneral() {
    var v = section("general");
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>常规</h2><span class="sub">网关名称、默认模型、时区与语言</span></div>' +
        '<div class="form-grid wide">' +
          '<div><label class="fld">名称</label><input id="g-name" value="' + esc(v.name) + '" /></div>' +
          '<div><label class="fld">默认模型</label><input id="g-model" value="' + esc(v.defaultModel) + '" placeholder="fast" /></div>' +
          '<div><label class="fld">时区</label><input id="g-tz" value="' + esc(v.timezone) + '" placeholder="Asia/Shanghai" /></div>' +
          '<div><label class="fld">语言</label><input id="g-lang" value="' + esc(v.language) + '" placeholder="zh-CN" /></div>' +
        "</div>" +
        '<div class="form-actions"><button class="btn primary" id="g-save">保存</button></div>' +
      "</div>";
    return {
      html: html,
      bind: function () {
        byId("g-save").onclick = async function () {
          try {
            var name = byId("g-name").value.trim();
            if (!name) throw new Error("名称不能为空");
            var value = {
              name: name,
              defaultModel: byId("g-model").value.trim() || "fast",
              timezone: byId("g-tz").value.trim() || "Asia/Shanghai",
              language: byId("g-lang").value.trim() || "zh-CN"
            };
            await saveSection("general", value);
          } catch (e) { MPA.toast(e.message, true); }
        };
      }
    };
  }

  // ---------- quota 额度 ----------
  function renderQuota() {
    var v = section("quota");
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>额度限制</h2><span class="sub">0 表示不限额；保存后实时生效</span></div>' +
        '<div class="form-grid wide">' +
          '<div><label class="fld">月度预算 USD</label><input id="q-budget" type="number" step="0.01" min="0" value="' + v.monthlyBudgetUSD + '" /></div>' +
          '<div><label class="fld">每日 Token 限额</label><input id="q-daily" type="number" min="0" value="' + v.dailyTokens + '" /></div>' +
          '<div><label class="fld">告警阈值（%）</label><input id="q-alert" type="number" min="0" max="100" value="' + v.alertPct + '" /></div>' +
          '<div><label class="fld">默认密钥消费上限 USD</label><input id="q-key" type="number" step="0.01" min="0" value="' + v.defaultKeyMaxSpendUSD + '" /></div>' +
        "</div>" +
        '<div class="form-actions"><button class="btn primary" id="q-save">保存</button></div>' +
      "</div>" +
      '<div class="panel">' +
        '<div class="panel-head"><h2>本月使用情况</h2><span class="sub">数据来自 /admin/api/overview?days=30</span></div>' +
        '<div id="q-meter"></div>' +
        '<div class="stats" id="q-stats"></div>' +
      "</div>";
    return {
      html: html,
      bind: function () {
        byId("q-save").onclick = async function () {
          try {
            var value = {
              monthlyBudgetUSD: numField(byId("q-budget").value, "月度预算 USD", { min: 0 }),
              dailyTokens: intField(byId("q-daily").value, "每日 Token 限额", { min: 0 }),
              alertPct: intField(byId("q-alert").value, "告警阈值", { min: 0, max: 100 }),
              defaultKeyMaxSpendUSD: numField(byId("q-key").value, "默认密钥消费上限", { min: 0 })
            };
            await saveSection("quota", value);
          } catch (e) { MPA.toast(e.message, true); }
        };
        loadOverview();
      }
    };
  }

  async function loadOverview() {
    var meter = byId("q-meter");
    var stats = byId("q-stats");
    if (!meter || !stats) return;
    try {
      var ov = await MPA.api("/admin/api/overview?days=30");
      var q = ov.quota || {};
      var budget = Number(q.monthlyBudgetUSD || 0);
      var spend = Number(q.monthSpendUSD || 0);
      var alertPct = Number(q.alertPct == null ? 80 : q.alertPct);
      var pctRaw = Number(q.pct);
      var pct = (q.pct == null || !isFinite(pctRaw))
        ? (budget > 0 ? Math.min(100, spend / budget * 100) : null)
        : pctRaw;
      if (budget > 0) {
        var cls = pct >= 100 ? "bad" : pct >= alertPct ? "warn" : "";
        var remaining = q.remainingUSD == null ? Math.max(0, budget - spend) : Number(q.remainingUSD);
        meter.innerHTML =
          '<div class="meter ' + cls + '"><i style="width:' + Math.max(0, Math.min(100, pct || 0)) + '%"></i></div>' +
          '<p class="sub">已用 ' + esc(MPA.fmtMoney(spend)) + " / 预算 " + esc(MPA.fmtMoney(budget)) + "（剩余 " + esc(MPA.fmtMoney(remaining)) + "）</p>";
      } else {
        meter.innerHTML = '<p class="sub">未设置预算（不限额）</p>';
      }
      stats.innerHTML =
        kpi("本月费用", MPA.fmtMoney(spend), "费用") +
        kpi("本月 Token", MPA.fmtNum(q.monthTokens), "Token") +
        kpi("今日 Token", MPA.fmtNum(q.todayTokens), "日限额 " + MPA.fmtNum(q.dailyTokens)) +
        kpi("本月请求", MPA.fmtNum(q.monthRequests), "次") +
        kpi("告警阈值", alertPct + "%", "预算 / Token 用量参考");
    } catch (e) {
      meter.innerHTML = '<div class="empty">额度数据加载失败：' + esc(e.message) + "</div>";
      stats.innerHTML = "";
    }
  }

  // ---------- network 网络与共享 ----------
  function renderNetwork() {
    var v = section("network");
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>网络与共享</h2><span class="sub">对外暴露的 Base URL、跨域来源与局域网共享</span></div>' +
        '<div class="form-grid wide">' +
          '<div><label class="fld">公共 Base URL</label><input id="n-base" value="' + esc(v.publicBaseUrl) + '" placeholder="' + esc(location.origin) + '" /></div>' +
          '<div><label class="fld">CORS 允许来源（逗号分隔，* 表示全部）</label><input id="n-cors" value="' + esc(v.corsOrigins) + '" placeholder="*" /></div>' +
        "</div>" +
        '<div class="check-row"><label class="switch"><input type="checkbox" id="n-lan" ' + (v.lanShare ? "checked" : "") + ' /><i></i></label>局域网共享（云端 Worker 无局域网地址，需自托管引擎）</div>' +
        '<div class="form-actions"><button class="btn primary" id="n-save">保存</button></div>' +
      "</div>";
    return {
      html: html,
      bind: function () {
        byId("n-save").onclick = async function () {
          try {
            var value = {
              publicBaseUrl: byId("n-base").value.trim().replace(/\/+$/, ""),
              corsOrigins: byId("n-cors").value.trim() || "*",
              lanShare: byId("n-lan").checked
            };
            await saveSection("network", value);
          } catch (e) { MPA.toast(e.message, true); }
        };
      }
    };
  }

  // ---------- models 模型 ----------
  function renderModels() {
    var v = section("models");
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>模型上下文窗口</h2><span class="sub">用于「用量 → 上下文」页的窗口占用估算；__default 为缺省窗口</span></div>' +
        '<div class="form-grid">' +
          '<div><label class="fld">回退路由组</label><input id="m-fallback" value="' + esc(v.fallbackGroup) + '" placeholder="fast" /></div>' +
        "</div>" +
        '<div style="margin-top:10px"><label class="fld">contextWindows（JSON 对象）</label>' +
          '<textarea id="m-windows" spellcheck="false" style="min-height:220px">' + esc(JSON.stringify(v.contextWindows || {}, null, 2)) + "</textarea>" +
        "</div>" +
        '<div class="form-actions"><button class="btn primary" id="m-save">保存</button></div>' +
      "</div>";
    return {
      html: html,
      bind: function () {
        byId("m-save").onclick = async function () {
          try {
            var windows;
            try { windows = JSON.parse(byId("m-windows").value); }
            catch (e) { throw new Error("contextWindows JSON 无效：" + e.message); }
            if (!windows || typeof windows !== "object" || Array.isArray(windows)) throw new Error("contextWindows 必须是 JSON 对象");
            var cleaned = {};
            Object.keys(windows).forEach(function (k) {
              var n = Number(windows[k]);
              if (!isFinite(n) || n <= 0) throw new Error("窗口 '" + k + "' 的值必须是正数");
              cleaned[k] = n;
            });
            var value = {
              fallbackGroup: byId("m-fallback").value.trim() || "fast",
              contextWindows: cleaned
            };
            await saveSection("models", value);
          } catch (e) { MPA.toast(e.message, true); }
        };
      }
    };
  }

  // ---------- privacy 隐私 ----------
  function renderPrivacy() {
    var v = section("privacy");
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>隐私策略</h2><span class="sub">网关默认不落库请求正文；以下为策略声明与脱敏行为配置</span></div>' +
        '<div class="form-grid wide">' +
          '<div><label class="fld">日志保留天数</label><input id="p-retention" type="number" min="0" value="' + v.retentionDays + '" /></div>' +
        "</div>" +
        '<div class="check-row"><label class="switch"><input type="checkbox" id="p-log" ' + (v.logContent ? "checked" : "") + ' /><i></i></label>记录请求 / 响应正文（仅策略声明，默认关闭）</div>' +
        '<div class="check-row"><label class="switch"><input type="checkbox" id="p-redact" ' + (v.redactionEnabled ? "checked" : "") + ' /><i></i></label>启用敏感信息脱敏（API Key、邮箱、手机号等）</div>' +
        '<div class="check-row"><label class="switch"><input type="checkbox" id="p-mask" ' + (v.maskKeys ? "checked" : "") + ' /><i></i></label>在用量记录中掩码显示密钥</div>' +
        '<div class="form-actions">' +
          '<button class="btn ghost" id="p-goto">前往脱敏规则</button>' +
          '<button class="btn primary" id="p-save">保存</button>' +
        "</div>" +
      "</div>";
    return {
      html: html,
      bind: function () {
        byId("p-goto").onclick = function () { MPA.go("redaction"); };
        byId("p-save").onclick = async function () {
          try {
            var value = {
              logContent: byId("p-log").checked,
              redactionEnabled: byId("p-redact").checked,
              retentionDays: intField(byId("p-retention").value, "日志保留天数", { min: 0 }),
              maskKeys: byId("p-mask").checked
            };
            await saveSection("privacy", value);
          } catch (e) { MPA.toast(e.message, true); }
        };
      }
    };
  }

  // ---------- observability 可观测性 ----------
  function renderObservability() {
    var v = section("observability");
    var levels = ["debug", "info", "warn", "error"];
    var opts = levels.map(function (l) {
      return '<option value="' + l + '"' + (v.logLevel === l ? " selected" : "") + ">" + l + "</option>";
    }).join("");
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>可观测性</h2><span class="sub">用量计量、路由追踪、采样率与日志级别</span></div>' +
        '<div class="form-grid wide">' +
          '<div><label class="fld">采样率（0 - 1）</label><input id="o-sample" type="number" step="0.01" min="0" max="1" value="' + v.sampleRate + '" /></div>' +
          '<div><label class="fld">日志级别</label><select id="o-level">' + opts + "</select></div>" +
        "</div>" +
        '<div class="check-row"><label class="switch"><input type="checkbox" id="o-usage" ' + (v.usageEnabled ? "checked" : "") + ' /><i></i></label>启用用量计量（写入 D1 用量表）</div>' +
        '<div class="check-row"><label class="switch"><input type="checkbox" id="o-trace" ' + (v.routeTracing ? "checked" : "") + ' /><i></i></label>启用路由追踪（记录带会话头的路由决策与重试）</div>' +
        '<div class="form-actions"><button class="btn primary" id="o-save">保存</button></div>' +
      "</div>";
    return {
      html: html,
      bind: function () {
        byId("o-save").onclick = async function () {
          try {
            var value = {
              usageEnabled: byId("o-usage").checked,
              routeTracing: byId("o-trace").checked,
              sampleRate: numField(byId("o-sample").value, "采样率", { min: 0, max: 1 }),
              logLevel: byId("o-level").value
            };
            await saveSection("observability", value);
          } catch (e) { MPA.toast(e.message, true); }
        };
      }
    };
  }

  // ---------- sync 同步与备份 ----------
  function renderSync() {
    var today = new Date().toISOString().slice(0, 10);
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>导出与导入</h2><span class="sub">导出当前完整配置为 JSON；导入将整份覆盖当前配置</span></div>' +
        '<div class="form-actions"><button class="btn ghost" id="sx-export">导出配置 JSON</button></div>' +
        '<label class="fld">粘贴配置 JSON 后导入并保存</label>' +
        '<textarea id="sx-import" spellcheck="false" placeholder=\'{"providers":[],"routes":{},"keys":[],...}\' style="min-height:180px"></textarea>' +
        '<div class="form-actions"><button class="btn primary" id="sx-import-btn">导入并保存</button></div>' +
      "</div>" +

      '<div class="panel">' +
        '<div class="panel-head"><h2>保存为 Artifact</h2><span class="sub">把当前配置快照存入 Artifacts 列表，便于回溯</span></div>' +
        '<div class="form-grid">' +
          '<div><label class="fld">名称</label><input id="sx-art-name" value="config-snapshot-' + today + '" /></div>' +
        "</div>" +
        '<div class="form-actions"><button class="btn primary" id="sx-art-btn">保存当前配置为 Artifact</button></div>' +
      "</div>" +

      '<div class="panel">' +
        '<div class="panel-head"><h2>最近 Artifacts</h2><span class="sub">来自 /admin/api/artifacts</span></div>' +
        '<div id="sx-art-list"><div class="empty">加载中…</div></div>' +
      "</div>" +

      '<div class="panel">' +
        '<div class="panel-head"><h2>完整配置 JSON</h2><span class="sub">直接编辑整份 KV 配置（providers / routes / keys / middleware / pricing …），保存立即生效</span></div>' +
        '<div class="form-actions">' +
          '<button class="btn ghost" id="sx-reload">重新加载</button>' +
          '<button class="btn primary" id="sx-save-raw">保存配置</button>' +
        "</div>" +
        '<textarea id="raw-json" spellcheck="false" style="min-height:520px"></textarea>' +
      "</div>";
    return {
      html: html,
      bind: function () {
        fillRawEditor();

        byId("sx-export").onclick = function () {
          var cfg = MPA.state && MPA.state.cfg;
          if (!cfg) { MPA.toast("配置尚未加载", true); return; }
          MPA.download("magpie-config-" + today + ".json", JSON.stringify(cfg, null, 2), "application/json");
        };

        byId("sx-import-btn").onclick = async function () {
          try {
            var parsed;
            try { parsed = JSON.parse(byId("sx-import").value); }
            catch (e) { throw new Error("JSON 无效：" + e.message); }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("导入内容必须是 JSON 对象");
            await MPA.saveConfig(parsed);
            fillRawEditor();
            loadArtifacts();
            MPA.toast("配置已导入并保存");
          } catch (e) { MPA.toast(e.message, true); }
        };

        byId("sx-art-btn").onclick = async function () {
          try {
            var cfg = MPA.state && MPA.state.cfg;
            if (!cfg) throw new Error("配置尚未加载");
            var name = byId("sx-art-name").value.trim() || ("config-snapshot-" + today);
            await MPA.api("/admin/api/artifacts", {
              method: "POST",
              body: { name: name, kind: "config", mime: "application/json", content: JSON.stringify(cfg, null, 2) }
            });
            loadArtifacts();
            MPA.toast("已保存为 Artifact");
          } catch (e) { MPA.toast(e.message, true); }
        };

        byId("sx-reload").onclick = async function () {
          try {
            await MPA.refreshConfig();
            fillRawEditor();
            MPA.toast("已重新加载");
          } catch (e) { MPA.toast(e.message, true); }
        };

        byId("sx-save-raw").onclick = async function () {
          try {
            var parsed;
            try { parsed = JSON.parse(byId("raw-json").value); }
            catch (e) { throw new Error("JSON 无效：" + e.message); }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("必须是 JSON 对象");
            await MPA.saveConfig(parsed);
            fillRawEditor();
            MPA.toast("配置已保存");
          } catch (e) { MPA.toast(e.message, true); }
        };

        loadArtifacts();
      }
    };
  }

  function fillRawEditor() {
    var ta = byId("raw-json");
    if (!ta) return;
    var cfg = MPA.state && MPA.state.cfg;
    ta.value = cfg ? JSON.stringify(cfg, null, 2) : "{}";
  }

  async function loadArtifacts() {
    var box = byId("sx-art-list");
    if (!box) return;
    try {
      var res = await MPA.api("/admin/api/artifacts");
      var list = res.artifacts || [];
      if (!list.length) { box.innerHTML = '<div class="empty">暂无 Artifact</div>'; return; }
      box.innerHTML = list.map(function (a, i) {
        var kind = a.kind || "artifact";
        return '<div class="list-row" data-id="' + esc(a.id) + '" data-name="' + esc(a.name || ("artifact-" + a.id)) + '" data-mime="' + esc(a.mime || "application/json") + '">' +
          '<div class="grow"><div class="mono">' + esc(a.name || ("artifact-" + a.id)) + "</div>" +
          '<div class="sub">' + esc(kind) + " · " + esc(fmtSize(a.size)) + " · " + esc(MPA.fmtTime(a.created_at)) + "</div></div>" +
          '<button class="btn ghost sm art-view">查看</button>' +
          '<button class="btn ghost sm art-dl">下载</button>' +
          '<button class="btn danger sm art-del">删除</button>' +
        "</div>" +
        '<div class="expand art-body" id="art-body-' + i + '" style="display:none"></div>';
      }).join("");
      Array.prototype.forEach.call(box.querySelectorAll(".list-row"), function (row) {
        var id = row.getAttribute("data-id");
        var name = row.getAttribute("data-name");
        var mime = row.getAttribute("data-mime");
        var body = row.nextElementSibling;
        row.querySelector(".art-view").onclick = function () { toggleArtifactBody(id, body); };
        row.querySelector(".art-dl").onclick = function () { downloadArtifact(id, name, mime); };
        row.querySelector(".art-del").onclick = function () { deleteArtifact(id); };
      });
    } catch (e) {
      box.innerHTML = '<div class="empty">Artifacts 加载失败：' + esc(e.message) + "</div>";
    }
  }

  async function toggleArtifactBody(id, body) {
    if (!body) return;
    if (body.style.display === "block") { body.style.display = "none"; return; }
    try {
      var res = await MPA.api("/admin/api/artifacts/" + encodeURIComponent(id));
      var a = res.artifact || {};
      var content = a.content == null ? "" : String(a.content);
      body.innerHTML = '<div class="code-block" style="white-space:pre-wrap;word-break:break-all">' +
        esc(content.slice(0, 20000)) + (content.length > 20000 ? "\n…（已截断）" : "") + "</div>";
      body.style.display = "block";
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function downloadArtifact(id, name, mime) {
    try {
      var res = await MPA.api("/admin/api/artifacts/" + encodeURIComponent(id));
      var a = res.artifact || {};
      var content = a.content == null ? "" : String(a.content);
      MPA.download(name, content, a.mime || mime || "application/json");
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function deleteArtifact(id) {
    try {
      await MPA.api("/admin/api/artifacts/" + encodeURIComponent(id), { method: "DELETE" });
      loadArtifacts();
      MPA.toast("已删除");
    } catch (e) { MPA.toast(e.message, true); }
  }

  // ---------- about 关于 ----------
  function renderAbout() {
    var a = cache.about || {};
    function row(k, v) {
      return '<div class="list-row"><div class="grow"><span class="fld">' + esc(k) + "</span></div><div class=\"mono\">" + (v ? esc(v) : "—") + "</div></div>";
    }
    var html =
      '<div class="panel">' +
        '<div class="panel-head"><h2>关于 cf-magpie</h2><span class="sub">网关运行信息与接口自检</span></div>' +
        row("Worker", a.worker) +
        row("版本", a.version) +
        row("Account ID", a.accountId) +
        row("Gateway ID", a.gatewayId) +
        row("Host", a.host) +
        row("Base URL", a.baseUrl) +
        '<div class="form-actions"><button class="btn ghost" id="ab-hello">检查 /api/hello</button></div>' +
        '<div id="ab-result" style="margin-top:10px"></div>' +
      "</div>" +
      '<div class="panel">' +
        '<div class="panel-head"><h2>说明与已知限制</h2></div>' +
        '<p class="sub">cf-magpie 是 Cloudflare Workers 上的多协议 AI 网关，兼容 OpenAI / Anthropic / Gemini / Ollama 端点。云端 Worker 无局域网地址，局域网共享需自托管引擎；用量计量受 D1 存储与可观测性开关影响。</p>' +
      "</div>";
    return {
      html: html,
      bind: function () {
        byId("ab-hello").onclick = async function () {
          var box = byId("ab-result");
          box.innerHTML = '<div class="sub">请求中…</div>';
          try {
            var res = await fetch(location.origin + "/api/hello");
            var text = await res.text();
            var parsed = null;
            try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
            var endpoints = parsed && Array.isArray(parsed.endpoints) ? parsed.endpoints.length : 0;
            var body = parsed ? JSON.stringify(parsed, null, 2) : text;
            box.innerHTML =
              '<div class="list-row"><div class="grow">状态</div><div class="mono">' + res.status + " " + esc(res.statusText) + "</div></div>" +
              (endpoints ? '<div class="list-row"><div class="grow">接口数</div><div class="mono">' + endpoints + "</div></div>" : "") +
              '<div class="code-block" style="white-space:pre-wrap;word-break:break-all;margin-top:10px">' + esc(body.slice(0, 8000)) + "</div>";
          } catch (e) {
            box.innerHTML = '<div class="empty">检查失败：' + esc(e.message) + "</div>";
          }
        };
      }
    };
  }

  var RENDERERS = {
    general: renderGeneral,
    quota: renderQuota,
    network: renderNetwork,
    models: renderModels,
    privacy: renderPrivacy,
    observability: renderObservability,
    sync: renderSync,
    about: renderAbout
  };

  var showSeq = 0;

  async function show(sub) {
    if (SUBS.indexOf(sub) === -1) sub = "general";
    var r = root();
    if (!r) return;
    var seq = ++showSeq;
    var head = '<div class="page-head"><div><h1>设置</h1><p>' + esc(TITLES[sub]) + "</p></div></div>";
    r.innerHTML = head + '<div class="empty">加载中…</div>';
    try {
      await loadSettings();
      if (seq !== showSeq) return;
      var renderer = RENDERERS[sub];
      var page = renderer();
      r.innerHTML = head + page.html;
      page.bind();
    } catch (e) {
      if (seq !== showSeq) return;
      r.innerHTML = head + '<div class="empty">设置数据加载失败：' + esc(e.message) + "</div>";
    }
  }

  MPA.registerView("settings", { defaultSub: "general", show: show });
})();

/* models.client.js — 模型模块视图（供应商 / 路由 / 路由组 / 网关）
 * 纯浏览器经典脚本（IIFE，无 import/export），通过 MPA.registerView 注册。
 * 数据来源：MPA.api / MPA.state.cfg；辅助函数仅使用 MPA 暴露的能力。
 */
(function () {
  "use strict";

  var MPA = window.MPA;
  if (!MPA) return;

  var $ = function (id) { return document.getElementById(id); };
  var esc = MPA.esc;

  /* ============================== 通用小工具 ============================== */

  function pill(kind, text) {
    return '<span class="pill ' + kind + '">' + esc(text) + "</span>";
  }

  function groupMode(g) {
    if (Array.isArray(g)) return "fallback";
    return (g && g.mode) || "fallback";
  }

  /* 路由组规则摘要（沿用旧版 renderRouteRules 的口径） */
  function groupSummaryHtml(g) {
    if (Array.isArray(g)) {
      return '<div class="rule-line">按顺序回退：' +
        g.map(function (t) { return "<code>" + esc(typeof t === "string" ? t : JSON.stringify(t)) + "</code>"; }).join(" → ") +
        "</div>";
    }
    if (g && groupMode(g) === "smart") {
      var cats = g.categories || {};
      var catLines = Object.keys(cats).map(function (c) {
        return "<code>" + esc(c) + "</code> → " +
          (Array.isArray(cats[c]) ? cats[c].map(function (x) { return "<code>" + esc(x) + "</code>"; }).join(" / ") : esc(cats[c]));
      }).join("；");
      return '<div class="rule-line">意图分类模型：<code>' + esc(g.classifier || "未设置") + "</code></div>" +
        '<div class="rule-line">' + (catLines || "未配置 categories") +
        (cats.default ? "；默认 → <code>" + esc(cats.default) + "</code>" : "") + "</div>";
    }
    if (g && Array.isArray(g.targets)) {
      var ts = g.targets.map(function (t) {
        if (typeof t === "string") return "<code>" + esc(t) + "</code>";
        if (t && t.target) return "<code>" + esc(t.target) + "</code>" + (t.weight != null ? " ×" + esc(t.weight) : "");
        return "<code>" + esc(JSON.stringify(t)) + "</code>";
      }).join(" · ");
      return '<div class="rule-line">' + ts + "</div>";
    }
    return '<div class="rule-line"><code>' + esc(JSON.stringify(g)) + "</code></div>";
  }

  /* ============================== 1. 供应商 ============================== */

  var PROTOCOLS = ["workers-ai", "openai", "anthropic", "gemini"];
  var STRATEGIES = [["order", "按顺序"], ["round_robin", "轮流"], ["least_used", "用量少的优先"]];
  var STRATEGY_LABEL = {};
  STRATEGIES.forEach(function (s) { STRATEGY_LABEL[s[0]] = s[1]; });
  var PROV_COLORS = ["#4f46e5", "#0ea5e9", "#189a58", "#e11d74", "#f59e0b", "#8b5cf6", "#0f766e", "#dc2626"];
  var PRESETS = [
    { id: "openai", label: "OpenAI", protocol: "openai", models: "*", tags: ["需Key", "海外", "OpenAI兼容"] },
    { id: "anthropic", label: "Anthropic", protocol: "anthropic", models: "*", tags: ["需Key", "海外", "Anthropic"] },
    { id: "google", label: "Google Gemini", protocol: "gemini", models: "*", tags: ["需Key", "海外", "Gemini"] },
    { id: "deepseek", label: "DeepSeek", protocol: "openai", models: "*", tags: ["需Key", "国内", "OpenAI兼容"] },
    { id: "openrouter", label: "OpenRouter", protocol: "openai", models: "*", tags: ["需Key", "海外", "OpenAI兼容", "聚合"] },
    { id: "groq", label: "Groq", protocol: "openai", models: "*", tags: ["需Key", "海外", "OpenAI兼容"] },
    { id: "workers-ai", label: "Cloudflare Workers AI", protocol: "workers-ai", models: "*", tags: ["免Key", "免费额度", "文本"] }
  ];

  var P = { q: "", open: {} };

  function provColor(id) {
    var h = 0;
    for (var i = 0; i < String(id).length; i++) h = (h * 31 + String(id).charCodeAt(i)) >>> 0;
    return PROV_COLORS[h % PROV_COLORS.length];
  }

  function renderProvidersView() {
    var root = $("view-providers");
    if (!root) return;
    root.innerHTML =
      '<div class="page-head">' +
        "<div><h1>供应商</h1><p>一个密钥池、多家模型。支持按顺序、轮流与按用量最少调度，401/429/5xx 自动换 Key。</p></div>" +
        '<div class="right">' +
          '<input type="search" id="prov-search" class="search-input" placeholder="查找供应商…" />' +
          '<button class="btn ghost" id="btn-add-provider">+ 自定义供应商</button>' +
          '<button class="btn primary" id="btn-save-providers">保存供应商</button>' +
        "</div>" +
      "</div>" +
      '<div class="panel preset-panel" id="preset-panel" hidden>' +
        '<div class="panel-head"><h2>添加供应商</h2><span class="sub">选择常用供应商快速填入，或在「自定义供应商」里手动配置</span>' +
          '<div class="right"><button class="btn ghost sm" id="btn-close-presets">收起</button></div>' +
        "</div>" +
        '<div class="preset-grid" id="preset-grid"></div>' +
      "</div>" +
      '<div id="provider-list"></div>';

    $("prov-search").value = P.q;
    $("prov-search").addEventListener("input", function (e) {
      P.q = e.target.value;
      renderProviderRows();
    });
    $("btn-save-providers").onclick = saveProviders;
    $("btn-add-provider").onclick = function () {
      var panel = $("preset-panel");
      panel.hidden = !panel.hidden;
      if (!panel.hidden) renderPresets();
    };
    $("btn-close-presets").onclick = function () { $("preset-panel").hidden = true; };

    renderPresets();
    renderProviderRows();
  }

  function renderProviderRows() {
    var cfg = MPA.state.cfg || {};
    var list = cfg.providers || [];
    var q = P.q.trim().toLowerCase();
    var shown = list.map(function (p, i) { return { p: p, i: i }; }).filter(function (x) {
      return !q || String(x.p.id).toLowerCase().indexOf(q) >= 0 || String(x.p.protocol).toLowerCase().indexOf(q) >= 0 || (Array.isArray(x.p.tags) && x.p.tags.some(function (t) { return String(t).toLowerCase().indexOf(q) >= 0; }));
    });

    var wrap = $("provider-list");
    if (!shown.length) {
      wrap.innerHTML = '<div class="empty">' + (q ? "没有匹配的供应商" : "暂无供应商，点击右上角添加。") + "</div>";
      return;
    }

    wrap.innerHTML = shown.map(function (x) { return providerRowHtml(x.p, x.i); }).join("");

    var rows = wrap.querySelectorAll(".list-row");
    Array.prototype.forEach.call(rows, function (row) {
      var i = Number(row.dataset.i);
      var body = wrap.querySelector('.expand[data-i="' + i + '"]');
      row.onclick = function (e) {
        if (e.target.closest("input,select,button,label,a")) return;
        toggleOpen(i, row, body);
      };
      var sw = row.querySelector(".p-enabled");
      if (sw) sw.onclick = function (e) { e.stopPropagation(); };

      var del = body.querySelector(".btn-del-provider");
      if (del) del.onclick = function (e) {
        e.stopPropagation();
        deleteProvider(i);
      };
    });
  }

  function providerRowHtml(p, i) {
    var keys = (p.keys || []).join("\n");
    var modelCount = Array.isArray(p.models)
      ? (p.models.indexOf("*") >= 0 ? "全部模型" : p.models.length + " 模型")
      : (p.models === "*" ? "全部模型" : String(p.models || "-"));
    var open = !!P.open[i];
    var tags = Array.isArray(p.tags) ? p.tags : [];
    var tagsHtml = tags.length ? '<div class="prov-tags">' + tags.map(function (t) { return '<span class="pill">' + esc(t) + "</span>"; }).join("") + "</div>" : "";
    var sub = esc(p.protocol) + " · " +
      esc(STRATEGY_LABEL[p.keyStrategy || "order"] || p.keyStrategy || "按顺序") + " · " +
      esc(modelCount) + ((p.keys || []).length ? " · " + p.keys.length + " Key" : "") + (p.keyless === true && !(p.keys || []).length ? " · 无需 Key" : "");

    return "" +
      '<div class="list-row" data-i="' + i + '">' +
        '<div class="logo-disc" style="background:' + provColor(p.id) + '">' + esc(String(p.id || "?").slice(0, 2).toUpperCase()) + "</div>" +
        '<div class="grow"><b>' + esc(p.id) + "</b><small>" + sub + "</small>" + tagsHtml + "</div>" +
        (p.enabled === false ? pill("", "已停用") : pill("green", "启用")) +
        '<label class="switch"><input type="checkbox" class="p-enabled" ' + (p.enabled !== false ? "checked" : "") + ' /><i></i></label>' +
        '<svg class="chev" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3.5 10.5 8 6 12.5"/></svg>' +
      "</div>" +
      '<div class="expand prov-body" data-i="' + i + '" style="display:' + (open ? "block" : "none") + '">' +
        '<div class="form-grid">' +
          "<div><label class=\"fld\">ID</label><input class=\"p-id\" value=\"" + esc(p.id) + "\" /></div>" +
          '<div><label class="fld">协议</label><select class="p-protocol">' +
            PROTOCOLS.map(function (x) { return "<option" + (p.protocol === x ? " selected" : "") + ">" + x + "</option>"; }).join("") +
          "</select></div>" +
          '<div><label class="fld">Key 调度</label><select class="p-strategy">' +
            STRATEGIES.map(function (s) { return '<option value="' + s[0] + '"' + ((p.keyStrategy || "order") === s[0] ? " selected" : "") + ">" + s[1] + "</option>"; }).join("") +
          "</select></div>" +
        "</div>" +
        '<div class="form-grid">' +
          '<div style="grid-column:1/-1"><label class="fld">Base URL（留空走默认 / AI Gateway）</label><input class="p-base" value="' + esc(p.baseUrl || "") + '" placeholder="https://api.openai.com/v1" /></div>' +
          '<div><label class="fld">环境变量密钥名（可选）</label><input class="p-envkey" value="' + esc(p.apiKeyEnv || "") + '" placeholder="OPENAI_API_KEY" /></div>' +
        "</div>" +
        '<label class="fld">模型列表（逗号分隔；* 表示所有模型）</label>' +
        '<input class="p-models" value="' + esc(Array.isArray(p.models) ? p.models.join(", ") : (p.models || "")) + '" />' +
        '<label class="fld">API Key 池（每行一把；workers-ai 可留空使用 CF_API_TOKEN）</label>' +
        '<textarea class="p-keys" style="min-height:64px">' + esc(keys) + "</textarea>" +
        '<label class="plugin-check"><input type="checkbox" class="p-keyless" ' + (p.keyless === true ? "checked" : "") + ' /> 无需 API Key（公开端点，如 Pollinations）</label>' +
        '<label class="fld">标签（逗号分隔，用于后台检索与区分能力）</label>' +
        '<input class="p-tags" value="' + esc(tags.join(", ")) + '" placeholder="免费额度, 需Key, 国内直连, OpenAI兼容, 文本, 推理" />' +
        '<div class="form-actions"><button class="btn danger sm btn-del-provider">删除供应商</button></div>' +
      "</div>";
  }

  function toggleOpen(i, row, body) {
    if (P.open[i]) delete P.open[i]; else P.open[i] = true;
    row.classList.toggle("open");
    body.style.display = row.classList.contains("open") ? "block" : "none";
  }

  function renderPresets() {
    var grid = $("preset-grid");
    grid.innerHTML = PRESETS.map(function (p, idx) {
      return '<button type="button" class="preset-btn" data-preset="' + idx + '">' +
        '<span class="logo-disc" style="background:' + provColor(p.id) + '">' + esc(p.label.slice(0, 2).toUpperCase()) + "</span>" +
        "<span><b>" + esc(p.label) + "</b><small>" + esc(p.protocol) + "</small></span></button>";
    }).join("");

    Array.prototype.forEach.call(grid.querySelectorAll(".preset-btn"), function (b) {
      b.onclick = function () {
        addPreset(PRESETS[Number(b.dataset.preset)]);
      };
    });
  }

  async function addPreset(pr) {
    var cfg = MPA.state.cfg || {};
    cfg.providers = cfg.providers || [];
    var existingIdx = cfg.providers.findIndex(function (x) { return x.id === pr.id; });
    if (existingIdx >= 0) {
      $("preset-panel").hidden = true;
      var wrap = $("provider-list");
      var el = wrap.querySelector('.list-row[data-i="' + existingIdx + '"]');
      if (el) {
        P.open[existingIdx] = true;
        el.classList.add("open");
        var body = wrap.querySelector('.expand[data-i="' + existingIdx + '"]');
        if (body) body.style.display = "";
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      MPA.toast(pr.label + " 已在列表中");
      return;
    }
    cfg.providers.push({
      id: pr.id, protocol: pr.protocol, baseUrl: "", apiKeyEnv: "",
      models: pr.models, keys: [], keyStrategy: "order", enabled: true,
      tags: (pr.tags || []).slice()
    });
    $("preset-panel").hidden = true;
    try {
      await MPA.saveConfig(cfg);
      renderProvidersView();
      var wrap2 = $("provider-list");
      var el2 = wrap2.querySelector('.list-row[data-i="' + (cfg.providers.length - 1) + '"]');
      if (el2) {
        P.open[cfg.providers.length - 1] = true;
        el2.classList.add("open");
        el2.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      MPA.toast("已添加 " + pr.label + "，填好 Key 后点击保存");
    } catch (e) { MPA.toast(e.message, true); }
  }

  function collectProviders() {
    var cfg = MPA.state.cfg || {};
    var list = cfg.providers || [];
    var wrap = $("provider-list");
    var renderedRows = wrap.querySelectorAll(".list-row");
    var renderedIdx = {};
    var out = Array.prototype.map.call(renderedRows, function (el) {
      var i = Number(el.dataset.i);
      renderedIdx[i] = true;
      var old = list[i] || {};
      var body = wrap.querySelector('.expand[data-i="' + i + '"]');
      var modelsRaw = body.querySelector(".p-models").value.trim();
      var keys = body.querySelector(".p-keys").value.split("\n").map(function (s) { return s.trim(); }).filter(Boolean);
      var row = {
        id: body.querySelector(".p-id").value.trim(),
        protocol: body.querySelector(".p-protocol").value,
        keyStrategy: body.querySelector(".p-strategy").value,
        enabled: el.querySelector(".p-enabled").checked,
        baseUrl: body.querySelector(".p-base").value.trim(),
        apiKeyEnv: body.querySelector(".p-envkey").value.trim(),
        models: modelsRaw === "*" ? "*" : modelsRaw.split(",").map(function (s) { return s.trim(); }).filter(Boolean),
        keys: keys,
        keyless: !!body.querySelector(".p-keyless").checked,
        tags: (body.querySelector(".p-tags") ? body.querySelector(".p-tags").value : "").split(/[,，、\n]/).map(function (s) { return s.trim(); }).filter(Boolean)
      };
      Object.keys(old).forEach(function (k) {
        if (["id", "protocol", "keyStrategy", "enabled", "baseUrl", "apiKeyEnv", "models", "keys", "keyless", "tags"].indexOf(k) < 0) row[k] = old[k];
      });
      if (!row.baseUrl) delete row.baseUrl;
      if (!row.apiKeyEnv) delete row.apiKeyEnv;
      if (!row.keyless) delete row.keyless;
      if (!row.tags.length) delete row.tags;
      return row;
    });
    var kept = list.filter(function (_, i) { return !renderedIdx[i]; });
    cfg.providers = out.concat(kept);
  }

  async function saveProviders() {
    try {
      collectProviders();
      await MPA.saveConfig(MPA.state.cfg);
      MPA.toast("供应商已保存");
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function deleteProvider(i) {
    var cfg = MPA.state.cfg || {};
    if (!cfg.providers || !cfg.providers[i]) return;
    if (!confirm("删除供应商 " + cfg.providers[i].id + "？")) return;
    cfg.providers.splice(i, 1);
    delete P.open[i];
    try {
      await MPA.saveConfig(cfg);
      renderProvidersView();
    } catch (e) { MPA.toast(e.message, true); }
  }

  /* ============================== 2. 路由 ============================== */

  var R = { day: null, days: [], stats: null, events: [] };

  function renderRoutingView() {
    var root = $("view-routing");
    if (!root) return;
    root.innerHTML =
      '<div class="page-head">' +
        "<div><h1>路由</h1><p>实时 · 网关正在做的决定。带 <span class=\"mono\">X-Magpie-Session</span> 的请求会记录路由追踪。</p></div>" +
        '<div class="right"><button class="btn ghost sm" id="btn-refresh-routing">刷新</button></div>' +
      "</div>" +
      '<div class="panel tight">' +
        '<div class="panel-head"><h2>当日流向</h2><span class="sub" id="route-day-sub"></span>' +
          '<div class="right"><div class="seg" id="route-day-seg"></div></div>' +
        "</div>" +
        '<div class="stats" id="route-kpis"></div>' +
        '<div class="flow-wrap" id="route-flow"></div>' +
      "</div>" +
      '<div class="panel tight">' +
        '<div class="panel-head"><h2>最近路由决定</h2><span class="sub" id="route-count"></span></div>' +
        '<div class="table-wrap" id="route-table"></div>' +
      "</div>" +
      '<div class="panel">' +
        '<div class="panel-head"><h2>当前路由组与规则</h2><span class="sub">在「路由组」页编辑</span></div>' +
        '<div id="route-rules"></div>' +
      "</div>";

    $("btn-refresh-routing").onclick = function () { loadRouting(); };
    loadRouting();
  }

  async function loadRouting() {
    try {
      var stats = await MPA.api("/admin/api/routes/stats?days=7");
      var rt = await MPA.api("/admin/api/routes?limit=100");
      R.stats = stats;
      R.days = stats.days || [];
      R.day = stats.day;
      R.events = rt.routes || [];
      // 默认选中“今天”；若今天无数据，则回退到最近有数据的一天
      if (!(stats.flows || []).length && Array.isArray(stats.daySummary)) {
        var withData = stats.daySummary.filter(function (x) { return Number(x.requests || 0) > 0; });
        if (withData.length) {
          var latest = withData[withData.length - 1].day;
          if (latest && latest !== R.day) {
            try {
              var s2 = await MPA.api("/admin/api/routes/stats?days=7&day=" + encodeURIComponent(latest));
              R.stats = s2;
              R.day = s2.day || latest;
            } catch (e2) {}
          }
        }
      }
    } catch (e) {
      R.events = R.events || [];
    }
    renderDaySeg();
    renderFlow();
    renderRouteTable();
    renderRouteRules();
  }

  async function fetchStats(day) {
    R.day = day;
    try {
      var q = "/admin/api/routes/stats?days=7" + (day ? "&day=" + encodeURIComponent(day) : "");
      R.stats = await MPA.api(q);
      renderDaySeg();
      renderFlow();
    } catch (e) { MPA.toast(e.message, true); }
  }

  function renderDaySeg() {
    var seg = $("route-day-seg");
    if (!seg) return;
    seg.innerHTML = R.days.map(function (d) {
      var label = d.slice(5);
      return '<button data-day="' + esc(d) + '" class="' + (d === R.day ? "on" : "") + '">' + esc(label) + "</button>";
    }).join("");
    Array.prototype.forEach.call(seg.querySelectorAll("button"), function (b) {
      b.onclick = function () { fetchStats(b.dataset.day); };
    });
  }

  function renderFlow() {
    var flows = (R.stats && R.stats.flows) || [];
    var sub = $("route-day-sub");
    if (sub) sub.textContent = R.day ? "日期 " + R.day : "";

    var req = flows.reduce(function (s, f) { return s + (f.count || 0); }, 0);
    var err = flows.reduce(function (s, f) { return s + (f.errors || 0); }, 0);
    var ok = flows.reduce(function (s, f) { return s + (f.ok || 0); }, 0);

    var kpis = $("route-kpis");
    if (kpis) {
      kpis.innerHTML =
        '<div class="kpi"><div class="v">' + MPA.fmtNum(req) + "</div><div class=\"k\">当日请求</div></div>" +
        '<div class="kpi"><div class="v green">' + MPA.fmtNum(ok) + "</div><div class=\"k\">成功</div></div>" +
        '<div class="kpi"><div class="v red">' + MPA.fmtNum(err) + "</div><div class=\"k\">错误</div></div>";
    }

    var wrap = $("route-flow");
    if (!wrap) return;
    if (!flows.length) {
      wrap.innerHTML = '<div class="empty">当日还没有路由记录。请求时带上 X-Magpie-Session 头即可在这里看到流向。</div>';
      return;
    }

    var leftNodes = [];
    var rightNodes = [];
    flows.forEach(function (f) {
      if (leftNodes.indexOf(f.from) < 0) leftNodes.push(f.from);
      var rk = f.provider + "/" + MPA.shortModel(f.model);
      if (rightNodes.indexOf(rk) < 0) rightNodes.push(rk);
    });

    var LY = {}, RY = {};
    leftNodes.forEach(function (n, i) { LY[n] = 30 + i * 52; });
    rightNodes.forEach(function (n, i) { RY[n] = 30 + i * 52; });

    var max = Math.max.apply(null, flows.map(function (f) { return f.count || 1; }).concat([1]));
    var W = 1000, H = Math.max(leftNodes.length, rightNodes.length) * 52 + 40;
    var LX = 150, RX = 700, X1 = 160, X2 = 685;
    function nodeLabel(n) { return String(n).length > 22 ? MPA.shortModel(n) : n; }

    var edges = flows.map(function (f, idx) {
      var rk = f.provider + "/" + MPA.shortModel(f.model);
      var y1 = LY[f.from], y2 = RY[rk];
      var w = 1 + (f.count || 1) / max * 5;
      var mx = (X1 + X2) / 2, my = (y1 + y2) / 2 - 4 - (idx % 3) * 9;
      return '<path d="M' + X1 + " " + y1 + " C " + (X1 + 90) + " " + y1 + ", " + (X2 - 90) + " " + y2 + ", " + X2 + " " + y2 +
        '" stroke="var(--accent)" stroke-width="' + w + '" fill="none" opacity="0.45"><title>' + esc(f.from + " → " + rk + " · " + f.count + " 次") + "</title></path>" +
        '<text x="' + mx + '" y="' + my + '" text-anchor="middle" class="mono" font-size="11" fill="var(--muted)">' +
        esc(f.count) + "</text>";
    }).join("");

    var ln = leftNodes.map(function (n) {
      return '<text x="' + LX + '" y="' + (LY[n] + 4) + '" text-anchor="end" font-size="12"><title>' + esc(n) + "</title>" + esc(nodeLabel(n)) + "</text>";
    }).join("");
    var rn = rightNodes.map(function (n) {
      return '<text x="' + RX + '" y="' + (RY[n] + 4) + '" font-size="12"><title>' + esc(n) + "</title>" + esc(MPA.shortModel(n)) + "</text>";
    }).join("");

    wrap.innerHTML = '<svg viewBox="0 0 ' + W + " " + H + '" width="100%" role="img" aria-label="路由流向">' + ln + rn + edges + "</svg>";
  }

  function renderAttempts(attempts, status) {
    if (!attempts || !attempts.length) return '<span class="pill green">一次成功</span>';
    return attempts.map(function (a) {
      var tag = a.status ? "HTTP " + a.status : (a.error ? "error" : "失败");
      var keyIdx = a.keyIdx != null ? "Key#" + a.keyIdx + " " : "";
      return '<span class="pill amber">' + esc(keyIdx + tag) + "</span>";
    }).join(" → ") + ' <span class="pill green">→ 成功</span>';
  }

  function renderRouteTable() {
    var rows = R.events;
    var countEl = $("route-count");
    if (countEl) countEl.textContent = rows.length ? "最近 " + rows.length + " 条" : "";
    var t = $("route-table");
    if (!t) return;
    if (!rows.length) {
      t.innerHTML = '<div class="empty">还没有路由记录。请求时带上 <span class="mono">X-Magpie-Session</span> 头即可在这里看到决策与重试过程。</div>';
      return;
    }
    t.innerHTML = "<table><thead><tr><th>时间</th><th>会话</th><th>请求模型</th><th>类别</th><th>实际路由</th><th>尝试</th></tr></thead><tbody>" +
      rows.map(function (r) {
        var attempts = r.attempts;
        if (typeof attempts === "string") {
          try { attempts = JSON.parse(attempts); } catch (e) { attempts = null; }
        }
        return "<tr>" +
          "<td>" + esc(MPA.fmtTime(r.ts)) + "</td>" +
          "<td>" + (r.session ? '<span class="mono">' + esc(MPA.shortSession(String(r.session), 22)) + "</span>" : "-") + "</td>" +
          "<td>" + esc(r.requested_model || "-") + "</td>" +
          "<td>" + (r.category ? pill("accent", r.category) : "-") + "</td>" +
          "<td><div>" + esc(MPA.shortModel(r.model)) + '</div><div class="sub">' + esc((r.provider || "") + "/" + (r.model || "")) + "</div></td>" +
          "<td>" + renderAttempts(attempts) + "</td></tr>";
      }).join("") + "</tbody></table>";
  }

  function renderRouteRules() {
    var el = $("route-rules");
    if (!el) return;
    var cfg = MPA.state.cfg || {};
    var groups = (cfg.routes && cfg.routes.groups) || {};
    var names = Object.keys(groups);
    if (!names.length) { el.innerHTML = '<div class="empty">暂无路由组</div>'; return; }
    el.innerHTML = names.map(function (n) {
      return '<div class="rule-card"><div class="rule-head"><b>' + esc(n) + "</b>" +
        pill("accent", groupMode(groups[n])) + "</div>" + groupSummaryHtml(groups[n]) + "</div>";
    }).join("");
  }

  /* ============================== 3. 路由组 ============================== */

  var G = { open: {}, edit: {} };
  var GROUP_MODES = [["fallback", "fallback 回退"], ["weighted", "weighted 灰度"], ["round_robin", "round_robin 轮询"], ["pace", "pace 节奏"], ["smart", "smart 意图分类"]];

  function defaultGroup(mode) {
    if (mode === "weighted") return { mode: "weighted", targets: [{ target: "x", weight: 1 }, { target: "y", weight: 1 }] };
    if (mode === "smart") return { mode: "smart", classifier: "", categories: { default: "x" } };
    return { mode: mode, targets: ["x", "y"] };
  }

  function renderGroupsView() {
    var root = $("view-groups");
    if (!root) return;
    root.innerHTML =
      '<div class="page-head">' +
        "<div><h1>路由组</h1><p>fallback 回退、weighted 灰度、round_robin 轮询、pace 节奏、smart 意图分类。</p></div>" +
        '<div class="right">' +
          '<input id="new-group-name" placeholder="组名，如 fast" />' +
          '<select id="new-group-mode">' +
            GROUP_MODES.map(function (m) { return '<option value="' + m[0] + '">' + m[1] + "</option>"; }).join("") +
          "</select>" +
          '<button class="btn ghost" id="btn-new-group">新建路由组</button>' +
          '<button class="btn primary" id="btn-save-groups">保存路由组</button>' +
        "</div>" +
      "</div>" +
      '<div class="card-grid" id="group-grid"></div>' +
      '<details class="panel" id="routes-details">' +
        '<summary>完整 routes JSON（高级用户）</summary>' +
        '<textarea id="routes-json" spellcheck="false" style="min-height:320px;margin-top:10px"></textarea>' +
        '<div class="form-actions">' +
          '<button class="btn primary sm" id="btn-save-routes-json">保存 JSON</button>' +
          '<button class="btn ghost sm" id="btn-reload-routes">重新加载</button>' +
        "</div>" +
      "</details>";

    $("btn-save-groups").onclick = function () { saveGroups(); };
    $("btn-new-group").onclick = function () { newGroup(); };
    $("btn-save-routes-json").onclick = saveRoutesJson;
    $("btn-reload-routes").onclick = function () { renderGroupsView(); };

    renderGroupCards();
    loadRoutesJson();
  }

  function renderGroupCards() {
    var cfg = MPA.state.cfg || {};
    var groups = (cfg.routes && cfg.routes.groups) || {};
    var names = Object.keys(groups);
    var grid = $("group-grid");
    if (!grid) return;
    if (!names.length) {
      grid.innerHTML = '<div class="empty">暂无路由组，在上方输入组名并选择模式新建。</div>';
      return;
    }
    grid.innerHTML = names.map(function (n) { return groupCardHtml(n, groups[n]); }).join("");

    Array.prototype.forEach.call(grid.querySelectorAll(".card"), function (card) {
      var name = card.dataset.name;
      var g = groups[name];
      var sw = card.querySelector(".g-enabled");
      if (sw) sw.onchange = function () {
        g.enabled = sw.checked;
        saveGroups("已保存");
      };
      var editBtn = card.querySelector(".btn-edit-group");
      if (editBtn) editBtn.onclick = function () {
        G.edit[name] = !G.edit[name];
        var body = card.querySelector(".g-edit");
        if (body) body.style.display = G.edit[name] ? "" : "none";
      };
      var delBtn = card.querySelector(".btn-del-group");
      if (delBtn) delBtn.onclick = function () { deleteGroup(name); };
      var saveBtn = card.querySelector(".btn-save-group");
      if (saveBtn) saveBtn.onclick = function () { saveGroupJson(name, card); };
    });
  }

  function groupCardHtml(name, g) {
    var mode = groupMode(g);
    var enabled = g.enabled !== false;
    var editing = !!G.edit[name];
    return '<div class="card" data-name="' + esc(name) + '">' +
      '<div class="panel-head"><h2>' + esc(name) + "</h2>" + pill("accent", mode) +
        '<div class="right"><label class="switch"><input type="checkbox" class="g-enabled" ' + (enabled ? "checked" : "") + " /><i></i></label></div>" +
      "</div>" +
      groupSummaryHtml(g) +
      '<div class="form-actions">' +
        '<button class="btn ghost sm btn-edit-group">编辑 JSON</button>' +
        '<button class="btn danger sm btn-del-group">删除</button>' +
      "</div>" +
      '<div class="expand g-edit" style="display:' + (editing ? "" : "none") + '">' +
        '<textarea class="g-json" spellcheck="false" style="min-height:160px">' + esc(JSON.stringify(g, null, 2)) + "</textarea>" +
        '<div class="form-actions"><button class="btn primary sm btn-save-group">保存此组</button></div>' +
      "</div>" +
    "</div>";
  }

  async function newGroup() {
    var nameEl = $("new-group-name");
    var modeEl = $("new-group-mode");
    var name = (nameEl.value || "").trim();
    if (!name) { MPA.toast("请输入组名", true); return; }
    var cfg = MPA.state.cfg || {};
    cfg.routes = cfg.routes || {};
    cfg.routes.groups = cfg.routes.groups || {};
    if (cfg.routes.groups[name] !== undefined) { MPA.toast("组名已存在", true); return; }
    cfg.routes.groups[name] = defaultGroup(modeEl.value);
    try {
      await MPA.saveConfig(cfg);
      nameEl.value = "";
      renderGroupsView();
      MPA.toast("已新建路由组 " + name);
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function deleteGroup(name) {
    var cfg = MPA.state.cfg || {};
    if (!confirm("确定删除路由组 " + name + "？")) return;
    delete cfg.routes.groups[name];
    delete G.edit[name];
    try {
      await MPA.saveConfig(cfg);
      renderGroupsView();
      MPA.toast("已删除路由组 " + name);
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function saveGroupJson(name, card) {
    var cfg = MPA.state.cfg || {};
    var ta = card.querySelector(".g-json");
    var parsed;
    try { parsed = JSON.parse(ta.value); }
    catch (e) { MPA.toast("JSON 无效：" + e.message, true); return; }
    cfg.routes.groups[name] = parsed;
    try {
      await MPA.saveConfig(cfg);
      MPA.toast("已保存 " + name);
      renderGroupsView();
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function saveGroups(msg) {
    try {
      await MPA.saveConfig(MPA.state.cfg);
      MPA.toast(msg || "路由组已保存");
    } catch (e) { MPA.toast(e.message, true); }
  }

  function loadRoutesJson() {
    var cfg = MPA.state.cfg || {};
    var ta = $("routes-json");
    if (ta) ta.value = JSON.stringify(cfg.routes || {}, null, 2);
  }

  async function saveRoutesJson() {
    var ta = $("routes-json");
    var parsed;
    try { parsed = JSON.parse(ta.value); }
    catch (e) { MPA.toast("JSON 无效：" + e.message, true); return; }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsed.groups = parsed.groups || {};
    var cfg = MPA.state.cfg || {};
    cfg.routes = parsed;
    try {
      await MPA.saveConfig(cfg);
      MPA.toast("路由 JSON 已保存");
      renderGroupsView();
    } catch (e) { MPA.toast(e.message, true); }
  }

  /* ============================== 4. 网关 ============================== */

  var GW = { status: null };

  function renderGatewayView() {
    var root = $("view-gateway");
    if (!root) return;
    root.innerHTML =
      '<div class="page-head">' +
        "<div><h1>网关</h1><p>网关密钥分发给 Agent 与同事；上游供应商 Key 不暴露给调用方。</p></div>" +
        '<div class="right"><button class="btn ghost sm" id="btn-refresh-gateway">刷新</button></div>' +
      "</div>" +
      '<div class="stats" id="gw-status-kpis"></div>' +
      '<div class="grid-2">' +
        '<div class="panel" id="gw-lan-panel"></div>' +
        '<div class="panel" id="gw-endpoint-panel"></div>' +
      "</div>" +
      '<div class="panel" id="gw-models-panel"></div>' +
      '<div class="panel-head" style="padding:2px 2px 10px"><h2 style="font-size:13.5px;margin:0">网关密钥</h2><span class="sub" id="key-count"></span></div>' +
      '<div id="key-list"></div>' +
      '<div class="panel">' +
        '<div class="panel-head"><h2>新建密钥</h2></div>' +
        '<div class="form-grid wide">' +
          '<div><label class="fld">名称</label><input id="new-key-name" placeholder="例如 claude-code" /></div>' +
          '<div><label class="fld">允许的模型（逗号分隔，* 不限）</label><input id="new-key-models" value="*" /></div>' +
          '<div><label class="fld">消费上限 USD（留空不限）</label><input id="new-key-spend" type="number" step="0.01" placeholder="5" /></div>' +
          '<div><label class="fld">过期时间（留空不过期）</label><input id="new-key-exp" placeholder="2027-01-01" /></div>' +
        "</div>" +
        '<div class="form-actions"><button class="btn primary" id="btn-new-key">生成密钥</button></div>' +
      "</div>";

    $("btn-refresh-gateway").onclick = function () { loadGateway(); };
    $("btn-new-key").onclick = newKey;
    loadGateway();
  }

  async function loadGateway() {
    try {
      GW.status = await MPA.api("/admin/api/gateway/status");
    } catch (e) { GW.status = null; }
    renderGwStatus();
    renderGwLan();
    renderGwEndpoints();
    renderGwModels();
    renderKeys();
  }

  function renderGwStatus() {
    var s = GW.status || {};
    var kpis = $("gw-status-kpis");
    if (!kpis) return;
    var kv = s.kvOk !== false, db = s.dbOk !== false;
    var prov = s.providers || { total: 0, enabled: 0, ready: 0 };
    var keys = s.keys || { total: 0, enabled: 0 };
    kpis.innerHTML =
      '<div class="kpi"><div class="v">' + (kv && db ? pill("green", "运行中") : pill("red", "异常")) + "</div><div class=\"k\">版本 " + esc(s.version || "-") + "</div></div>" +
      '<div class="kpi"><div class="v">' + esc(s.host || "-") + "</div><div class=\"k\">" + esc(s.baseUrl || "") + "</div></div>" +
      '<div class="kpi"><div class="v">' + pill(kv ? "green" : "red", "KV") + " " + pill(db ? "green" : "red", "D1") + "</div><div class=\"k\">存储状态</div></div>" +
      '<div class="kpi"><div class="v">' + esc(prov.enabled) + "/" + esc(prov.ready) + "/" + esc(prov.total) + "</div><div class=\"k\">供应商 启用/就绪/总数</div></div>" +
      '<div class="kpi"><div class="v">' + esc((s.groups || []).length) + "</div><div class=\"k\">路由组</div></div>" +
      '<div class="kpi"><div class="v">' + esc(keys.enabled) + "/" + esc(keys.total) + "</div><div class=\"k\">密钥 启用/总数</div></div>" +
      '<div class="kpi"><div class="v">' + esc(MPA.fmtTime(Date.now())) + "</div><div class=\"k\">当前时间</div></div>";
  }

  function renderGwLan() {
    var panel = $("gw-lan-panel");
    if (!panel) return;
    var s = GW.status || {};
    var lan = s.lan || {};
    var cfg = MPA.state.cfg || {};
    var net = (cfg.settings && cfg.settings.network) || {};
    var on = net.lanShare === true;
    panel.innerHTML =
      '<div class="panel-head"><h2>局域网共享</h2><span class="sub">局域网 / 自托管接入</span></div>' +
      '<div class="rule-line">' +
        '<span class="pill ' + (lan.enabled ? "green" : "") + '">' + (lan.enabled ? "已启用" : "未启用") + "</span>" +
        '<span class="sub" style="margin-left:8px">' + esc(lan.shareUrl || s.baseUrl || "") + "</span>" +
      "</div>" +
      '<div class="rule-line muted">' + esc(lan.note || "云端 Worker 无局域网地址；局域网共享需自托管引擎。") + "</div>" +
      '<div class="check-row" style="margin-top:10px"><label class="switch"><input type="checkbox" id="gw-lan-share" ' + (on ? "checked" : "") + ' /><i></i></label>开启局域网共享（写入网络设置）</div>';
    $("gw-lan-share").onchange = function (e) {
      MPA.api("/admin/api/settings", {
        method: "PUT",
        body: { section: "network", value: { lanShare: e.target.checked } }
      }).then(function () { return MPA.refreshConfig(); })
        .then(function () { MPA.toast("局域网共享设置已保存"); })
        .catch(function (err) { MPA.toast(err.message, true); });
    };
  }

  function renderGwEndpoints() {
    var panel = $("gw-endpoint-panel");
    if (!panel) return;
    var s = GW.status || {};
    var base = s.baseUrl || (typeof location !== "undefined" ? location.origin : "");
    var eps = (s.endpoints && s.endpoints.length) ? s.endpoints : [
      { proto: "OpenAI 兼容", url: base + "/v1" },
      { proto: "Anthropic", url: base },
      { proto: "Google Gemini", url: base + "/v1beta" },
      { proto: "Ollama 兼容", url: base }
    ];
    var cfg = MPA.state.cfg || {};
    var key = (cfg.keys && cfg.keys[0] && cfg.keys[0].key) || "YOUR_GATEWAY_KEY";
    panel.innerHTML =
      '<div class="panel-head"><h2>接入地址</h2><span class="sub">同一个网关，兼容四种协议</span></div>' +
      eps.map(function (e) {
        return '<div class="endpoint-row"><span class="proto">' + esc(e.proto) + "</span><code>" + esc(e.url) + "</code>" +
          '<button class="icon-btn copy-ep" data-u="' + esc(e.url) + '" title="复制">' +
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg></button></div>';
      }).join("") +
      '<div style="height:10px"></div>' +
      '<div class="code-block" id="curl-block"></div>';

    Array.prototype.forEach.call(panel.querySelectorAll(".copy-ep"), function (b) {
      b.onclick = function () { MPA.copyText(b.dataset.u, "地址 "); };
    });
    var curl = $("curl-block");
    if (curl) {
      curl.textContent =
        "curl " + base + "/v1/chat/completions \\\n" +
        '  -H "Authorization: Bearer ' + key + '" \\\n' +
        '  -H "Content-Type: application/json" \\\n' +
        "  -d '{\"model\":\"fast\",\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}'";
    }
  }

  function renderGwModels() {
    var panel = $("gw-models-panel");
    if (!panel) return;
    var s = GW.status || {};
    var models = s.models || [];
    var modelList = s.modelList || [];
    var groups = models.filter(function (m) { return m.kind === "group"; });
    var aliases = models.filter(function (m) { return m.kind === "alias"; });
    var plain = models.filter(function (m) { return m.kind !== "group" && m.kind !== "alias"; });
    function chips(list, label) {
      if (!list.length) return "";
      return '<div class="rule-line"><b>' + label + "</b></div>" +
        '<div class="chips">' + list.map(function (m) {
          var detail = m.models && m.models.length ? " · " + m.models.length + " 模型" : "";
          return '<span class="group-chip"><b>' + esc(m.id) + "</b><span class=\"sub\">" + esc(detail) + "</span></span>";
        }).join("") + "</div>";
    }
    panel.innerHTML =
      '<div class="panel-head"><h2>模型清单</h2><span class="sub">路由组 / 别名 / 上游模型</span>' +
        '<div class="right"><button class="btn ghost sm" id="btn-copy-models">复制全部</button></div>' +
      "</div>" +
      chips(groups, "路由组") + chips(aliases, "别名") + chips(plain, "模型") +
      (models.length ? "" : '<div class="empty">暂无模型清单</div>');
    var cp = $("btn-copy-models");
    if (cp) cp.onclick = function () { MPA.copyText(modelList.join("\n"), "模型清单 "); };
  }

  function keyStatus(k) {
    if (k.enabled === false) return pill("", "已停用");
    if (k.expiresAt && new Date(k.expiresAt).getTime() < Date.now()) return pill("red", "已过期");
    if (k.maxSpendUSD != null) return pill("amber", "限额 $" + k.maxSpendUSD);
    return pill("green", "启用中");
  }

  function renderKeys() {
    var cfg = MPA.state.cfg || {};
    var list = cfg.keys || [];
    var countEl = $("key-count");
    if (countEl) countEl.textContent = list.length + " 把";
    var wrap = $("key-list");
    if (!wrap) return;
    if (!list.length) { wrap.innerHTML = '<div class="panel empty">暂无网关密钥</div>'; return; }

    wrap.innerHTML = list.map(function (k, i) {
      var models = k.models || ["*"];
      return '<div class="key-card" data-i="' + i + '">' +
        '<div class="key-top">' +
          '<span class="nm">' + esc(k.name) + "</span>" +
          keyStatus(k) +
          '<div class="key-val"><code>' + esc(k.key) + "</code>" +
            '<button class="icon-btn btn-copy-key" title="复制密钥">' +
            '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg></button>' +
          "</div>" +
          '<button class="btn ghost sm btn-rotate-key" title="生成新密钥值，保留名称、限额和用量记录">轮换</button>' +
          '<button class="btn ghost sm btn-edit-key">编辑</button>' +
          '<button class="btn danger sm btn-del-key">删除</button>' +
        "</div>" +
        '<div class="key-meta">' +
          '<span class="pill">' + (models.indexOf("*") >= 0 ? "全部模型" : models.length + " 个模型") + "</span>" +
          (k.expiresAt ? '<span class="pill">过期 ' + esc(new Date(k.expiresAt).toLocaleDateString()) + "</span>" : '<span class="pill">永不过期</span>') +
          (k.id ? '<span class="pill mono">' + esc(k.id) + "</span>" : "") +
        "</div>" +
        '<div class="key-edit">' +
          '<div class="form-grid wide">' +
            '<div><label class="fld">名称</label><input class="k-name" value="' + esc(k.name) + '" /></div>' +
            '<div style="grid-column:1/-1"><label class="fld">模型白名单（逗号分隔）</label><input class="k-models" value="' + esc(models.join(", ")) + '" /></div>' +
            '<div><label class="fld">消费上限 USD</label><input class="k-spend" type="number" step="0.01" value="' + esc(k.maxSpendUSD == null ? "" : k.maxSpendUSD) + '" placeholder="不限" /></div>' +
            '<div><label class="fld">过期时间</label><input class="k-exp" value="' + esc(k.expiresAt || "") + '" placeholder="2027-01-01T00:00:00Z" /></div>' +
            '<div class="check-row"><label class="switch"><input type="checkbox" class="k-enabled" ' + (k.enabled !== false ? "checked" : "") + " /><i></i></label>启用</div>" +
          "</div>" +
          '<div style="margin-top:10px;display:flex;gap:8px"><button class="btn primary sm btn-save-key">保存此密钥</button></div>' +
        "</div>" +
      "</div>";
    }).join("");

    Array.prototype.forEach.call(wrap.querySelectorAll(".key-card"), function (el) {
      var i = Number(el.dataset.i);
      var k = cfg.keys[i];
      el.querySelector(".btn-copy-key").onclick = function () { MPA.copyText(k.key, "密钥 "); };
      el.querySelector(".btn-edit-key").onclick = function () { el.classList.toggle("editing"); };
      el.querySelector(".btn-rotate-key").onclick = function () { rotateKey(k); };
      el.querySelector(".btn-del-key").onclick = function () { deleteKey(k); };
      el.querySelector(".btn-save-key").onclick = function () { saveKey(i, el); };
    });
  }

  async function newKey() {
    var nameEl = $("new-key-name"), modelsEl = $("new-key-models"), spendEl = $("new-key-spend"), expEl = $("new-key-exp");
    var name = nameEl.value.trim() || "key";
    var models = modelsEl.value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    var spend = spendEl.value.trim();
    var exp = expEl.value.trim();
    var expiresAt = null;
    if (exp) {
      var d = new Date(exp);
      if (isNaN(d.getTime())) { MPA.toast("过期时间格式无效", true); return; }
      expiresAt = d.toISOString();
    }
    try {
      await MPA.api("/admin/api/keys", {
        method: "POST",
        body: { name: name, models: models, maxSpendUSD: spend === "" ? null : Number(spend), expiresAt: expiresAt }
      });
      nameEl.value = ""; spendEl.value = ""; expEl.value = "";
      await MPA.refreshConfig();
      renderGatewayView();
      MPA.toast("已生成密钥");
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function rotateKey(k) {
    if (!confirm("轮换密钥 " + k.name + "？旧值立即失效，需要更新所有客户端。")) return;
    try {
      await MPA.api("/admin/api/keys/" + encodeURIComponent(k.id) + "/rotate", { method: "POST" });
      await MPA.refreshConfig();
      renderGatewayView();
      MPA.toast("密钥已轮换，请更新客户端");
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function deleteKey(k) {
    if (!confirm("确定删除密钥 " + k.name + "？")) return;
    try {
      await MPA.api("/admin/api/keys/" + encodeURIComponent(k.id), { method: "DELETE" });
      await MPA.refreshConfig();
      renderGatewayView();
      MPA.toast("已删除");
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function saveKey(i, el) {
    var cfg = MPA.state.cfg || {};
    var k = cfg.keys[i];
    if (!k) return;
    k.name = el.querySelector(".k-name").value.trim() || k.name;
    k.models = el.querySelector(".k-models").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    var spend = el.querySelector(".k-spend").value.trim();
    if (spend === "") delete k.maxSpendUSD; else k.maxSpendUSD = Number(spend);
    var exp = el.querySelector(".k-exp").value.trim();
    if (exp === "") delete k.expiresAt;
    else {
      var d = new Date(exp);
      if (isNaN(d.getTime())) { MPA.toast("过期时间格式无效", true); return; }
      k.expiresAt = d.toISOString();
    }
    k.enabled = el.querySelector(".k-enabled").checked;
    try {
      await MPA.saveConfig(cfg);
      MPA.toast("密钥已保存");
      renderKeys();
    } catch (e) { MPA.toast(e.message, true); }
  }

  /* ============================== 注册视图 ============================== */

  MPA.registerView("providers", { show: renderProvidersView });
  MPA.registerView("routing", { show: renderRoutingView });
  MPA.registerView("groups", { show: renderGroupsView });
  MPA.registerView("gateway", { show: renderGatewayView });
})();

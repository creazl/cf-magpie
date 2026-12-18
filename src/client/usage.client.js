/*!
 * cf-magpie 观测模块前端：usage（概览 / 请求 / 会话 / 上下文）与 redaction（脱敏）
 * 纯浏览器经典脚本（IIFE，无 import/export），由 admin.js 以文本模块在
 * /admin/assets/usage.js 提供。数据全部通过 MPA.api(...) 实时获取，不造假数据。
 */
(function () {
  "use strict";

  if (!window.MPA) return;
  var MPA = window.MPA;

  // ---------------- 模块状态 ----------------
  var days = 7;
  var reqF = { status: "all", key: "all", agent: "all", model: "", q: "" };
  var ovMetric = "total_tokens";
  var reqMetric = "total_tokens";

  var ovCache = null;
  var reqCache = null;
  var heatCache = null;
  var sessCache = null;
  var ctxCache = null;
  var agentNames = [];
  var detailSessionId = null;
  var currentSub = "overview";
  var showSeq = 0;
  var qTimer = null;

  var redaction = { enabled: true, rules: [] };

  // ---------------- 基础工具 ----------------
  function $(id) { return document.getElementById(id); }
  function esc(v) { return MPA.esc(v == null ? "" : v); }
  function fmtNum(n) { return MPA.fmtNum(Number(n) || 0); }
  function fmtMoney(n) { return MPA.fmtMoney(Number(n) || 0); }
  function fmtTime(ts) { return MPA.fmtTime(ts); }
  function shortModel(m) { return MPA.shortModel(m); }
  function shortSession(s) { return MPA.shortSession(s, 24); }

  function qs(params) {
    var parts = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v === "" || v == null) return;
      parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(v));
    });
    return parts.length ? "?" + parts.join("&") : "";
  }

  function kpi(v, k, d, cls) {
    return '<div class="kpi ' + (cls || "") + '"><div class="v">' + esc(v) + '</div>' +
      '<div class="k">' + esc(k) + '</div><div class="d">' + esc(d) + '</div></div>';
  }

  var METRICS = [
    ["total_tokens", "Token"],
    ["cache_read_tokens", "缓存读取"],
    ["reasoning_tokens", "推理"],
    ["requests", "调用次数"],
    ["cost_usd", "费用"]
  ];
  function metricButtons(active) {
    return METRICS.map(function (m) {
      return '<button data-metric="' + m[0] + '" class="' + (m[0] === active ? "on" : "") + '">' + m[1] + "</button>";
    }).join("");
  }
  function metricValue(d, m) { return Number(d[m] || 0); }

  // ---------------- 页头 ----------------
  function renderHead(root) {
    root.innerHTML =
      '<div class="page-head">' +
        '<div><h1>用量</h1><p>按 Agent、模型、供应商与网关密钥统计的请求、Token、费用与速度。</p></div>' +
        '<div class="right">' +
          '<div class="seg" id="usage-days-seg">' +
            '<button data-days="1">今天</button>' +
            '<button data-days="7">7 天</button>' +
            '<button data-days="30">30 天</button>' +
          '</div>' +
          '<button class="btn ghost sm" id="usage-refresh">刷新</button>' +
          '<button class="btn danger sm" id="usage-clear">清除用量…</button>' +
        '</div>' +
      '</div>' +
      '<div id="usage-body"></div>';

    var seg = $("usage-days-seg");
    seg.querySelectorAll("button").forEach(function (b) {
      b.classList.toggle("on", Number(b.dataset.days) === days);
      b.onclick = function () {
        days = Number(b.dataset.days);
        seg.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
        reloadCurrent();
      };
    });
    $("usage-refresh").onclick = function () { reloadCurrent(); MPA.toast("已刷新"); };
    $("usage-clear").onclick = async function () {
      if (!confirm("清除全部用量和路由记录？此操作无法撤销。")) return;
      try {
        await MPA.api("/admin/api/usage", { method: "DELETE" });
        ovCache = reqCache = heatCache = sessCache = ctxCache = null;
        reloadCurrent();
        MPA.toast("全部用量已清除");
      } catch (e) { MPA.toast(e.message, true); }
    };
  }

  // ---------------- 概览 ----------------
  async function loadOverview() {
    try {
      ovCache = await MPA.api("/admin/api/overview" + qs({ days: days }));
    } catch (e) { ovCache = null; MPA.toast(e.message, true); }
  }

  function legendRow(name, sub, sharePct, num, pct) {
    return '<div class="legend-row">' +
      '<div class="nm"><span title="' + esc(name) + '">' + esc(name) + '</span>' +
        '<div class="sub" style="font-size:10.5px;color:var(--faint)">' + esc(sub) + '</div></div>' +
      '<div class="share"><i style="width:' + sharePct.toFixed(1) + '%"></i></div>' +
      '<div class="num">' + num + '</div>' +
      '<div class="pct">' + pct.toFixed(1) + "%</div></div>";
  }

  function renderRankings(agentRows, modelRows) {
    var aEl = $("agent-rank"), mEl = $("model-rank");
    if (!aEl) return;

    if (!agentRows.length) { aEl.innerHTML = '<div class="empty">暂无数据</div>'; }
    else {
      var totalReq = agentRows.reduce(function (s, r) { return s + Number(r.requests || 0); }, 0);
      aEl.innerHTML = agentRows.map(function (r, i) {
        var req = Number(r.requests || 0), tok = Number(r.total_tokens || 0), cost = Number(r.cost_usd || 0);
        var pct = totalReq ? req / totalReq * 100 : 0;
        var sub = req + " 次 · Token " + fmtNum(tok) + " · 费用 " + fmtMoney(cost) +
          (Number(r.errors) ? " · 失败 " + fmtNum(r.errors) : "");
        return legendRow((i + 1) + ". " + (r.agent || "未标注"), sub, pct, fmtNum(tok), pct);
      }).join("");
    }

    var sorted = modelRows.slice().sort(function (a, b) {
      return Number(b.total_tokens || 0) - Number(a.total_tokens || 0);
    }).slice(0, 10);
    if (!sorted.length) { mEl.innerHTML = '<div class="empty">暂无数据</div>'; }
    else {
      var totalTok = sorted.reduce(function (s, r) { return s + Number(r.total_tokens || 0); }, 0);
      mEl.innerHTML = sorted.map(function (r, i) {
        var tok = Number(r.total_tokens || 0), req = Number(r.requests || 0);
        var pct = totalTok ? tok / totalTok * 100 : 0;
        var sub = (r.provider || "") + " · " + req + " 次" + (r.requested_model && r.requested_model !== r.model ? " · 请求模型 " + r.requested_model : "");
        var label = r.requested_model && r.requested_model !== r.model
          ? r.requested_model + " → " + shortModel(r.model)
          : shortModel(r.model || r.requested_model);
        return legendRow((i + 1) + ". " + label, sub, pct, fmtNum(tok), pct);
      }).join("");
    }
  }

  function renderOverview() {
    var body = $("usage-body");
    if (!ovCache) { body.innerHTML = '<div class="empty">暂无数据</div>'; return; }
    var ov = ovCache, t = ov.totals || {}, q = ov.quota || {};
    var html = "";

    // 额度卡
    var hasBudget = q.pct != null && Number(q.monthlyBudgetUSD) > 0;
    var meterCls = "", meterPct = 0;
    if (hasBudget) {
      meterPct = Number(q.pct) || 0;
      if (meterPct >= 100) meterCls = " bad";
      else if (meterPct >= Number(q.alertPct || 80)) meterCls = " warn";
    }
    html += '<div class="panel">' +
      '<div class="panel-head"><h2>本月额度</h2><div class="right">' +
        (hasBudget ? "" : '<button class="btn ghost sm" id="goto-quota">设置预算</button>') +
      '</div></div>' +
      '<div class="form-grid wide">' +
        '<div>' +
          (hasBudget
            ? '<div class="meter' + meterCls + '"><i style="width:' + meterPct.toFixed(1) + '%"></i></div>' +
              '<div class="sub">已用 ' + fmtMoney(q.monthSpendUSD) + " / 预算 " + fmtMoney(q.monthlyBudgetUSD) +
              " · 剩余 " + (q.remainingUSD == null ? "—" : fmtMoney(q.remainingUSD)) + "</div>"
            : '<div class="sub">未设置预算（不限额）。</div>') +
          '<div class="form-grid" style="margin-top:10px">' +
            '<div><label class="fld">本月费用</label><div><b>' + fmtMoney(q.monthSpendUSD) + '</b></div></div>' +
            '<div><label class="fld">本月 Token</label><div>' + fmtNum(q.monthTokens) + '</div></div>' +
            '<div><label class="fld">今日 Token</label><div>' + fmtNum(q.todayTokens) +
              (Number(q.dailyTokens) > 0 ? " / " + fmtNum(q.dailyTokens) : " / 不限") + "</div></div>" +
            '<div><label class="fld">告警阈值</label><div>' + esc(q.alertPct || 80) + '%</div></div>' +
          '</div>' +
        '</div>' +
      '</div></div>';

    // KPI
    var prompt = Number(t.prompt_tokens || 0), comp = Number(t.completion_tokens || 0);
    var cache = Number(t.cache_read_tokens || 0), reason = Number(t.reasoning_tokens || 0);
    var ok = Number(t.ok || 0), requests = Number(t.requests || 0);
    var hitRate = prompt > 0 ? (cache / prompt * 100).toFixed(1) + "%" : "—";
    var reasonShare = comp > 0 ? (reason / comp * 100).toFixed(1) + "%" : "—";
    var okRate = requests ? (ok / requests * 100).toFixed(1) + "%" : "—";
    html += '<div class="stats">' +
      kpi(fmtNum(t.total_tokens), "Token", "输入 " + fmtNum(prompt) + " · 输出 " + fmtNum(comp), "") +
      kpi(fmtNum(cache), "缓存读取", "命中率 " + hitRate, "accent") +
      kpi(fmtNum(reason), "推理", "输出占比 " + reasonShare, "") +
      kpi(fmtNum(requests), "调用次数", "成功率 " + okRate + " · 失败 " + fmtNum(t.errors), "") +
      kpi(fmtMoney(t.cost_usd), "费用", "最近 " + (ov.days || days) + " 天", "pink") +
    '</div>';

    // 趋势图
    html += '<div class="panel"><div class="panel-head"><h2>用量趋势</h2>' +
      '<span class="sub">最近 ' + (ov.days || days) + ' 天</span><div class="right">' +
      '<div class="seg" id="ov-metric-seg">' + metricButtons(ovMetric) + '</div></div></div>' +
      '<div class="chart" id="ov-chart"></div></div>';

    // 排行
    html += '<div class="grid-2">' +
      '<div class="panel"><div class="panel-head"><h2>AGENT 排行</h2><span class="sub">按调用次数</span></div><div id="agent-rank"></div></div>' +
      '<div class="panel"><div class="panel-head"><h2>模型排行</h2><span class="sub">按 Token</span></div><div id="model-rank"></div></div>' +
    '</div>';

    body.innerHTML = html;

    var gotoBtn = $("goto-quota");
    if (gotoBtn) gotoBtn.onclick = function () { MPA.go("settings", "quota"); };

    var ovSeg = $("ov-metric-seg");
    ovSeg.querySelectorAll("button").forEach(function (b) {
      b.onclick = function () {
        ovMetric = b.dataset.metric;
        ovSeg.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
        drawOverviewChart();
      };
    });
    renderRankings(ov.agentRanking || [], ov.modelRanking || []);
    drawOverviewChart();
  }

  function drawOverviewChart() {
    var trend = (ovCache && ovCache.trend) || [];
    var fmt = ovMetric === "cost_usd" ? function (v) { return fmtMoney(v); } : function (v) { return fmtNum(v); };
    MPA.barChart($("ov-chart"), {
      labels: trend.map(function (d) { return d.day; }),
      values: trend.map(function (d) { return metricValue(d, ovMetric); }),
      format: fmt
    });
  }

  // ---------------- 请求 ----------------
  async function loadRequests() {
    var params = { limit: 200, days: days };
    if (reqF.status !== "all") params.status = reqF.status;
    if (reqF.key !== "all") params.key = reqF.key;
    if (reqF.agent !== "all") params.agent = reqF.agent;
    if (reqF.model) params.model = reqF.model;
    if (reqF.q) params.q = reqF.q;
    try {
      reqCache = await MPA.api("/admin/api/requests" + qs(params));
    } catch (e) { reqCache = null; MPA.toast(e.message, true); }
    try {
      heatCache = await MPA.api("/admin/api/usage" + qs({ days: 90 }));
    } catch (e) { heatCache = null; }
    if (!agentNames.length) {
      try {
        var ag = await MPA.api("/admin/api/agents" + qs({ days: days }));
        agentNames = (ag.agents || []).map(function (a) { return a.agent; });
      } catch (e) { agentNames = []; }
    }
  }

  function keyOptions() {
    var set = new Set();
    (reqCache.requests || []).forEach(function (r) { if (r.key_name) set.add(r.key_name); });
    ((ovCache && ovCache.keyRanking) || []).forEach(function (k) { if (k.key_name) set.add(k.key_name); });
    return Array.from(set);
  }

  function requestTableHTML(rows) {
    var cols = [
      ["时间 / 会话", function (x) {
        return '<div>' + esc(fmtTime(x.ts)) + '</div>' +
          (x.session ? '<div class="sub">' + esc(shortSession(x.session)) + '</div>' : "");
      }, true],
      ["密钥", function (x) { return esc(x.key_name || "-"); }],
      ["来源", function (x) { return esc(x.agent || "-"); }],
      ["请求模型", function (x) { return esc(x.requested_model || "-"); }],
      ["实际模型", function (x) {
        return '<div>' + esc(shortModel(x.model)) + '</div><div class="sub">' + esc(x.provider || "") +
          (x.category ? " · " + esc(x.category) : "") + "</div>";
      }, true],
      ["Token", function (x) {
        return '<div>' + fmtNum(Number(x.prompt_tokens || 0) + Number(x.completion_tokens || 0)) + '</div>' +
          '<div class="sub">' + fmtNum(x.prompt_tokens) + " / " + fmtNum(x.completion_tokens) + "</div>";
      }, true],
      ["费用", function (x) { return fmtMoney(x.cost_usd); }],
      ["状态", function (x) { return MPA.statusPill(x.status); }, true],
      ["耗时", function (x) { return x.latency_ms ? x.latency_ms + " ms" : "-"; }],
      ["错误", function (x) {
        return x.error ? '<span class="danger-text cell-wrap">' + esc(String(x.error).slice(0, 120)) + "</span>" : "";
      }, true]
    ];
    return MPA.table(cols, rows);
  }

  function speedTable(rows) {
    var agg = new Map();
    rows.forEach(function (r) {
      if (!r.ok_completion_tokens || !r.ok_latency_ms) return;
      var key = shortModel(r.model || r.requested_model);
      var cur = agg.get(key) || { name: key, ok: 0, lat: 0, tokens: 0 };
      cur.ok += Number(r.ok || 0);
      cur.lat += Number(r.ok_latency_ms || 0);
      cur.tokens += Number(r.ok_completion_tokens || 0);
      agg.set(key, cur);
    });
    var list = Array.from(agg.values()).sort(function (a, b) {
      return b.tokens / Math.max(1, b.lat) - a.tokens / Math.max(1, a.lat);
    }).slice(0, 8);
    if (!list.length) return '<div class="empty">暂无成功输出数据</div>';
    var cols = [
      ["模型", function (x) { return esc(x.name); }],
      ["成功请求", function (x) { return fmtNum(x.ok); }],
      ["平均耗时", function (x) { return Math.round(x.ok ? x.lat / x.ok : 0) + " ms"; }],
      ["输出速度", function (x) {
        return "<b>" + (x.tokens * 1000 / Math.max(1, x.lat)).toFixed(1) + "</b> tok/s";
      }, true]
    ];
    return MPA.table(cols, list);
  }

  function heatmapHTML(daysList) {
    var map = new Map();
    (daysList || []).forEach(function (d) { map.set(d.day, Number(d.total_tokens || 0)); });
    var vals = Array.from(map.values());
    var max = Math.max(1, vals.length ? Math.max.apply(null, vals) : 1);
    var cells = [];
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var start = new Date(today); start.setDate(start.getDate() - 89);
    var dow = (start.getDay() + 6) % 7;
    for (var i = 0; i < dow; i++) cells.push(null);
    for (var j = 0; j < 90; j++) {
      var dt = new Date(start); dt.setDate(start.getDate() + j);
      var key = dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" +
        String(dt.getDate()).padStart(2, "0");
      cells.push({ day: key, tokens: map.get(key) || 0 });
    }
    return '<div class="heat-wrap"><div class="heat-grid">' + cells.map(function (c) {
      if (!c) return '<div class="heat-cell" style="background:transparent"></div>';
      var lv = 0;
      if (c.tokens > 0) lv = Math.min(4, Math.max(1, Math.ceil(c.tokens / max * 4)));
      return '<div class="heat-cell' + (lv ? " l" + lv : "") + '" title="' +
        esc(c.day + " · " + fmtNum(c.tokens) + " tokens") + '"></div>';
    }).join("") + '</div>' +
      '<div class="heat-legend">少 <i class="heat-cell"></i><i class="heat-cell l1"></i><i class="heat-cell l2"></i>' +
      '<i class="heat-cell l3"></i><i class="heat-cell l4"></i> 多</div></div>';
  }

  function exportCSV() {
    var rows = (reqCache && reqCache.requests) || [];
    if (!rows.length) { MPA.toast("没有可导出的请求", true); return; }
    var cols = ["ts", "time", "key_name", "agent", "session", "endpoint", "requested_model", "provider",
      "model", "provider_key_idx", "category", "prompt_tokens", "completion_tokens", "cache_read_tokens",
      "reasoning_tokens", "total_tokens", "cost_usd", "status", "latency_ms", "error"];
    var escCsv = function (v) {
      var s = v == null ? "" : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    var lines = [cols.join(",")];
    rows.forEach(function (r) {
      var row = Object.assign({}, r, { time: new Date(r.ts).toISOString() });
      lines.push(cols.map(function (c) { return escCsv(row[c]); }).join(","));
    });
    MPA.download("magpie-requests-" + new Date().toISOString().slice(0, 10) + ".csv",
      lines.join("\n"), "text/csv;charset=utf-8");
    MPA.toast("已导出 " + rows.length + " 条请求");
  }

  function renderRequests() {
    var body = $("usage-body");
    if (!reqCache) { body.innerHTML = '<div class="empty">暂无数据</div>'; return; }
    var k = reqCache.kpis || {};
    var prompt = Number(k.prompt_tokens || 0), comp = Number(k.completion_tokens || 0);
    var okRate = "—";
    if (typeof k.ok_rate === "number") okRate = (k.ok_rate <= 1 ? k.ok_rate * 100 : k.ok_rate).toFixed(1) + "%";

    var html = '<div class="stats">' +
      kpi(fmtNum(k.requests), "调用次数", "成功 " + fmtNum(k.ok || 0) + " · 失败 " + fmtNum(k.errors || 0), "") +
      kpi(fmtNum(k.total_tokens), "Token", "输入 " + fmtNum(prompt) + " · 输出 " + fmtNum(comp), "") +
      kpi(fmtNum(k.cache_read_tokens), "缓存读取", "", "accent") +
      kpi(fmtNum(k.reasoning_tokens), "推理", "", "") +
      kpi(fmtMoney(k.cost_usd), "费用", "", "pink") +
      kpi(okRate, "成功率", "", Number(String(okRate).replace("%", "")) >= 99 ? "green" : "") +
    '</div>';

    html += '<div class="panel"><div class="panel-head"><h2>请求趋势</h2>' +
      '<span class="sub">最近 ' + days + ' 天</span><div class="right">' +
      '<div class="seg" id="req-metric-seg">' + metricButtons(reqMetric) + '</div></div></div>' +
      '<div class="chart" id="req-chart"></div></div>';

    html += '<div class="grid-2">' +
      '<div class="panel"><div class="panel-head"><h2>模型速度</h2><span class="sub">按成功请求的总耗时估算</span></div>' +
        '<div class="table-wrap" id="speed-table"></div></div>' +
      '<div class="panel"><div class="panel-head"><h2>用量热力图</h2><span class="sub">最近 90 天每日 Token</span></div>' +
        '<div id="heat-map"></div></div>' +
    '</div>';

    html += '<div class="panel tight"><div class="filter-row">' +
      '<div class="seg" id="req-status-seg">' +
        '<button data-st="all" class="on">全部</button><button data-st="ok">成功</button><button data-st="err">失败</button>' +
      '</div>' +
      '<select id="req-key"><option value="all">全部密钥</option></select>' +
      '<select id="req-agent"><option value="all">全部 Agent</option></select>' +
      '<input type="search" id="req-q" class="search-input" placeholder="搜索模型、供应商、会话…" value="' + esc(reqF.q) + '">' +
      '<div style="margin-left:auto;display:flex;gap:8px"><button class="btn ghost sm" id="req-export">导出 CSV</button></div>' +
    '</div>' +
    '<div class="table-wrap" id="req-table" style="padding:4px 8px 10px"></div></div>';

    body.innerHTML = html;

    // 筛选栏绑定
    var stSeg = $("req-status-seg");
    stSeg.querySelectorAll("button").forEach(function (b) {
      b.classList.toggle("on", b.dataset.st === reqF.status);
      b.onclick = function () {
        reqF.status = b.dataset.st;
        stSeg.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
        loadRequests().then(renderRequests);
      };
    });

    var keySel = $("req-key");
    keyOptions().forEach(function (n) {
      var o = document.createElement("option");
      o.value = n; o.textContent = n;
      if (n === reqF.key) o.selected = true;
      keySel.appendChild(o);
    });
    keySel.value = reqF.key;
    keySel.onchange = function () { reqF.key = this.value; loadRequests().then(renderRequests); };

    var agentSel = $("req-agent");
    agentNames.forEach(function (n) {
      var o = document.createElement("option");
      o.value = n; o.textContent = n;
      if (n === reqF.agent) o.selected = true;
      agentSel.appendChild(o);
    });
    agentSel.value = reqF.agent;
    agentSel.onchange = function () { reqF.agent = this.value; loadRequests().then(renderRequests); };

    var qInput = $("req-q");
    qInput.oninput = function () {
      reqF.q = qInput.value.trim();
      if (qTimer) clearTimeout(qTimer);
      qTimer = setTimeout(function () { loadRequests().then(renderRequests); }, 300);
    };

    $("req-export").onclick = exportCSV;

    // 图表
    var dayList = reqCache.byDay || [];
    var fmt = reqMetric === "cost_usd" ? function (v) { return fmtMoney(v); } : function (v) { return fmtNum(v); };
    var reqSeg = $("req-metric-seg");
    reqSeg.querySelectorAll("button").forEach(function (b) {
      b.onclick = function () {
        reqMetric = b.dataset.metric;
        reqSeg.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
        MPA.barChart($("req-chart"), {
          labels: dayList.map(function (d) { return d.day; }),
          values: dayList.map(function (d) { return metricValue(d, reqMetric); }),
          format: fmt
        });
      };
    });
    MPA.barChart($("req-chart"), {
      labels: dayList.map(function (d) { return d.day; }),
      values: dayList.map(function (d) { return metricValue(d, reqMetric); }),
      format: fmt
    });

    $("speed-table").innerHTML = speedTable(reqCache.byModel || []);
    var heatDays = (heatCache && heatCache.byDay) || [];
    $("heat-map").innerHTML = heatmapHTML(heatDays);
    $("req-table").innerHTML = requestTableHTML(reqCache.requests || []);
  }

  // ---------------- 会话 ----------------
  async function loadSessions() {
    try {
      sessCache = await MPA.api("/admin/api/sessions" + qs({ days: days }));
    } catch (e) { sessCache = null; MPA.toast(e.message, true); }
  }

  function renderSessions() {
    var body = $("usage-body");
    if (!sessCache) { body.innerHTML = '<div class="empty">暂无数据</div>'; return; }
    var sess = sessCache.sessions || [], tot = sessCache.totals || {};
    var html = '<div class="stats">' +
      kpi(fmtNum(tot.sessions), "会话数", "最近 " + days + " 天", "") +
      kpi(fmtNum(tot.requests), "请求数", "", "") +
      kpi(fmtNum(tot.total_tokens), "Token", "", "accent") +
      kpi(fmtMoney(tot.cost_usd), "费用", "", "pink") +
    '</div>';
    html += '<div class="panel tight"><div class="table-wrap" id="sess-table" style="padding:4px 8px 10px"></div></div>';
    body.innerHTML = html;

    var cols = [
      ["会话", function (x) { return esc(shortSession(x.session)); }],
      ["Agent", function (x) { return esc(x.agent || "-"); }],
      ["请求数", function (x) { return fmtNum(x.requests); }],
      ["成功率", function (x) {
        return x.requests ? (Number(x.ok || 0) / x.requests * 100).toFixed(1) + "%" : "—";
      }],
      ["Token", function (x) { return fmtNum(x.total_tokens); }],
      ["缓存", function (x) { return fmtNum(x.cache_read_tokens); }],
      ["推理", function (x) { return fmtNum(x.reasoning_tokens); }],
      ["费用", function (x) { return fmtMoney(x.cost_usd); }],
      ["模型", function (x) { return '<span class="cell-wrap">' + esc(x.models || "-") + "</span>"; }, true],
      ["最近时间", function (x) { return fmtTime(x.last_ts); }]
    ];
    $("sess-table").innerHTML = MPA.table(cols, sess);

    var wrap = $("sess-table");
    wrap.querySelectorAll("tr").forEach(function (tr, idx) {
      tr.style.cursor = "pointer";
      tr.onclick = function () {
        if (idx > 0 && sess[idx - 1]) showSessionDetail(sess[idx - 1].session);
      };
    });
  }

  function routeListHTML(routes) {
    if (!routes.length) return '<div class="empty">暂无路由记录</div>';
    return routes.map(function (r) {
      var attempts = r.attempts || [];
      var pills = attempts.map(function (a) {
        var tag = a.status ? "HTTP " + a.status : (a.error ? "error" : "失败");
        return '<span class="pill amber">' + esc(tag) + "</span>";
      }).join(" → ");
      return '<div class="list-row"><div class="grow"><div>' +
        esc(r.requested_model || "-") + " → " + esc(r.provider || "") + "/" + esc(shortModel(r.model)) +
        (r.category ? ' <span class="sub">· ' + esc(r.category) + "</span>" : "") + "</div>" +
        '<div class="sub">' + esc(fmtTime(r.ts)) + (pills ? " · " + pills : "") + "</div></div></div>";
    }).join("");
  }

  async function showSessionDetail(id) {
    detailSessionId = id;
    var body = $("usage-body");
    if (!body) return;
    body.innerHTML = '<div class="empty">加载中…</div>';
    var d;
    try {
      d = await MPA.api("/admin/api/sessions/" + encodeURIComponent(id));
    } catch (e) { body.innerHTML = '<div class="empty">' + esc(e.message) + "</div>"; return; }

    var s = d.summary || {}, ctx = d.context || {};
    var html = '<div class="page-head"><div><h1>' + esc(shortSession(id)) + '</h1>' +
      '<p>会话详情：请求记录、路由尝试与上下文占用。</p></div>' +
      '<div class="right"><button class="btn ghost sm" id="sess-back">返回列表</button></div></div>';

    html += '<div class="panel"><div class="panel-head"><h2>会话摘要</h2></div>' +
      '<div class="form-grid wide">' +
        '<div><label class="fld">Agent</label><div>' + esc(s.agent || "-") + '</div></div>' +
        '<div><label class="fld">请求 / 成功 / 失败</label><div>' + fmtNum(s.requests) + " / " +
          fmtNum(s.ok || 0) + " / " + fmtNum(s.errors || 0) + '</div></div>' +
        '<div><label class="fld">Token</label><div>' + fmtNum(s.total_tokens) + '</div></div>' +
        '<div><label class="fld">缓存 / 推理</label><div>' + fmtNum(s.cache_read_tokens) + " / " +
          fmtNum(s.reasoning_tokens) + '</div></div>' +
        '<div><label class="fld">费用</label><div>' + fmtMoney(s.cost_usd) + '</div></div>' +
        '<div><label class="fld">模型</label><div>' + esc(s.models || "-") + '</div></div>' +
      '</div></div>';

    var pct = Number(ctx.pct || 0);
    var meterCls = pct >= 80 ? " bad" : "";
    html += '<div class="panel"><div class="panel-head"><h2>上下文占用</h2></div>' +
      '<div class="meter' + meterCls + '"><i style="width:' + Math.min(100, pct).toFixed(1) + '%"></i></div>' +
      '<div class="sub">峰值输入 ' + fmtNum(ctx.peak_prompt_tokens) + ' / 窗口 ' + fmtNum(ctx.window) +
      ' tokens · 模型 ' + esc(ctx.model || "-") + ' · 轮次 ' + fmtNum(ctx.turns) +
      ' · 占用率 ' + pct.toFixed(1) + '%</div></div>';

    html += '<div class="panel"><div class="panel-head"><h2>请求记录</h2></div><div class="table-wrap" id="detail-reqs"></div></div>';
    html += '<div class="panel"><div class="panel-head"><h2>路由尝试</h2></div><div id="detail-routes"></div></div>';

    body.innerHTML = html;
    $("sess-back").onclick = function () { detailSessionId = null; show("sessions"); };
    $("detail-reqs").innerHTML = requestTableHTML(d.requests || []);
    $("detail-routes").innerHTML = routeListHTML(d.routes || []);
  }

  // ---------------- 上下文 ----------------
  async function loadContext() {
    try {
      ctxCache = await MPA.api("/admin/api/context" + qs({ days: days }));
    } catch (e) { ctxCache = null; MPA.toast(e.message, true); }
  }

  function renderContext() {
    var body = $("usage-body");
    if (!ctxCache) { body.innerHTML = '<div class="empty">暂无数据</div>'; return; }
    var rows = ctxCache.rows || [], sum = ctxCache.summary || {};
    var html = '<div class="stats">' +
      kpi(fmtNum(sum.sessions), "会话数", "最近 " + days + " 天", "") +
      kpi(Number(sum.avg_pct || 0).toFixed(1) + "%", "平均占用", "", "accent") +
      kpi(fmtNum(sum.near_limit), "接近上限", "占用 ≥ 80%", "red") +
      kpi(Number(sum.max_pct || 0).toFixed(1) + "%", "最大占用", "", "") +
    '</div>';
    html += '<div class="panel tight"><div class="table-wrap" id="ctx-table" style="padding:4px 8px 10px"></div></div>';
    html += '<p class="sub" style="padding:0 4px">提示：窗口长度可在「设置 → 模型」中按模型调整 contextWindows。</p>';
    body.innerHTML = html;

    var cols = [
      ["会话", function (x) { return esc(shortSession(x.session)); }],
      ["Agent", function (x) { return esc(x.agent || "-"); }],
      ["模型", function (x) { return esc(x.model || "-"); }],
      ["轮次", function (x) { return fmtNum(x.turns); }],
      ["峰值输入 Token", function (x) { return fmtNum(x.peak_prompt_tokens); }],
      ["窗口", function (x) { return fmtNum(x.window); }],
      ["占用率", function (x) {
        var pct = Number(x.pct || 0);
        var cls = pct >= 80 ? " bad" : (pct >= 50 ? " warn" : "");
        return '<div class="meter' + cls + '"><i style="width:' + Math.min(100, pct).toFixed(1) + '%"></i></div>';
      }, true],
      ["最近时间", function (x) { return fmtTime(x.last_ts); }]
    ];
    $("ctx-table").innerHTML = MPA.table(cols, rows);
  }

  // ---------------- 视图分发 ----------------
  function show(sub) {
    currentSub = sub || "overview";
    var root = $("view-usage");
    if (!root) return;
    var seq = ++showSeq;
    renderHead(root);
    var body = $("usage-body");
    if (body) body.innerHTML = '<div class="empty">加载中…</div>';
    var done = function (fn) { return function () { if (seq === showSeq) fn(); }; };
    if (currentSub === "requests") loadRequests().then(done(renderRequests));
    else if (currentSub === "sessions") loadSessions().then(done(renderSessions));
    else if (currentSub === "context") loadContext().then(done(renderContext));
    else loadOverview().then(done(renderOverview));
  }

  function reloadCurrent() {
    var seq = ++showSeq;
    var body = $("usage-body");
    if (body && !body.children.length) body.innerHTML = '<div class="empty">加载中…</div>';
    var done = function (fn) { return function () { if (seq === showSeq) fn(); }; };
    if (currentSub === "requests") loadRequests().then(done(renderRequests));
    else if (currentSub === "sessions") loadSessions().then(done(renderSessions));
    else if (currentSub === "context") loadContext().then(done(renderContext));
    else loadOverview().then(done(renderOverview));
  }

  // ---------------- 脱敏 redaction ----------------
  async function loadRedaction() {
    try {
      var res = await MPA.api("/admin/api/settings");
      redaction = res.redaction || { enabled: true, rules: [] };
    } catch (e) { MPA.toast(e.message, true); }
  }

  function renderRules() {
    var wrap = $("red-rules");
    if (!wrap) return;
    if (!redaction.rules.length) { wrap.innerHTML = '<div class="empty">暂无规则，点击「添加规则」新增。</div>'; return; }
    wrap.innerHTML = redaction.rules.map(function (r, i) {
      return '<div class="rule-card">' +
        '<div class="rule-head"><b>' + esc(r.name || "未命名规则") + '</b>' +
        '<label class="switch" style="margin-left:auto"><input type="checkbox" data-i="' + i +
          '" data-f="enabled" ' + (r.enabled !== false ? "checked" : "") + '><i></i></label>' +
        '<button class="btn danger sm" data-i="' + i + '" data-f="del">删除</button></div>' +
        '<div class="rule-line"><label class="fld">名称</label><input type="text" data-i="' + i +
          '" data-f="name" value="' + esc(r.name) + '"></div>' +
        '<div class="rule-line"><label class="fld">正则表达式</label><input type="text" data-i="' + i +
          '" data-f="pattern" value="' + esc(r.pattern) +
          '" placeholder="如 [A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"></div>' +
        '<div class="rule-line"><label class="fld">替换文本</label><input type="text" data-i="' + i +
          '" data-f="replacement" value="' + esc(r.replacement) + '"></div>' +
        '<div class="rule-line"><label class="fld">flags</label><input type="text" data-i="' + i +
          '" data-f="flags" value="' + esc(r.flags || "g") + '" style="max-width:120px"></div>' +
      '</div>';
    }).join("");
    wrap.querySelectorAll("input, button").forEach(function (inp) {
      var i = Number(inp.dataset.i), f = inp.dataset.f;
      if (f === "del") {
        inp.onclick = function () { redaction.rules.splice(i, 1); renderRedaction(); };
        return;
      }
      inp.onchange = function () {
        if (f === "enabled") redaction.rules[i].enabled = inp.checked;
        else redaction.rules[i][f] = inp.value;
      };
    });
  }

  function renderRedaction() {
    var body = $("red-body");
    if (!body) return;
    var html = '<div class="panel"><div class="panel-head"><h2>启用脱敏</h2></div>' +
      '<label class="check-row"><span class="switch"><input type="checkbox" id="red-enabled" ' +
        (redaction.enabled ? "checked" : "") + '><i></i></span> 启用后对落库的错误信息与用量文本应用以下规则</label>' +
      '</div>';
    html += '<div class="panel"><div class="panel-head"><h2>脱敏规则</h2><div class="right">' +
      '<button class="btn ghost sm" id="red-add">+ 添加规则</button></div></div>' +
      '<div id="red-rules"></div></div>';
    html += '<div class="panel"><div class="panel-head"><h2>规则测试</h2></div>' +
      '<textarea id="red-test-text" placeholder="粘贴一段示例文本，测试命中的规则与替换结果…"></textarea>' +
      '<div class="form-actions" style="margin-top:10px"><button class="btn primary sm" id="red-test">测试</button></div>' +
      '<div id="red-test-result" style="margin-top:10px"></div></div>';
    body.innerHTML = html;

    $("red-enabled").onchange = function () { redaction.enabled = this.checked; };
    $("red-add").onclick = function () {
      redaction.rules.push({ id: "", name: "", pattern: "", flags: "g", replacement: "[REDACTED]", enabled: true });
      renderRedaction();
    };
    $("red-test").onclick = testRedaction;
    renderRules();
  }

  async function saveRedaction() {
    for (var i = 0; i < redaction.rules.length; i++) {
      var r = redaction.rules[i];
      try { new RegExp(r.pattern, r.flags || "g"); }
      catch (e) { MPA.toast("正则错误（" + (r.name || i) + "）：" + e.message, true); return; }
    }
    try {
      await MPA.api("/admin/api/redaction", {
        method: "PUT",
        body: { enabled: redaction.enabled, rules: redaction.rules }
      });
      MPA.toast("已保存");
      await loadRedaction(); renderRedaction();
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function testRedaction() {
    var text = $("red-test-text").value;
    if (!text) { MPA.toast("请输入示例文本", true); return; }
    try {
      var res = await MPA.api("/admin/api/redaction/test", { method: "POST", body: { text: text } });
      var matches = (res.matches || []).map(function (m) {
        return '<span class="pill accent">' + esc(m) + "</span>";
      }).join(" ");
      $("red-test-result").innerHTML =
        '<div class="code-block"><pre style="margin:0;white-space:pre-wrap">' + esc(res.output || "") + "</pre></div>" +
        (matches ? '<div class="sub" style="margin-top:8px">命中规则：' + matches + "</div>"
          : '<div class="sub" style="margin-top:8px">未命中任何规则</div>');
    } catch (e) { MPA.toast(e.message, true); }
  }

  async function showRedaction() {
    var root = $("view-redaction");
    if (!root) return;
    root.innerHTML =
      '<div class="page-head"><div><h1>脱敏</h1><p>写入用量与错误信息时按规则替换敏感文本（API Key、邮箱、手机号等）。</p></div>' +
      '<div class="right"><button class="btn primary sm" id="red-save">保存规则</button></div></div>' +
      '<div id="red-body"></div>';
    $("red-save").onclick = saveRedaction;
    await loadRedaction();
    renderRedaction();
  }

  // ---------------- 注册视图 ----------------
  MPA.registerView("usage", { defaultSub: "overview", show: show });
  MPA.registerView("redaction", { show: showRedaction });
})();

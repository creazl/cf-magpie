/* cf-magpie 控制台 · 使用 + 插件 视图
 * 注册：agents / sessions / resources / artifacts / plugins
 * 纯浏览器经典脚本（IIFE，无 import/export），数据全部经 MPA.api 获取，不造假数据。
 * 依赖 core 提供的 window.MPA 辅助函数与 spec §4.1 的 CSS 类。
 */
(function () {
  "use strict";

  var MPA = window.MPA;
  if (!MPA || typeof MPA.registerView !== "function") return;

  /* ---------------- 通用小工具 ---------------- */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function byId(id) { return document.getElementById(id); }

  function kpi(v, k, d, cls) {
    return '<div class="kpi ' + (cls || "") + '">' +
      '<div class="v">' + MPA.esc(v) + '</div>' +
      '<div class="k">' + MPA.esc(k) + '</div>' +
      '<div class="d">' + MPA.esc(d || "") + '</div></div>';
  }

  function fmtBytes(n) {
    n = Number(n || 0);
    if (!Number.isFinite(n) || n < 0) return "-";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1024 / 1024).toFixed(2) + " MB";
  }

  function todayStamp() { return new Date().toISOString().slice(0, 10); }

  function pill(text, cls) {
    return '<span class="pill ' + (cls || "") + '">' + MPA.esc(text) + "</span>";
  }

  function bindClick(root, selector, handler) {
    root.addEventListener("click", function (e) {
      var btn = e.target.closest(selector);
      if (!btn || !root.contains(btn)) return;
      handler(btn);
    });
  }

  /* =====================================================================
   * agents —— Agent 概览（§5.3 / §3.6）
   * ===================================================================== */

  var agents = { days: 30, data: null };

  function loadAgents() {
    return MPA.api("/admin/api/agents?days=" + agents.days)
      .then(function (data) { agents.data = data; })
      .catch(function (e) { agents.data = { agents: [], totals: {} }; MPA.toast(e.message, true); })
      .then(renderAgents);
  }

  function renderAgents() {
    var el = byId("view-agents");
    if (!el) return;
    var d = agents.data || { agents: [], totals: {} };
    var t = d.totals || {};
    var rows = d.agents || [];

    el.innerHTML =
      '<div class="page-head">' +
        "<div><h1>Agent</h1><p>按 Agent 汇总最近调用次数、Token 与费用。</p></div>" +
        '<div class="right">' +
          '<div class="seg" id="agent-days">' +
            '<button data-days="7" class="' + (agents.days === 7 ? "on" : "") + '">7 天</button>' +
            '<button data-days="30" class="' + (agents.days === 30 ? "on" : "") + '">30 天</button>' +
          "</div>" +
          '<button class="btn ghost sm" id="agent-refresh">刷新</button>' +
        "</div>" +
      "</div>" +
      '<div class="stats">' +
        kpi(MPA.fmtNum(t.agents), "Agent 数", "不同来源 Agent", "accent") +
        kpi(MPA.fmtNum(t.requests), "请求数", "最近 " + agents.days + " 天", "") +
        kpi(MPA.fmtNum(t.total_tokens), "Token", "输入 + 输出", "") +
        kpi(MPA.fmtMoney(t.cost_usd), "费用", "最近 " + agents.days + " 天", "pink") +
      "</div>" +
      '<div class="panel tight"><div class="table-wrap" id="agent-table" style="padding:4px 8px 10px"></div></div>';

    var cols = [
      ["Agent", function (r) { return '<span class="mono">' + MPA.esc(r.agent) + "</span>"; }, true],
      ["请求", function (r) { return MPA.fmtNum(r.requests); }],
      ["Token", function (r) {
        return '<div>' + MPA.fmtNum(r.total_tokens) + "</div>" +
          '<div class="sub">' + MPA.fmtNum(r.prompt_tokens) + " / " + MPA.fmtNum(r.completion_tokens) + "</div>";
      }, true],
      ["费用", function (r) { return MPA.fmtMoney(r.cost_usd); }],
      ["会话", function (r) { return MPA.fmtNum(r.sessions); }],
      ["成功 / 失败", function (r) { return MPA.fmtNum(r.ok) + " / " + MPA.fmtNum(r.errors); }, true],
      ["最近活跃", function (r) { return r.last_ts ? MPA.fmtTime(r.last_ts) : "-"; }],
      ["模型", function (r) { return '<span class="cell-wrap">' + MPA.esc(r.models || "-") + "</span>"; }, true]
    ];
    $("#agent-table", el).innerHTML = MPA.table(cols, rows);

    var seg = $("#agent-days", el);
    seg.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-days]");
      if (!b) return;
      agents.days = Number(b.dataset.days);
      Array.prototype.forEach.call(seg.children, function (x) { x.classList.toggle("on", x === b); });
      loadAgents();
    });
    $("#agent-refresh", el).addEventListener("click", function () { loadAgents().then(function () { MPA.toast("已刷新"); }); });
  }

  MPA.registerView("agents", { show: loadAgents });

  /* =====================================================================
   * sessions —— 会话列表 + 搜索 + 展开详情（§5.3 / §3.3 / §3.4）
   * ===================================================================== */

  var sess = { days: 30, all: [], totals: {}, q: "", open: null, detail: null };

  function loadSessions() {
    return MPA.api("/admin/api/sessions?days=" + sess.days)
      .then(function (data) {
        sess.all = data.sessions || [];
        sess.totals = data.totals || {};
        sess.open = null;
        sess.detail = null;
      })
      .catch(function (e) { sess.all = []; MPA.toast(e.message, true); })
      .then(renderSessions);
  }

  function filteredSessions() {
    var q = sess.q.toLowerCase();
    if (!q) return sess.all;
    return sess.all.filter(function (r) {
      return [r.session, r.agent, r.models].join(" ").toLowerCase().indexOf(q) >= 0;
    });
  }

  function openSession(id) {
    sess.open = id;
    sess.detail = null;
    renderSessions();
    MPA.api("/admin/api/sessions/" + encodeURIComponent(id))
      .then(function (data) { sess.detail = data; renderSessions(); })
      .catch(function (e) { MPA.toast(e.message, true); sess.open = null; sess.detail = null; renderSessions(); });
  }

  function detailRequestsCols() {
    return [
      ["时间", function (r) { return MPA.fmtTime(r.ts); }],
      ["密钥", function (r) { return MPA.esc(r.key_name || "-"); }],
      ["请求模型", function (r) { return MPA.esc(r.requested_model || "-"); }],
      ["实际模型", function (r) {
        return '<div>' + MPA.esc(MPA.shortModel(r.model)) + "</div>" +
          '<div class="sub">' + MPA.esc(r.provider || "") + (r.category ? " · " + MPA.esc(r.category) : "") + "</div>";
      }, true],
      ["Token", function (r) {
        return '<div>' + MPA.fmtNum((r.prompt_tokens || 0) + (r.completion_tokens || 0)) + "</div>" +
          '<div class="sub">' + MPA.fmtNum(r.prompt_tokens) + " / " + MPA.fmtNum(r.completion_tokens) + "</div>";
      }, true],
      ["费用", function (r) { return MPA.fmtMoney(r.cost_usd); }],
      ["状态", function (r) { return MPA.statusPill(r.status); }, true],
      ["耗时", function (r) { return r.latency_ms ? r.latency_ms + " ms" : "-"; }],
      ["错误", function (r) { return r.error ? '<span class="danger-text">' + MPA.esc(String(r.error).slice(0, 120)) + "</span>" : ""; }, true]
    ];
  }

  function renderSessionDetail() {
    if (!sess.open) return "";
    var d = sess.detail;
    if (!d) return '<div class="panel"><div class="empty">正在加载会话详情…</div></div>';

    var ctx = d.context || {};
    var pct = Math.min(100, Number(ctx.pct) || 0);
    var meterCls = pct >= 95 ? "bad" : pct >= 80 ? "warn" : "";

    var routesCols = [
      ["时间", function (r) { return MPA.fmtTime(r.ts); }],
      ["请求模型", function (r) { return MPA.esc(r.requested_model || "-"); }],
      ["供应商", function (r) { return MPA.esc(r.provider || "-"); }],
      ["实际模型", function (r) { return MPA.esc(MPA.shortModel(r.model)); }],
      ["类别", function (r) { return MPA.esc(r.category || "-"); }],
      ["尝试", function (r) {
        var attempts = Array.isArray(r.attempts) ? r.attempts : [];
        if (!attempts.length) return "-";
        var pills = attempts.map(function (a) {
          var tag = a && a.status ? "HTTP " + a.status : (a && a.error ? "error" : "失败");
          return '<span class="pill amber">' + MPA.esc(tag) + "</span>";
        }).join(" → ");
        return pills;
      }, true]
    ];

    return '<div class="panel">' +
      '<div class="panel-head">' +
        "<h2>会话详情</h2>" +
        '<span class="sub mono">' + MPA.esc(d.session || sess.open) + "</span>" +
        '<div class="right"><button class="btn ghost sm" id="sess-back">返回列表</button></div>' +
      "</div>" +
      '<div class="stats">' +
        kpi(MPA.fmtNum(ctx.turns || 0), "轮次", "上下文轮数", "accent") +
        kpi(MPA.fmtNum(ctx.peak_prompt_tokens || 0), "峰值输入", "峰值 prompt Token", "") +
        kpi(MPA.fmtNum(ctx.total_tokens || 0), "总 Token", "会话累计", "") +
        kpi((pct || 0).toFixed(1) + "%", "窗口占用", "模型 " + (ctx.model || "-"), pct >= 80 ? "red" : "") +
      "</div>" +
      '<div class="meter ' + meterCls + '" style="margin:6px 0 12px"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
      '<div class="panel-head"><h2>请求记录</h2><span class="sub">最近 ' + (d.requests || []).length + " 条</span></div>" +
      '<div class="table-wrap" id="sess-req-table">' + MPA.table(detailRequestsCols(), d.requests || []) + "</div>" +
      '<div class="panel-head" style="margin-top:14px"><h2>路由事件</h2><span class="sub">尝试记录已解析</span></div>' +
      '<div class="table-wrap" id="sess-route-table">' + MPA.table(routesCols, d.routes || []) + "</div>" +
    "</div>";
  }

  function sessionListCols() {
    return [
      ["会话", function (r) { return '<span class="mono">' + MPA.esc(MPA.shortSession(r.session, 28)) + "</span>"; }, true],
      ["Agent", function (r) { return MPA.esc(r.agent || "-"); }],
      ["请求", function (r) { return MPA.fmtNum(r.requests); }],
      ["Token", function (r) { return MPA.fmtNum(r.total_tokens); }],
      ["费用", function (r) { return MPA.fmtMoney(r.cost_usd); }],
      ["模型", function (r) { return '<span class="cell-wrap">' + MPA.esc(r.models || "-") + "</span>"; }, true],
      ["最近时间", function (r) { return r.last_ts ? MPA.fmtTime(r.last_ts) : "-"; }]
    ];
  }

  function renderSessionTable() {
    var el = byId("view-sessions");
    if (!el) return;
    var rows = filteredSessions();
    var wrap = $("#sess-table", el);
    if (!wrap) return;
    wrap.innerHTML = MPA.table(sessionListCols(), rows);
    Array.prototype.forEach.call(wrap.querySelectorAll("tbody tr"), function (tr, i) {
      tr.style.cursor = "pointer";
      tr.addEventListener("click", function () { openSession(rows[i].session); });
    });
  }

  function renderSessions() {
    var el = byId("view-sessions");
    if (!el) return;
    var totals = sess.totals || {};

    el.innerHTML =
      '<div class="page-head">' +
        "<div><h1>会话</h1><p>按会话汇总请求、Token 与费用，点击行查看详情。</p></div>" +
        '<div class="right"><button class="btn ghost sm" id="sess-refresh">刷新</button></div>' +
      "</div>" +
      '<div class="filter-row">' +
        '<input type="search" id="sess-q" placeholder="搜索会话 / Agent / 模型" value="' + MPA.esc(sess.q) + '" />' +
      "</div>" +
      '<div class="stats">' +
        kpi(MPA.fmtNum(totals.sessions || sess.all.length), "会话数", "最近 " + sess.days + " 天", "accent") +
        kpi(MPA.fmtNum(totals.requests), "请求数", "", "") +
        kpi(MPA.fmtNum(totals.total_tokens), "Token", "输入 + 输出", "") +
        kpi(MPA.fmtMoney(totals.cost_usd), "费用", "", "pink") +
      "</div>" +
      '<div class="panel tight"><div class="table-wrap" id="sess-table" style="padding:4px 8px 10px"></div></div>' +
      '<div id="sess-detail">' + renderSessionDetail() + "</div>";

    renderSessionTable();

    var q = $("#sess-q", el);
    q.addEventListener("input", function () { sess.q = q.value.trim(); renderSessionTable(); });
    $("#sess-refresh", el).addEventListener("click", function () { loadSessions().then(function () { MPA.toast("已刷新"); }); });

    var back = $("#sess-back", el);
    if (back) back.addEventListener("click", function () { sess.open = null; sess.detail = null; renderSessions(); });
  }

  MPA.registerView("sessions", { show: loadSessions });

  /* =====================================================================
   * resources —— 资源库完整 CRUD（§5.3 / §3.13）
   * ===================================================================== */

  var res = {
    list: [],
    editing: null,
    name: "", kind: "prompt", tags: "", content: ""
  };

  var KIND_LABEL = { prompt: "提示词", system: "系统提示", snippet: "片段" };
  var KIND_PILL = { prompt: "accent", system: "green", snippet: "amber" };

  function loadResources() {
    return MPA.api("/admin/api/resources")
      .then(function (data) { res.list = data.resources || []; res.editing = null; })
      .catch(function (e) { res.list = []; MPA.toast(e.message, true); })
      .then(renderResources);
  }

  function parseTags(str) {
    return String(str || "").split(/[,，\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
  }

  function resetResForm() {
    res.editing = null;
    res.name = ""; res.kind = "prompt"; res.tags = ""; res.content = "";
  }

  function submitResource() {
    var body = {
      name: res.name.trim(),
      kind: res.kind,
      tags: parseTags(res.tags),
      content: res.content
    };
    if (!body.name) { MPA.toast("名称必填", true); return; }
    if (!body.content) { MPA.toast("内容必填", true); return; }

    var p = res.editing
      ? MPA.api("/admin/api/resources/" + encodeURIComponent(res.editing), { method: "PUT", body: body })
      : MPA.api("/admin/api/resources", { method: "POST", body: body });
    p.then(function () {
      MPA.toast(res.editing ? "资源已更新" : "资源已创建");
      resetResForm();
      loadResources();
    }).catch(function (e) { MPA.toast(e.message, true); });
  }

  function renderResourceCard(r) {
    var tags = Array.isArray(r.tags) ? r.tags : [];
    var kind = KIND_LABEL[r.kind] || r.kind || "prompt";
    var preview = String(r.content || "").replace(/\s+/g, " ").slice(0, 140);
    var created = r.createdAt ? MPA.fmtTime(new Date(r.createdAt).getTime()) : "-";
    return '<div class="card" data-id="' + MPA.esc(r.id) + '">' +
      '<div class="rule-head">' +
        "<b>" + MPA.esc(r.name) + "</b>" +
        pill(kind, KIND_PILL[r.kind] || "") +
        '<span class="sub" style="margin-left:auto">' + MPA.esc(created) + "</span>" +
      "</div>" +
      (tags.length ? '<div class="chips" style="margin:6px 0">' + tags.map(function (t) { return pill(t, ""); }).join("") + "</div>" : "") +
      '<div class="rule-line mono" style="margin:6px 0;white-space:pre-wrap;word-break:break-all">' + MPA.esc(preview) + "</div>" +
      '<div class="form-actions" style="display:flex;gap:6px;justify-content:flex-end;margin-top:8px">' +
        '<button class="btn ghost sm" data-act="copy">复制内容</button>' +
        '<button class="btn ghost sm" data-act="edit">编辑</button>' +
        '<button class="btn danger sm" data-act="del">删除</button>' +
      "</div>" +
    "</div>";
  }

  function renderResources() {
    var el = byId("view-resources");
    if (!el) return;

    el.innerHTML =
      '<div class="page-head">' +
        "<div><h1>资源库</h1><p>保存可复用的提示词、系统提示与代码片段。</p></div>" +
        '<div class="right"><button class="btn ghost sm" id="res-refresh">刷新</button></div>' +
      "</div>" +
      '<div class="panel">' +
        '<div class="panel-head"><h2>' + (res.editing ? "编辑资源" : "新建资源") + "</h2></div>" +
        '<div class="form-grid wide">' +
          '<div><label class="fld">名称</label><input id="res-name" value="' + MPA.esc(res.name) + '" placeholder="例如 代码评审提示词" /></div>' +
          '<div><label class="fld">类型</label>' +
            '<select id="res-kind">' +
              '<option value="prompt"' + (res.kind === "prompt" ? " selected" : "") + ">提示词</option>" +
              '<option value="system"' + (res.kind === "system" ? " selected" : "") + ">系统提示</option>" +
              '<option value="snippet"' + (res.kind === "snippet" ? " selected" : "") + ">片段</option>" +
            "</select>" +
          "</div>" +
          '<div style="grid-column:1/-1"><label class="fld">标签（逗号分隔）</label><input id="res-tags" value="' + MPA.esc(res.tags) + '" placeholder="review, frontend" /></div>' +
          '<div style="grid-column:1/-1"><label class="fld">内容</label><textarea id="res-content" spellcheck="false" style="min-height:140px">' + MPA.esc(res.content) + "</textarea></div>" +
        "</div>" +
        '<div class="form-actions" style="display:flex;gap:8px;margin-top:12px">' +
          '<button class="btn primary" id="res-save">' + (res.editing ? "保存修改" : "创建资源") + "</button>" +
          (res.editing ? '<button class="btn ghost" id="res-cancel">取消</button>' : "") +
        "</div>" +
      "</div>" +
      '<div id="res-list">' +
        (res.list.length
          ? '<div class="card-grid">' + res.list.map(renderResourceCard).join("") + "</div>"
          : '<div class="panel"><div class="empty">暂无资源，使用上方表单创建第一条。</div></div>') +
      "</div>";

    $("#res-name", el).addEventListener("input", function () { res.name = this.value; });
    $("#res-kind", el).addEventListener("change", function () { res.kind = this.value; });
    $("#res-tags", el).addEventListener("input", function () { res.tags = this.value; });
    $("#res-content", el).addEventListener("input", function () { res.content = this.value; });
    $("#res-save", el).addEventListener("click", submitResource);

    var cancel = $("#res-cancel", el);
    if (cancel) cancel.addEventListener("click", function () { resetResForm(); renderResources(); });
    $("#res-refresh", el).addEventListener("click", function () { loadResources().then(function () { MPA.toast("已刷新"); }); });

    bindClick($("#res-list", el), "[data-act]", function (btn) {
      var card = btn.closest("[data-id]");
      var id = card ? card.dataset.id : "";
      var rec = res.list.filter(function (x) { return x.id === id; })[0];
      if (!rec) return;
      var act = btn.dataset.act;
      if (act === "copy") {
        MPA.copyText(rec.content || "", "资源内容 ");
      } else if (act === "edit") {
        res.editing = rec.id;
        res.name = rec.name || "";
        res.kind = rec.kind || "prompt";
        res.tags = (Array.isArray(rec.tags) ? rec.tags : []).join(", ");
        res.content = rec.content || "";
        renderResources();
      } else if (act === "del") {
        if (!confirm("删除资源「" + rec.name + "」？此操作无法撤销。")) return;
        MPA.api("/admin/api/resources/" + encodeURIComponent(id), { method: "DELETE" })
          .then(function () { MPA.toast("资源已删除"); loadResources(); })
          .catch(function (e) { MPA.toast(e.message, true); });
      }
    });
  }

  MPA.registerView("resources", { show: loadResources });

  /* =====================================================================
   * artifacts —— 快照 / 自定义产物：列表、下载、查看、删除（§5.3 / §3.14）
   * ===================================================================== */

  var art = { list: [], viewing: null, detail: null, cName: "", cContent: "" };

  var ART_KIND_LABEL = { config: "配置快照", usage: "用量快照", custom: "自定义" };

  function loadArtifacts() {
    return MPA.api("/admin/api/artifacts")
      .then(function (data) { art.list = data.artifacts || []; art.viewing = null; art.detail = null; })
      .catch(function (e) { art.list = []; MPA.toast(e.message, true); })
      .then(renderArtifacts);
  }

  function postArtifact(body) {
    return MPA.api("/admin/api/artifacts", { method: "POST", body: body });
  }

  function saveConfigSnapshot() {
    postArtifact({
      name: "config-snapshot-" + todayStamp(),
      kind: "config",
      mime: "application/json",
      content: JSON.stringify(MPA.state.cfg || {}, null, 2)
    }).then(function () { MPA.toast("配置快照已保存"); loadArtifacts(); })
      .catch(function (e) { MPA.toast(e.message, true); });
  }

  function saveUsageSnapshot() {
    MPA.api("/admin/api/usage?days=30")
      .then(function (usage) {
        return postArtifact({
          name: "usage-snapshot-" + todayStamp(),
          kind: "usage",
          mime: "application/json",
          content: JSON.stringify(usage, null, 2)
        });
      })
      .then(function () { MPA.toast("用量快照已保存"); loadArtifacts(); })
      .catch(function (e) { MPA.toast(e.message, true); });
  }

  function saveCustomArtifact() {
    var name = art.cName.trim();
    if (!name) { MPA.toast("名称必填", true); return; }
    if (!art.cContent) { MPA.toast("内容必填", true); return; }
    postArtifact({ name: name, kind: "custom", mime: "text/plain", content: art.cContent })
      .then(function () { MPA.toast("Artifact 已保存"); art.cName = ""; art.cContent = ""; loadArtifacts(); })
      .catch(function (e) { MPA.toast(e.message, true); });
  }

  function downloadArtifact(id) {
    MPA.api("/admin/api/artifacts/" + encodeURIComponent(id))
      .then(function (data) {
        var a = data.artifact || {};
        MPA.download(a.name || id, a.content || "", a.mime || "application/octet-stream");
      })
      .catch(function (e) { MPA.toast(e.message, true); });
  }

  function viewArtifact(id) {
    art.viewing = id;
    art.detail = null;
    renderArtifacts();
    MPA.api("/admin/api/artifacts/" + encodeURIComponent(id))
      .then(function (data) { art.detail = data; renderArtifacts(); })
      .catch(function (e) { MPA.toast(e.message, true); art.viewing = null; art.detail = null; renderArtifacts(); });
  }

  function renderArtifactDetail() {
    if (!art.viewing) return "";
    var d = art.detail;
    if (!d) return '<div class="panel"><div class="empty">正在加载产物内容…</div></div>';
    var a = d.artifact || {};
    var content = typeof a.content === "string" ? a.content : JSON.stringify(a.content || {}, null, 2);
    return '<div class="panel">' +
      '<div class="panel-head">' +
        "<h2>产物内容</h2>" +
        '<span class="sub mono">' + MPA.esc(a.name || art.viewing) + "</span>" +
        '<div class="right"><button class="btn ghost sm" id="art-back">返回列表</button></div>' +
      "</div>" +
      '<div class="code-block" style="min-height:200px;max-height:420px;overflow:auto">' + MPA.esc(content) + "</div>" +
    "</div>";
  }

  function renderArtifacts() {
    var el = byId("view-artifacts");
    if (!el) return;

    el.innerHTML =
      '<div class="page-head">' +
        "<div><h1>Artifacts</h1><p>保存配置 / 用量快照与自定义产物，可随时下载查看。</p></div>" +
        '<div class="right"><button class="btn ghost sm" id="art-refresh">刷新</button></div>' +
      "</div>" +
      '<div class="panel">' +
        '<div class="panel-head"><h2>保存快照</h2><span class="sub">内容实时取自当前配置与用量接口</span></div>' +
        '<div class="form-actions" style="display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="btn primary" id="art-snap-config">保存当前配置</button>' +
          '<button class="btn ghost" id="art-snap-usage">保存用量快照（30 天）</button>' +
        "</div>" +
      "</div>" +
      '<div class="panel">' +
        '<div class="panel-head"><h2>自定义产物</h2></div>' +
        '<div class="form-grid wide">' +
          '<div><label class="fld">名称</label><input id="art-name" value="' + MPA.esc(art.cName) + '" placeholder="例如 评审结论 v1" /></div>' +
          '<div style="grid-column:1/-1"><label class="fld">内容</label><textarea id="art-content" spellcheck="false" style="min-height:120px">' + MPA.esc(art.cContent) + "</textarea></div>" +
        "</div>" +
        '<div class="form-actions" style="display:flex;gap:8px;margin-top:12px">' +
          '<button class="btn primary" id="art-save-custom">保存产物</button>' +
        "</div>" +
      "</div>" +
      '<div class="panel tight"><div class="table-wrap" id="art-table" style="padding:4px 8px 10px"></div></div>' +
      '<div id="art-detail">' + renderArtifactDetail() + "</div>";

    var cols = [
      ["名称", function (r) { return '<span class="mono">' + MPA.esc(r.name) + "</span>"; }, true],
      ["类型", function (r) { return pill(ART_KIND_LABEL[r.kind] || r.kind || "自定义", r.kind === "config" ? "accent" : r.kind === "usage" ? "green" : ""); }, true],
      ["大小", function (r) { return fmtBytes(r.size); }],
      ["时间", function (r) {
        return r.created_at
          ? '<div>' + MPA.fmtDate(r.created_at) + '</div><div class="sub">' + MPA.fmtTime(r.created_at) + "</div>"
          : "-";
      }, true],
      ["操作", function (r) {
        return '<div style="display:flex;gap:6px">' +
          '<button class="btn ghost sm" data-act="download">下载</button>' +
          '<button class="btn ghost sm" data-act="view">查看</button>' +
          '<button class="btn danger sm" data-act="del">删除</button>' +
        "</div>";
      }, true]
    ];
    $("#art-table", el).innerHTML = MPA.table(cols, art.list);
    Array.prototype.forEach.call($("#art-table", el).querySelectorAll("tbody tr"), function (tr, i) {
      tr.dataset.id = art.list[i] ? art.list[i].id : "";
    });

    $("#art-snap-config", el).addEventListener("click", saveConfigSnapshot);
    $("#art-snap-usage", el).addEventListener("click", saveUsageSnapshot);
    $("#art-name", el).addEventListener("input", function () { art.cName = this.value; });
    $("#art-content", el).addEventListener("input", function () { art.cContent = this.value; });
    $("#art-save-custom", el).addEventListener("click", saveCustomArtifact);
    $("#art-refresh", el).addEventListener("click", function () { loadArtifacts().then(function () { MPA.toast("已刷新"); }); });

    var back = $("#art-back", el);
    if (back) back.addEventListener("click", function () { art.viewing = null; art.detail = null; renderArtifacts(); });

    bindClick($("#art-table", el), "[data-act]", function (btn) {
      var wrap = btn.closest("[data-id]");
      var id = wrap ? wrap.dataset.id : "";
      var act = btn.dataset.act;
      if (act === "download") downloadArtifact(id);
      else if (act === "view") viewArtifact(id);
      else if (act === "del") {
        var rec = art.list.filter(function (x) { return x.id === id; })[0];
        if (!confirm("删除产物「" + (rec ? rec.name : id) + "」？此操作无法撤销。")) return;
        MPA.api("/admin/api/artifacts/" + encodeURIComponent(id), { method: "DELETE" })
          .then(function () { MPA.toast("产物已删除"); loadArtifacts(); })
          .catch(function (e) { MPA.toast(e.message, true); });
      }
    });
  }

  MPA.registerView("artifacts", { show: loadArtifacts });

  /* =====================================================================
   * plugins —— 插件卡片 + 中间件规则编辑（§5.3 / §3.12）
   * ===================================================================== */

  var plg = {
    list: [],
    compat: null,
    showCompat: false,
    showImport: false,
    importText: "",
    discover: { preset: "free-api", q: "", presets: [], loading: false, data: null, error: "" },
    free: { loading: false, data: null, error: "", showAll: false },
    add: null,
  };

  function loadPlugins() {
    var ready = MPA.state.cfg ? Promise.resolve(MPA.state.cfg) : MPA.refreshConfig();
    return ready
      .then(function () {
        return Promise.all([MPA.api("/admin/api/plugins"), MPA.api("/admin/api/plugins/compat")]);
      })
      .then(function (res) {
        plg.list = (res[0] && res[0].plugins) || [];
        plg.compat = res[1] || null;
      })
      .catch(function (e) { plg.list = []; plg.compat = null; MPA.toast(e.message, true); })
      .then(function () {
        renderPlugins();
        if (discoverEnabled() && !plg.discover.data && !plg.discover.loading) loadDiscover(false);
      });
  }

  function discoverEnabled() {
    var entry = (plg.list || []).filter(function (p) { return p.id === "github-discovery"; })[0];
    return !!(entry && entry.enabled);
  }

  function loadDiscover(force) {
    var d = plg.discover;
    if (d.loading) return Promise.resolve();
    d.loading = true;
    d.error = "";
    var params = "preset=" + encodeURIComponent(d.preset);
    if (d.q) params += "&q=" + encodeURIComponent(d.q);
    if (force) params += "&refresh=1";
    plg.free.data = null;
    plg.free.error = "";
    plg.free.showAll = false;
    renderPlugins();
    return MPA.api("/admin/api/plugins/discover?" + params)
      .then(function (res) {
        d.data = res;
        d.presets = res.presets || d.presets || [];
        d.loading = false;
        renderPlugins();
      })
      .catch(function (e) {
        d.loading = false;
        d.error = (e && e.message) || "GitHub 搜索失败";
        renderPlugins();
      });
  }

  function loadFreeProviders(force) {
    var f = plg.free;
    if (f.loading) return Promise.resolve();
    f.loading = true;
    f.error = "";
    var d = plg.discover;
    var params = "preset=" + encodeURIComponent(d.preset);
    if (d.q) params += "&q=" + encodeURIComponent(d.q);
    if (force) params += "&refresh=1";
    renderPlugins();
    return MPA.api("/admin/api/plugins/discover/providers?" + params)
      .then(function (res) {
        f.data = res;
        f.loading = false;
        f.showAll = false;
        renderPlugins();
        var n = (res.providers || []).length;
        MPA.toast("已从 GitHub 仓库提取 " + n + " 个免费供应商线索");
      })
      .catch(function (e) {
        f.loading = false;
        f.error = (e && e.message) || "提取免费供应商失败";
        renderPlugins();
      });
  }

  function togglePlugin(id, enabled) {
    MPA.api("/admin/api/plugins", { method: "PUT", body: { id: id, enabled: enabled } })
      .then(function () { return loadPlugins(); })
      .catch(function (e) { MPA.toast(e.message, true); loadPlugins(); });
  }

  function savePluginConfig(card, id) {
    var config = {};
    Array.prototype.forEach.call(card.querySelectorAll("[data-cfg]"), function (input) {
      var key = input.dataset.cfg;
      var type = input.dataset.type || "string";
      if (type === "boolean") config[key] = !!input.checked;
      else if (type === "integer" || type === "number") config[key] = input.value === "" ? NaN : Number(input.value);
      else config[key] = input.value;
    });
    MPA.api("/admin/api/plugins", { method: "PUT", body: { id: id, config: config } })
      .then(function () { MPA.toast("配置已保存"); return loadPlugins(); })
      .catch(function (e) { MPA.toast(e.message, true); });
  }

  function saveMiddleware() {
    var ta = $("#mw-json", byId("view-plugins"));
    var mw;
    try { mw = JSON.parse(ta.value); }
    catch (e) { MPA.toast("JSON 无效：" + e.message, true); return; }
    if (!Array.isArray(mw)) { MPA.toast("中间件规则必须是数组", true); return; }
    MPA.saveConfig(Object.assign({}, MPA.state.cfg, { middleware: mw }))
      .then(function () { MPA.toast("中间件已保存"); })
      .catch(function (e) { MPA.toast(e.message, true); });
  }

  function compatLabel(level) {
    return level === "full" ? "完全兼容" : level === "partial" ? "部分兼容" : level === "planned" ? "预留" : "不支持";
  }

  function compatClass(level) {
    return level === "full" ? "green" : level === "partial" ? "amber" : level === "planned" ? "" : "red";
  }

  function renderSchemaFields(p) {
    var schema = p.schema || {};
    var props = schema.properties || {};
    var keys = Array.isArray(schema.order) ? schema.order : Object.keys(props);
    if (!keys.length) return "";
    var cfg = p.config || {};
    var html = keys.map(function (key) {
      var prop = props[key] || {};
      var val = cfg[key] != null ? cfg[key] : prop.default;
      var title = prop.title || key;
      if (prop.type === "boolean") {
        return '<label class="plugin-check"><input type="checkbox" data-cfg="' + MPA.esc(key) + '" data-type="boolean"' + (val ? " checked" : "") + ' /><span>' + MPA.esc(title) + "</span></label>";
      }
      if (Array.isArray(prop.enum)) {
        return '<div class="plugin-cfg-field"><label class="fld">' + MPA.esc(title) + '</label><select data-cfg="' + MPA.esc(key) + '" data-type="string">' +
          prop.enum.map(function (opt) { return '<option value="' + MPA.esc(opt) + '"' + (String(opt) === String(val) ? " selected" : "") + ">" + MPA.esc(opt) + "</option>"; }).join("") +
          "</select></div>";
      }
      var type = prop.type === "integer" || prop.type === "number" ? "number" : "text";
      var attrs = type === "number" ? ' step="' + (prop.type === "integer" ? "1" : "any") + '"' + (prop.minimum != null ? ' min="' + prop.minimum + '"' : "") + (prop.maximum != null ? ' max="' + prop.maximum + '"' : "") : "";
      return '<div class="plugin-cfg-field"><label class="fld">' + MPA.esc(title) + '</label><input type="' + type + '" data-cfg="' + MPA.esc(key) + '" data-type="' + MPA.esc(prop.type || "string") + '"' + attrs + ' value="' + MPA.esc(val != null ? val : "") + '" /></div>';
    }).join("");
    return '<div class="plugin-cfg">' + html + '<button class="btn ghost sm" data-act="cfg">保存配置</button></div>';
  }

  function renderPluginCard(p) {
    var catCls = p.category === "安全" ? "red" : p.category === "观测" ? "green" : p.category === "性能" ? "amber" : "accent";
    var avail = p.available !== false;
    var wideCls = p.id === "github-discovery" ? " wide" : "";
    return '<div class="card plugin-card' + wideCls + '" data-id="' + MPA.esc(p.id) + '">' +
      '<div class="rule-head">' +
        "<b>" + MPA.esc(p.name) + "</b>" +
        pill(p.category || "扩展", catCls) +
        '<label class="switch" style="margin-left:auto" title="' + (avail ? "启用/停用" : "预留插件，暂不可启用") + '">' +
          '<input type="checkbox" data-role="switch" ' + (p.enabled ? "checked" : "") + (avail ? "" : " disabled") + " />" +
          "<i></i>" +
        "</label>" +
      "</div>" +
      '<div class="rule-line plugin-desc">' + MPA.esc(p.description || "") + "</div>" +
      (p.compatNote && p.compat !== "full" ? '<div class="plugin-note">' + MPA.esc(p.compatNote) + "</div>" : "") +
      '<div class="plugin-meta">' +
        (p.officialId ? "<span>官方 ID <code>" + MPA.esc(p.officialId) + "</code></span>" : (p.id === "github-discovery" ? "<span>GitHub API · 结果未验证</span>" : "<span>云端内置</span>")) +
        (p.officialId ? (avail ? pill(compatLabel(p.compat), compatClass(p.compat)) : pill("预留", "")) : (avail ? "" : pill("预留", ""))) +
      "</div>" +
      (p.configurable && p.schema ? renderSchemaFields(p) : "") +
    "</div>";
  }

  function renderCompatPanel() {
    var c = plg.compat;
    if (!c) return "";
    var s = c.summary || {};
    var official = c.official || [];
    var html = '<div class="panel compat-panel">' +
      '<div class="panel-head">' +
        "<h2>官方插件兼容</h2>" +
        '<span class="pill accent">Host API ^' + MPA.esc(c.hostApi || "1.0") + "</span>" +
        '<span class="sub">识别 yetone/magpie 内置插件 ID 与 plugins.yml 启停/配置</span>' +
        '<div class="right">' +
          '<button class="btn ghost sm" id="plg-compat-toggle">' + (plg.showCompat ? "收起映射" : "映射清单") + "</button>" +
          '<button class="btn ghost sm" id="plg-import-toggle">' + (plg.showImport ? "收起导入" : "导入配置") + "</button>" +
          '<button class="btn ghost sm" id="plg-export">导出 JSON</button>' +
        "</div>" +
      "</div>" +
      '<div class="compat-summary">' +
        '<span class="compat-stat"><b>' + MPA.esc(s.total || official.length) + "</b> 个官方内置插件</span>" +
        '<span class="compat-stat"><b class="good">' + MPA.esc(s.full || 0) + "</b> 完全兼容</span>" +
        '<span class="compat-stat"><b class="warn">' + MPA.esc(s.partial || 0) + "</b> 部分兼容</span>" +
        '<span class="compat-stat"><b class="bad">' + MPA.esc(s.unsupported || 0) + "</b> 暂不支持</span>" +
        '<span class="compat-stat"><b>' + MPA.esc(s.enabled || 0) + "</b> 当前启用</span>" +
      "</div>";
    if (plg.showCompat) {
      html += '<div class="compat-list">' + official.map(function (o) {
        var target = o.target && o.target.indexOf("core:") === 0 ? "核心 · " + o.target.slice(5) : o.target ? "→ " + o.target : "未映射";
        return '<div class="compat-item" data-official="' + MPA.esc(o.id) + '">' +
          '<div class="compat-main"><div><b>' + MPA.esc(o.label || o.id) + '</b> <code>' + MPA.esc(o.id) + "</code></div>" +
          '<div class="compat-note">' + MPA.esc(o.note || "") + "</div></div>" +
          '<div class="compat-side"><span>' + MPA.esc(target) + "</span>" + pill(compatLabel(o.compat), compatClass(o.compat)) + "</div>" +
        "</div>";
      }).join("") + "</div>";
    }
    if (plg.showImport) {
      var placeholder = '{"preset":"all","plugins":[{"id":"redact","enabled":true},{"id":"budget","enabled":true,"config":{"rpm":120}}]}';
      html += '<div class="compat-import">' +
        '<div class="sub">粘贴官方 plugins.yml 的 JSON 等价结构（支持 { preset, plugins: [...] }、单个 manifest 或数组）；未知/不支持项会被跳过并列在结果中。</div>' +
        '<textarea id="plg-import-json" spellcheck="false" placeholder="' + MPA.esc(placeholder) + '">' + MPA.esc(plg.importText) + "</textarea>" +
        '<div class="form-actions" style="display:flex;gap:8px;margin-top:10px">' +
          '<button class="btn primary sm" id="plg-import-apply">应用导入</button>' +
          '<button class="btn ghost sm" id="plg-import-clear">清空</button>' +
        "</div>" +
      "</div>";
    }
    return html + "</div>";
  }

  function applyImport() {
    var ta = $("#plg-import-json", byId("view-plugins"));
    var payload;
    try { payload = JSON.parse(ta ? ta.value : ""); }
    catch (e) { MPA.toast("JSON 无效：" + e.message, true); return; }
    MPA.api("/admin/api/plugins/compat/import", { method: "POST", body: payload })
      .then(function (res) {
        var sum = res.summary || {};
        var msg = "已导入：应用 " + (sum.applied || 0) + "，记录 " + (sum.recorded || 0) + "，跳过 " + (sum.skipped || 0);
        MPA.toast(msg);
        if (res.skipped && res.skipped.length) {
          var first = res.skipped[0];
          MPA.toast("跳过 " + first.id + "：" + first.reason, true);
        }
        plg.showImport = false;
        plg.importText = "";
        return loadPlugins();
      })
      .catch(function (e) { MPA.toast(e.message, true); });
  }

  function exportCompat() {
    if (!plg.compat || !plg.compat.export) { MPA.toast("暂无可导出的兼容配置", true); return; }
    var text = JSON.stringify(plg.compat.export, null, 2) + "\n";
    var blob = new Blob([text], { type: "application/json" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "magpie-plugins.json";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    MPA.toast("已导出兼容配置");
  }

  function renderDiscoverResults(data) {
    if (!data) return "";
    var items = data.results || [];
    if (!items.length) return '<div class="empty">没有找到匹配仓库，试试更换预设或关键词。</div>';
    var cards = items.map(function (r) {
      var topics = (r.topics || []).map(function (t) { return '<span class="pill mono">' + MPA.esc(t) + "</span>"; }).join("");
      var meta = [
        "★ " + MPA.fmtNum(r.stars),
        r.language ? MPA.esc(r.language) : "",
        r.license ? MPA.esc(r.license) : "未标注协议",
        r.updatedAt ? "更新 " + MPA.esc(MPA.fmtDate(new Date(r.updatedAt).getTime())) : "",
      ].filter(Boolean).join(" · ");
      return '<div class="discover-card">' +
        '<div class="discover-head">' +
          '<a href="' + MPA.esc(r.url) + '" target="_blank" rel="noopener noreferrer"><b>' + MPA.esc(r.fullName) + "</b></a>" +
          (r.freeHint ? pill("免费线索", "green") : "") +
          (r.archived ? pill("已归档", "amber") : "") +
        "</div>" +
        '<div class="discover-desc">' + MPA.esc(r.description || "暂无描述") + "</div>" +
        '<div class="discover-meta">' + meta + "</div>" +
        (topics ? '<div class="discover-topics">' + topics + "</div>" : "") +
        '<div class="discover-actions">' +
          (r.category === "api" ? '<button class="btn primary sm disc-add" data-repo-url="' + MPA.esc(r.url) + '">添加供应商</button>' : "") +
          '<a class="btn ghost sm" href="' + MPA.esc(r.url) + '" target="_blank" rel="noopener noreferrer">打开仓库</a>' +
          (r.homepage ? '<a class="btn ghost sm" href="' + MPA.esc(r.homepage) + '" target="_blank" rel="noopener noreferrer">主页</a>' : "") +
          '<button class="btn ghost sm disc-copy" data-copy-url="' + MPA.esc(r.url) + '">复制链接</button>' +
        "</div>" +
      "</div>";
    }).join("");
    var metaLine = "共 " + MPA.fmtNum(data.total) + " 个结果 · 当前展示 " + items.length + " 个" +
      (data.cached ? ' · <span class="pill">缓存</span>' : "") +
      (data.hasToken ? "" : " · 未配置 GITHUB_TOKEN") +
      ' · 查询 <code>' + MPA.esc(data.query || "") + "</code>";
    return '<div class="discover-summary">' + metaLine + "</div>" +
      '<div class="discover-grid">' + cards + "</div>" +
      '<div class="discover-disclaimer">以上结果来自 GitHub 公共仓库搜索索引，未验证 API 可用性、免费额度、许可或合规性；接入前请阅读仓库说明并自行承担风险。</div>';
  }

  function renderFreeProviders() {
    if (!discoverEnabled()) return "";
    var f = plg.free;
    if (!f.loading && !f.data && !f.error) return "";
    var head = '<div class="panel-head">' +
      "<h2>免费供应商</h2>" +
      '<span class="pill green">README 提取</span>' +
      '<span class="sub">从 GitHub 免费 API 清单的 README 中提取；未验证接口可用性、额度或合规性</span>' +
      '<div class="right fv-head-actions">' +
        (f.data ? '<button class="btn ghost sm" id="fv-refresh"' + (f.loading ? " disabled" : "") + ">" + (f.loading ? "提取中…" : "重新提取") + "</button>" : "") +
        '<button class="btn ghost sm" id="fv-collapse">收起</button>' +
      "</div>" +
    "</div>";
    var body = "";
    if (f.loading) {
      body = '<div class="empty">正在读取 GitHub 仓库 README 并提取供应商…</div>';
    } else if (f.error) {
      body = '<div class="empty discover-error">' + MPA.esc(f.error) + '</div><div class="discover-actions" style="justify-content:center"><button class="btn ghost sm" id="fv-retry">重试</button></div>';
    } else if (f.data) {
      var ps = f.data.providers || [];
      var addable = ps.filter(function (x) { return !x.existing && x.baseUrl; });
      var withBase = ps.filter(function (x) { return !!x.baseUrl; });
      var repos = f.data.scannedRepos || [];
      var repoPills = repos.map(function (r) {
        return '<span class="pill" title="' + MPA.esc(r.ok ? (r.providerCount + " 个候选") : (r.error || "README 读取失败")) + '">' + MPA.esc(r.fullName) + (r.ok ? " · " + r.providerCount : " · 失败") + "</span>";
      }).join("");
      var shown = f.showAll ? ps : ps.slice(0, 24);
      var cards = shown.map(function (p) {
        var tags = (p.tags || []).map(function (t) {
          return pill(t, t === "已存在" || t === "免Key" ? "green" : (t === "免费线索" ? "amber" : ""));
        }).join("");
        var modelsHtml = "";
        if (p.models && p.models.length) {
          modelsHtml = '<div class="fv-models">' + p.models.slice(0, 4).map(function (m) { return "<code>" + MPA.esc(m) + "</code>"; }).join("") +
            (p.models.length > 4 ? '<span class="fv-meta">+' + (p.models.length - 4) + " 个模型</span>" : "") + "</div>";
        } else if (p.modelsHint) {
          modelsHtml = '<div class="fv-meta">模型线索：' + MPA.esc(p.modelsHint) + "</div>";
        }
        var src = "";
        if (p.sourceRepo) {
          var repoUrl = p.sourceUrl || (p.sources && p.sources[0] && p.sources[0].url) || "";
          src = repoUrl ? '<a href="' + MPA.esc(repoUrl) + '" target="_blank" rel="noopener noreferrer">' + MPA.esc(p.sourceRepo) + "</a>" : MPA.esc(p.sourceRepo);
        }
        return '<div class="fv-card' + (p.existing ? " existing" : "") + '">' +
          '<div class="fv-head"><span class="fv-name">' + MPA.esc(p.name) + "</span>" +
            (p.existing ? pill("已存在", "green") : "") +
            (p.confidence != null ? '<span class="pill" title="按字段完整度估算的提取置信度">置信 ' + MPA.esc(p.confidence) + "</span>" : "") +
          "</div>" +
          '<div class="discover-topics">' + tags + "</div>" +
          (p.baseUrl ? '<div class="fv-base">' + MPA.esc(p.baseUrl) + "</div>" : '<div class="fv-base missing">未提取到公开 Base URL</div>') +
          modelsHtml +
          (p.notes ? '<div class="fv-note">' + MPA.esc(p.notes) + "</div>" : "") +
          '<div class="fv-meta">来源 ' + src + (p.repoStars ? " · ★ " + MPA.fmtNum(p.repoStars) : "") + "</div>" +
          '<div class="discover-actions">' +
            (p.existing
              ? '<button class="btn ghost sm" disabled>已在供应商中</button>'
              : '<button class="btn primary sm fv-add" data-prov-id="' + MPA.esc(p.id) + '"' + (p.baseUrl ? "" : ' title="未提取到 Base URL，添加后需手动填写"') + ">添加为供应商</button>") +
            (p.keyUrl ? '<a class="btn ghost sm" href="' + MPA.esc(p.keyUrl) + '" target="_blank" rel="noopener noreferrer">获取 Key</a>' : "") +
            (p.url ? '<a class="btn ghost sm" href="' + MPA.esc(p.url) + '" target="_blank" rel="noopener noreferrer">官网</a>' : "") +
          "</div>" +
        "</div>";
      }).join("");
      body = '<div class="fv-summary">扫描 ' + (repos.length || 0) + " 个仓库 · 提取 " + MPA.fmtNum(ps.length) + " 个供应商 · " + withBase.length + " 个有 Base URL · " + addable.length + " 个可添加" +
          (f.data.cached ? ' · <span class="pill">缓存</span>' : "") +
          ' · 查询 <code>' + MPA.esc(f.data.query || "") + "</code></div>" +
        '<div class="fv-repos">' + repoPills + "</div>" +
        (addable.length ? '<div class="discover-actions" style="margin:0 0 10px"><button class="btn primary sm" id="fv-add-all">全部加入供应商（' + addable.length + "）</button></div>" : "") +
        (ps.length ? '<div class="fv-grid">' + cards + "</div>" : '<div class="empty">这些仓库的 README 中没有识别到结构化供应商条目，试试更换查询或仓库。</div>') +
        (ps.length > 24 ? '<div class="discover-actions" style="justify-content:center;margin-top:10px"><button class="btn ghost sm" id="fv-more">' + (f.showAll ? "收起列表" : "显示全部 " + ps.length + " 个") + "</button></div>" : "") +
        '<div class="discover-disclaimer">以上供应商由 README 文本自动解析，可能包含过期、非官方或错误信息；保存前请核对 Base URL、模型名与使用条款。</div>';
    }
    return '<div class="panel free-prov-panel" id="plg-freeprov">' + head + body + "</div>";
  }

  function openAddProviderFromCandidate(c) {
    var groups = Object.keys((MPA.state.cfg && MPA.state.cfg.routes && MPA.state.cfg.routes.groups) || {});
    var defGroup = groups.indexOf("free") >= 0 ? "free" : (groups[0] || "__new__");
    var tags = (c.tags || []).filter(function (t) { return t !== "已存在"; });
    if (tags.indexOf("GitHub发现") < 0) tags.unshift("GitHub发现");
    plg.add = {
      repo: { fullName: c.sourceRepo || "GitHub README", url: c.sourceUrl || "" },
      id: c.id || providerSlug(c),
      baseUrl: c.baseUrl || "",
      apiKey: "",
      model: (c.models || []).join(", "),
      tags: tags.join(", "),
      group: defGroup,
      newGroup: defGroup === "__new__" ? "free" : "",
    };
    renderPlugins();
  }

  function bulkAddFreeProviders() {
    var data = plg.free.data;
    if (!data) return;
    var cands = (data.providers || []).filter(function (x) { return !x.existing && x.baseUrl; });
    if (!cands.length) { MPA.toast("没有可添加的供应商", true); return; }
    var btn = $("#fv-add-all");
    if (btn) { btn.disabled = true; btn.textContent = "加入中…"; }
    MPA.refreshConfig().then(function (cfg) {
      cfg = cfg || MPA.state.cfg;
      if (!Array.isArray(cfg.providers)) cfg.providers = [];
      var used = {};
      cfg.providers.forEach(function (p) { used[p.id] = true; });
      var added = [];
      cands.forEach(function (c) {
        var id = c.id || providerSlug(c);
        var baseId = id;
        var n = 2;
        while (used[id]) id = baseId.slice(0, 32) + "-" + (n++);
        used[id] = true;
        var tags = (c.tags || []).filter(function (t) { return t !== "已存在" && t !== "GitHub发现" && t !== "免Key线索"; });
        tags.unshift("GitHub发现");
        if (tags.indexOf("需Key") < 0) tags.push("需Key");
        var models = (c.models && c.models.length) ? c.models.slice() : "*";
        cfg.providers.push({ id: id, protocol: "openai", baseUrl: c.baseUrl, models: models, keys: [], keyStrategy: "order", enabled: true, tags: tags });
        c.existing = true;
        c.existingId = id;
        added.push(id);
      });
      return MPA.saveConfig(cfg).then(function () { return added; });
    }).then(function (added) {
      MPA.toast("已加入 " + added.length + " 家供应商，请在供应商页填写 Key");
      renderPlugins();
    }).catch(function (e) {
      MPA.toast((e && e.message) || "批量添加失败", true);
      renderPlugins();
    });
  }

  function renderDiscoverPanel() {
    if (!discoverEnabled()) return "";
    var d = plg.discover;
    var presets = (d.presets && d.presets.length ? d.presets : (d.data && d.data.presets) || []);
    var tabs = presets.map(function (p) {
      return '<button class="disc-tab' + (d.preset === p.id && !d.q ? " on" : "") + '" data-preset="' + MPA.esc(p.id) + '" title="' + MPA.esc(p.description || "") + '">' + MPA.esc(p.label) + "</button>";
    }).join("");
    var body = "";
    if (d.loading) body = '<div class="empty">正在通过 GitHub 搜索…</div>';
    else if (d.error) body = '<div class="empty discover-error">' + MPA.esc(d.error) + '</div><div class="discover-actions" style="justify-content:center"><button class="btn ghost sm" id="disc-retry">重试</button></div>';
    else body = renderDiscoverResults(d.data);
    return '<div class="panel discover-panel" id="plg-discover">' +
      '<div class="panel-head">' +
        "<h2>GitHub 免费资源发现</h2>" +
        '<span class="pill accent">自动搜索</span>' +
        '<span class="sub">搜索免费 AI API 与跨应用 AI 插件/扩展；不限于 Magpie 官方生态</span>' +
        '<div class="right"><button class="btn primary sm" id="disc-providers"' + (plg.free.loading ? " disabled" : "") + ">" + (plg.free.loading ? "提取中…" : "获取免费供应商") + "</button>" +
          '<button class="btn ghost sm" id="disc-refresh"' + (d.loading ? " disabled" : "") + ">" + (d.loading ? "搜索中…" : "刷新") + "</button></div>" +
      "</div>" +
      '<div class="discover-tabs">' + tabs + "</div>" +
      '<div class="discover-search">' +
        '<input id="disc-q" value="' + MPA.esc(d.q) + '" placeholder="自定义 GitHub 搜索词，例如 free api / topic:mcp-server" />' +
        '<button class="btn primary sm" id="disc-search">搜索 GitHub</button>' +
      "</div>" +
      body +
    "</div>";
  }

  function providerSlug(repo) {
    var base = String((repo && repo.name) || "github-api").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);
    return base || "github-api";
  }

  function openAddProvider(repo) {
    var groups = Object.keys((MPA.state.cfg && MPA.state.cfg.routes && MPA.state.cfg.routes.groups) || {});
    var defGroup = groups.indexOf("free") >= 0 ? "free" : (groups[0] || "__new__");
    plg.add = {
      repo: repo,
      id: providerSlug(repo),
      baseUrl: "",
      apiKey: "",
      model: "",
      tags: "GitHub发现, OpenAI兼容, 免费线索, 免Key",
      group: defGroup,
      newGroup: defGroup === "__new__" ? "free" : "",
    };
    renderPlugins();
  }

  function renderAddProviderModal() {
    var a = plg.add;
    if (!a) return "";
    var groups = Object.keys((MPA.state.cfg && MPA.state.cfg.routes && MPA.state.cfg.routes.groups) || {});
    if (!groups.length) groups = ["free"];
    var opts = groups.map(function (g) {
      return '<option value="' + MPA.esc(g) + '"' + (a.group === g ? " selected" : "") + ">" + MPA.esc(g) + "</option>";
    }).join("") + '<option value="__new__"' + (a.group === "__new__" ? " selected" : "") + ">＋ 新建路由组</option>";
    return '<div class="overlay show" id="disc-add-overlay">' +
      '<div class="disc-add-box">' +
        '<div class="panel-head"><h2>添加供应商</h2><span class="sub">来源：' + MPA.esc(a.repo.fullName || "") + "</span></div>" +
        '<p class="disc-add-note">已从 README 预填 Base URL 与模型线索，请核对实际接口地址、模型名和密钥；留空 API Key 表示无需密钥的公开端点。</p>' +
        '<label class="fld">供应商 ID</label><input id="disc-add-id" value="' + MPA.esc(a.id) + '" placeholder="pollinations" autocomplete="off" />' +
        '<label class="fld">Base URL（OpenAI 兼容根地址）</label><input id="disc-add-base" value="' + MPA.esc(a.baseUrl) + '" placeholder="https://text.pollinations.ai/openai" autocomplete="off" />' +
        '<label class="fld">API Key（可选）</label><input id="disc-add-key" type="password" value="' + MPA.esc(a.apiKey) + '" placeholder="留空 = 无需密钥公开端点" autocomplete="off" />' +
        '<label class="fld">模型名（使用上游原名，多个用逗号分隔；首个加入路由）</label><input id="disc-add-model" value="' + MPA.esc(a.model) + '" placeholder="openai-fast / gpt-4o-mini" autocomplete="off" />' +
        '<label class="fld">标签（逗号分隔）</label><input id="disc-add-tags" value="' + MPA.esc(a.tags || "") + '" placeholder="GitHub发现, 免费线索, 免Key, OpenAI兼容" autocomplete="off" />' +
        '<label class="fld">加入路由组（追加为兜底候选）</label><select id="disc-add-group">' + opts + "</select>" +
        '<div id="disc-add-newgroup-wrap" style="display:' + (a.group === "__new__" ? "block" : "none") + '">' +
          '<label class="fld">新路由组名称</label><input id="disc-add-newgroup" value="' + MPA.esc(a.newGroup || "") + '" placeholder="free" autocomplete="off" />' +
        "</div>" +
        '<p class="login-err" id="disc-add-err" style="display:none"></p>' +
        '<div class="form-actions" style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">' +
          '<button class="btn ghost sm" id="disc-add-cancel" type="button">取消</button>' +
          '<button class="btn primary sm" id="disc-add-save" type="button">保存并加入路由</button>' +
        "</div>" +
      "</div>" +
    "</div>";
  }

  function saveDiscoveredProvider() {
    var box = $("#disc-add-overlay");
    if (!box) return;
    var err = $("#disc-add-err", box);
    var fail = function (msg) { if (err) { err.textContent = msg; err.style.display = "block"; } };
    var id = $("#disc-add-id", box).value.trim();
    var baseUrl = $("#disc-add-base", box).value.trim();
    var apiKey = $("#disc-add-key", box).value.trim();
    var modelsRaw = $("#disc-add-model", box).value.trim();
    var models = modelsRaw.split(/[,，\n]/).map(function (s) { return s.trim(); }).filter(Boolean);
    var tagsRaw = ($("#disc-add-tags", box) && $("#disc-add-tags", box).value) || "";
    var tags = tagsRaw.split(/[,，、\n]/).map(function (s) { return s.trim(); }).filter(Boolean);
    var group = $("#disc-add-group", box).value;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(id)) return fail("供应商 ID 只能包含字母、数字、- 和 _（1–40 位）");
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) return fail("Base URL 需以 http:// 或 https:// 开头");
    if (!models.length) return fail("请填写至少一个模型名");
    if (models.some(function (m) { return m === "*"; })) return fail("请填写具体模型名，不要使用 *");
    if (group === "__new__") {
      group = $("#disc-add-newgroup", box).value.trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(group)) return fail("路由组名只能包含字母、数字、- 和 _（1–40 位）");
    }
    var btn = $("#disc-add-save", box);
    btn.disabled = true;
    btn.textContent = "保存中…";
    MPA.refreshConfig().then(function (cfg) {
      cfg = cfg || MPA.state.cfg;
      if (!Array.isArray(cfg.providers)) cfg.providers = [];
      if (cfg.providers.some(function (p) { return p.id === id; })) throw new Error("供应商 ID 已存在：" + id);
      var provider = { id: id, protocol: "openai", baseUrl: baseUrl, models: models, keys: apiKey ? [apiKey] : [], keyStrategy: "order", enabled: true, tags: tags };
      if (!apiKey) provider.keyless = true;
      cfg.providers.push(provider);
      cfg.routes = cfg.routes || {};
      cfg.routes.groups = cfg.routes.groups && typeof cfg.routes.groups === "object" ? cfg.routes.groups : {};
      var target = id + "/" + models[0];
      var g = cfg.routes.groups[group];
      if (g === undefined) {
        cfg.routes.groups[group] = [target];
      } else if (Array.isArray(g)) {
        if (g.indexOf(target) < 0) g.push(target);
      } else if (g && typeof g === "object") {
        if (g.mode === "smart") {
          g.categories = g.categories || {};
          if (!Array.isArray(g.categories.default)) g.categories.default = [];
          if (g.categories.default.indexOf(target) < 0) g.categories.default.push(target);
        } else {
          g.targets = Array.isArray(g.targets) ? g.targets : [];
          var exists = g.targets.some(function (t) { return (typeof t === "string" ? t : t && t.target) === target; });
          if (!exists) {
            var hasObj = g.targets.some(function (t) { return t && typeof t === "object"; });
            g.targets.push(hasObj ? { target: target, weight: 1 } : target);
          }
        }
      } else {
        throw new Error("路由组格式无效");
      }
      return MPA.saveConfig(cfg).then(function () { return group; });
    }).then(function (group) {
      plg.add = null;
      MPA.toast("已添加供应商 " + id + "，并加入路由组 " + group);
      return loadPlugins();
    }).catch(function (e) {
      btn.disabled = false;
      btn.textContent = "保存并加入路由";
      fail((e && e.message) || "保存失败");
    });
  }

  function renderPlugins() {
    var el = byId("view-plugins");
    if (!el) return;
    var mw = (MPA.state.cfg && MPA.state.cfg.middleware) || [];

    el.innerHTML =
      '<div class="page-head">' +
        "<div><h1>插件</h1><p>启停网关内置插件、查看官方兼容映射，并编辑转发前生效的中间件规则。</p></div>" +
        '<div class="right"><button class="btn ghost sm" id="plg-refresh">刷新</button></div>' +
      "</div>" +
      renderCompatPanel() +
      '<div class="card-grid plugin-grid" id="plg-grid">' +
        (plg.list.length ? plg.list.map(renderPluginCard).join("") : '<div class="panel"><div class="empty">暂无插件</div></div>') +
      "</div>" +
      renderDiscoverPanel() +
      renderFreeProviders() +
      '<div class="panel">' +
        '<div class="panel-head">' +
          "<h2>中间件规则</h2>" +
          '<span class="sub">动作：block / replace_text / set_system / set_param / delete_param / set_header</span>' +
        "</div>" +
        '<textarea id="mw-json" spellcheck="false" style="min-height:240px">' + MPA.esc(JSON.stringify(mw, null, 2)) + "</textarea>" +
        '<div class="form-actions" style="display:flex;gap:8px;margin-top:12px">' +
          '<button class="btn primary" id="mw-save">保存规则</button>' +
        "</div>" +
      "</div>" +
      renderAddProviderModal();

    $("#mw-save", el).addEventListener("click", saveMiddleware);
    $("#plg-refresh", el).addEventListener("click", function () { loadPlugins().then(function () { MPA.toast("已刷新"); }); });
    var compatToggle = $("#plg-compat-toggle", el);
    if (compatToggle) compatToggle.addEventListener("click", function () { plg.showCompat = !plg.showCompat; renderPlugins(); });
    var importToggle = $("#plg-import-toggle", el);
    if (importToggle) importToggle.addEventListener("click", function () { plg.showImport = !plg.showImport; renderPlugins(); });
    var exportBtn = $("#plg-export", el);
    if (exportBtn) exportBtn.addEventListener("click", exportCompat);
    var importApply = $("#plg-import-apply", el);
    if (importApply) importApply.addEventListener("click", applyImport);
    var importClear = $("#plg-import-clear", el);
    if (importClear) importClear.addEventListener("click", function () { plg.importText = ""; var ta = $("#plg-import-json", el); if (ta) ta.value = ""; });
    var importTa = $("#plg-import-json", el);
    if (importTa) importTa.addEventListener("input", function () { plg.importText = importTa.value; });

    var grid = $("#plg-grid", el);
    Array.prototype.forEach.call(grid.querySelectorAll(".plugin-card"), function (card) {
      var id = card.dataset.id;
      var sw = $('[data-role="switch"]', card);
      if (sw) sw.addEventListener("change", function () { togglePlugin(id, sw.checked); });
      var cfgBtn = $('[data-act="cfg"]', card);
      if (cfgBtn) cfgBtn.addEventListener("click", function () { savePluginConfig(card, id); });
    });

    var disc = $("#plg-discover", el);
    if (disc) {
      var refreshBtn = $("#disc-refresh", disc);
      if (refreshBtn) refreshBtn.addEventListener("click", function () { loadDiscover(true); });
      var retryBtn = $("#disc-retry", disc);
      if (retryBtn) retryBtn.addEventListener("click", function () { loadDiscover(false); });
      var searchBtn = $("#disc-search", disc);
      var qInput = $("#disc-q", disc);
      var doSearch = function () {
        plg.discover.q = qInput ? qInput.value.trim() : "";
        loadDiscover(false);
      };
      if (searchBtn) searchBtn.addEventListener("click", doSearch);
      if (qInput) qInput.addEventListener("keydown", function (ev) { if (ev.key === "Enter") { ev.preventDefault(); doSearch(); } });
      Array.prototype.forEach.call(disc.querySelectorAll(".disc-tab"), function (tab) {
        tab.addEventListener("click", function () {
          plg.discover.preset = tab.dataset.preset;
          plg.discover.q = "";
          loadDiscover(false);
        });
      });
      Array.prototype.forEach.call(disc.querySelectorAll(".disc-copy"), function (btn) {
        btn.addEventListener("click", function () { MPA.copyText(btn.getAttribute("data-copy-url") || "", "仓库链接"); });
      });
      Array.prototype.forEach.call(disc.querySelectorAll(".disc-add"), function (btn) {
        btn.addEventListener("click", function () {
          var url = btn.getAttribute("data-repo-url") || "";
          var repo = ((plg.discover.data && plg.discover.data.results) || []).filter(function (r) { return r.url === url; })[0];
          if (repo) openAddProvider(repo);
        });
      });
    }

    var discProvidersBtn = $("#disc-providers", el);
    if (discProvidersBtn) discProvidersBtn.addEventListener("click", function () { loadFreeProviders(false); });
    var fv = $("#plg-freeprov", el);
    if (fv) {
      var fvRefresh = $("#fv-refresh", fv);
      if (fvRefresh) fvRefresh.addEventListener("click", function () { loadFreeProviders(true); });
      var fvRetry = $("#fv-retry", fv);
      if (fvRetry) fvRetry.addEventListener("click", function () { loadFreeProviders(false); });
      var fvCollapse = $("#fv-collapse", fv);
      if (fvCollapse) fvCollapse.addEventListener("click", function () { plg.free.data = null; plg.free.error = ""; renderPlugins(); });
      var fvMore = $("#fv-more", fv);
      if (fvMore) fvMore.addEventListener("click", function () { plg.free.showAll = !plg.free.showAll; renderPlugins(); });
      var fvAddAll = $("#fv-add-all", fv);
      if (fvAddAll) fvAddAll.addEventListener("click", bulkAddFreeProviders);
      Array.prototype.forEach.call(fv.querySelectorAll(".fv-add"), function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-prov-id") || "";
          var list = (plg.free.data && plg.free.data.providers) || [];
          var c = list.filter(function (x) { return x.id === id; })[0];
          if (c) openAddProviderFromCandidate(c);
        });
      });
    }

    var addBox = $("#disc-add-overlay", el);
    if (addBox) {
      var closeAdd = function () { plg.add = null; renderPlugins(); };
      $("#disc-add-cancel", addBox).addEventListener("click", closeAdd);
      addBox.addEventListener("click", function (ev) { if (ev.target === addBox) closeAdd(); });
      var groupSel = $("#disc-add-group", addBox);
      groupSel.addEventListener("change", function () {
        var wrap = $("#disc-add-newgroup-wrap", addBox);
        if (wrap) wrap.style.display = groupSel.value === "__new__" ? "block" : "none";
      });
      $("#disc-add-save", addBox).addEventListener("click", saveDiscoveredProvider);
    }
  }

  MPA.registerView("plugins", { show: loadPlugins });
})();

/*
 * cf-magpie admin console · core shell (MPA)
 * 纯浏览器经典脚本（IIFE，无 import/export），挂载到 window.MPA。
 * 依赖：admin.html 中提供的 DOM（#nav / .view / #login-overlay / #toast 等）。
 */
(function () {
  "use strict";

  var state = { cfg: null, view: null, sub: {} };
  var viewHandlers = {};

  /* ---------- DOM helpers ---------- */
  function $(s) { return document.querySelector(s); }
  function $$(s) { return Array.prototype.slice.call(document.querySelectorAll(s)); }

  function adminKey() { return localStorage.getItem("magpie_admin_key") || ""; }

  /* ---------- toast / copy ---------- */
  function toast(msg, bad) {
    var t = $("#toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.toggle("bad", !!bad);
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove("show"); }, 2300);
  }

  function copyText(text, label) {
    var done = function () { toast((label || "已复制") + "到剪贴板"); };
    var fail = function () {
      var ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); toast("已复制"); } catch (_) { toast("复制失败", true); }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fail);
    } else {
      fail();
    }
  }

  /* ---------- API ---------- */
  function api(path, opts) {
    opts = opts || {};
    var headers = { "content-type": "application/json", "x-admin-key": adminKey() };
    if (opts.headers) Object.keys(opts.headers).forEach(function (k) { headers[k] = opts.headers[k]; });
    var body = opts.body && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body;
    var method = opts.method || (body ? "POST" : "GET");

    return fetch(path, { method: method, headers: headers, body: body }).then(function (res) {
      var data = null;
      return res.json().catch(function () { return null; }).then(function (parsed) {
        data = parsed;
        if (res.status === 401) {
          var ov = $("#login-overlay");
          if (ov) ov.classList.add("show");
          throw new Error((data && data.error && data.error.message) || "unauthorized");
        }
        if (!res.ok) throw new Error((data && data.error && data.error.message) || ("HTTP " + res.status));
        return data;
      });
    });
  }

  /* ---------- formatters ---------- */
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fmtNum(n) { return Number(n || 0).toLocaleString("en-US"); }
  function fmtMoney(n) { return "$" + Number(n || 0).toFixed(4); }

  function pad2(x) { return String(x).padStart(2, "0"); }

  function fmtTime(ts) {
    var d = new Date(ts);
    var hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
    if (d.toDateString() === new Date().toDateString()) return hm;
    return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + hm;
  }

  function fmtDate(ts) {
    var d = new Date(ts);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function shortModel(m) {
    m = String(m || "");
    var parts = m.split("/");
    return parts[parts.length - 1].replace(/^@cf\//, "");
  }

  function shortSession(s, n) {
    s = String(s || "");
    n = n || 24;
    return s.length > n ? s.slice(0, n) + "…" : s;
  }

  /* ---------- table / pill / chart ---------- */
  function table(cols, rows) {
    if (!rows || !rows.length) return '<div class="empty">暂无数据</div>';
    return "<table><thead><tr>" + cols.map(function (c) {
      return "<th>" + esc(c[0]) + "</th>";
    }).join("") + "</tr></thead><tbody>" + rows.map(function (r) {
      return "<tr>" + cols.map(function (c) {
        var v = typeof c[1] === "function" ? c[1](r) : r[c[1]];
        return "<td>" + (c[2] ? v : esc(v)) + "</td>";
      }).join("") + "</tr>";
    }).join("") + "</tbody></table>";
  }

  function statusPill(code) {
    var n = Number(code);
    if (n >= 200 && n < 300) return '<span class="pill green">' + n + "</span>";
    if (n === 429) return '<span class="pill amber">' + n + "</span>";
    if (n >= 400) return '<span class="pill red">' + n + "</span>";
    return esc(code);
  }

  function ensureChartX(el, opts) {
    if (opts.x) return opts.x;
    var nx = el.nextElementSibling;
    if (nx && nx.classList && nx.classList.contains("chart-x")) return nx;
    var x = document.createElement("div");
    x.className = "chart-x";
    el.insertAdjacentElement("afterend", x);
    return x;
  }

  function barChart(el, opts) {
    if (!el) return;
    opts = opts || {};
    var labels = opts.labels || [];
    var values = opts.values || [];
    var format = opts.format || fmtNum;
    var color = opts.color;

    if (!values.length) {
      el.innerHTML = '<div class="chart-empty" style="width:100%">暂无数据</div>';
      var xEmpty = opts.x || (el.nextElementSibling && el.nextElementSibling.classList.contains("chart-x") ? el.nextElementSibling : null);
      if (xEmpty) xEmpty.innerHTML = "";
      return;
    }
    var max = Math.max.apply(null, values.map(function (v) { return Number(v || 0); }).concat([1]));
    el.innerHTML = values.map(function (v, i) {
      var n = Number(v || 0);
      var pct = Math.max(n > 0 ? 3 : 1.5, (n / max) * 100);
      var title = esc(labels[i] != null ? labels[i] : "#" + i) + " · " + esc(format(n));
      var style = "height:" + pct.toFixed(1) + "%" + (n === 0 ? ";opacity:.25" : "");
      if (color) style += ";background:" + color;
      return '<div class="col" title="' + title + '"><div class="bar" style="' + style + '"></div></div>';
    }).join("");
    var x = ensureChartX(el, opts);
    if (x) {
      x.innerHTML = labels.map(function (l) {
        return "<span>" + esc(l == null ? "" : String(l)) + "</span>";
      }).join("");
    }
  }

  function download(filename, content, mime) {
    var blob = new Blob([content], { type: mime || "application/octet-stream" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  /* ---------- config ---------- */
  function refreshConfig() {
    return api("/admin/api/config").then(function (data) {
      state.cfg = data && data.config ? data.config : data;
      return state.cfg;
    });
  }

  function saveConfig(cfg) {
    return api("/admin/api/config", { method: "PUT", body: cfg }).then(function (data) {
      state.cfg = data && data.config ? data.config : data;
      return state.cfg;
    });
  }

  /* ---------- view registry / navigation ---------- */
  function registerView(id, handlers) {
    viewHandlers[id] = handlers || {};
  }

  var CRUMBS = {
    agents: ["使用", "Agent"],
    sessions: ["使用", "会话"],
    resources: ["使用", "资源库"],
    artifacts: ["使用", "Artifacts"],
    providers: ["模型", "供应商"],
    routing: ["模型", "路由"],
    groups: ["模型", "路由组"],
    gateway: ["模型", "网关"],
    usage: ["观测", "用量"],
    redaction: ["观测", "脱敏"],
    plugins: ["扩展", "插件"],
    settings: ["设置", "设置"]
  };

  var SUB_LABELS = {
    usage: { overview: "概览", requests: "请求", sessions: "会话", context: "上下文" },
    settings: { general: "常规", quota: "额度", network: "网络与共享", models: "模型", privacy: "隐私", observability: "可观测性", sync: "同步与备份", about: "关于" }
  };

  function updateCrumb(view, sub) {
    var c = CRUMBS[view] || ["", ""];
    var groupEl = $("#crumb-group");
    var pageEl = $("#crumb-page");
    if (groupEl) groupEl.textContent = c[0];
    var page = c[1];
    var labels = SUB_LABELS[view];
    if (sub && labels && labels[sub]) page = c[1] + " / " + labels[sub];
    if (pageEl) pageEl.textContent = page;
  }

  function go(view, sub) {
    var h = viewHandlers[view];
    if ((sub == null || sub === "") && h && h.defaultSub) sub = h.defaultSub;
    state.view = view;
    state.sub[view] = sub || null;

    // 导航高亮：主按钮（无 data-sub）按 view 高亮；子按钮按 view+sub 高亮
    $$("#nav button[data-view]").forEach(function (b) {
      var isMain = !b.hasAttribute("data-sub");
      var on = b.dataset.view === view && (isMain || b.dataset.sub === sub);
      b.classList.toggle("on", on);
    });

    // 子导航可见性
    var usageSub = $("#usage-sub");
    var settingsSub = $("#settings-sub");
    if (usageSub) usageSub.style.display = view === "usage" ? "flex" : "none";
    if (settingsSub) settingsSub.style.display = view === "settings" ? "flex" : "none";

    // 视图切换
    $$(".view").forEach(function (s) { s.classList.toggle("active", s.id === "view-" + view); });

    updateCrumb(view, sub);

    var sec = document.getElementById("view-" + view);
    if (h && typeof h.show === "function") {
      try {
        h.show(sub || undefined);
      } catch (e) {
        console.error("[MPA] view '" + view + "' show() 抛出错误:", e);
        if (sec) sec.innerHTML = '<div class="empty">页面渲染失败：' + esc(e && e.message || e) + "</div>";
      }
    } else {
      console.warn("[MPA] view '" + view + "' 尚未注册，显示空态。");
      if (sec) sec.innerHTML = '<div class="empty">页面尚未实现（视图模块未注册：' + esc(view) + "）</div>";
    }
  }

  /* ---------- theme / login / static bindings ---------- */
  function initTheme() {
    var saved = localStorage.getItem("magpie_theme");
    if (saved) {
      document.documentElement.dataset.theme = saved;
    } else if (window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches) {
      document.documentElement.dataset.theme = "dark";
    }
  }

  function toggleTheme() {
    var root = document.documentElement;
    var next = root.dataset.theme === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    localStorage.setItem("magpie_theme", next);
  }

  function doLogin() {
    var keyInput = $("#login-key");
    var key = (keyInput && keyInput.value || "").trim();
    if (!key) return;
    localStorage.setItem("magpie_admin_key", key);
    refreshConfig().then(function () {
      var ov = $("#login-overlay");
      if (ov) ov.classList.remove("show");
      var err = $("#login-err");
      if (err) err.style.display = "none";
      go("usage");
    }).catch(function (e) {
      console.warn("[MPA] 登录失败:", e);
      var err = $("#login-err");
      if (err) err.style.display = "block";
      localStorage.removeItem("magpie_admin_key");
    });
  }

  function bindStatic() {
    var nav = $("#nav");
    if (nav) {
      nav.addEventListener("click", function (e) {
        var b = e.target.closest("button[data-view]");
        if (!b) return;
        go(b.dataset.view, b.dataset.sub || undefined);
      });
    }

    var btnTheme = $("#btn-theme");
    if (btnTheme) btnTheme.addEventListener("click", toggleTheme);

    var btnLogout = $("#btn-logout");
    if (btnLogout) btnLogout.addEventListener("click", function () {
      localStorage.removeItem("magpie_admin_key");
      location.reload();
    });

    var btnCopy = $("#btn-copy-base");
    if (btnCopy) btnCopy.addEventListener("click", function () {
      copyText(location.origin + "/v1", "Base URL ");
    });

    var btnLogin = $("#btn-login");
    if (btnLogin) btnLogin.addEventListener("click", doLogin);

    var loginKey = $("#login-key");
    if (loginKey) loginKey.addEventListener("keydown", function (e) {
      if (e.key === "Enter") doLogin();
    });

    var host = $("#side-host");
    if (host) host.textContent = location.host;
  }

  function boot() {
    initTheme();
    bindStatic();
    var key = adminKey();
    if (key) {
      refreshConfig().then(function () {
        go("usage");
      }).catch(function (e) {
        console.warn("[MPA] boot refreshConfig 失败:", e);
        var ov = $("#login-overlay");
        if (ov) ov.classList.add("show");
      });
    } else {
      var ov = $("#login-overlay");
      if (ov) ov.classList.add("show");
    }
  }

  /* ---------- expose ---------- */
  window.MPA = {
    state: state,
    api: api,
    toast: toast,
    copyText: copyText,
    esc: esc,
    fmtNum: fmtNum,
    fmtMoney: fmtMoney,
    fmtTime: fmtTime,
    fmtDate: fmtDate,
    shortModel: shortModel,
    shortSession: shortSession,
    table: table,
    statusPill: statusPill,
    barChart: barChart,
    download: download,
    refreshConfig: refreshConfig,
    saveConfig: saveConfig,
    registerView: registerView,
    go: go,
    boot: boot
  };

  window.addEventListener("load", function () { boot(); });
})();

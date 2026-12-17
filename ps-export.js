/* ============================================================
   ps-export.js · 全站统一图片导出底层
   ------------------------------------------------------------
   解决安卓（Chrome / 小米 / 华为 / Samsung Internet / 微信内置）
   点击「导出」无下载反应的问题。核心策略：

   1. 画布 → PNG Blob：toBlob 优先，失败回退 toDataURL（部分安卓 WebView
      对超大画布的 toBlob 静默失败，回调永远不触发，必须加超时兜底）。
   2. 生成过程加超时（默认 20s），避免按钮点了毫无反馈。
   3. 下载：能自动下载就自动下载；移动端 / 浏览器拦截时，
      自动弹出「图片预览 + 下载按钮 + 长按保存提示」的备用面板。
   4. Blob URL 不在下载前释放，下载后延迟释放；关闭面板时统一回收，
      避免内存泄漏。
   5. 全站单例：同一时刻只允许一个导出任务，防止重复点击。
   ============================================================ */
(function (global) {
  "use strict";

  var PANEL_ID = "psExportPanel";
  var state = {
    busy: false,
    url: null,
    blob: null,
    filename: "image.png",
    panel: null
  };

  var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
              (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/i.test(navigator.userAgent);
  var isMobile = isIOS || isAndroid || /Mobile|MicroMessenger/i.test(navigator.userAgent);
  var isWeChat = /MicroMessenger/i.test(navigator.userAgent);

  /* ---------- 轻量提示条 ----------
     注意：不复用各页面自带的 toast —— 它们的第二参数语义各不相同
     （collage 是毫秒、qr 是 ok 布尔、dual 是 type 字符串），传错会把错误提示
     显示成普通样式或直接报错。这里统一使用自带提示条，保证提示文案与颜色可靠。 */
  function tip(msg, type) {
    var el = document.getElementById("__psExportTip");
    if (!el) {
      el = document.createElement("div");
      el.id = "__psExportTip";
      el.style.cssText = [
        "position:fixed", "left:50%", "bottom:28px", "transform:translateX(-50%)",
        "z-index:2147483647", "max-width:88vw", "padding:11px 18px",
        "border-radius:10px", "font-size:13px", "line-height:1.5",
        "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif",
        "color:#fff", "background:#2a2a33", "box-shadow:0 8px 28px rgba(0,0,0,.42)",
        "text-align:center", "opacity:0", "transition:opacity .18s", "pointer-events:none"
      ].join(";");
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.background = type === "err" ? "#a04444" : type === "ok" ? "#2f7a4d" : "#2a2a33";
    el.style.opacity = "1";
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.style.opacity = "0"; }, 2800);
  }

  /* ---------- 画布转 Blob（带超时 + 回退） ---------- */
  function canvasToBlob(canvas, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = null;
      function done(fn, val) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(val);
      }

      // toDataURL 回退：同步，最坏情况保证有结果
      function fallback(err) {
        try {
          var dataUrl = canvas.toDataURL("image/png");
          var base64 = dataUrl.split(",")[1];
          if (!base64) { done(reject, err || new Error("画布为空，无法生成图片")); return; }
          var bin = atob(base64);
          var len = bin.length;
          var bytes = new Uint8Array(len);
          for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
          done(resolve, new Blob([bytes], { type: "image/png" }));
        } catch (e2) {
          var msg = (e2 && e2.name === "SecurityError")
            ? "画布被跨域图片污染，无法导出。请重新上传本地图片后再试。"
            : "图片生成失败：" + ((e2 && e2.message) || e2);
          done(reject, new Error(msg));
        }
      }

      if (typeof canvas.toBlob !== "function") { fallback(); return; }

      timer = setTimeout(function () {
        // 安卓部分内核在超大画布下 toBlob 回调不触发，超时后走同步回退
        fallback(new Error("图片编码超时，可能是画布尺寸过大"));
      }, timeoutMs || 20000);

      try {
        canvas.toBlob(function (blob) {
          if (blob) done(resolve, blob);
          else fallback(new Error("图片生成失败：浏览器返回空数据"));
        }, "image/png");
      } catch (e) {
        fallback(e);
      }
    });
  }

  /* ---------- 备用面板：预览 + 手动下载 + 长按保存 ---------- */
  function ensurePanel() {
    if (state.panel && document.body.contains(state.panel)) return state.panel;

    var mask = document.createElement("div");
    mask.id = PANEL_ID;
    mask.style.cssText = [
      "position:fixed", "inset:0", "z-index:2147483646",
      "display:none", "align-items:center", "justify-content:center",
      "padding:16px", "background:rgba(0,0,0,.78)",
      "-webkit-backdrop-filter:blur(6px)", "backdrop-filter:blur(6px)",
      "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif"
    ].join(";");

    var card = document.createElement("div");
    card.style.cssText = [
      "width:100%", "max-width:440px", "max-height:92vh", "overflow:auto",
      "background:#1a1a22", "border:1px solid #30303a", "border-radius:16px",
      "padding:18px", "box-shadow:0 24px 70px rgba(0,0,0,.6)", "color:#e8e8ee"
    ].join(";");

    card.innerHTML =
      '<div style="font-size:15px;font-weight:700;margin-bottom:4px">图片已生成</div>' +
      '<div id="psExpSub" style="font-size:12px;line-height:1.6;color:#8b8b95;margin-bottom:12px">' +
        '浏览器未自动下载，请点击下方按钮保存，或长按图片选择「保存图片」。</div>' +
      '<div style="background:#0e0e13;border:1px solid #2a2a35;border-radius:10px;padding:8px;margin-bottom:14px;text-align:center">' +
        '<img id="psExpImg" alt="导出的图片" style="max-width:100%;max-height:52vh;display:inline-block;border-radius:6px;-webkit-user-select:auto;user-select:auto">' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<a id="psExpDl" style="flex:1 1 160px;text-align:center;text-decoration:none;padding:13px 16px;border-radius:10px;background:#c9a37c;color:#1a1a1a;font-weight:700;font-size:14px;touch-action:manipulation">下载图片</a>' +
        '<button id="psExpShare" type="button" style="flex:0 0 auto;padding:13px 16px;border-radius:10px;background:#2c2c38;color:#fff;border:1px solid #3a3a45;font-size:14px;font-weight:600;cursor:pointer;touch-action:manipulation;display:none">系统分享</button>' +
        '<button id="psExpClose" type="button" style="flex:0 0 auto;padding:13px 16px;border-radius:10px;background:transparent;color:#8b8b95;border:1px solid #3a3a45;font-size:14px;cursor:pointer;touch-action:manipulation">关闭</button>' +
      '</div>' +
      '<div id="psExpHint" style="font-size:11px;line-height:1.7;color:#6a6a75;margin-top:12px"></div>';

    mask.appendChild(card);
    document.body.appendChild(mask);

    mask.addEventListener("click", function (e) {
      if (e.target === mask) closePanel();
    });
    card.querySelector("#psExpClose").addEventListener("click", closePanel);

    var dl = card.querySelector("#psExpDl");
    dl.addEventListener("click", function () {
      // 点击后不清 url，等下载真正开始；仅给一次成功反馈
      setTimeout(function () { tip("已开始下载，请在通知栏或下载列表查看", "ok"); }, 300);
    });

    state.panel = mask;
    return mask;
  }

  function openPanel(blob, filename) {
    var mask = ensurePanel();
    var card = mask.firstChild;

    // 释放上一次的 url
    if (state.url) { try { URL.revokeObjectURL(state.url); } catch (e) {} }
    state.url = URL.createObjectURL(blob);
    state.blob = blob;
    state.filename = filename;

    var img = card.querySelector("#psExpImg");
    img.src = state.url;

    var dl = card.querySelector("#psExpDl");
    dl.href = state.url;
    dl.setAttribute("download", filename);

    var shareBtn = card.querySelector("#psExpShare");
    var canShare = !!(navigator.share && navigator.canShare);
    if (canShare) {
      try {
        canShare = navigator.canShare({ files: [new File([blob], filename, { type: "image/png" })] });
      } catch (e) { canShare = false; }
    }
    shareBtn.style.display = canShare ? "" : "none";
    shareBtn.onclick = function () {
      var f = new File([blob], filename, { type: "image/png" });
      navigator.share({ files: [f], title: "保存图片" })
        .then(function () { tip("已分享", "ok"); })
        .catch(function (err) {
          if (err && err.name !== "AbortError") tip("分享失败，请点「下载图片」或长按保存", "err");
        });
    };

    var hint = card.querySelector("#psExpHint");
    hint.innerHTML = isWeChat
      ? "微信内置浏览器：请点右上角「···」→「在浏览器中打开」，再长按图片保存。"
      : (isMobile
        ? "移动端提示：若点击无反应，请长按上方图片 → 选择「保存图片 / 存储图像」。"
        : "桌面端提示：若点击无反应，请右键图片 → 「图片另存为」。");

    mask.style.display = "flex";
  }

  function closePanel() {
    if (state.panel) state.panel.style.display = "none";
    if (state.url) { try { URL.revokeObjectURL(state.url); } catch (e) {} }
    state.url = null;
    state.blob = null;
  }

  /* ---------- 自动下载（先用原生 a.click，失败交给面板） ---------- */
  function autoDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(a);
    var ok = false;
    try { a.click(); ok = true; } catch (e) { ok = false; }
    // 不在点击后立刻释放：给浏览器 15s 读取时间
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      try { URL.revokeObjectURL(url); } catch (e) {}
    }, 15000);
    return ok && url;
  }

  /* ---------- 主入口 ---------- */
  /**
   * @param {HTMLCanvasElement} canvas 已渲染完成的全分辨率画布
   * @param {Object} opts { filename, forcePanel, timeout }
   */
  function exportCanvas(canvas, opts) {
    opts = opts || {};
    var filename = opts.filename || "preview-studio.png";

    if (state.busy) {
      tip("正在生成图片，请稍候…");
      return Promise.resolve(null);
    }
    if (!canvas || !canvas.width || !canvas.height) {
      tip("画布为空，无法导出", "err");
      return Promise.resolve(null);
    }

    // 超大画布预警（部分安卓 WebView 单边上限 4096，总面积上限约 16M）
    var px = canvas.width * canvas.height;
    if (px > 16700000 * 1.05 || canvas.width > 4200 || canvas.height > 4200) {
      tip("画布较大，正在尝试导出（如失败请降低尺寸重试）");
    } else {
      tip("正在生成图片…");
    }

    state.busy = true;

    return canvasToBlob(canvas, opts.timeout)
      .then(function (blob) {
        if (!blob || !blob.size) throw new Error("图片生成失败：数据为空");
        tip("图片生成成功，正在准备下载…", "ok");

        // 移动端 / 微信 / 明确要求：直接给预览面板
        if (opts.forcePanel || isWeChat) {
          openPanel(blob, filename);
          return blob;
        }

        // 桌面 & 大多数移动浏览器：先尝试自动下载
        var url = autoDownload(blob, filename);
        if (!url) {
          openPanel(blob, filename);
          return blob;
        }

        // 移动端自动下载常被静默拦截（点了毫无反应），
        // 因此移动端同时给出可手动保存的入口提示
        if (isMobile) {
          setTimeout(function () {
            if (!document.getElementById(PANEL_ID) || state.panel.style.display === "none") {
              openPanel(blob, filename);
            }
          }, 900);
        }
        return blob;
      })
      .catch(function (err) {
        var msg = (err && err.message) || String(err);
        if (/toDataURL|画布|污染|SecurityError|尺寸过大|编码超时/i.test(msg)) {
          tip(msg, "err");
        } else if (/内存|memory|allocation/i.test(msg)) {
          tip("图片尺寸过大，建议降低画布尺寸后重试", "err");
        } else {
          tip("图片生成失败，请重新尝试", "err");
        }
        // 失败也要清理临时资源
        closePanel();
        return null;
      })
      .then(function (r) {
        state.busy = false;
        return r;
      });
  }

  /* ---------- 便捷封装：从尺寸 + 绘制函数导出 ---------- */
  /**
   * @param {number} w 宽
   * @param {number} h 高
   * @param {Function} drawFn (ctx, w, h) => void
   * @param {Object} opts 同 exportCanvas
   */
  function exportByDraw(w, h, drawFn, opts) {
    opts = opts || {};
    var cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    var ctx = cv.getContext("2d");
    try {
      drawFn(ctx, w, h);
    } catch (e) {
      tip("绘制失败：" + ((e && e.message) || e), "err");
      return Promise.resolve(null);
    }
    return exportCanvas(cv, opts);
  }

  global.PSExport = {
    exportCanvas: exportCanvas,
    exportByDraw: exportByDraw,
    canvasToBlob: canvasToBlob,
    closePanel: closePanel,
    tip: tip,
    isMobile: isMobile,
    isWeChat: isWeChat,
    isAndroid: isAndroid,
    isIOS: isIOS,
    _state: state
  };
})(window);

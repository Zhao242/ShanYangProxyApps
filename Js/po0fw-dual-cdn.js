/*
 * po0 防火墙自动加白（双出口双槽位增强版）
 * 基于 w0ven/po0fw 官方 scripts/po0-firewall-whitelist.js 改造
 *
 * 双端点机制：
 * - 主端点（国内腾讯云 IP）：POST https://124.221.69.228/api/firewall/<token>/add[?slot=N]
 * - 副端点（旧版 Cloudflare CDN）：GET https://console.po0.io/modules/servers/penguin/api/firewall.php?action=add&token=<token>[&slot=N]
 *
 * Token 配置格式（多台机器用英文逗号 , 分隔）：
 * - pgnfw_xxx       -> 全动态槽位（Wi-Fi 走国内 IP；蜂窝同时走国内 IP + 旧版 CF）
 * - pgnfw_xxx@0     -> Wi-Fi 钉 0 号槽位；蜂窝自动退回动态槽位（避免双出口互相覆盖）
 * - pgnfw_xxx@0+2   -> Wi-Fi 钉 0 号槽位；蜂窝下国内 IP 钉 0 号、旧版 CF 钉 2 号
 */

var INLINE_TOKENS = "";

var PRIMARY_API_BASE = "https://124.221.69.228/api/firewall/";
var CF_API_BASE = "https://console.po0.io/modules/servers/penguin/api/firewall.php";
var STORE_PREFIX = "po0_fw_dual_";
var TOKENS_KEY = "po0fw_tokens";
var HIST_WINDOW_MS = 24 * 3600 * 1000;

/* ---------- 环境兼容层（沿用官方修复） ---------- */

var isQX = typeof $task !== "undefined";
var isSurgeLike = typeof $httpClient !== "undefined";

var envInfo = "";
try {
  if (typeof $environment !== "undefined" && $environment) {
    envInfo = JSON.stringify($environment).toLowerCase();
  }
} catch (e) {}

var isLoon = typeof $loon !== "undefined" || envInfo.indexOf("loon") >= 0;
var isSurgeFamily =
  envInfo.indexOf("surge-version") >= 0 ||
  envInfo.indexOf("shadowrocket") >= 0 ||
  envInfo.indexOf("stash") >= 0;

// Loon / QX 的 timeout 单位是毫秒，Surge 系是秒
var REQUEST_TIMEOUT = null;
if (isLoon || isQX) REQUEST_TIMEOUT = 15000;
else if (isSurgeFamily) REQUEST_TIMEOUT = 15;

function storeRead(key) {
  try {
    if (isQX) return $prefs.valueForKey(key);
    if (typeof $persistentStore !== "undefined") return $persistentStore.read(key);
  } catch (e) {}
  return null;
}

function storeWrite(value, key) {
  try {
    if (isQX) return $prefs.setValueForKey(value, key);
    if (typeof $persistentStore !== "undefined") return $persistentStore.write(value, key);
  } catch (e) {}
  return false;
}

function notify(title, subtitle, body) {
  try {
    if (isQX) $notify(title, subtitle, body);
    else if (typeof $notification !== "undefined") $notification.post(title, subtitle, body);
  } catch (e) {}
}

function safeDecodeURIComponent(s) {
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}

function describeHttpError(error) {
  var text;
  if (error === null || error === undefined) text = "";
  else if (typeof error === "object")
    text = String(error.message || error.error || error.description || "");
  else text = String(error);
  text = text.replace(/^\s+|\s+$/g, "");
  if (text === "" || text === "null" || text === "undefined" || text === "{}") {
    return "网络请求失败（超时 / 握手失败 / 被拦截）";
  }
  return text;
}

function httpRequestOnce(method, opts) {
  return new Promise(function (resolve) {
    if (isQX) {
      opts.method = method;
      $task.fetch(opts).then(
        function (resp) {
          resolve({ body: resp.body, status: resp.statusCode });
        },
        function (err) {
          resolve({ error: describeHttpError((err && err.error) || err) });
        }
      );
    } else if (isSurgeLike) {
      var cb = function (error, response, body) {
        if (error) resolve({ error: describeHttpError(error) });
        else resolve({ body: body, status: response && (response.status || response.statusCode) });
      };
      if (method === "POST") $httpClient.post(opts, cb);
      else $httpClient.get(opts, cb);
    } else {
      resolve({ error: "unsupported client" });
    }
  });
}

function delay(ms) {
  return new Promise(function (resolve) {
    if (typeof setTimeout === "function") setTimeout(resolve, ms);
    else resolve();
  });
}

var HTTP_RETRY = 3;
var HTTP_RETRY_DELAY_MS = 1500;

function isRetryableServerError(r) {
  if (!r || !r.status) return false;
  if (r.status >= 500 || r.status === 429) return true;
  if (r.status >= 200 && r.status < 300) return false;
  if (r.status === 403) return false;
  try {
    JSON.parse(r.body);
    return false;
  } catch (e) {
    return true;
  }
}

function httpRequest(method, opts, attempt) {
  attempt = attempt || 1;
  return httpRequestOnce(method, opts).then(function (r) {
    if (!r.error && !isRetryableServerError(r)) return r;
    if (attempt >= HTTP_RETRY) {
      if (r.error) r.error = r.error + "（已重试 " + HTTP_RETRY + " 次）";
      else r.retried = HTTP_RETRY;
      return r;
    }
    return delay(HTTP_RETRY_DELAY_MS * attempt).then(function () {
      return httpRequest(method, opts, attempt + 1);
    });
  });
}

function getArgumentTokens() {
  if (typeof $argument === "undefined" || $argument === null) return "";
  if (typeof $argument === "object") return String($argument.tokens || "");
  if (typeof $argument === "string") {
    var arg = $argument.replace(/^\s+|\s+$/g, "");
    if (!arg) return "";
    if (/^["'].*["']$/.test(arg)) arg = arg.slice(1, -1).replace(/^\s+|\s+$/g, "");
    if (arg.charAt(0) === "{") {
      try {
        return String(JSON.parse(arg).tokens || "");
      } catch (e) {}
    }
    var pairs = arg.split("&");
    for (var i = 0; i < pairs.length; i++) {
      var idx = pairs[i].indexOf("=");
      if (idx > 0 && pairs[i].slice(0, idx).replace(/^\s+|\s+$/g, "") === "tokens") {
        return safeDecodeURIComponent(pairs[i].slice(idx + 1).replace(/^\s+|\s+$/g, ""));
      }
    }
    if (arg.indexOf("pgnfw_") === 0) return arg;
  }
  return "";
}

function parseTokenEntries(raw) {
  return String(raw || "")
    .split(/[,，|;、\s]+/)
    .map(function (s) {
      return s.replace(/^\s+|\s+$/g, "");
    })
    .filter(function (s) {
      return s.indexOf("pgnfw_") === 0;
    })
    .map(function (s) {
      var at = s.indexOf("@");
      if (at === -1) return { token: s, slots: [], invalidError: null };
      var tok = s.slice(0, at);
      var slotRaw = s.slice(at + 1);
      var parts = slotRaw.split("+").filter(Boolean);
      if (
        parts.length === 0 ||
        parts.length > 2 ||
        parts.some(function (p) {
          return !/^[0-4]$/.test(p);
        })
      ) {
        return {
          token: tok,
          slots: [],
          invalidError: "槽位号 '@" + slotRaw + "' 无效（须为 0~4，如 @0 或 @0+2）",
        };
      }
      var slots = parts.map(function (p) {
        return parseInt(p, 10);
      });
      if (slots.length === 2 && slots[0] === slots[1]) {
        return {
          token: tok,
          slots: [],
          invalidError: "双槽位号不能相同（@" + slotRaw + "）",
        };
      }
      return { token: tok, slots: slots, invalidError: null };
    })
    .filter(function (item) {
      if (/[^\x20-\x7E]/.test(item.token)) return false;
      if (!/^pgnfw_[A-Za-z0-9_-]+$/.test(item.token) && !item.invalidError) {
        item.invalidError = "token 含非法字符";
      }
      return true;
    });
}

function onCellular() {
  try {
    var iface =
      ($network.v4 && $network.v4.primaryInterface) ||
      ($network.v6 && $network.v6.primaryInterface) ||
      "";
    return iface.indexOf("pdp_ip") === 0;
  } catch (e) {
    return false;
  }
}

function finish(title, content, allOk) {
  if (isQX) {
    $done();
    return;
  }
  $done({
    title: title,
    content: content,
    icon: allOk ? "checkmark.shield" : "exclamationmark.shield",
    "icon-color": allOk ? "#34C759" : "#FF3B30",
  });
}

/* ---------- 业务逻辑 ---------- */

function sameC24(a, b) {
  if (!a || !b) return false;
  a = String(a);
  b = String(b);
  if (a === b) return true;
  if (a.slice(-3) !== "/24" && b.slice(-3) !== "/24") return false;
  var pa = a.replace("/24", "").split(".");
  var pb = b.replace("/24", "").split(".");
  return (
    pa.length === 4 && pb.length === 4 && pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2]
  );
}

function readHistory(key) {
  try {
    var h = JSON.parse(storeRead(key) || "[]");
    if (!Array.isArray(h)) return [];
    var cutoff = Date.now() - HIST_WINDOW_MS;
    return h.filter(function (e) {
      return e && e.ts > cutoff;
    });
  } catch (e) {
    return [];
  }
}

function recordHistory(kvHist, ip, cellular) {
  if (!ip) return;
  var hist = readHistory(kvHist);
  var exists = hist.some(function (e) {
    return e.ip === ip && e.src === (cellular ? "cell" : "fixed");
  });
  if (!exists) {
    hist.push({ ip: ip, src: cellular ? "cell" : "fixed", ts: Date.now() });
    storeWrite(JSON.stringify(hist.slice(-15)), kvHist);
  }
}

function parseApiResponse(r) {
  if (r.error) return { error: r.error };
  var data = null;
  try {
    data = JSON.parse(r.body);
  } catch (e) {}

  if (r.status === 403) {
    return {
      error: "槽位冲突：本机 IP 已在其它槽位，请先去 UI 删除",
      conflict: true,
      currentIp: data && data.currentIp,
    };
  }
  var errStatus = r.status && (r.status < 200 || r.status >= 300) ? r.status : 0;
  if (!errStatus && data && typeof data.code === "number" && data.code >= 400) {
    errStatus = data.code;
  }
  if (errStatus) {
    var msg =
      (data && (data.message || data.error)) ||
      String(r.body || "").replace(/^\s+|\s+$/g, "").slice(0, 80) ||
      "请求被拒绝";
    var retrySuffix = r.retried ? "（已重试 " + r.retried + " 次）" : "";
    return { error: "HTTP " + errStatus + ": " + msg + retrySuffix };
  }
  if (!data || typeof data !== "object") {
    return { error: "响应异常: " + String(r.body).slice(0, 80) };
  }

  var raw = Array.isArray(data.whitelist) ? data.whitelist : [];
  data.slotOf = {};
  raw.forEach(function (e) {
    if (e && typeof e === "object" && e.slot !== null && e.slot !== undefined) {
      data.slotOf[e.ip] = e.slot;
    }
  });
  data.whitelist = raw.map(function (e) {
    return e && typeof e === "object" ? e.ip : e;
  });
  data.applied =
    data.enabled === true &&
    data.whitelist.some(function (ip) {
      return sameC24(ip, data.currentIp);
    });
  return data;
}

// 主端点：新版国内直连 IP (POST /api/firewall/<token>/add[?slot=N])
function callPrimaryAdd(token, slot) {
  var url = PRIMARY_API_BASE + encodeURIComponent(token) + "/add";
  if (slot !== null && slot !== undefined && slot !== "") {
    url += "?slot=" + encodeURIComponent(slot);
  }
  var opts = {
    url: url,
    headers: { "Content-Type": "application/json" },
    body: "",
  };
  if (REQUEST_TIMEOUT !== null) opts.timeout = REQUEST_TIMEOUT;
  return httpRequest("POST", opts).then(parseApiResponse);
}

// 副端点：旧版 Cloudflare CDN (GET firewall.php?action=add&token=<token>[&slot=N])
function callCfAdd(token, slot) {
  var url = CF_API_BASE + "?action=add&token=" + encodeURIComponent(token);
  if (slot !== null && slot !== undefined && slot !== "") {
    url += "&slot=" + encodeURIComponent(slot);
  }
  var opts = { url: url };
  if (REQUEST_TIMEOUT !== null) opts.timeout = REQUEST_TIMEOUT;

  return httpRequest("GET", opts).then(function (r) {
    var parsed = parseApiResponse(r);
    if (parsed.error || parsed.conflict) return parsed;
    // 若旧版 action=add 未直接带 whitelist，补查一次 action=status 核实
    if (parsed.whitelist.length > 0 && parsed.currentIp) {
      return parsed;
    }
    var statusOpts = {
      url: CF_API_BASE + "?action=status&token=" + encodeURIComponent(token),
    };
    if (REQUEST_TIMEOUT !== null) statusOpts.timeout = REQUEST_TIMEOUT;
    return httpRequest("GET", statusOpts).then(function (sr) {
      var st = parseApiResponse(sr);
      return st.error ? parsed : st;
    });
  });
}

function ensureWhitelisted(item, index) {
  var kvState = STORE_PREFIX + index;
  var kvHist = STORE_PREFIX + "hist_" + index;
  var cellular = onCellular();

  // 槽位分配规则：
  // - Wi-Fi：只跑主端点，若配了 @0 或 @0+2，均使用第 1 个槽位
  // - 蜂窝 + @0+2：主端点用 slots[0]，旧版 CF 端点用 slots[1]
  // - 蜂窝 + @0（单槽位）或无槽位：主/副端点均退回动态槽位，防止双出口覆盖同一槽位
  var slotA = null;
  var slotB = null;
  if (!cellular) {
    slotA = item.slots.length > 0 ? item.slots[0] : null;
  } else if (item.slots.length >= 2) {
    slotA = item.slots[0];
    slotB = item.slots[1];
  }

  var ctx = {
    kvState: kvState,
    kvHist: kvHist,
    slotA: slotA,
    slotB: slotB,
    cellular: cellular,
    currentIps: [],
  };

  if (item.invalidError) {
    ctx.st = { error: item.invalidError };
    return Promise.resolve(ctx);
  }

  return callPrimaryAdd(item.token, slotA).then(function (st1) {
    if (st1.applied && st1.currentIp) {
      recordHistory(kvHist, st1.currentIp, cellular);
      ctx.currentIps.push(st1.currentIp);
    }

    // 非蜂窝：只需主端点
    if (!cellular) {
      ctx.st = st1;
      return ctx;
    }

    // 蜂窝：再调用旧版 CF 端点覆盖第二个出口
    return callCfAdd(item.token, slotB).then(function (st2) {
      // 双固定槽位下，若 CF 端点与主端点撞到同一个出口，服务端返回 403 冲突，安全忽略
      if (st2.conflict && slotA !== null && slotB !== null && st1.applied) {
        ctx.st = st1;
        ctx.cfSameExit = true;
        return ctx;
      }

      if (st2.applied && st2.currentIp) {
        recordHistory(kvHist, st2.currentIp, cellular);
        if (
          !ctx.currentIps.some(function (ip) {
            return sameC24(ip, st2.currentIp);
          })
        ) {
          ctx.currentIps.push(st2.currentIp);
        }
      }

      if (st2.applied && st2.whitelist && st2.whitelist.length > 0) {
        ctx.st = st2;
        if (st1.error) ctx.warn = "主端点失败: " + st1.error;
      } else if (st1.applied) {
        ctx.st = st1;
        if (st2.error) ctx.warn = "CF 端点失败: " + st2.error;
      } else {
        ctx.st = st1.error ? st1 : st2;
      }
      return ctx;
    });
  });
}

function isCellIpInHistory(hist, ip) {
  for (var i = 0; i < hist.length; i++) {
    if (hist[i].src === "cell" && sameC24(hist[i].ip, ip)) return true;
  }
  return false;
}

function isCurrentIp(currentIps, ip) {
  for (var i = 0; i < currentIps.length; i++) {
    if (sameC24(currentIps[i], ip)) return true;
  }
  return false;
}

function describe(index, ctx) {
  var st = ctx.st;
  var pin = "";
  if (ctx.slotA !== null && ctx.slotB !== null) pin = " 📌" + ctx.slotA + "+" + ctx.slotB;
  else if (ctx.slotA !== null) pin = " 📌" + ctx.slotA;
  var head = "#" + (index + 1) + pin + " ";

  if (st.error) return head + "❌ " + st.error;
  if (st.enabled === false) return head + "⚠️ 防火墙未启用";
  var limit = st.limit || 5;
  var list = Array.isArray(st.whitelist) ? st.whitelist : [];
  if (!st.applied) return head + "❌ 加白未生效 " + list.length + "/" + limit;

  var hist = readHistory(ctx.kvHist);
  var slotOf = st.slotOf || {};
  var ips = list
    .map(function (ip) {
      var slotTag = slotOf[ip] !== undefined ? " 📌" + slotOf[ip] : "";
      var cellTag = isCellIpInHistory(hist, ip) ? " 📶" : "";
      return ip + slotTag + cellTag + (isCurrentIp(ctx.currentIps, ip) ? " ←" : "");
    })
    .join("\n    ");
  var extra = ctx.warn ? "\n    ⚠️ " + ctx.warn : "";
  return head + "✅ " + list.length + "/" + limit + "\n    " + ips + extra;
}

(function main() {
  try {
    var tokens = parseTokenEntries(
      getArgumentTokens() || storeRead(TOKENS_KEY) || INLINE_TOKENS || ""
    );

    if (tokens.length === 0) {
      notify(
        "po0 防火墙加白",
        "未配置 token",
        "请在插件参数 tokens 中填入 pgnfw_ token（支持 @0 或 @0+2）"
      );
      finish("po0 加白：未配置 token", "请填入 pgnfw_ token，多个用 , 分割", false);
      return;
    }

    Promise.all(
      tokens.map(function (t, i) {
        return ensureWhitelisted(t, i);
      })
    )
      .then(function (results) {
        var okCount = 0;
        var exitIps = [];
        var lines = [];
        var changed = false;
        var hasWarn = false;

        for (var i = 0; i < results.length; i++) {
          var ctx = results[i];
          var st = ctx.st;
          if (st.applied) okCount++;
          if (ctx.warn) hasWarn = true;
          ctx.currentIps.forEach(function (ip) {
            if (
              !exitIps.some(function (x) {
                return sameC24(x, ip);
              })
            ) {
              exitIps.push(ip);
            }
          });
          lines.push(describe(i, ctx));

          var slotKey =
            (ctx.slotA !== null ? ctx.slotA : "-") + "+" + (ctx.slotB !== null ? ctx.slotB : "-");
          var state =
            ctx.currentIps.slice().sort().join("+") + "|" + (st.applied ? "1" : "0") + "|" + slotKey;
          if (storeRead(ctx.kvState) !== state) {
            storeWrite(state, ctx.kvState);
            changed = true;
          }
        }

        var allOk = okCount === results.length && !hasWarn;
        var title =
          "po0 加白 " +
          okCount +
          "/" +
          results.length +
          " · 出口 " +
          (exitIps.length ? exitIps.join(" & ") : "?") +
          (onCellular() ? " 📶" : "");
        var content = lines.join("\n");

        if (changed || !allOk) {
          notify("po0 防火墙加白", title, content);
        }
        finish(title, content, allOk);
      })
      .catch(function (e) {
        var msg = String(e && e.message ? e.message : e);
        notify("po0 防火墙加白", "脚本异常", msg);
        finish("po0 加白：脚本异常", msg, false);
      });
  } catch (e) {
    var msg = String(e && e.message ? e.message : e);
    notify("po0 防火墙加白", "脚本异常", msg);
    finish("po0 加白：脚本异常", msg, false);
  }
})();
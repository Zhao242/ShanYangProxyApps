/**
 * po0fw Loon 双端点双槽位加白脚本
 * - Wi-Fi：只请求国内 IP (124.221.69.228) -> 槽位 A
 * - 蜂窝：同时请求国内 IP -> 槽位 A，旧版 CF 域名 -> 槽位 B
 */

const PRIMARY_HOST = "124.221.69.228";
const STORE_KEY = "po0fw_dual_cdn_last";

function parseArgs() {
  if (typeof $argument === "object" && $argument !== null) return $argument;
  const res = {};
  if (typeof $argument === "string" && $argument.trim()) {
    $argument.split("&").forEach((pair) => {
      const idx = pair.indexOf("=");
      if (idx > 0) {
        res[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
      }
    });
  }
  return res;
}

function isCellularNetwork() {
  if (typeof $network === "undefined" || !$network) return true;
  return !($network.wifi && $network.wifi.ssid);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseTokenEntry(raw) {
  const [tokenPart, slotPart] = raw.split("@").map((s) => s.trim());
  const slots = slotPart
    ? slotPart
        .split("+")
        .map((s) => s.trim())
        .filter((s) => /^[0-4]$/.test(s))
    : [];
  return { token: tokenPart, slots };
}

function buildUrl(host, token, slot) {
  const cleanHost = host.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const query = slot !== null && slot !== undefined && slot !== "" ? `?slot=${encodeURIComponent(slot)}` : "";
  return `https://${cleanHost}/api/firewall/${encodeURIComponent(token)}/add${query}`;
}

function extractCidr(body) {
  if (!body || typeof body !== "string") return null;
  const m24 = body.match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\/24\b/);
  if (m24) return `${m24[1]}.0/24`;
  const mIp = body.match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/);
  if (mIp) return `${mIp[1]}.0/24`;
  return null;
}

function postOnce(url) {
  return new Promise((resolve) => {
    $httpClient.post(
      {
        url,
        headers: {
          Connection: "close",
          "Cache-Control": "no-cache",
          "User-Agent": "po0fw-loon-dual-cdn/1.0",
        },
        timeout: 8,
      },
      (error, response, body) => {
        resolve({
          error: error ? String(error) : null,
          status: response ? response.status : 0,
          body: body || "",
        });
      }
    );
  });
}

async function processToken(rawEntry, cfDomain, cellular) {
  const { token, slots } = parseTokenEntry(rawEntry);
  const preview = token.slice(0, 10) + "...";
  const slotA = slots[0] ?? null;
  const slotB = slots[1] ?? null;

  const lines = [];
  const errors = [];

  // 1) 主端点：国内 IP (124.221.69.228) -> Wi-Fi 和蜂窝都走这里，固定到 slotA
  const r1 = await postOnce(buildUrl(PRIMARY_HOST, token, slotA));
  if (!r1.error && r1.status >= 200 && r1.status < 300) {
    const cidr1 = extractCidr(r1.body) || "OK";
    lines.push(`${cidr1}${slotA !== null ? ` (@${slotA})` : ""} [直连IP]`);
  } else {
    errors.push(`${preview}[IP]: ${r1.error || `HTTP ${r1.status}`}`);
  }

  // 2) 副端点：仅在蜂窝网络且配置了 cfDomain 时触发 -> 固定到 slotB
  if (cellular && cfDomain) {
    const r2 = await postOnce(buildUrl(cfDomain, token, slotB));
    if (!r2.error && r2.status >= 200 && r2.status < 300) {
      const cidr2 = extractCidr(r2.body) || "OK";
      lines.push(`${cidr2}${slotB !== null ? ` (@${slotB})` : ""} [CF]`);
    } else if (r2.status === 403 && slotA !== null && slotB !== null) {
      // 403 说明 CF 端点与国内 IP 走的是同一个出口且已在 slotA 中，安全忽略
      console.log(`[po0fw-dual-cdn] ${preview} CF 端点与主端点同出口 (403)，跳过 @${slotB}`);
    } else {
      errors.push(`${preview}[CF]: ${r2.error || `HTTP ${r2.status}`}`);
    }
  }

  return { lines, errors };
}

(async () => {
  const args = parseArgs();
  const rawTokens = (args.tokens || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const cfDomain = (args.cfDomain || "").trim();
  const enableNotify = String(args.notify ?? "true") !== "false";

  if (rawTokens.length === 0) {
    $notification.post("Po0 双出口加白", "未配置 Token", "请在插件参数中填写 Token（如 pgnfw_xxx@0+2）");
    return $done();
  }

  const cellular = isCellularNetwork();
  if (cellular) await sleep(800);

  const allLines = [];
  const allErrors = [];

  for (const entry of rawTokens) {
    const { lines, errors } = await processToken(entry, cfDomain, cellular);
    allLines.push(...lines);
    allErrors.push(...errors);
  }

  const netLabel = cellular ? "📶 蜂窝" : "📡 Wi-Fi";
  const stateKey = `${netLabel}|${allLines.join(",")}`;
  const prevKey = $persistentStore.read(STORE_KEY) || "";

  if (allLines.length > 0) {
    $persistentStore.write(stateKey, STORE_KEY);
  }

  console.log(`[po0fw-dual-cdn] ${netLabel} -> ${allLines.join(" | ") || "无"} ${allErrors.length ? "| ERR: " + allErrors.join("; ") : ""}`);

  if (enableNotify && (allErrors.length > 0 || stateKey !== prevKey)) {
    const title = allErrors.length > 0 ? `Po0 加白异常 (${netLabel})` : `Po0 加白成功 (${netLabel})`;
    const subtitle = `命中 ${allLines.length} 个出口`;
    const body = [allLines.join("\n"), allErrors.length ? `错误：\n${allErrors.join("\n")}` : ""]
      .filter(Boolean)
      .join("\n");
    $notification.post(title, subtitle, body);
  }

  $done();
})();
// EPO Open Patent Services (OPS) v3.2 client.
// Zero dependencies: uses the standard fetch API, so it runs on Cloudflare Workers and Node 18+.

const DEFAULT_BASE = "https://ops.epo.org/3.2";

export class OpsError extends Error {
  constructor(message, status, code, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b64(s) {
  if (typeof btoa === "function") return btoa(s);
  return Buffer.from(s, "utf8").toString("base64");
}

// Parse "X-Throttling-Control: idle (images=green:200, inpadoc=green:60, other=green:1000, retrieval=green:200, search=green:30)"
export function parseThrottling(header) {
  if (!header) return null;
  const m = header.match(/^\s*(\w+)\s*\((.*)\)\s*$/);
  const out = { system: m ? m[1] : header.trim(), services: {} };
  if (m) {
    for (const part of m[2].split(",")) {
      const mm = part.trim().match(/^([\w-]+)=(\w+):(\d+)$/);
      if (mm) out.services[mm[1]] = { color: mm[2], perMinute: Number(mm[3]) };
    }
  }
  return out;
}

// Which throttling service bucket a path belongs to.
function serviceOf(path) {
  if (path.includes("/search")) return "search";
  if (path.startsWith("family") || path.includes("inpadoc")) return "inpadoc";
  if (path.includes("/images")) return "images";
  if (path.startsWith("published-data")) return "retrieval";
  return "other";
}

export class OpsClient {
  constructor({ key, secret, baseUrl = DEFAULT_BASE, fetchImpl, maxRetries = 3 } = {}) {
    this.key = key;
    this.secret = secret;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.maxRetries = maxRetries;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.tokenPromise = null;
    this.lastThrottle = null;
    this.lastUsage = {};
  }

  get configured() {
    return Boolean(this.key && this.secret);
  }

  async getToken(force = false) {
    if (!this.configured) {
      throw new OpsError(
        "OPS 키가 없습니다. 본인 키를 커넥터의 API 키 칸(Authorization: Bearer 키:시크릿)이나 주소 끝 ?ops_key=키&ops_secret=시크릿 으로 보내거나, 서버 운영자가 비밀값 OPS_CONSUMER_KEY·OPS_CONSUMER_SECRET을 등록해야 합니다(Cloudflare는 Settings > Variables and Secrets).",
        0,
        "NO_CREDENTIALS"
      );
    }
    if (!force && this.token && Date.now() < this.tokenExpiresAt) return this.token;
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = (async () => {
      try {
        const res = await this.fetch(`${this.baseUrl}/auth/accesstoken`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${b64(`${this.key}:${this.secret}`)}`,
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: "grant_type=client_credentials",
        });
        const text = await res.text();
        if (!res.ok) {
          throw new OpsError(`OPS 토큰 발급 실패 (HTTP ${res.status}). 키/시크릿을 확인하세요.`, res.status, "TOKEN_FAILED", text.slice(0, 500));
        }
        const data = JSON.parse(text);
        const ttl = Number(data.expires_in || 1199);
        this.token = data.access_token;
        // Refresh one minute early.
        this.tokenExpiresAt = Date.now() + Math.max(30, ttl - 60) * 1000;
        return this.token;
      } finally {
        this.tokenPromise = null;
      }
    })();
    return this.tokenPromise;
  }

  // GET a path under /rest-services and return parsed JSON (or text when raw).
  async get(path, { query, raw = false, binary = false, accept = "application/json" } = {}) {
    const qs = query
      ? "?" +
        Object.entries(query)
          .filter(([, v]) => v !== undefined && v !== null && v !== "")
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
          .join("&")
      : "";
    const url = `${this.baseUrl}/rest-services/${path.replace(/^\/+/, "")}${qs}`;
    const svc = serviceOf(path);
    let refreshed = false;

    for (let attempt = 0; ; attempt++) {
      // Back off proactively when the last response said this service is overloaded.
      const t = this.lastThrottle?.services?.[svc];
      if (t && (t.color === "red" || t.color === "black")) await sleep(t.color === "black" ? 10000 : 3000);
      else if (t && t.color === "yellow") await sleep(1000);

      const token = await this.getToken();
      const res = await this.fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: accept } });
      this.recordHeaders(res.headers);
      if (res.ok && binary) {
        return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get("content-type") || "" };
      }
      const body = await res.text();

      if (res.ok) {
        if (raw || !accept.includes("json")) return body;
        try {
          return JSON.parse(body);
        } catch {
          throw new OpsError("OPS 응답을 JSON으로 해석하지 못했습니다.", res.status, "BAD_JSON", body.slice(0, 500));
        }
      }

      const code = (body.match(/<code>([^<]+)<\/code>/) || [])[1] || "";
      const message = (body.match(/<message>([^<]+)<\/message>/) || [])[1] || body.slice(0, 300);

      // Expired / invalid token: refresh once.
      if (!refreshed && (res.status === 401 || /InvalidAccessToken|AccessTokenExpired/i.test(code + body))) {
        refreshed = true;
        await this.getToken(true);
        attempt--;
        continue;
      }
      if (res.status === 404 || /EntityNotFound/i.test(code)) {
        throw new OpsError("해당 문헌이나 검색 결과가 없습니다.", 404, code || "NOT_FOUND", message);
      }
      // Weekly quota exceeded: retrying will not help.
      if (/quota/i.test(code + message) && !/RobotDetected/i.test(code)) {
        throw new OpsError("OPS 사용량 한도를 넘었습니다 (무료는 주당 4GB). 다음 주에 재설정됩니다.", res.status, code || "QUOTA", message);
      }
      // Throttled / overloaded: retry with backoff.
      const throttled = res.status === 429 || res.status === 503 || /RobotDetected|LimitedServerResources|Throttl|overloaded/i.test(code + message);
      if (throttled && attempt < this.maxRetries) {
        const ra = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * 2 ** attempt);
        continue;
      }
      throw new OpsError(`OPS 요청 실패 (HTTP ${res.status}${code ? `, ${code}` : ""}): ${message}`, res.status, code, body.slice(0, 500));
    }
  }

  recordHeaders(h) {
    const thr = parseThrottling(h.get("x-throttling-control"));
    if (thr) this.lastThrottle = thr;
    const hour = h.get("x-individualquotaperhour-used");
    const week = h.get("x-registeredquotaperweek-used");
    if (hour) this.lastUsage.hourBytes = Number(hour);
    if (week) this.lastUsage.weekBytes = Number(week);
  }

  usageSummary() {
    const u = {};
    if (this.lastThrottle) {
      u.throttling = this.lastThrottle.system;
      u.services = Object.fromEntries(Object.entries(this.lastThrottle.services).map(([k, v]) => [k, `${v.color}:${v.perMinute}/min`]));
    }
    if (this.lastUsage.weekBytes != null) u.weekUsedMB = +(this.lastUsage.weekBytes / 1048576).toFixed(1);
    if (this.lastUsage.hourBytes != null) u.hourUsedMB = +(this.lastUsage.hourBytes / 1048576).toFixed(1);
    return u;
  }
}

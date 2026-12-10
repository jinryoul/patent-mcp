// KIPRIS Plus Open API client. Uses only fetch, so it runs on Cloudflare Workers and Node 18+.
//
// KIPRIS Plus exposes two gateways that accept the same key:
//   kipo    : https://plus.kipris.or.kr/kipo-api/kipi/<Service>/<operation>?...&ServiceKey=<key>
//   openapi : https://plus.kipris.or.kr/openapi/rest/<Service>/<operation>?...&accessKey=<key>
import { childText, findFirst, parseXml } from "./xml.js";

export const DEFAULT_KIPO_BASE = "https://plus.kipris.or.kr/kipo-api/kipi";
export const DEFAULT_OPENAPI_BASE = "https://plus.kipris.or.kr/openapi/rest";

export class KiprisError extends Error {
  constructor(message, code, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// Standard result codes used by KIPRIS Plus (and data.go.kr style gateways).
const RESULT_CODES = {
  "01": ["APPLICATION_ERROR", "KIPRIS Plus 내부 오류입니다. 잠시 후 다시 시도하세요."],
  "02": ["DB_ERROR", "KIPRIS Plus DB 오류입니다. 잠시 후 다시 시도하세요."],
  "04": ["HTTP_ERROR", "KIPRIS Plus HTTP 오류입니다."],
  "05": ["SERVICETIMEOUT_ERROR", "KIPRIS Plus 응답 시간 초과입니다."],
  "10": ["INVALID_REQUEST_PARAMETER_ERROR", "요청 파라미터가 잘못되었습니다."],
  "11": ["NO_MANDATORY_REQUEST_PARAMETERS_ERROR", "필수 파라미터가 빠졌습니다."],
  "12": ["NO_OPENAPI_SERVICE_ERROR", "해당 오픈 API 서비스가 없거나 폐기되었습니다."],
  "20": ["SERVICE_ACCESS_DENIED_ERROR", "이 API를 사용 신청하지 않았거나 승인되지 않았습니다. KIPRIS Plus 마이페이지에서 해당 서비스 신청 상태를 확인하세요."],
  "21": ["TEMPORARILY_DISABLE_THE_SERVICEKEY_ERROR", "키가 일시적으로 사용 중지되었습니다."],
  "22": ["LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR", "이 API의 호출 한도를 넘었습니다(무료는 API별 월 1,000회 수준). 다음 달에 재설정되거나 유료 전환이 필요합니다."],
  "30": ["SERVICE_KEY_IS_NOT_REGISTERED_ERROR", "등록되지 않은 키입니다. KIPRIS_API_KEY 값을 확인하세요."],
  "31": ["DEADLINE_HAS_EXPIRED_ERROR", "키의 활용 기간이 끝났습니다. KIPRIS Plus 마이페이지에서 기간을 연장하세요."],
  "32": ["UNREGISTERED_IP_ERROR", "등록되지 않은 IP에서 호출했습니다. KIPRIS Plus에서 IP 제한을 풀거나 서버 IP를 등록하세요."],
  "33": ["UNSIGNED_CALL_ERROR", "서명되지 않은 호출입니다."],
  "99": ["UNKNOWN_ERROR", "알 수 없는 오류입니다."],
};
const NO_DATA = new Set(["03", "NODATA_ERROR"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class KiprisClient {
  constructor({ key, kipoBase = DEFAULT_KIPO_BASE, openapiBase = DEFAULT_OPENAPI_BASE, fetchImpl, maxRetries = 2, timeoutMs = 25000 } = {}) {
    this.key = key ? String(key).trim() : "";
    this.bases = { kipo: kipoBase.replace(/\/+$/, ""), openapi: openapiBase.replace(/\/+$/, "") };
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.maxRetries = maxRetries;
    this.timeoutMs = timeoutMs;
    this.calls = [];
  }

  get configured() {
    return Boolean(this.key);
  }

  // Build the request URL. The key goes last (some KIPRIS Plus services require that).
  url(gateway, service, operation, params = {}) {
    const base = this.bases[gateway];
    if (!base) throw new KiprisError(`알 수 없는 gateway: ${gateway}`, "BAD_GATEWAY_NAME");
    const qs = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    // Keys issued already URL-encoded (contain %XX) are passed through as is.
    const key = /%[0-9A-Fa-f]{2}/.test(this.key) ? this.key : encodeURIComponent(this.key);
    qs.push(`${gateway === "kipo" ? "ServiceKey" : "accessKey"}=${key}`);
    return `${base}/${service}/${operation}?${qs.join("&")}`;
  }

  // Call an operation and return the parsed XML root. Throws KiprisError on API errors.
  // Returns { root, noData } — noData is true when the API says there is no matching data.
  async call(gateway, service, operation, params = {}) {
    if (!this.configured) {
      throw new KiprisError("KIPRIS Plus 키가 없습니다. 본인 키를 커넥터의 API 키 칸(Authorization: Bearer 키)이나 주소 끝 ?kipris_key=키 로 보내거나, 서버 운영자가 비밀값 KIPRIS_API_KEY를 등록해야 합니다(Cloudflare는 Worker의 Settings > Variables and Secrets에 넣고 Deploy).", "NO_CREDENTIALS");
    }
    const url = this.url(gateway, service, operation, params);
    const label = `${service}/${operation}`;
    let lastErr;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let res, body;
      try {
        const ctrl = typeof AbortController === "function" ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), this.timeoutMs) : null;
        try {
          res = await this.fetch(url, { headers: { Accept: "application/xml, text/xml, */*" }, signal: ctrl?.signal });
          body = await res.text();
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (err) {
        lastErr = new KiprisError(`KIPRIS Plus 접속 실패 (${label}): ${err?.name === "AbortError" ? "시간 초과" : err?.message || err}`, "NETWORK");
        if (attempt < this.maxRetries) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw lastErr;
      }
      this.calls.push(label);

      if (res.status === 429 || res.status >= 500) {
        lastErr = new KiprisError(`KIPRIS Plus 서버 오류 (HTTP ${res.status}, ${label})`, `HTTP_${res.status}`, body.slice(0, 300));
        if (attempt < this.maxRetries) {
          await sleep(1500 * 2 ** attempt);
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) throw new KiprisError(`KIPRIS Plus 요청 실패 (HTTP ${res.status}, ${label})`, `HTTP_${res.status}`, body.slice(0, 300));
      if (!/^\s*</.test(body)) throw new KiprisError(`KIPRIS Plus 응답이 XML이 아닙니다 (${label}).`, "BAD_RESPONSE", body.slice(0, 300));

      const root = parseXml(body);
      const header = findFirst(root, "header");
      const code = childText(header, "resultCode");
      const msg = childText(header, "resultMsg");
      const success = childText(header, "successYN");
      if (NO_DATA.has(code) || /NODATA/i.test(msg)) return { root, noData: true };
      const ok = (!code || code === "00" || code === "0") && success !== "N";
      if (!ok) {
        const known = RESULT_CODES[code] || Object.values(RESULT_CODES).find(([name]) => msg && msg.toUpperCase().includes(name));
        const text = known ? known[1] : "KIPRIS Plus가 오류를 돌려주었습니다.";
        throw new KiprisError(`${text} (${label}: resultCode=${code || "-"}${msg ? `, ${msg}` : ""})`, known ? known[0] : code || "API_ERROR");
      }
      return { root, noData: false };
    }
    throw lastErr;
  }

  // Fetch binary content (PDF). Returns Uint8Array.
  async fetchBinary(url, { maxBytes = 30 * 1024 * 1024 } = {}) {
    let res;
    try {
      res = await this.fetch(url, { headers: { Accept: "application/pdf, */*" } });
    } catch (err) {
      throw new KiprisError(`PDF 다운로드 실패: ${err?.message || err}`, "NETWORK");
    }
    this.calls.push("pdf-download");
    if (!res.ok) throw new KiprisError(`PDF 다운로드 실패 (HTTP ${res.status})`, `HTTP_${res.status}`);
    const len = Number(res.headers.get("content-length") || 0);
    if (len > maxBytes) throw new KiprisError(`PDF가 너무 큽니다 (${(len / 1048576).toFixed(1)}MB).`, "TOO_LARGE");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new KiprisError(`PDF가 너무 큽니다 (${(buf.length / 1048576).toFixed(1)}MB).`, "TOO_LARGE");
    const head = new TextDecoder("latin1").decode(buf.slice(0, 1024));
    if (!head.includes("%PDF")) {
      throw new KiprisError("받은 파일이 PDF가 아닙니다. 다운로드 링크가 만료됐을 수 있으니 같은 도구를 다시 호출해 새 링크를 받으세요.", "NOT_PDF", head.slice(0, 200));
    }
    return buf;
  }

  usageSummary() {
    const counts = {};
    for (const c of this.calls) counts[c] = (counts[c] || 0) + 1;
    return { calls: this.calls.length, byOperation: counts };
  }
}

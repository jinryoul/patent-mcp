// Minimal stateless MCP server over Streamable HTTP (JSON responses), built on the web-standard
// Request/Response API so the same code runs on Cloudflare Workers and Node.
import { KiprisClient } from "./kipris.js";
import { TOOLS, callTool } from "./tools.js";

const SERVER_INFO = { name: "kipris-plus-mcp", title: "KIPRIS Plus 한국특허", version: "0.1.0" };
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "KIPRIS Plus Open API로 한국 특허·실용신안을 조사합니다. 순서 예: kplus_search(기준일은 published_before) → kplus_biblio(서지·청구항·심사관 인용문헌) → kplus_fulltext(공개·등록전문 PDF 링크와 발명의 설명 텍스트) → kplus_citations / kplus_family / kplus_exam_history. " +
  "무료 호출량은 API별 월 1,000회 수준이므로 필요한 만큼만 호출하세요. 각 결과 끝의 _kiprisCalls에 이번 요청의 호출 수가 나옵니다.";

// A fresh client per request keeps call counts per tool call; it holds no tokens to reuse.
// `key` is either the caller's own KIPRIS Plus key (sent with the request) or the server's KIPRIS_API_KEY.
function clientFor(env, key) {
  return new KiprisClient({
    key,
    ...(env.KIPRIS_KIPO_BASE ? { kipoBase: env.KIPRIS_KIPO_BASE } : {}),
    ...(env.KIPRIS_OPENAPI_BASE ? { openapiBase: env.KIPRIS_OPENAPI_BASE } : {}),
  });
}

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...extra } });

const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH = 20;
// KIPRIS Plus keys are base64-like strings; callers may also paste them URL-encoded.
const KEY_PATTERN = /^[A-Za-z0-9+/=%._~-]{8,256}$/;

// USER_KEYS: "open" (default) = a request carrying its own key needs no MCP_ACCESS_TOKEN,
// "token" = own keys are accepted only together with the access token, "off" = own keys are ignored.
function userKeyMode(env) {
  const m = String(env.USER_KEYS || "open").trim().toLowerCase();
  return m === "token" || m === "off" ? m : "open";
}

function hasAccessToken(request, url, env) {
  const secret = env.MCP_ACCESS_TOKEN;
  if (!secret) return false;
  if (url.pathname === `/mcp/${secret}`) return true;
  const auth = request.headers.get("authorization") || "";
  return url.pathname === "/mcp" && auth === `Bearer ${secret}`;
}

// The caller's own key, in order:
//   Authorization: Bearer <key>  (Claude "API key" login; a Bearer equal to MCP_ACCESS_TOKEN means "server key")
//   X-API-Key: <key>             (standard header name)
//   X-KIPRIS-Key: <key>
//   ?kipris_key=<key> at the end of the connector URL (clients without header fields)
// The query value is read raw so that "+" in a key is not turned into a space.
function requestKey(request, url, env = {}) {
  const auth = (request.headers.get("authorization") || "").trim();
  const bearer = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, "").trim() : "";
  if (bearer && bearer !== env.MCP_ACCESS_TOKEN) return bearer;
  const header = (request.headers.get("x-api-key") || "").trim() || (request.headers.get("x-kipris-key") || "").trim();
  if (header) return header;
  for (const part of url.search.replace(/^\?/, "").split("&")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === "kipris_key") {
      const raw = part.slice(i + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return "";
}

// Decide which KIPRIS key this request may use, or why it is refused.
function resolveAccess(request, url, env) {
  const mode = userKeyMode(env);
  const own = mode === "off" ? "" : requestKey(request, url, env);
  const token = hasAccessToken(request, url, env);
  const pathOk = url.pathname === "/mcp" || token;
  if (!pathOk) return { ok: false, status: 401 };
  if (own) {
    if (!KEY_PATTERN.test(own)) return { ok: false, status: 400, message: "KIPRIS 키 형식이 올바르지 않습니다." };
    if (mode === "token" && env.MCP_ACCESS_TOKEN && !token) return { ok: false, status: 401 };
    return { ok: true, key: own, source: "request" };
  }
  // No own key: the server's key, which only access-token holders may spend (open if no token is set).
  if (env.MCP_ACCESS_TOKEN && !token) {
    return { ok: false, status: 401, message: "본인 KIPRIS Plus 키를 커넥터의 API 키 칸(Authorization: Bearer 키)이나 주소 끝 ?kipris_key=키 로 보내 주세요." };
  }
  return { ok: true, key: env.KIPRIS_API_KEY || "", source: "server" };
}

// Simple per-instance limit (requests per minute per key). Cloudflare runs many instances, so this only
// blunts bursts; bind a Workers Rate Limiting binding named RATE_LIMITER for a global limit.
const buckets = new Map();
async function rateLimited(env, id) {
  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === "function") {
    try {
      const { success } = await env.RATE_LIMITER.limit({ key: id });
      if (!success) return true;
    } catch {
      // binding misconfigured: fall back to the local limit
    }
  }
  const perMin = Number(env.RATE_LIMIT_PER_MIN ?? 120);
  if (!(perMin > 0)) return false;
  const now = Date.now();
  const b = buckets.get(id);
  if (!b || now - b.start >= 60000) {
    if (buckets.size > 5000) buckets.clear();
    buckets.set(id, { start: now, count: 1 });
    return false;
  }
  b.count++;
  return b.count > perMin;
}

async function shortHash(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Never let a key show up in a message sent back to the caller.
function redact(text, key) {
  let out = String(text);
  if (!key) return out;
  for (const v of new Set([key, encodeURIComponent(key)])) out = out.split(v).join("***");
  return out;
}

async function handleRpc(msg, env, access) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const reply = (result) => (isNotification ? null : { jsonrpc: "2.0", id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: "2.0", id, error: { code, message } });

  if (!msg || msg.jsonrpc !== "2.0" || typeof method !== "string") return fail(-32600, "Invalid Request");

  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      const kp = clientFor(env, access.key);
      kp.keySource = access.source;
      try {
        const result = await callTool(kp, name, params?.arguments || {}, env);
        const payload = { ...result, _kiprisCalls: kp.usageSummary() };
        return reply({ content: [{ type: "text", text: JSON.stringify(payload, null, 1) }], structuredContent: payload });
      } catch (err) {
        return reply({
          isError: true,
          content: [{ type: "text", text: redact(`오류: ${err.message}${err.code ? ` [${err.code}]` : ""}`, access.key) }],
        });
      }
    }
    case "resources/list":
      return reply({ resources: [] });
    case "prompts/list":
      return reply({ prompts: [] });
    default:
      if (method.startsWith("notifications/")) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

export async function handleRequest(request, env = {}) {
  const url = new URL(request.url);

  if (url.pathname === "/" || url.pathname === "/health") {
    return json({
      ok: true,
      server: SERVER_INFO,
      kiprisKeyConfigured: Boolean(env.KIPRIS_API_KEY),
      accessTokenConfigured: Boolean(env.MCP_ACCESS_TOKEN),
      userKeys: userKeyMode(env),
    });
  }
  if (!url.pathname.startsWith("/mcp")) return json({ error: "not found" }, 404);

  const access = resolveAccess(request, url, env);
  if (!access.ok) return json({ error: access.status === 401 ? "unauthorized" : "bad request", message: access.message }, access.status);

  if (request.method === "GET") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  const limitId = access.source === "request" ? `k:${await shortHash(access.key)}` : `s:${request.headers.get("cf-connecting-ip") || "local"}`;
  if (await rateLimited(env, limitId)) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "요청이 너무 많습니다. 1분 뒤에 다시 시도하세요." } }, 429, { "Retry-After": "60" });
  }

  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "요청 본문이 너무 큽니다." } }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (Array.isArray(body)) {
    if (body.length > MAX_BATCH) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `한 번에 ${MAX_BATCH}개까지 보낼 수 있습니다.` } }, 400);
    const results = (await Promise.all(body.map((m) => handleRpc(m, env, access)))).filter(Boolean);
    return results.length ? json(results) : new Response(null, { status: 202 });
  }
  const result = await handleRpc(body, env, access);
  return result ? json(result) : new Response(null, { status: 202 });
}

// Minimal stateless MCP server over Streamable HTTP (JSON responses), built on the web-standard
// Request/Response API so the same code runs on Cloudflare Workers and Node.
import { OpsClient } from "./ops.js";
import { TOOLS, callTool } from "./tools.js";
import { handlePdfDownload } from "./pdf.js";

const SERVER_INFO = { name: "epo-ops-mcp", title: "EPO OPS 특허검색", version: "0.3.0" };
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "EPO Open Patent Services(OPS)로 전 세계 특허문헌을 검색·조회합니다. 순서 예: ops_search(기준일은 published_before) → ops_biblio(서지·초록) → ops_family(패밀리 묶기·EP/WO 대응문헌) → ops_fulltext(EP/WO 청구항·설명) → ops_pdf(공보 원문 PDF 링크). " +
  "무료 사용량은 주당 4GB이므로 with_biblio 검색은 필요한 범위만 요청하세요.";

// One OpsClient per credential pair, so each caller's OAuth token is cached and reused (tokens live ~20 min).
const clients = new Map();
const MAX_CLIENTS = 200;
export function clientFor(env, creds) {
  const key = creds ? creds.key : env.OPS_CONSUMER_KEY;
  const secret = creds ? creds.secret : env.OPS_CONSUMER_SECRET;
  const base = env.OPS_BASE_URL || "";
  const id = `${base}\u0000${key}\u0000${secret}`;
  let c = clients.get(id);
  if (!c) {
    if (clients.size >= MAX_CLIENTS) clients.delete(clients.keys().next().value);
    c = new OpsClient({ key, secret, ...(base ? { baseUrl: base } : {}) });
    clients.set(id, c);
  }
  return c;
}

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...extra } });

const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH = 20;
const CRED_PATTERN = /^[A-Za-z0-9+/=%._~-]{8,256}$/;

// USER_KEYS: "open" (default) = a request carrying its own OPS key needs no MCP_ACCESS_TOKEN,
// "token" = own keys are accepted only together with the access token, "off" = own keys are ignored.
export function userKeyMode(env) {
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

function queryParam(url, name) {
  // Read raw so a "+" in a key is not turned into a space.
  for (const part of url.search.replace(/^\?/, "").split("&")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) {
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

// The caller's own OPS credentials, in order:
//   Authorization: Bearer <key>:<secret>   (Claude "API key" login; no custom header approval needed)
//   X-API-Key: <key>:<secret>               (standard header name)
//   X-OPS-Key + X-OPS-Secret, or X-OPS-Key: <key>:<secret>
//   ?ops_key=...&ops_secret=... on the URL  (clients without header fields)
function splitPair(v) {
  const i = v.indexOf(":");
  return i > 0 ? { key: v.slice(0, i).trim(), secret: v.slice(i + 1).trim() } : { key: v.trim(), secret: "" };
}
function requestCreds(request, url, env) {
  const auth = (request.headers.get("authorization") || "").trim();
  const bearer = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, "").trim() : "";
  if (bearer && bearer !== env.MCP_ACCESS_TOKEN && bearer.includes(":")) return splitPair(bearer);
  const apiKey = (request.headers.get("x-api-key") || "").trim();
  if (apiKey) return splitPair(apiKey);
  let key = (request.headers.get("x-ops-key") || "").trim() || queryParam(url, "ops_key");
  let secret = (request.headers.get("x-ops-secret") || "").trim() || queryParam(url, "ops_secret");
  if (key && !secret && key.includes(":")) ({ key, secret } = splitPair(key));
  if (!key && !secret) return null;
  return { key, secret };
}

const NEED_OWN_KEY = "본인 OPS 키를 Authorization: Bearer 키:시크릿 헤더(커넥터의 API 키 칸에 키:시크릿)나 주소 끝 ?ops_key=키&ops_secret=시크릿 으로 보내 주세요.";

export function resolveAccess(request, url, env) {
  const mode = userKeyMode(env);
  const own = mode === "off" ? null : requestCreds(request, url, env);
  const token = hasAccessToken(request, url, env);
  const pathOk = url.pathname === "/mcp" || token;
  if (!pathOk) return { ok: false, status: 401 };
  if (own) {
    if (!own.key || !own.secret) return { ok: false, status: 400, message: "OPS Consumer Key와 Consumer Secret을 둘 다 보내야 합니다." };
    if (!CRED_PATTERN.test(own.key) || !CRED_PATTERN.test(own.secret)) return { ok: false, status: 400, message: "OPS 키 형식이 올바르지 않습니다." };
    if (mode === "token" && env.MCP_ACCESS_TOKEN && !token) return { ok: false, status: 401 };
    return { ok: true, creds: own, source: "request" };
  }
  // No own key: the server's key, which only access-token holders may spend (open if no token is set).
  if (env.MCP_ACCESS_TOKEN && !token) return { ok: false, status: 401, message: NEED_OWN_KEY };
  return { ok: true, creds: null, source: "server" };
}

// Simple per-instance limit (requests per minute per key). Bind a Workers Rate Limiting binding named
// RATE_LIMITER for a global limit.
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

// Never let a key or secret show up in a message sent back to the caller.
function redact(text, creds) {
  let out = String(text);
  if (!creds) return out;
  for (const v of [creds.key, creds.secret]) {
    if (!v) continue;
    for (const w of new Set([v, encodeURIComponent(v)])) out = out.split(w).join("***");
  }
  return out;
}

async function handleRpc(msg, env, origin, access) {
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
      const ops = clientFor(env, access.creds);
      ops.keySource = access.source;
      try {
        const result = await callTool(ops, name, params?.arguments || {}, { origin, env, creds: access.creds, keySource: access.source });
        const usage = ops.usageSummary();
        const payload = Object.keys(usage).length ? { ...result, _opsUsage: usage } : result;
        return reply({ content: [{ type: "text", text: JSON.stringify(payload, null, 1) }], structuredContent: payload });
      } catch (err) {
        return reply({
          isError: true,
          content: [{ type: "text", text: redact(`오류: ${err.message}${err.code ? ` [${err.code}]` : ""}`, access.creds) }],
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
      opsCredentialsConfigured: Boolean(env.OPS_CONSUMER_KEY && env.OPS_CONSUMER_SECRET),
      accessTokenConfigured: Boolean(env.MCP_ACCESS_TOKEN),
      userKeys: userKeyMode(env),
    });
  }
  if (url.pathname.startsWith("/pdf/") && (request.method === "GET" || request.method === "HEAD")) {
    return handlePdfDownload(url, env, (creds) => clientFor(env, creds));
  }
  if (!url.pathname.startsWith("/mcp")) return json({ error: "not found" }, 404);

  const access = resolveAccess(request, url, env);
  if (!access.ok) return json({ error: access.status === 401 ? "unauthorized" : "bad request", message: access.message }, access.status);

  if (request.method === "GET") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  const limitId = access.source === "request" ? `k:${await shortHash(access.creds.key)}` : `s:${request.headers.get("cf-connecting-ip") || "local"}`;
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
    const results = (await Promise.all(body.map((m) => handleRpc(m, env, url.origin, access)))).filter(Boolean);
    return results.length ? json(results) : new Response(null, { status: 202 });
  }
  const result = await handleRpc(body, env, url.origin, access);
  return result ? json(result) : new Response(null, { status: 202 });
}

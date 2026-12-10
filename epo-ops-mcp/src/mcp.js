// Minimal stateless MCP server over Streamable HTTP (JSON responses), built on the web-standard
// Request/Response API so the same code runs on Cloudflare Workers and Node.
import { OpsClient } from "./ops.js";
import { TOOLS, callTool } from "./tools.js";
import { handlePdfDownload } from "./pdf.js";

const SERVER_INFO = { name: "epo-ops-mcp", title: "EPO OPS 특허검색", version: "0.2.0" };
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "EPO Open Patent Services(OPS)로 전 세계 특허문헌을 검색·조회합니다. 순서 예: ops_search(기준일은 published_before) → ops_biblio(서지·초록) → ops_family(패밀리 묶기·EP/WO 대응문헌) → ops_fulltext(EP/WO 청구항·설명) → ops_pdf(공보 원문 PDF 링크). " +
  "무료 사용량은 주당 4GB이므로 with_biblio 검색은 필요한 범위만 요청하세요.";

let cachedClient = null;
function clientFor(env) {
  const key = env.OPS_CONSUMER_KEY;
  const secret = env.OPS_CONSUMER_SECRET;
  const base = env.OPS_BASE_URL;
  if (!cachedClient || cachedClient.key !== key || cachedClient.secret !== secret) {
    cachedClient = new OpsClient({ key, secret, ...(base ? { baseUrl: base } : {}) });
  }
  return cachedClient;
}

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...extra } });

function authorised(request, url, env) {
  const secret = env.MCP_ACCESS_TOKEN;
  if (!secret) return { ok: true, mcpPath: "/mcp" };
  if (url.pathname === `/mcp/${secret}`) return { ok: true };
  const auth = request.headers.get("authorization") || "";
  if (url.pathname === "/mcp" && auth === `Bearer ${secret}`) return { ok: true };
  return { ok: false };
}

async function handleRpc(msg, env, origin) {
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
      const ops = clientFor(env);
      try {
        const result = await callTool(ops, name, params?.arguments || {}, { origin, env });
        const usage = ops.usageSummary();
        const payload = Object.keys(usage).length ? { ...result, _opsUsage: usage } : result;
        return reply({ content: [{ type: "text", text: JSON.stringify(payload, null, 1) }], structuredContent: payload });
      } catch (err) {
        return reply({
          isError: true,
          content: [{ type: "text", text: `오류: ${err.message}${err.code ? ` [${err.code}]` : ""}` }],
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
    return json({ ok: true, server: SERVER_INFO, opsCredentialsConfigured: Boolean(env.OPS_CONSUMER_KEY && env.OPS_CONSUMER_SECRET) });
  }
  if (url.pathname.startsWith("/pdf/") && (request.method === "GET" || request.method === "HEAD")) {
    return handlePdfDownload(url, env, clientFor(env));
  }
  if (!url.pathname.startsWith("/mcp")) return json({ error: "not found" }, 404);

  const auth = authorised(request, url, env);
  if (!auth.ok) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET") {
    // No server-initiated stream in this stateless server.
    return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  }
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (Array.isArray(body)) {
    const results = (await Promise.all(body.map((m) => handleRpc(m, env, url.origin)))).filter(Boolean);
    return results.length ? json(results) : new Response(null, { status: 202 });
  }
  const result = await handleRpc(body, env, url.origin);
  return result ? json(result) : new Response(null, { status: 202 });
}

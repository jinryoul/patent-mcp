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
function clientFor(env) {
  return new KiprisClient({
    key: env.KIPRIS_API_KEY,
    ...(env.KIPRIS_KIPO_BASE ? { kipoBase: env.KIPRIS_KIPO_BASE } : {}),
    ...(env.KIPRIS_OPENAPI_BASE ? { openapiBase: env.KIPRIS_OPENAPI_BASE } : {}),
  });
}

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...extra } });

function authorised(request, url, env) {
  const secret = env.MCP_ACCESS_TOKEN;
  if (!secret) return { ok: true };
  if (url.pathname === `/mcp/${secret}`) return { ok: true };
  const auth = request.headers.get("authorization") || "";
  if (url.pathname === "/mcp" && auth === `Bearer ${secret}`) return { ok: true };
  return { ok: false };
}

async function handleRpc(msg, env) {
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
      const kp = clientFor(env);
      try {
        const result = await callTool(kp, name, params?.arguments || {}, env);
        const payload = { ...result, _kiprisCalls: kp.usageSummary() };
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
    return json({ ok: true, server: SERVER_INFO, kiprisKeyConfigured: Boolean(env.KIPRIS_API_KEY), accessTokenConfigured: Boolean(env.MCP_ACCESS_TOKEN) });
  }
  if (!url.pathname.startsWith("/mcp")) return json({ error: "not found" }, 404);

  const auth = authorised(request, url, env);
  if (!auth.ok) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (Array.isArray(body)) {
    const results = (await Promise.all(body.map((m) => handleRpc(m, env)))).filter(Boolean);
    return results.length ? json(results) : new Response(null, { status: 202 });
  }
  const result = await handleRpc(body, env);
  return result ? json(result) : new Response(null, { status: 202 });
}

// Node 18+ entry point (Docker, Render, Cloud Run, or your own PC + tunnel).
import http from "node:http";
import { handleRequest } from "./mcp.js";

const port = Number(process.env.PORT || 8787);

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const host = req.headers.host || `localhost:${port}`;
    const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
    const request = new Request(`${proto}://${host}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
    const response = await handleRequest(request, process.env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: String(err?.message || err) }));
  }
});

server.listen(port, () => {
  console.log(`epo-ops-mcp listening on http://localhost:${port}/mcp`);
});

// End-to-end test against a mock OPS server (no real OPS key or network needed).
// Fixtures follow the OPS v3.2 JSON shapes (XML mapped to JSON with "$" text nodes and "@" attributes).
import http from "node:http";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PDFDocument } from "pdf-lib";

async function onePagePdf(label) {
  const d = await PDFDocument.create();
  const page = d.addPage([200, 300]);
  page.drawText(label, { x: 20, y: 150, size: 12 });
  return Buffer.from(await d.save());
}

const here = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PORT = 18901;
const MCP_PORT = 18902;
const SECRET = "test-secret-token";

const did = (type, cc, num, kind, date) => ({
  "@document-id-type": type,
  country: { $: cc },
  "doc-number": { $: num },
  ...(kind ? { kind: { $: kind } } : {}),
  ...(date ? { date: { $: date } } : {}),
});

const exDoc = (cc, num, kind, famId, title, date) => ({
  "@system": "ops.epo.org",
  "@family-id": famId,
  "@country": cc,
  "@doc-number": num,
  "@kind": kind,
  "bibliographic-data": {
    "publication-reference": { "document-id": [did("docdb", cc, num, kind, date), did("epodoc", cc, num, undefined, date)] },
    "classifications-ipcr": { "classification-ipcr": [{ "@sequence": "1", text: { $: "H01M  50/409       20210101AFI20210201BHEP" } }] },
    "patent-classifications": {
      "patent-classification": [
        {
          "classification-scheme": { "@office": "EP", "@scheme": "CPCI" },
          section: { $: "H" }, class: { $: "01" }, subclass: { $: "M" }, "main-group": { $: "50" }, subgroup: { $: "409" },
        },
      ],
    },
    "application-reference": { "@doc-id": "1", "document-id": [did("docdb", cc, "19123456", "A", "20190105"), did("epodoc", cc, "20190123456", undefined, "20190105")] },
    "priority-claims": { "priority-claim": { "@sequence": "1", "document-id": [did("epodoc", "JP", "20180012345", undefined, "20180110")] } },
    parties: {
      applicants: {
        applicant: [
          { "@data-format": "epodoc", "applicant-name": { name: { $: "ACME CORP [JP]" } } },
          { "@data-format": "original", "applicant-name": { name: { $: "Acme Corporation" } } },
        ],
      },
      inventors: { inventor: { "@data-format": "epodoc", "inventor-name": { name: { $: "YAMADA TARO [JP]" } } } },
    },
    "invention-title": [
      { "@lang": "de", $: "Separator" },
      { "@lang": "en", $: title },
    ],
    "references-cited": {
      citation: [
        { "@cited-phase": "search", patcit: { "document-id": [did("docdb", "US", "2015123456", "A1")] }, category: { $: "X" } },
        { "@cited-phase": "search", nplcit: { text: { $: "Smith, J. Battery paper 2014" } }, category: { $: "A" } },
      ],
    },
  },
  abstract: { "@lang": "en", p: { $: `Abstract of ${title}. A porous separator with ceramic coating.` } },
});

const state = { tokens: 0, expiredOnce: false, throttledOnce: false, lastQuery: null };

const throttleHeaders = {
  "X-Throttling-Control": "idle (images=green:200, inpadoc=green:60, other=green:1000, retrieval=green:200, search=green:30)",
  "X-IndividualQuotaPerHour-Used": "1048576",
  "X-RegisteredQuotaPerWeek-Used": "52428800",
};

const mock = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${MOCK_PORT}`);
  const send = (status, body, type = "application/json", extra = {}) => {
    res.writeHead(status, { "Content-Type": type, ...throttleHeaders, ...extra });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  if (url.pathname === "/3.2/auth/accesstoken") {
    const auth = req.headers.authorization || "";
    const user = auth === "Basic " + Buffer.from("userKey123:userSecret456").toString("base64");
    const ok = user || auth === "Basic " + Buffer.from("k:s").toString("base64");
    let body = "";
    for await (const c of req) body += c;
    if (!ok || body !== "grant_type=client_credentials") return send(401, "<fault>bad</fault>", "application/xml");
    state.tokens++;
    if (user) state.userTokens = (state.userTokens || 0) + 1;
    return send(200, { access_token: `tok${user ? "U" : ""}${state.tokens}`, expires_in: "1199", token_type: "BearerToken" });
  }
  if (!url.pathname.startsWith("/3.2/rest-services/")) return send(404, "nope", "text/plain");
  const p = url.pathname.replace("/3.2/rest-services/", "");

  // First data call: pretend the token expired.
  if (!state.expiredOnce) {
    state.expiredOnce = true;
    return send(400, "<fault><code>CLIENT.InvalidAccessToken</code><message>Invalid access token</message></fault>", "application/xml");
  }
  if (!req.headers.authorization?.startsWith("Bearer tok")) return send(401, "<fault><code>CLIENT.InvalidAccessToken</code></fault>", "application/xml");

  if (p === "published-data/search/biblio" || p === "published-data/search") {
    state.lastQuery = url.searchParams.get("q");
    // Simulate one throttling rejection.
    if (!state.throttledOnce) {
      state.throttledOnce = true;
      return send(403, "<fault><code>CLIENT.RobotDetected</code><message>Too many requests</message></fault>", "application/xml", { "Retry-After": "1" });
    }
    const docs = [exDoc("JP", "2019123456", "A", "111", "Battery separator", "20190801"), exDoc("EP", "3500000", "A1", "222", "Coated separator", "20190626")];
    return send(200, {
      "ops:world-patent-data": {
        "ops:biblio-search": {
          "@total-result-count": "57",
          "ops:query": { "@syntax": "CQL", $: state.lastQuery },
          "ops:range": { "@begin": "1", "@end": "2" },
          "ops:search-result":
            p.endsWith("biblio")
              ? { "exchange-documents": docs.map((d) => ({ "exchange-document": d })) }
              : {
                  "ops:publication-reference": [
                    { "@system": "ops.epo.org", "@family-id": "111", "document-id": did("docdb", "JP", "2019123456", "A") },
                    { "@system": "ops.epo.org", "@family-id": "222", "document-id": did("docdb", "EP", "3500000", "A1") },
                  ],
                },
        },
      },
    });
  }
  if (p === "published-data/publication/docdb/EP.3500000.A1/biblio") {
    return send(200, { "ops:world-patent-data": { "exchange-documents": { "exchange-document": exDoc("EP", "3500000", "A1", "222", "Coated separator", "20190626") } } });
  }
  if (p === "published-data/publication/docdb/JP.2019123456.A/claims") {
    return send(404, "<fault><code>SERVER.EntityNotFound</code><message>No results found</message></fault>", "application/xml");
  }
  if (p === "published-data/publication/epodoc/JP2019123456/claims") {
    return send(404, "<fault><code>SERVER.EntityNotFound</code><message>No results found</message></fault>", "application/xml");
  }
  if (p === "published-data/publication/docdb/EP.3500000.A1/claims") {
    return send(200, {
      "ops:world-patent-data": {
        "ftxt:fulltext-documents": {
          "ftxt:fulltext-document": {
            "@system": "ops.epo.org",
            "bibliographic-data": {},
            claims: [
              { "@lang": "DE", claim: { "claim-text": [{ $: "1. Separator ..." }] } },
              { "@lang": "EN", claim: { "claim-text": [{ $: "1. A separator comprising a porous substrate and a ceramic coating." }, { $: "2. The separator of claim 1, wherein ..." }] } },
            ],
          },
        },
      },
    });
  }
  if (p === "published-data/publication/epodoc/EP3500000/description") {
    return send(200, {
      "ops:world-patent-data": {
        "ftxt:fulltext-documents": {
          "ftxt:fulltext-document": {
            description: { "@lang": "EN", p: [{ "@num": "0001", $: "Field. Batteries." }, { "@num": "0002", $: "Background " + "x".repeat(3000) }] },
          },
        },
      },
    });
  }
  if (p === "family/publication/docdb/JP.2019123456.A") {
    return send(200, {
      "ops:world-patent-data": {
        "ops:patent-family": {
          "@total-result-count": "2",
          "ops:family-member": [
            {
              "@family-id": "111",
              "publication-reference": { "document-id": [did("docdb", "JP", "2019123456", "A", "20190801")] },
              "application-reference": { "@doc-id": "1", "document-id": did("docdb", "JP", "2019000001", "A", "20190105") },
            },
            {
              "@family-id": "111",
              "publication-reference": [
                { "document-id": [did("docdb", "US", "2020111111", "A1", "20200402")] },
                { "document-id": [did("docdb", "US", "11000000", "B2", "20210511")] },
              ],
              "application-reference": { "@doc-id": "2", "document-id": did("docdb", "US", "201916500000", "A", "20190701") },
            },
          ],
        },
      },
    });
  }
  if (p === "published-data/publication/docdb/EP.3500000.A1/images" || p === "published-data/publication/epodoc/EP3500000/images") {
    return send(200, {
      "ops:world-patent-data": {
        "ops:document-inquiry": {
          "ops:inquiry-result": {
            "publication-reference": { "document-id": { "@document-id-type": "docdb", country: { $: "EP" }, "doc-number": { $: "3500000" }, kind: { $: "A1" } } },
            "ops:document-instance": [
              {
                "@number-of-pages": "5", "@desc": "FullDocument", "@link": "published-data/images/EP/3500000/A1/fullimage",
                "ops:document-format-options": { "ops:document-format": [{ $: "application/pdf" }, { $: "application/tiff" }] },
                "ops:document-section": [{ "@name": "CLAIMS", "@start-page": "4" }, { "@name": "BIBLIOGRAPHY", "@start-page": "1" }],
              },
              { "@number-of-pages": "1", "@desc": "Drawing", "@link": "published-data/images/EP/3500000/A1/thumbnail", "ops:document-section": { "@name": "DRAWINGS", "@start-page": "1" } },
            ],
          },
        },
      },
    });
  }
  if (p === "published-data/images/EP/3500000/A1/fullimage.pdf") {
    state.imagePages = (state.imagePages || 0) + 1;
    if (req.headers.authorization.startsWith("Bearer tokU")) state.userImagePages = (state.userImagePages || 0) + 1;
    const r = Number(url.searchParams.get("Range"));
    res.writeHead(200, { "Content-Type": "application/pdf", ...throttleHeaders });
    return res.end(await onePagePdf(`page ${r}`));
  }
  if (p.startsWith("number-service/publication/original/")) {
    return send(200, {
      "ops:world-patent-data": {
        "ops:standardization": {
          "ops:output": { "ops:publication-reference": { "document-id": did("docdb", "JP", "2019123456", "A") } },
        },
      },
    });
  }
  return send(404, "<fault><code>SERVER.EntityNotFound</code><message>No results found</message></fault>", "application/xml");
});

await new Promise((r) => mock.listen(MOCK_PORT, r));

const child = spawn(process.execPath, [path.join(here, "../src/node-server.js")], {
  env: { ...process.env, PORT: String(MCP_PORT), OPS_BASE_URL: `http://localhost:${MOCK_PORT}/3.2`, OPS_CONSUMER_KEY: "k", OPS_CONSUMER_SECRET: "s", MCP_ACCESS_TOKEN: SECRET },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((r) => child.stdout.once("data", r));

let id = 0;
async function rpc(method, params, { urlPath = `/mcp/${SECRET}`, headers = {} } = {}) {
  const res = await fetch(`http://localhost:${MCP_PORT}${urlPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}
const call = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  return r.body.result;
};

let passed = 0;
const t = async (label, fn) => {
  try {
    await fn();
    passed++;
    console.log("ok  -", label);
  } catch (err) {
    console.log("FAIL-", label, "\n   ", err.message);
    process.exitCode = 1;
  }
};

try {
  await t("unauthorised without secret", async () => {
    const r = await rpc("initialize", {}, { urlPath: "/mcp" });
    assert.equal(r.status, 401);
  });
  await t("initialize", async () => {
    const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(r.body.result.protocolVersion, "2025-06-18");
    assert.equal(r.body.result.serverInfo.name, "epo-ops-mcp");
  });
  await t("notification returns 202", async () => {
    const res = await fetch(`http://localhost:${MCP_PORT}/mcp/${SECRET}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(res.status, 202);
  });
  await t("tools/list", async () => {
    const r = await rpc("tools/list", {});
    const names = r.body.result.tools.map((x) => x.name);
    assert.deepEqual(names, ["ops_search", "ops_biblio", "ops_fulltext", "ops_family", "ops_convert_number", "ops_pdf", "ops_raw", "ops_status"]);
  });
  await t("search: CQL build, token refresh, throttle retry, biblio parse", async () => {
    const r = await call("ops_search", {
      keywords_all: "battery separator",
      cpc: ["H01M50/409"],
      countries: ["JP", "EP"],
      published_before: "2023-03-15",
    });
    assert.ok(!r.isError, r.content[0].text);
    const s = r.structuredContent;
    assert.equal(s.cql, 'ta all "battery separator" and cpc=H01M50/409 and (pn=JP or pn=EP) and pd<20230315');
    assert.equal(state.lastQuery, s.cql);
    assert.equal(s.total, 57);
    assert.equal(s.results.length, 2);
    const jp = s.results[0];
    assert.equal(jp.publication, "JP2019123456A");
    assert.equal(jp.publicationDate, "2019-08-01");
    assert.equal(jp.title, "Battery separator");
    assert.deepEqual(jp.applicants, ["ACME CORP [JP]"]);
    assert.deepEqual(jp.ipc, ["H01M 50/409"]);
    assert.deepEqual(jp.cpc, ["H01M50/409"]);
    assert.equal(state.tokens, 2, "token should be re-issued once after InvalidAccessToken");
    assert.equal(s._opsUsage.weekUsedMB, 50);
  });
  await t("search: on-or-before + after + raw cql", async () => {
    const r = await call("ops_search", { cql: "ti=widget", published_on_or_before: "2020-01-31", published_after: "2010-12-31", with_biblio: false });
    assert.equal(r.structuredContent.cql, '(ti=widget) and pd>20101231 and pd<20200201');
    assert.equal(r.structuredContent.results[1].publication, "EP3500000A1");
  });
  await t("search: empty query is an error", async () => {
    const r = await call("ops_search", {});
    assert.equal(r.isError, true);
  });
  await t("biblio: full record with citations", async () => {
    const r = await call("ops_biblio", { number: "EP 3500000 A1, XX" });
    const [d, bad] = r.structuredContent.documents;
    assert.equal(d.publicationDate, "2019-06-26");
    assert.equal(d.application, "EP19123456A");
    assert.equal(d.applicationDate, "2019-01-05");
    assert.deepEqual(d.priorities, [{ number: "JP20180012345", date: "2018-01-10" }]);
    assert.match(d.abstract, /ceramic coating/);
    assert.equal(d.citations[0].number, "US2015123456A1");
    assert.equal(d.citations[0].category, "X");
    assert.ok(bad.error);
  });
  await t("fulltext: claims (EN preferred)", async () => {
    const r = await call("ops_fulltext", { number: "EP3500000A1", part: "claims" });
    const s = r.structuredContent;
    assert.equal(s.lang, "EN");
    assert.match(s.text, /^1\. A separator/);
    assert.equal(s.text.split("\n").length, 2);
  });
  await t("fulltext: description paging, epodoc fallback", async () => {
    const r = await call("ops_fulltext", { number: "EP3500000", part: "description", max_chars: 1000 });
    const s = r.structuredContent;
    assert.match(s.text, /^\[0001\] Field/);
    assert.equal(s.nextOffset, 1000);
  });
  await t("fulltext: JP not available", async () => {
    const r = await call("ops_fulltext", { number: "JP2019123456A", part: "claims" });
    assert.equal(r.structuredContent.available, false);
  });
  await t("family", async () => {
    const r = await call("ops_family", { number: "JP2019123456A" });
    const s = r.structuredContent;
    assert.equal(s.familyId, "111");
    assert.equal(s.total, 2);
    assert.deepEqual(s.members[1].publications.map((x) => x.number), ["US2020111111A1", "US11000000B2"]);
  });
  await t("convert number", async () => {
    const r = await call("ops_convert_number", { reference_type: "publication", input_format: "original", number: "JP.(2019-123456).A", output_format: "docdb" });
    assert.equal(r.structuredContent.results[0].number, "2019123456");
  });
  await t("pdf: link, signed download merges pages", async () => {
    const r = await call("ops_pdf", { number: "EP3500000A1" });
    const s = r.structuredContent;
    assert.ok(!r.isError, r.content?.[0]?.text);
    assert.equal(s.totalPages, 5);
    assert.equal(s.sections[0].name, "BIBLIOGRAPHY");
    assert.match(s.download_url, new RegExp(`^http://localhost:${MCP_PORT}/pdf/EP\\.3500000\\.A1\\.pdf\\?kind=full&exp=\\d+&sig=[0-9a-f]{32}$`));
    assert.ok(!s.download_url.includes(SECRET), "token must not leak into link");
    const res = await fetch(s.download_url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    const doc = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()));
    assert.equal(doc.getPageCount(), 5);
    assert.equal(state.imagePages, 5);
  });
  await t("pdf: page subset, tampered and expired links rejected", async () => {
    const r = await call("ops_pdf", { number: "EP3500000", pages: "4-5, 1" });
    const u = r.structuredContent.download_url;
    assert.equal(r.structuredContent.pagesRequested, 3);
    const ok = await fetch(u);
    assert.equal((await PDFDocument.load(new Uint8Array(await ok.arrayBuffer()))).getPageCount(), 3);
    assert.equal((await fetch(u.replace("pages=4-5%2C1", "pages=1-5"))).status, 403);
    assert.equal((await fetch(u.replace(/exp=\d+/, "exp=1"))).status, 403);
    assert.equal((await fetch(`http://localhost:${MCP_PORT}/pdf/EP.3500000.A1.pdf?kind=full`)).status, 403);
  });
  await t("pdf: drawings kind and out-of-range pages", async () => {
    const r = await call("ops_pdf", { number: "EP3500000A1", kind: "drawings" });
    assert.equal(r.structuredContent.totalPages, 1);
    const bad = await call("ops_pdf", { number: "EP3500000A1", pages: "9-12" });
    assert.equal(bad.isError, true);
    const none = await call("ops_pdf", { number: "EP3500000A1", kind: "firstpage" });
    assert.equal(none.structuredContent.available, false);
  });
  await t("user keys: headers, no access token needed", async () => {
    const before = state.userTokens || 0;
    const h = { "X-OPS-Key": "userKey123", "X-OPS-Secret": "userSecret456" };
    const r = await rpc("tools/call", { name: "ops_status", arguments: {} }, { urlPath: "/mcp", headers: h });
    assert.equal(r.status, 200);
    assert.equal(r.body.result.structuredContent.tokenOk, true);
    assert.match(r.body.result.structuredContent.keySource, /본인/);
    const r2 = await rpc("tools/call", { name: "ops_biblio", arguments: { number: "EP3500000A1" } }, { urlPath: "/mcp", headers: h });
    assert.equal(r2.body.result.structuredContent.documents[0].publication, "EP3500000A1");
    assert.equal((state.userTokens || 0) - before, 1, "user token issued once and cached");
  });
  await t("user keys: combined header and URL query", async () => {
    const r = await rpc("tools/call", { name: "ops_status", arguments: {} }, { urlPath: "/mcp", headers: { "X-OPS-Key": "userKey123:userSecret456" } });
    assert.equal(r.body.result.structuredContent.tokenOk, true);
    const q = await rpc("tools/call", { name: "ops_status", arguments: {} }, { urlPath: "/mcp?ops_key=userKey123&ops_secret=userSecret456" });
    assert.match(q.body.result.structuredContent.keySource, /본인/);
  });
  await t("user keys: Authorization Bearer key:secret and X-API-Key", async () => {
    const b = await rpc("tools/call", { name: "ops_status", arguments: {} }, { urlPath: "/mcp", headers: { Authorization: "Bearer userKey123:userSecret456" } });
    assert.match(b.body.result.structuredContent.keySource, /본인/);
    assert.equal(b.body.result.structuredContent.tokenOk, true);
    const x = await rpc("tools/call", { name: "ops_status", arguments: {} }, { urlPath: "/mcp", headers: { "X-API-Key": "userKey123:userSecret456" } });
    assert.match(x.body.result.structuredContent.keySource, /본인/);
    // The access token as Bearer still means "server key".
    const s = await rpc("tools/call", { name: "ops_status", arguments: {} }, { urlPath: "/mcp", headers: { Authorization: `Bearer ${SECRET}` } });
    assert.equal(s.body.result.structuredContent.keySource, "서버 키");
    // A Bearer value that is neither the token nor key:secret is refused.
    assert.equal((await rpc("ping", {}, { urlPath: "/mcp", headers: { Authorization: "Bearer nope" } })).status, 401);
  });
  await t("user keys: missing pieces and bad keys", async () => {
    assert.equal((await rpc("ping", {}, { urlPath: "/mcp" })).status, 401);
    assert.equal((await rpc("ping", {}, { urlPath: "/mcp", headers: { "X-OPS-Key": "userKey123" } })).status, 400);
    const bad = await rpc("tools/call", { name: "ops_search", arguments: { cql: "ti=x" } }, { urlPath: "/mcp", headers: { "X-OPS-Key": "wrongKey999", "X-OPS-Secret": "wrongSecret999" } });
    assert.equal(bad.body.result.isError, true);
    assert.ok(!bad.body.result.content[0].text.includes("wrongSecret999"));
  });
  await t("user keys: PDF link carries sealed creds and spends the user's quota", async () => {
    const h = { "X-OPS-Key": "userKey123", "X-OPS-Secret": "userSecret456" };
    const r = await rpc("tools/call", { name: "ops_pdf", arguments: { number: "EP3500000A1", pages: "1-2" } }, { urlPath: "/mcp", headers: h });
    const u = r.body.result.structuredContent.download_url;
    assert.match(u, /[?&]c=[A-Za-z0-9_-]+/);
    assert.ok(!u.includes("userKey123") && !u.includes("userSecret456"));
    const before = state.userImagePages || 0;
    const res = await fetch(u);
    assert.equal(res.status, 200);
    assert.equal((state.userImagePages || 0) - before, 2);
    assert.equal((await fetch(u.replace(/c=[^&]+/, "c=AAAA"))).status, 403);
  });
  await t("access modes (unit)", async () => {
    const { resolveAccess } = await import("../src/mcp.js");
    const req = (path, headers = {}) => [new Request(`http://x${path}`, { headers }), new URL(`http://x${path}`)];
    const own = { "x-ops-key": "userKey123", "x-ops-secret": "userSecret456" };
    assert.equal(resolveAccess(...req("/mcp", own), { MCP_ACCESS_TOKEN: "t", USER_KEYS: "token" }).ok, false);
    assert.equal(resolveAccess(...req("/mcp/t", own), { MCP_ACCESS_TOKEN: "t", USER_KEYS: "token" }).source, "request");
    assert.equal(resolveAccess(...req("/mcp/t", own), { MCP_ACCESS_TOKEN: "t", USER_KEYS: "off" }).source, "server");
    assert.equal(resolveAccess(...req("/mcp", own), { MCP_ACCESS_TOKEN: "t", USER_KEYS: "off" }).ok, false);
    assert.equal(resolveAccess(...req("/mcp"), {}).source, "server");
  });
  await t("pdf: PDF_SIGNING_KEY keeps links valid when the access token is rotated", async () => {
    const { signingKey, signedPdfUrl } = await import("../src/pdf.js");
    assert.equal(signingKey({ PDF_SIGNING_KEY: "s", MCP_ACCESS_TOKEN: "t", OPS_CONSUMER_SECRET: "c" }), "s");
    assert.equal(signingKey({ MCP_ACCESS_TOKEN: "t", OPS_CONSUMER_SECRET: "c" }), "t");
    assert.equal(signingKey({ OPS_CONSUMER_SECRET: "c" }), "c");
    const realNow = Date.now;
    Date.now = () => 1_800_000_000_000; // same expiry for both links
    try {
      const doc = { docdb: "EP.3500000.A1", kind: "full" };
      const before = await signedPdfUrl("https://x", { PDF_SIGNING_KEY: "sign-key", MCP_ACCESS_TOKEN: "old-token" }, doc);
      const after = await signedPdfUrl("https://x", { PDF_SIGNING_KEY: "sign-key", MCP_ACCESS_TOKEN: "new-token" }, doc);
      assert.equal(before.url, after.url);
      const legacyOld = await signedPdfUrl("https://x", { MCP_ACCESS_TOKEN: "old-token" }, doc);
      const legacyNew = await signedPdfUrl("https://x", { MCP_ACCESS_TOKEN: "new-token" }, doc);
      assert.notEqual(legacyOld.url, legacyNew.url);
    } finally {
      Date.now = realNow;
    }
  });
  await t("raw: path allow-list", async () => {
    const r = await call("ops_raw", { path: "auth/accesstoken" });
    assert.equal(r.isError, true);
    const ok = await call("ops_raw", { path: "published-data/publication/docdb/EP.3500000.A1/biblio" });
    assert.ok(!ok.isError);
  });
  await t("status", async () => {
    const r = await call("ops_status", {});
    assert.equal(r.structuredContent.tokenOk, true);
    assert.equal(r.structuredContent.usage.services.search, "green:30/min");
  });
} finally {
  child.kill();
  mock.close();
}
console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);

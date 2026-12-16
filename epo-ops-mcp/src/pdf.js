// Patent publication PDFs from OPS images service.
// OPS serves the original publication one page at a time (published-data/images/.../fullimage.pdf?Range=N).
// This module looks up what is available, signs time-limited download links, and merges pages into one PDF.
import { PDFDocument } from "pdf-lib";
import { OpsError } from "./ops.js";
import { arr, find } from "./parse.js";

export const KINDS = {
  full: "FullDocument",
  drawings: "Drawing",
  firstpage: "FirstPageClipping",
};
export const MAX_PAGES = 150;
const LINK_TTL_SECONDS = 7 * 24 * 3600;
const CONCURRENCY = 4;

// ---------- availability ----------

export async function imageInquiry(ops, refPath) {
  const json = await ops.get(`published-data/publication/${refPath}/images`);
  const ir = find(json, "inquiry-result");
  const pub = arr(find(ir, "publication-reference"))[0];
  const id = arr(pub?.["document-id"])[0] || {};
  const docdb = [id.country?.$, id["doc-number"]?.$, id.kind?.$].filter(Boolean);
  const instances = arr(find(ir, "document-instance")).map((d) => ({
    desc: d["@desc"],
    pages: Number(d["@number-of-pages"] || 0),
    link: d["@link"],
    formats: arr(d["ops:document-format-options"]?.["ops:document-format"]).map((f) => f.$),
    sections: arr(d["ops:document-section"])
      .map((s) => ({ name: s["@name"], startPage: Number(s["@start-page"]) }))
      .sort((a, b) => a.startPage - b.startPage),
  }));
  return { docdb: docdb.length === 3 ? docdb.join(".") : undefined, instances };
}

// ---------- page ranges ----------

export function parsePages(spec, total) {
  if (!spec) return Array.from({ length: total }, (_, i) => i + 1);
  const out = new Set();
  for (const part of String(spec).split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new OpsError(`쪽 범위 형식이 잘못됐습니다: ${spec}. 예: "1-5,10"`, 400, "BAD_PAGES");
    const a = Number(m[1]);
    const b = Number(m[2] || m[1]);
    for (let p = Math.min(a, b); p <= Math.max(a, b); p++) if (p >= 1 && p <= total) out.add(p);
  }
  const list = [...out].sort((x, y) => x - y);
  if (!list.length) throw new OpsError(`요청한 쪽이 문헌 범위(1-${total})를 벗어났습니다.`, 400, "BAD_PAGES");
  return list;
}

// ---------- signed links ----------

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", k, enc.encode(msg))).slice(0, 32);
}

// PDF_SIGNING_KEY keeps link signing separate from the access token, so the token can be rotated
// without breaking links already handed out. Unset, it falls back to the earlier behaviour.
export function signingKey(env) {
  return env.PDF_SIGNING_KEY || env.MCP_ACCESS_TOKEN || env.OPS_CONSUMER_SECRET || "";
}

const payload = (docdb, kind, pages, exp, c) => `pdf|${docdb}|${kind}|${pages || ""}|${exp}|${c || ""}`;

// A caller's own OPS credentials travel inside the link, encrypted with AES-GCM (key derived from the signing key),
// so the download spends the caller's quota and the credentials are never readable from the URL.
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (ch) => ch.charCodeAt(0));

async function aesKey(secret) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`epo-ops-mcp/pdf-creds/${secret}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function sealCreds(secret, creds) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), enc.encode(JSON.stringify([creds.key, creds.secret]))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64u(out);
}

async function openCreds(secret, sealed) {
  try {
    const buf = unb64u(sealed);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, await aesKey(secret), buf.slice(12));
    const [key, sec] = JSON.parse(new TextDecoder().decode(pt));
    return key && sec ? { key, secret: sec } : null;
  } catch {
    return null;
  }
}

export async function signedPdfUrl(origin, env, { docdb, kind, pages, creds }) {
  const key = signingKey(env);
  if (!key) throw new OpsError("내려받기 주소를 만들 서명 키가 없습니다 (PDF_SIGNING_KEY 또는 MCP_ACCESS_TOKEN 설정 필요).", 500, "NO_SIGNING_KEY");
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
  const c = creds ? await sealCreds(key, creds) : "";
  const sig = await hmac(key, payload(docdb, kind, pages, exp, c));
  const q = new URLSearchParams({ kind, ...(pages ? { pages } : {}), exp: String(exp), ...(c ? { c } : {}), sig });
  return { url: `${origin}/pdf/${encodeURIComponent(docdb)}.pdf?${q}`, expiresAt: new Date(exp * 1000).toISOString() };
}

async function verify(env, docdb, kind, pages, exp, c, sig) {
  const key = signingKey(env);
  if (!key || !sig || !exp) return false;
  if (Number(exp) < Date.now() / 1000) return false;
  const want = await hmac(key, payload(docdb, kind, pages, exp, c));
  if (want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

// ---------- download & merge ----------

export async function buildPdf(ops, docdb, kind, pagesSpec) {
  const [cc, num, kd] = docdb.split(".");
  if (!cc || !num || !kd) throw new OpsError("문헌번호는 EP.1000000.A1 형식이어야 합니다.", 400, "BAD_NUMBER");
  const inq = await imageInquiry(ops, `docdb/${encodeURIComponent(docdb)}`);
  const inst = inq.instances.find((i) => i.desc === KINDS[kind]);
  if (!inst) throw new OpsError(`이 문헌에는 ${kind} 이미지가 없습니다.`, 404, "NO_IMAGES");
  const pages = parsePages(pagesSpec, inst.pages);
  if (pages.length > MAX_PAGES) {
    throw new OpsError(`한 번에 ${MAX_PAGES}쪽까지만 받을 수 있습니다 (요청 ${pages.length}쪽). pages로 나눠 받으세요.`, 400, "TOO_MANY_PAGES");
  }

  const parts = new Array(pages.length);
  let next = 0;
  const worker = async () => {
    while (next < pages.length) {
      const i = next++;
      const r = await ops.get(`${inst.link}.pdf`, { query: { Range: String(pages[i]) }, binary: true, accept: "application/pdf" });
      parts[i] = r.bytes;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pages.length) }, worker));

  const out = await PDFDocument.create();
  out.setTitle(`${cc}${num}${kd} (${KINDS[kind]})`);
  out.setProducer("epo-ops-mcp (EPO Open Patent Services)");
  for (const bytes of parts) {
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const copied = await out.copyPages(src, src.getPageIndices());
    copied.forEach((p) => out.addPage(p));
  }
  return { bytes: await out.save(), filename: `${cc}${num}${kd}${kind === "full" ? "" : "_" + kind}.pdf`, pageCount: pages.length };
}

// HTTP handler for GET /pdf/<docdb>.pdf?kind=&pages=&exp=&sig=
export async function handlePdfDownload(url, env, clientForCreds) {
  const m = url.pathname.match(/^\/pdf\/([^/]+?)(?:\.pdf)?$/);
  const docdb = m ? decodeURIComponent(m[1]).toUpperCase() : "";
  const kind = url.searchParams.get("kind") || "full";
  const pages = url.searchParams.get("pages") || "";
  const c = url.searchParams.get("c") || "";
  const ok = KINDS[kind] && (await verify(env, docdb, kind, pages, url.searchParams.get("exp"), c, url.searchParams.get("sig")));
  if (!ok) {
    return new Response("링크가 잘못됐거나 만료됐습니다. Claude에게 ops_pdf로 새 링크를 요청하세요.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  let creds = null;
  if (c) {
    creds = await openCreds(signingKey(env), c);
    if (!creds) return new Response("링크의 키 정보를 읽지 못했습니다. 새 링크를 요청하세요.", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const ops = clientForCreds(creds);
  try {
    const { bytes, filename, pageCount } = await buildPdf(ops, docdb, kind, pages);
    return new Response(bytes, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${filename}"`,
        "X-Page-Count": String(pageCount),
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (err) {
    let msg = String(err.message);
    if (creds) for (const v of [creds.key, creds.secret]) msg = msg.split(v).join("***");
    return new Response(`PDF를 만들지 못했습니다: ${msg}`, {
      status: err.status && err.status >= 400 && err.status < 600 ? err.status : 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

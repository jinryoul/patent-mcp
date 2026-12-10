import { OpsError } from "./ops.js";
import { KINDS, MAX_PAGES, imageInquiry, parsePages, signedPdfUrl } from "./pdf.js";
import {
  arr,
  collectText,
  exchangeDocuments,
  familySummary,
  find,
  normaliseExchangeDocument,
  searchSummary,
} from "./parse.js";

// ---------- number handling ----------

// Accepts "EP1000000A1", "EP 1000000 A1", "EP.1000000.A1", "WO2020/123456A1", "JP2020123456A", "US2020123456A1".
export function parseNumber(input) {
  const raw = String(input || "").trim().toUpperCase();
  if (!raw) throw new OpsError("문헌번호가 비어 있습니다.", 400, "BAD_NUMBER");
  if (raw.includes(".")) {
    const [cc, num, kind] = raw.split(".");
    return { cc, num, kind, docdb: raw, epodoc: `${cc}${num}` };
  }
  const s = raw.replace(/[\s/,\-]/g, "");
  const m = s.match(/^([A-Z]{2})(\d[\dA-Z]*?)([A-Z]\d?)?$/);
  if (!m) throw new OpsError(`문헌번호 형식을 알 수 없습니다: ${input}. 예: EP1000000A1, JP2020123456A, WO2020123456A1`, 400, "BAD_NUMBER");
  const [, cc, num, kind] = m;
  return { cc, num, kind, docdb: kind ? `${cc}.${num}.${kind}` : undefined, epodoc: `${cc}${num}` };
}

function refPath(n) {
  return n.docdb ? `docdb/${encodeURIComponent(n.docdb)}` : `epodoc/${encodeURIComponent(n.epodoc)}`;
}

function toYmd(d, name) {
  const s = String(d).trim();
  const m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (!m) throw new OpsError(`${name} 날짜 형식은 YYYY-MM-DD 입니다: ${d}`, 400, "BAD_DATE");
  return `${m[1]}${m[2]}${m[3]}`;
}

function shiftDay(ymd, delta) {
  const dt = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10).replace(/-/g, "");
}

const quote = (s) => `"${String(s).replace(/"/g, "")}"`;
const orGroup = (field, values) => {
  const list = arr(values).map((v) => String(v).trim()).filter(Boolean);
  if (!list.length) return null;
  const items = list.map((v) => `${field}=${/[\s]/.test(v) ? quote(v) : v}`);
  return items.length === 1 ? items[0] : `(${items.join(" or ")})`;
};

export function buildCql(a) {
  const parts = [];
  if (a.cql) parts.push(`(${a.cql})`);
  if (a.keywords_all) parts.push(`ta all ${quote(a.keywords_all)}`);
  if (a.keywords_any) parts.push(`ta any ${quote(a.keywords_any)}`);
  const ipc = orGroup("ic", a.ipc);
  if (ipc) parts.push(ipc);
  const cpc = orGroup("cpc", a.cpc);
  if (cpc) parts.push(cpc);
  const pa = orGroup("pa", a.applicant);
  if (pa) parts.push(pa);
  const pn = orGroup("pn", a.countries);
  if (pn) parts.push(pn);

  // OPS accepts pd<YYYYMMDD and pd>YYYYMMDD (strict comparisons).
  if (a.published_after) parts.push(`pd>${toYmd(a.published_after, "published_after")}`);
  let before;
  if (a.published_before) before = toYmd(a.published_before, "published_before");
  if (a.published_on_or_before) {
    const b = shiftDay(toYmd(a.published_on_or_before, "published_on_or_before"), 1);
    before = before && before < b ? before : b;
  }
  if (before) parts.push(`pd<${before}`);

  if (!parts.length) throw new OpsError("검색 조건이 없습니다. cql 또는 keywords_all 등 하나 이상을 지정하세요.", 400, "EMPTY_QUERY");
  return parts.join(" and ");
}

// ---------- tool definitions ----------

const numberProp = {
  type: "string",
  description: "문헌번호. 예: EP1000000A1, EP.1000000.A1, JP2020123456A, WO2020123456A1, US2020123456A1. 종류코드(A1 등)를 붙이면 더 정확합니다.",
};

export const TOOLS = [
  {
    name: "ops_search",
    title: "EPO OPS 특허 검색",
    description:
      "EPO OPS(전 세계 특허문헌, 일본·유럽·미국·WO 포함)를 CQL로 검색합니다. 구조화 인자(keywords_all, ipc, cpc, countries, published_before 등)를 주면 CQL을 자동으로 만들고, cql을 직접 줄 수도 있습니다(둘 다 주면 AND 결합). " +
      "CQL 필드: ti(명칭) ab(초록) ta(명칭+초록) txt(명칭·초록·출원인·발명자) pa(출원인) in(발명자) ic(IPC) cpc(CPC) pn(공개번호/국가) pd(공개일) ap(출원번호) pr(우선권). 연산자: and or not, prox/distance<=n, all, any, within. " +
      "예: ta all \"battery separator\" and cpc=H01M50/40 and pn=JP. 검색어는 영문(일본 문헌도 영문 초록이 색인됨). 한 번에 최대 100건, 전체 2000위까지. 날짜 조건은 pd(최초 공개일) 기준이므로, 보고서에 쓸 공개일은 ops_biblio로 실제 문헌의 공개일을 다시 확인하세요.",
    inputSchema: {
      type: "object",
      properties: {
        cql: { type: "string", description: "직접 작성한 CQL 검색식 (선택)" },
        keywords_all: { type: "string", description: "명칭+초록에 모두 포함될 영문 단어들 (공백 구분) → ta all \"...\"" },
        keywords_any: { type: "string", description: "명칭+초록에 하나 이상 포함될 영문 단어들 → ta any \"...\"" },
        ipc: { type: "array", items: { type: "string" }, description: "IPC 코드들 (OR 결합). 예: [\"G06F16\", \"H04L9/32\"]" },
        cpc: { type: "array", items: { type: "string" }, description: "CPC 코드들 (OR 결합). 예: [\"H01M50/409\"]" },
        applicant: { type: "array", items: { type: "string" }, description: "출원인명 (OR 결합)" },
        countries: { type: "array", items: { type: "string" }, description: "공개 국가코드 (OR 결합). 예: [\"JP\"], [\"EP\",\"WO\"]" },
        published_before: { type: "string", description: "이 날짜 '이전'(당일 제외) 공개된 문헌만. YYYY-MM-DD. 특허요건판단 기준일을 넣으세요." },
        published_on_or_before: { type: "string", description: "이 날짜 '이전 또는 당일' 공개 문헌만. YYYY-MM-DD" },
        published_after: { type: "string", description: "이 날짜 이후(당일 제외) 공개 문헌만. YYYY-MM-DD" },
        range_start: { type: "integer", minimum: 1, maximum: 2000, default: 1 },
        range_end: { type: "integer", minimum: 1, maximum: 2000, default: 25, description: "range_end - range_start + 1 ≤ 100" },
        with_biblio: { type: "boolean", default: true, description: "결과마다 명칭·출원인·공개일·분류·초록 일부를 함께 받음 (사용량 더 듦)" },
        abstract_chars: { type: "integer", default: 400, description: "결과별 초록 최대 글자 수 (with_biblio일 때)" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "ops_biblio",
    title: "서지사항·초록 조회",
    description: "문헌의 서지사항(공개일, 출원번호·출원일, 우선권, 출원인, 발명자, IPC/CPC, 명칭, 초록, 심사 인용문헌)을 조회합니다. 여러 건이면 쉼표로 구분(최대 10건).",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: { ...numberProp, description: numberProp.description + " 여러 건은 쉼표로 구분." },
        abstract_chars: { type: "integer", default: 3000 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "ops_fulltext",
    title: "청구항·명세서 본문 조회",
    description:
      "문헌의 청구항(claims) 또는 상세한 설명(description) 본문을 가져옵니다. OPS 본문은 주로 EP, WO 및 일부 국가(AT, CA, CH, GB, ES 등)만 제공되며 JP·US·KR 본문은 대개 없습니다. 없으면 패밀리 중 EP/WO 문헌으로 다시 시도하세요.",
    inputSchema: {
      type: "object",
      required: ["number", "part"],
      properties: {
        number: numberProp,
        part: { type: "string", enum: ["claims", "description"] },
        lang: { type: "string", description: "원하는 언어 (en, de, fr 등). 없으면 영어 우선." },
        offset: { type: "integer", default: 0, description: "긴 본문을 나눠 읽을 때 시작 글자 위치" },
        max_chars: { type: "integer", default: 20000 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "ops_family",
    title: "INPADOC 패밀리 조회",
    description: "INPADOC 확장 패밀리 구성원(국가별 공개번호·공개일·출원번호)을 조회합니다. 같은 패밀리 문헌을 묶거나, 일본 문헌의 EP/WO/US 대응문헌을 찾을 때 씁니다.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: numberProp,
        with_biblio: { type: "boolean", default: false, description: "구성원별 명칭·출원인도 받기 (사용량 더 듦)" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "ops_convert_number",
    title: "문헌번호 형식 변환",
    description:
      "번호 형식을 변환합니다(original ↔ docdb ↔ epodoc). 일본 연호 번호나 출원번호를 OPS 형식으로 바꿀 때 유용합니다. original 형식 예: JP.(2019-123456).A, docdb 예: EP.1000000.A1, epodoc 예: EP1000000.",
    inputSchema: {
      type: "object",
      required: ["reference_type", "input_format", "number", "output_format"],
      properties: {
        reference_type: { type: "string", enum: ["publication", "application", "priority"] },
        input_format: { type: "string", enum: ["original", "docdb", "epodoc"] },
        number: { type: "string" },
        output_format: { type: "string", enum: ["original", "docdb", "epodoc"] },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "ops_pdf",
    title: "공보 원문 PDF",
    description:
      "특허 공보 원문(스캔 이미지)을 PDF로 받는 내려받기 링크를 만듭니다. EP·WO·JP·US·CN 등 OPS가 이미지를 가진 문헌이면 됩니다. " +
      "결과에 전체 쪽수, 구간별 시작 쪽(서지·설명·청구항·도면·조사보고서), 그리고 7일간 유효한 download_url이 나옵니다. 링크를 열면 서버가 쪽들을 받아 한 파일로 합쳐 줍니다. " +
      "kind: full(전문, 기본) | drawings(도면만) | firstpage(첫 쪽 요약). pages로 일부 쪽만 받을 수 있습니다(예: \"10-12\"). 스캔 이미지라 텍스트 검색은 안 되며, 본문 텍스트는 ops_fulltext를 쓰세요. 쪽마다 OPS 사용량(주당 4GB)이 듭니다.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: numberProp,
        kind: { type: "string", enum: ["full", "drawings", "firstpage"], default: "full" },
        pages: { type: "string", description: `받을 쪽 범위 (선택). 예: "1-5,10". 한 번에 최대 ${MAX_PAGES}쪽` },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "ops_raw",
    title: "OPS 원시 조회 (고급)",
    description:
      "다른 도구로 안 되는 OPS 읽기 요청을 그대로 보냅니다. path는 rest-services 이하 경로입니다. 예: published-data/publication/epodoc/EP1000000/fulltext, published-data/publication/docdb/EP.1000000.A1/equivalents, legal/publication/docdb/EP.1000000.A1. 응답 JSON을 잘라서 돌려줍니다.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string" },
        query: { type: "object", additionalProperties: { type: "string" }, description: "쿼리 파라미터 (예: {\"q\": \"...\", \"Range\": \"1-25\"})" },
        max_chars: { type: "integer", default: 30000 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "ops_status",
    title: "OPS 연결·사용량 상태",
    description: "OPS 키 설정 여부, 토큰 발급 가능 여부, 최근 응답의 제한 상태(throttling)와 주간 사용량을 확인합니다.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

// ---------- handlers ----------

const RAW_ALLOWED = /^(published-data|family|number-service|legal|register|classification)\//;

export async function callTool(ops, name, a = {}, ctx = {}) {
  switch (name) {
    case "ops_search": {
      const q = buildCql(a);
      const s = Math.max(1, a.range_start || 1);
      const e = Math.min(2000, a.range_end || s + 24, s + 99);
      const withBiblio = a.with_biblio !== false;
      const json = await ops.get(`published-data/search${withBiblio ? "/biblio" : ""}`, { query: { q, Range: `${s}-${e}` } }).catch((err) => {
        if (err.status === 404) return null;
        throw err;
      });
      if (!json) return { cql: q, total: 0, results: [] };
      const sum = searchSummary(json);
      let results = sum.refs;
      if (withBiblio) {
        results = exchangeDocuments(json).map((d) => {
          const n = normaliseExchangeDocument(d, { abstractMaxChars: a.abstract_chars ?? 400 });
          delete n.citations;
          delete n.inventors;
          return n;
        });
      }
      return { cql: q, total: sum.total, range: sum.range || `${s}-${e}`, results };
    }

    case "ops_biblio": {
      const nums = String(a.number).split(/[,;]/).map((x) => x.trim()).filter(Boolean).slice(0, 10);
      const out = [];
      for (const raw of nums) {
        try {
          const n = parseNumber(raw);
          const json = await ops.get(`published-data/publication/${refPath(n)}/biblio`);
          const docs = exchangeDocuments(json).map((d) => normaliseExchangeDocument(d, { abstractMaxChars: a.abstract_chars ?? 3000 }));
          out.push(...(docs.length ? docs : [{ query: raw, error: "결과 없음" }]));
        } catch (err) {
          out.push({ query: raw, error: err.message });
        }
      }
      return { documents: out };
    }

    case "ops_fulltext": {
      const n = parseNumber(a.number);
      const part = a.part === "description" ? "description" : "claims";
      const paths = [n.docdb && `docdb/${encodeURIComponent(n.docdb)}`, `epodoc/${encodeURIComponent(n.epodoc)}`].filter(Boolean);
      let json, lastErr;
      for (const p of paths) {
        try {
          json = await ops.get(`published-data/publication/${p}/${part}`);
          break;
        } catch (err) {
          lastErr = err;
          if (err.status !== 404) throw err;
        }
      }
      if (!json) {
        return {
          number: a.number,
          part,
          available: false,
          note: "OPS에 이 문헌의 본문이 없습니다 (JP·US·KR 등은 보통 미제공). ops_family로 EP/WO 패밀리 문헌을 찾아 다시 시도하거나 원문 사이트를 확인하세요.",
          detail: lastErr?.message,
        };
      }
      const blocks = arr(find(json, part));
      const want = (a.lang || "en").toLowerCase();
      const block = blocks.find((b) => (b?.["@lang"] || "").toLowerCase() === want) || blocks[0];
      let text;
      if (part === "claims") {
        const claims = arr(block?.claim);
        const ct = claims.flatMap((c) => arr(c["claim-text"]));
        text = (ct.length ? ct : [block]).map((c) => collectText(c).join(" ").replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
      } else {
        const ps = arr(block?.p);
        text = (ps.length ? ps : [block]).map((p) => {
          const num = p?.["@num"];
          const t = collectText(p).join(" ").replace(/\s+/g, " ").trim();
          return num ? `[${num}] ${t}` : t;
        }).filter(Boolean).join("\n");
      }
      const offset = Math.max(0, a.offset || 0);
      const max = Math.max(1000, a.max_chars || 20000);
      return {
        number: a.number,
        part,
        lang: block?.["@lang"],
        languagesAvailable: blocks.map((b) => b?.["@lang"]).filter(Boolean),
        totalChars: text.length,
        offset,
        nextOffset: offset + max < text.length ? offset + max : undefined,
        text: text.slice(offset, offset + max),
      };
    }

    case "ops_family": {
      const n = parseNumber(a.number);
      const json = await ops.get(`family/publication/${refPath(n)}${a.with_biblio ? "/biblio" : ""}`);
      return familySummary(json);
    }

    case "ops_convert_number": {
      const json = await ops.get(
        `number-service/${a.reference_type}/${a.input_format}/${encodeURIComponent(a.number)}/${a.output_format}`
      );
      const ids = arr(find(json, "document-id")).map((d) => ({
        type: d["@document-id-type"],
        country: d.country?.$,
        number: d["doc-number"]?.$,
        kind: d.kind?.$,
        date: d.date?.$,
      }));
      return { input: a.number, results: ids };
    }

    case "ops_pdf": {
      const n = parseNumber(a.number);
      const kind = KINDS[a.kind] ? a.kind : "full";
      let inq;
      try {
        inq = await imageInquiry(ops, refPath(n));
      } catch (err) {
        if (err.status !== 404) throw err;
        return { number: a.number, available: false, note: "OPS에 이 문헌의 원문 이미지가 없습니다. ops_family로 다른 국가 패밀리 문헌을 찾아 다시 시도하세요." };
      }
      const inst = inq.instances.find((i) => i.desc === KINDS[kind]);
      const available = inq.instances.map((i) => ({ kind: Object.keys(KINDS).find((k) => KINDS[k] === i.desc) || i.desc, pages: i.pages }));
      if (!inst || !inq.docdb) {
        return { number: a.number, available: false, kindsAvailable: available, note: `이 문헌에는 ${kind} 이미지가 없습니다.` };
      }
      const pageList = parsePages(a.pages, inst.pages);
      if (pageList.length > MAX_PAGES) {
        throw new OpsError(`한 번에 ${MAX_PAGES}쪽까지만 받을 수 있습니다 (요청 ${pageList.length}쪽). pages로 나눠 받으세요.`, 400, "TOO_MANY_PAGES");
      }
      if (!ctx.origin) throw new OpsError("서버 주소를 알 수 없어 링크를 만들 수 없습니다.", 500, "NO_ORIGIN");
      const pages = a.pages ? String(a.pages).replace(/\s+/g, "") : "";
      const link = await signedPdfUrl(ctx.origin, ctx.env || {}, { docdb: inq.docdb, kind, pages, creds: ctx.creds });
      return {
        number: inq.docdb.replace(/\./g, ""),
        kind,
        totalPages: inst.pages,
        pagesRequested: pageList.length,
        sections: inst.sections,
        kindsAvailable: available,
        download_url: link.url,
        expiresAt: link.expiresAt,
        note: "링크를 브라우저에서 열면 PDF가 열립니다. 쪽이 많으면 만드는 데 수십 초 걸릴 수 있습니다. 이 링크는 이 문헌 전용이며 만료 전까지 누구나 열 수 있으니 공유에 주의하세요. 본인 키로 만든 링크는 본인 OPS 사용량에서 차감됩니다(키는 암호화되어 링크에 들어 있음).",
      };
    }

    case "ops_raw": {
      const path = String(a.path || "").replace(/^\/+/, "").replace(/^3\.2\/rest-services\//, "").replace(/^rest-services\//, "");
      if (!RAW_ALLOWED.test(path) || path.includes("..")) {
        throw new OpsError("path는 published-data/, family/, number-service/, legal/, register/, classification/ 중 하나로 시작해야 합니다.", 400, "BAD_PATH");
      }
      const json = await ops.get(path, { query: a.query });
      const s = JSON.stringify(json);
      const max = a.max_chars || 30000;
      return { path, truncated: s.length > max, json: s.length > max ? s.slice(0, max) : json };
    }

    case "ops_status": {
      const st = { credentialsConfigured: ops.configured, keySource: ctx.keySource === "request" ? "본인 키(요청 헤더/주소)" : "서버 키" };
      if (ops.configured) {
        try {
          await ops.getToken();
          st.tokenOk = true;
        } catch (err) {
          st.tokenOk = false;
          st.error = err.message;
        }
      } else {
        st.note = "본인 OPS 키를 X-OPS-Key·X-OPS-Secret 헤더로 보내거나, 서버에 OPS_CONSUMER_KEY·OPS_CONSUMER_SECRET을 설정하세요. 키는 developers.epo.org의 My Apps에서 발급합니다.";
      }
      st.usage = ops.usageSummary();
      return st;
    }

    default:
      throw new OpsError(`알 수 없는 도구: ${name}`, 400, "UNKNOWN_TOOL");
  }
}

import { KiprisError } from "./kipris.js";
import { childText, findAll, findFirst, toRecord } from "./xml.js";
import { pdfToText, splitClaims, splitSections } from "./pdftext.js";

const PAT = "patUtiModInfoSearchSevice"; // the typo "Sevice" is the real KIPRIS Plus path
const FAM = "patFamInfoSearchService";
const OA = "IntermediateDocumentOPService";

// ---------- small helpers ----------

const digits = (s) => String(s ?? "").replace(/\D/g, "");
const clip = (s, n) => (s && n > 0 && s.length > n ? s.slice(0, n) + "…" : s || "");
const list = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]);
const fmtDate = (d) => {
  const x = digits(d);
  return x.length === 8 ? `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6)}` : d || "";
};
const fmtKrNo = (n) => {
  const d = digits(n);
  if (d.length === 13) return `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6)}`;
  return n || "";
};

function toYmd(d, name) {
  const m = String(d).trim().match(/^(\d{4})[-./]?(\d{2})[-./]?(\d{2})$/);
  if (!m) throw new KiprisError(`${name} 날짜 형식은 YYYY-MM-DD 입니다: ${d}`, "BAD_DATE");
  return `${m[1]}${m[2]}${m[3]}`;
}
// KIPRIS Plus rejects a range starting 19000101 (INVALID_REQUEST_PARAMETER, checked live 2026-12-08;
// 20000101 works). The earliest accepted start is not documented, so open-ended ranges try these in turn
// and remember the first one that works for this instance.
const OPEN_START_CANDIDATES = ["19700101", "19800101", "19900101", "20000101"];
let openStartIndex = 0;
const todayYmd = () => new Date().toISOString().slice(0, 10).replace(/-/g, "");
// Open end: a year ahead of today, so it stays a plausible date.
const openEnd = () => String(Number(todayYmd().slice(0, 4)) + 1) + "1231";

// Call getAdvancedSearch; when the range start was filled in by us and KIPRIS rejects it, retry later starts.
async function advancedSearch(kp, params, usesOpenStart) {
  if (!usesOpenStart) return { ...(await kp.call("kipo", PAT, "getAdvancedSearch", params)), params };
  for (let i = openStartIndex; ; i++) {
    const start = OPEN_START_CANDIDATES[i];
    const p = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === "string" ? v.replace("{START}", start) : v]));
    try {
      const r = await kp.call("kipo", PAT, "getAdvancedSearch", p);
      openStartIndex = i;
      return { ...r, params: p };
    } catch (err) {
      if (err.code !== "INVALID_REQUEST_PARAMETER_ERROR" || i + 1 >= OPEN_START_CANDIDATES.length) throw err;
    }
  }
}

function shiftDay(ymd, delta) {
  const dt = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10).replace(/-/g, "");
}

// Google Patents links built from KR numbers (공개: KR20230012345A, 등록: KR102345678B1).
export function googlePatentsLinks({ openNumber, registerNumber, publicationNumber }) {
  const links = {};
  const o = digits(openNumber);
  if (o.length === 13) links.open = `https://patents.google.com/patent/KR${o.slice(2)}${o.startsWith("20") ? "U" : "A"}/ko`;
  const r = digits(registerNumber) || digits(publicationNumber);
  if (r.length >= 9) {
    const t = r.slice(0, 2);
    links.registration = `https://patents.google.com/patent/KR${t}${r.slice(2, 9)}${t === "20" ? "Y1" : "B1"}/ko`;
  }
  return links;
}

// Parse the many ways people write a KR number.
// Returns { type: "application"|"open"|"register", value: 13-digit string }.
export function parseKrNumber(input, type = "auto") {
  const raw = String(input || "").trim().toUpperCase();
  if (!raw) throw new KiprisError("번호가 비어 있습니다.", "BAD_NUMBER");
  const compact = raw.replace(/[\s\-/,]/g, "");
  const ko = compact.match(/^KR(\d{4})(\d{7})([A-Z]\d?)?$/);
  if (ko) return { type: "open", value: `${/^U/.test(ko[3] || "") ? "20" : "10"}${ko[1]}${ko[2]}` };
  const kr = compact.match(/^KR(10|20)(\d{7})([A-Z]\d?)?$/);
  if (kr) return { type: "register", value: `${kr[1]}${kr[2]}0000` };
  const d = digits(raw);
  let t = type;
  if (t === "auto") {
    if (/등록|REG/.test(raw) || (d.length === 9 && /^(10|20)/.test(d))) t = "register";
    else if (/공개|OPEN|PUB/.test(raw)) t = "open";
    else t = "application";
  }
  if (t === "register") {
    if (d.length === 9) return { type: t, value: `${d}0000` };
    if (d.length === 13) return { type: t, value: d };
  } else if (d.length === 13) return { type: t, value: d };
  throw new KiprisError(
    `번호 형식을 알 수 없습니다: ${input}. 예: 출원번호 10-2023-0012345, 공개번호 KR20230012345A, 등록번호 10-2345678 (number_type으로 종류를 지정할 수 있습니다)`,
    "BAD_NUMBER"
  );
}

// Resolve any KR number to its application number (open/register numbers cost one search call).
async function toApplicationNumber(kp, number, type) {
  const n = parseKrNumber(number, type);
  if (n.type === "application") return n.value;
  const param = n.type === "open" ? { openNumber: n.value } : { registerNumber: n.value };
  const { root } = await kp.call("kipo", PAT, "getAdvancedSearch", { ...param, patent: "true", utility: "true", numOfRows: 5, pageNo: 1 });
  const item = findAll(root, "item")[0];
  const app = item && digits(childText(item, "applicationNumber"));
  if (!app) throw new KiprisError(`${n.type === "open" ? "공개번호" : "등록번호"} ${number}에 해당하는 출원을 찾지 못했습니다.`, "NOT_FOUND");
  return app;
}

function searchItem(node, abstractChars) {
  const r = toRecord(node);
  const openDate = digits(r.openDate);
  const pubDate = digits(r.publicationDate);
  const firstPublic = [openDate, pubDate].filter((x) => x.length === 8).sort()[0] || "";
  return {
    title: r.inventionTitle || "",
    applicationNumber: fmtKrNo(r.applicationNumber),
    applicationDate: fmtDate(r.applicationDate),
    openNumber: fmtKrNo(r.openNumber),
    openDate: fmtDate(r.openDate),
    publicationNumber: r.publicationNumber || "",
    publicationDate: fmtDate(r.publicationDate),
    registerNumber: r.registerNumber || "",
    registerDate: fmtDate(r.registerDate),
    status: r.registerStatus || "",
    applicant: (r.applicantName || "").split("|").map((s) => s.trim()).filter(Boolean),
    ipc: (r.ipcNumber || "").split("|").map((s) => s.trim()).filter(Boolean),
    firstPublicDate: fmtDate(firstPublic),
    abstract: clip(r.astrtCont, abstractChars),
    links: googlePatentsLinks(r),
    _firstPublic: firstPublic,
  };
}

// ---------- tool definitions ----------

const numberProp = {
  type: "string",
  description: "한국 특허·실용신안 번호. 출원번호(10-2023-0012345, 1020230012345)가 기본. 공개번호 KR20230012345A, 등록번호 KR102345678B1 / 10-2345678도 됩니다.",
};
const numberTypeProp = {
  type: "string",
  enum: ["auto", "application", "open", "register"],
  default: "auto",
  description: "번호 종류. 10-2023-0012345 같은 13자리 숫자는 출원번호로 봅니다. 공개번호를 13자리로 줄 때는 open으로 지정하세요.",
};

export const TOOLS = [
  {
    name: "kplus_search",
    title: "KIPRIS Plus 한국 특허 검색",
    description:
      "KIPRIS Plus 항목별 검색(getAdvancedSearch)으로 한국 특허·실용신안을 찾습니다. 키워드는 자유검색(word)·명칭·요약·청구범위로 나눠 줄 수 있고, KIPRIS 연산자(* AND, + OR, ! NOT)를 쓸 수 있습니다. " +
      "published_before에 특허요건판단 기준일을 넣으면 기준일 전날까지 공개(또는 공고)된 문헌만 남깁니다. date_basis=either(기본)는 공개일 조건과 공고일 조건으로 두 번 검색해 합치므로, 공개 없이 바로 등록공고된 문헌도 빠지지 않습니다(호출 2회). " +
      "결과의 firstPublicDate는 공개일·공고일 중 빠른 날짜입니다. 보고서에 쓸 날짜는 kplus_biblio로 다시 확인하세요.",
    inputSchema: {
      type: "object",
      properties: {
        word: { type: "string", description: "자유검색어 (명칭·요약·청구범위 전체). 예: 분리막*(세라믹+무기입자)" },
        title: { type: "string", description: "발명의 명칭 검색어" },
        abstract: { type: "string", description: "요약 검색어" },
        claims: { type: "string", description: "청구범위 검색어" },
        ipc: { type: "string", description: "IPC. 예: H01M 또는 H01M50/449" },
        applicant: { type: "string", description: "출원인명 또는 특허고객번호" },
        inventor: { type: "string", description: "발명자명" },
        application_date_from: { type: "string", description: "출원일 시작 YYYY-MM-DD" },
        application_date_to: { type: "string", description: "출원일 끝 YYYY-MM-DD" },
        published_before: { type: "string", description: "이 날짜 '이전'(당일 제외)에 공개·공고된 문헌만. YYYY-MM-DD. 특허요건판단 기준일을 넣으세요." },
        published_on_or_before: { type: "string", description: "이 날짜 당일까지 포함. YYYY-MM-DD" },
        published_after: { type: "string", description: "이 날짜 이후(당일 제외) 공개 문헌만. YYYY-MM-DD" },
        date_basis: {
          type: "string",
          enum: ["either", "open", "publication"],
          default: "either",
          description: "날짜 조건을 어느 날짜에 걸지: either=공개일 또는 공고일(2회 호출), open=공개일만, publication=공고일만",
        },
        patent: { type: "boolean", default: true, description: "특허 포함" },
        utility: { type: "boolean", default: true, description: "실용신안 포함" },
        status: { type: "string", enum: ["", "A", "C", "F", "G", "I", "J", "R"], description: "법적상태 필터: A 공개, C 취하, F 소멸, G 포기, I 무효, J 거절, R 등록. 비우면 전체" },
        sort: { type: "string", enum: ["OPD", "AD", "PD", "GD", "RD"], description: "정렬: OPD 공개일, AD 출원일, PD 공고일, GD 등록일, RD 우선일" },
        desc: { type: "boolean", default: true, description: "내림차순(최신순)" },
        page: { type: "integer", minimum: 1, default: 1 },
        rows: { type: "integer", minimum: 1, maximum: 500, default: 30 },
        abstract_chars: { type: "integer", default: 300, description: "결과별 요약 최대 글자 수 (0이면 생략)" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "kplus_biblio",
    title: "서지·청구항 상세",
    description:
      "한 건의 서지 상세(getBibliographyDetailInfoSearch)를 가져옵니다: 출원·공개·공고·등록 번호와 날짜, 우선권, 국제출원, 출원인·발명자·대리인, IPC, 요약, 청구항 전문(독립항 표시), 심사관 인용 선행문헌, 행정처리 이력, 국내 패밀리, 대표도면. 호출 1회(공개·등록번호로 주면 번호 변환에 1회 추가).",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: numberProp,
        number_type: numberTypeProp,
        include_claims: { type: "boolean", default: true },
        independent_only: { type: "boolean", default: false, description: "독립항만 돌려줌" },
        claims_max_chars: { type: "integer", default: 30000 },
        include_legal_status: { type: "boolean", default: true, description: "행정처리 이력 포함" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "kplus_fulltext",
    title: "공개·등록전문 PDF와 본문 텍스트",
    description:
      "공개전문(공개공보) 또는 공고전문(등록공보) PDF의 다운로드 링크를 주고, 원하면 PDF를 받아 본문 텍스트를 뽑아 줍니다. part: link(링크만), claims(청구범위), description(발명의 설명), abstract, all. " +
      "긴 본문은 offset으로 이어 읽습니다. 링크는 시간이 지나면 만료될 수 있으니 받을 때마다 새로 호출하세요. 스캔 이미지로만 된 옛 공보는 텍스트가 나오지 않습니다.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: numberProp,
        number_type: numberTypeProp,
        kind: {
          type: "string",
          enum: ["auto", "publication", "registration"],
          default: "auto",
          description: "publication=공개전문, registration=공고(등록)전문, auto=공개전문이 있으면 공개전문",
        },
        part: { type: "string", enum: ["link", "claims", "description", "abstract", "all"], default: "description" },
        offset: { type: "integer", default: 0, description: "본문 시작 글자 위치 (이어 읽기)" },
        max_chars: { type: "integer", default: 20000 },
        independent_only: { type: "boolean", default: false, description: "part=claims일 때 독립항만" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "kplus_citations",
    title: "인용·피인용 문헌",
    description:
      "backward: 이 출원이 인용한 문헌(심사관 발송문서·선행기술조사 인용 포함, CitationService/citationInfoV3). forward: 이 출원을 인용한 후행 출원(CitingService/citingInfo). both는 호출 2회.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: numberProp,
        number_type: numberTypeProp,
        direction: { type: "string", enum: ["backward", "forward", "both"], default: "both" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "kplus_family",
    title: "특허 패밀리 (DOCDB)",
    description: "국내 출원번호로 DOCDB 패밀리(해외 대응 문헌)를 조회합니다(patFamInfoSearchService/getAppNoPatFamInfoSearch). 국가별 공보번호·공보일과 Google Patents 링크를 줍니다.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: { number: numberProp, number_type: numberTypeProp },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "kplus_exam_history",
    title: "심사 이력·통지서 인용문헌",
    description:
      "의견제출통지서 등 심사 서류(IntermediateDocumentOPService)를 조회합니다. parts로 고릅니다: notices(통지서 목록·발송일), reasons(심사결과·거절이유 본문), reject(거절결정 내용), pdf(통지서 PDF 링크, 통지서마다 1회), cited(통지서·선행기술조사에 인용된 문헌, citationInfoV3 1회). 기본은 notices, reasons, cited.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: numberProp,
        number_type: numberTypeProp,
        parts: {
          type: "array",
          items: { type: "string", enum: ["notices", "reasons", "reject", "pdf", "cited"] },
          default: ["notices", "reasons", "cited"],
        },
        text_max_chars: { type: "integer", default: 6000, description: "거절이유 등 본문 항목별 최대 글자 수" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "kplus_raw",
    title: "KIPRIS Plus 임의 호출",
    description:
      "다른 KIPRIS Plus 오퍼레이션을 직접 호출합니다. gateway=kipo(…/kipo-api/kipi, ServiceKey) 또는 openapi(…/openapi/rest, accessKey). 예: service=patUtiModInfoSearchSevice, operation=patentCpcInfo, params={applicationNumber:'1020230012345'}. 키는 서버가 붙입니다.",
    inputSchema: {
      type: "object",
      required: ["service", "operation"],
      properties: {
        gateway: { type: "string", enum: ["kipo", "openapi"], default: "kipo" },
        service: { type: "string" },
        operation: { type: "string" },
        params: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
        max_records: { type: "integer", default: 50 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "kplus_status",
    title: "연결 상태 확인",
    description: "KIPRIS Plus 키 설정 여부를 알려 줍니다. test_number를 주면 서지요약 1회 호출로 키가 실제로 통하는지 확인합니다.",
    inputSchema: {
      type: "object",
      properties: { test_number: { type: "string", description: "시험 호출용 출원번호 (선택)" } },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

// ---------- implementations ----------

async function search(kp, a) {
  const base = {};
  if (a.word) base.word = a.word;
  if (a.title) base.inventionTitle = a.title;
  if (a.abstract) base.astrtCont = a.abstract;
  if (a.claims) base.claimScope = a.claims;
  if (a.ipc) base.ipcNumber = a.ipc;
  if (a.applicant) base.applicant = a.applicant;
  if (a.inventor) base.inventors = a.inventor;
  if (a.application_date_from || a.application_date_to) {
    const f = a.application_date_from ? toYmd(a.application_date_from, "application_date_from") : "{START}";
    const t = a.application_date_to ? toYmd(a.application_date_to, "application_date_to") : openEnd();
    base.applicationDate = `${f}~${t}`;
  }
  if (!Object.keys(base).length) throw new KiprisError("검색 조건이 없습니다. word, title, abstract, claims, ipc, applicant 중 하나 이상을 주세요.", "EMPTY_QUERY");
  base.patent = a.patent === false ? "false" : "true";
  base.utility = a.utility === false ? "false" : "true";
  if (a.status) base.lastvalue = a.status;
  if (a.sort) base.sortSpec = a.sort;
  base.descSort = a.desc === false ? "false" : "true";
  const rows = Math.min(500, Math.max(1, a.rows || 30));
  base.numOfRows = rows;
  base.pageNo = Math.max(1, a.page || 1);

  // Date window: KIPRIS ranges are inclusive "YYYYMMDD~YYYYMMDD".
  let upper = null;
  if (a.published_before) upper = shiftDay(toYmd(a.published_before, "published_before"), -1);
  if (a.published_on_or_before) {
    const u = toYmd(a.published_on_or_before, "published_on_or_before");
    upper = upper && upper < u ? upper : u;
  }
  const lower = a.published_after ? shiftDay(toYmd(a.published_after, "published_after"), 1) : null;
  const dated = Boolean(upper || lower);
  const range = `${lower || "{START}"}~${upper || openEnd()}`;
  const basis = a.date_basis || "either";
  const variants = !dated ? [{}] : basis === "open" ? [{ openDate: range }] : basis === "publication" ? [{ publicationDate: range }] : [{ openDate: range }, { publicationDate: range }];

  const abstractChars = a.abstract_chars ?? 300;
  const byApp = new Map();
  const queries = [];
  for (const v of variants) {
    const wanted = { ...base, ...v };
    const usesOpenStart = Object.values(wanted).some((x) => typeof x === "string" && x.includes("{START}"));
    const { root, noData, params } = await advancedSearch(kp, wanted, usesOpenStart);
    const total = noData ? 0 : Number(childText(findFirst(root, "count"), "totalCount") || childText(root, "totalCount") || 0);
    const items = noData ? [] : findAll(root, "item").map((n) => searchItem(n, abstractChars));
    queries.push({ params: Object.fromEntries(Object.entries(params).filter(([k]) => !["numOfRows", "pageNo"].includes(k))), totalCount: total, returned: items.length });
    for (const it of items) if (!byApp.has(it.applicationNumber)) byApp.set(it.applicationNumber, it);
  }

  // Safety net: re-check the cutoff on our side using the earliest of open/publication date.
  let dropped = 0;
  const results = [];
  for (const it of byApp.values()) {
    const fp = it._firstPublic;
    delete it._firstPublic;
    if (dated) {
      if (!fp || (upper && fp > upper) || (lower && fp < lower)) {
        dropped++;
        continue;
      }
    }
    results.push(it);
  }
  if (dated) results.sort((x, y) => (y.firstPublicDate || "").localeCompare(x.firstPublicDate || ""));
  return {
    queries,
    page: base.pageNo,
    rows,
    returned: results.length,
    ...(dated ? { dateWindow: { from: lower ? fmtDate(lower) : "(제한 없음)", to: upper ? fmtDate(upper) : "(제한 없음)", basis }, droppedOutsideWindow: dropped } : {}),
    results,
  };
}

function records(root, name) {
  return findAll(root, name).map(toRecord);
}

async function biblio(kp, a) {
  const app = await toApplicationNumber(kp, a.number, a.number_type);
  const { root, noData } = await kp.call("kipo", PAT, "getBibliographyDetailInfoSearch", { applicationNumber: app });
  if (noData || !findFirst(root, "biblioSummaryInfo")) throw new KiprisError(`출원번호 ${fmtKrNo(app)}의 서지정보가 없습니다.`, "NOT_FOUND");
  const s = toRecord(findFirst(root, "biblioSummaryInfo"));
  const people = (n) => records(root, n).map((r) => ({ name: r.name, engName: r.engName || undefined, code: r.code || undefined, country: r.country || undefined }));
  const out = {
    applicationNumber: fmtKrNo(s.applicationNumber || app),
    applicationDate: fmtDate(s.applicationDate),
    title: s.inventionTitle,
    titleEng: s.inventionTitleEng || undefined,
    openNumber: fmtKrNo(s.openNumber),
    openDate: fmtDate(s.openDate),
    publicationNumber: s.publicationNumber || "",
    publicationDate: fmtDate(s.publicationDate),
    registerNumber: s.registerNumber || "",
    registerDate: fmtDate(s.registerDate),
    registerStatus: s.registerStatus || "",
    finalDisposal: s.finalDisposal || "",
    claimCount: s.claimCount ? Number(s.claimCount) : undefined,
    examinerName: s.examinerName || undefined,
    originalApplication: s.originalApplicationNumber ? { number: s.originalApplicationNumber, date: fmtDate(s.originalApplicationDate), kind: s.originalApplicationKind } : undefined,
    priorities: records(root, "priorityInfo").map((r) => ({ country: r.priorityApplicationCountry, number: r.priorityApplicationNumber, date: fmtDate(r.priorityApplicationDate) })),
    international: records(root, "internationalInfo")
      .filter((r) => r.internationalApplicationNumber || r.internationOpenNumber)
      .map((r) => ({ applicationNumber: r.internationalApplicationNumber, applicationDate: fmtDate(r.internationalApplicationDate), openNumber: r.internationOpenNumber, openDate: fmtDate(r.internationOpenDate) })),
    ipc: records(root, "ipcInfo").map((r) => (r.ipcNumber || "").trim()).filter(Boolean),
    applicants: people("applicantInfo"),
    inventors: people("inventorInfo"),
    agents: people("agentInfo"),
    abstract: records(root, "abstractInfo").map((r) => r.astrtCont).filter(Boolean).join("\n"),
    priorArtDocuments: records(root, "priorArtDocumentsInfo").map((r) => ({ number: r.documentsNumber, citedByExaminer: r.examinerQuotationFlag === "Y" ? true : r.examinerQuotationFlag === "N" ? false : r.examinerQuotationFlag })),
    domesticFamily: records(root, "familyInfo").map((r) => r.familyApplicationNumber).filter(Boolean),
    representativeDrawing: (() => {
      const r = records(root, "imagePathInfo")[0];
      return r ? { path: r.path, largePath: r.largePath } : undefined;
    })(),
    links: googlePatentsLinks(s),
  };
  const firstPublic = [digits(s.openDate), digits(s.publicationDate)].filter((x) => x.length === 8).sort()[0];
  out.firstPublicDate = fmtDate(firstPublic || "");
  if (a.include_claims !== false) {
    let claims = records(root, "claimInfo").map((r, i) => {
      const text = (r.claim || "").trim();
      const m = text.match(/^\s*(?:청구항\s*)?(\d+)\s*[.\]】]?\s*/);
      return { number: m ? Number(m[1]) : i + 1, deleted: /^\s*(\d+\s*[.]?\s*)?삭제\s*$/.test(text) || undefined, independent: !/제\s*\d+\s*항|청구항\s*\d+\s*(에|항|중)/.test(text.slice(0, 200)), text };
    });
    claims = claims.filter((c) => !c.deleted || !a.independent_only);
    if (a.independent_only) claims = claims.filter((c) => c.independent);
    let budget = a.claims_max_chars ?? 30000;
    out.claims = [];
    for (const c of claims) {
      if (budget <= 0) {
        out.claimsTruncated = true;
        break;
      }
      out.claims.push({ ...c, text: clip(c.text, budget) });
      budget -= c.text.length;
    }
    out.independentClaims = claims.filter((c) => c.independent && !c.deleted).map((c) => c.number);
  }
  if (a.include_legal_status !== false) {
    out.legalStatus = records(root, "legalStatusInfo").map((r) => ({ date: fmtDate(r.receiptDate), document: r.documentName, status: r.commonCodeName, receiptNumber: r.receiptNumber }));
  }
  return out;
}

// In-memory cache of extracted PDF text (per Worker isolate / Node process).
const textCache = new Map();
const CACHE_MAX = 8;
function cacheGet(k) {
  const v = textCache.get(k);
  if (v) {
    textCache.delete(k);
    textCache.set(k, v);
  }
  return v;
}
function cacheSet(k, v) {
  textCache.set(k, v);
  while (textCache.size > CACHE_MAX) textCache.delete(textCache.keys().next().value);
}

async function pdfLink(kp, app, kind) {
  const ops = kind === "registration" ? ["getAnnFullTextInfoSearch"] : kind === "publication" ? ["getPubFullTextInfoSearch"] : ["getPubFullTextInfoSearch", "getAnnFullTextInfoSearch"];
  for (const op of ops) {
    const { root, noData } = await kp.call("kipo", PAT, op, { applicationNumber: app });
    if (noData) continue;
    const item = findFirst(root, "item");
    const path = item && childText(item, "path");
    if (path) return { kind: op === "getAnnFullTextInfoSearch" ? "registration" : "publication", docName: childText(item, "docName"), url: path };
  }
  return null;
}

async function fulltext(kp, a, env) {
  const app = await toApplicationNumber(kp, a.number, a.number_type);
  const link = await pdfLink(kp, app, a.kind || "auto");
  if (!link) {
    const which = a.kind === "registration" ? "공고(등록)전문" : a.kind === "publication" ? "공개전문" : "공개전문·공고전문";
    throw new KiprisError(`출원번호 ${fmtKrNo(app)}의 ${which} PDF가 없습니다(미공개이거나 전문 미제공).`, "NOT_FOUND");
  }
  const out = {
    applicationNumber: fmtKrNo(app),
    document: link.kind === "registration" ? "공고(등록)전문" : "공개전문",
    fileName: link.docName,
    downloadUrl: link.url,
    note: "다운로드 링크는 일정 시간 뒤 만료될 수 있습니다.",
  };
  const part = a.part || "description";
  if (part === "link") return out;

  const key = link.url;
  let doc = cacheGet(key);
  if (!doc) {
    const bytes = await kp.fetchBinary(link.url);
    try {
      const r = await pdfToText(bytes, { cmapUrl: env.PDF_CMAP_URL });
      doc = { pages: r.pages, text: r.text, sections: splitSections(r.text), bytes: bytes.length };
    } catch (err) {
      return {
        ...out,
        extractionError: `PDF 텍스트 추출 실패: ${err?.message || err}. Cloudflare Workers 무료 플랜의 CPU 한도(요청당 10ms)에 걸렸을 수 있습니다. README의 'PDF 텍스트 추출' 항목을 보세요. 링크로 원문을 직접 받을 수 있습니다.`,
      };
    }
    cacheSet(key, doc);
  }
  out.pages = doc.pages;
  out.pdfBytes = doc.bytes;
  const nonSpace = doc.text.replace(/\s/g, "").length;
  if (nonSpace < 50 * Math.max(1, doc.pages) * 0.2) {
    out.warning = "텍스트가 거의 없습니다. 스캔 이미지로 된 공보일 가능성이 큽니다. 링크의 PDF를 직접 보거나 kplus_biblio의 청구항을 쓰세요.";
  }

  let body;
  if (part === "all") body = doc.text;
  else if (part === "claims" && a.independent_only) {
    const cl = splitClaims(doc.sections.claims).filter((c) => c.independent);
    body = cl.map((c) => `【청구항 ${c.number}】\n${c.text}`).join("\n\n");
  } else body = doc.sections[part];
  if (!body) {
    out.warning = (out.warning ? out.warning + " " : "") + `'${part}' 구간을 찾지 못해 전체 텍스트를 돌려줍니다.`;
    body = doc.text;
    out.part = "all";
  } else out.part = part;
  if (part === "claims" && doc.sections.claims) {
    const cl = splitClaims(doc.sections.claims);
    out.claimNumbers = cl.map((c) => c.number);
    out.independentClaims = cl.filter((c) => c.independent).map((c) => c.number);
  }
  const offset = Math.max(0, a.offset || 0);
  const max = Math.max(1000, a.max_chars || 20000);
  out.totalChars = body.length;
  out.offset = offset;
  out.text = body.slice(offset, offset + max);
  if (offset + max < body.length) out.nextOffset = offset + max;
  return out;
}

const CITE_TYPES = { E0801: "발송문서(심사 통지서)", E0802: "선행기술조사보고서", E0805: "선행기술조사문헌", E0806: "출원서 인용문헌" };

async function citations(kp, a) {
  const app = await toApplicationNumber(kp, a.number, a.number_type);
  const dir = a.direction || "both";
  const out = { applicationNumber: fmtKrNo(app) };
  if (dir === "backward" || dir === "both") {
    const { root, noData } = await kp.call("openapi", "CitationService", "citationInfoV3", { applicationNumber: app });
    out.cited = noData
      ? []
      : records(root, "citationInfoV3").map((r) => ({
          number: r.StandardCitationLiteraturenumber || r.StandardCitationLiteratureNumber || r.OriginalcitationLiteraturenumber,
          originalNumber: r.OriginalcitationLiteraturenumber || undefined,
          country: r.StandardCitationLiteratureCountryCode || undefined,
          countryName: r.StandardCitationLiteratureCountryCodeName || undefined,
          kindCode: r.StandardCitationIdentificationCode || undefined,
          publicationDate: fmtDate(r.StandardCitationLiteraturePublicationDate || r.OriginalcitationLiteraturenumberDate),
          nonPatent: r.StandardStatusCode === "20002" || /비특허/.test(r.StandardStatusCodeName || "") || undefined,
          source: r.CitationLiteratureTypeCodeName || CITE_TYPES[r.CitationLiteratureTypeCode] || r.CitationLiteratureTypeCode,
        }));
  }
  if (dir === "forward" || dir === "both") {
    const { root, noData } = await kp.call("openapi", "CitingService", "citingInfo", { standardCitationApplicationNumber: app });
    out.citedBy = noData
      ? []
      : records(root, "citingInfo").map((r) => ({
          applicationNumber: fmtKrNo(r.ApplicationNumber),
          source: r.CitationLiteratureTypeCodeName || CITE_TYPES[r.CitationLiteratureTypeCode] || r.CitationLiteratureTypeCode,
        }));
  }
  return out;
}

async function family(kp, a) {
  const app = await toApplicationNumber(kp, a.number, a.number_type);
  const { root, noData } = await kp.call("kipo", FAM, "getAppNoPatFamInfoSearch", { applicationNumber: app });
  const recs = noData ? [] : findAll(root, "item").length ? records(root, "item") : records(root, "Items").flatMap((r) => (r.item ? list(r.item) : [r]));
  const members = recs
    .filter((r) => r.publicationNumber || r.applicationNumber)
    .map((r) => {
      const cc = r.publicationCountryCode || r.applicationCountryCode;
      const pn = r.publicationNumber;
      const kc = r.publicationKindCode || "";
      return {
        familyId: r.docdbFamilyID || r.familyIdentification,
        country: cc,
        publicationNumber: pn ? `${cc}${pn}${kc}` : undefined,
        publicationDate: fmtDate(r.publicationDate),
        applicationNumber: r.applicationNumber ? `${r.applicationCountryCode || cc}${r.applicationNumber}` : undefined,
        applicationDate: fmtDate(r.applicationDate),
        link: pn ? `https://patents.google.com/patent/${cc}${pn}${kc}` : undefined,
      };
    });
  const byCountry = {};
  for (const m of members) (byCountry[m.country || "?"] ||= []).push(m.publicationNumber || m.applicationNumber);
  return { applicationNumber: fmtKrNo(app), familyId: members[0]?.familyId, count: members.length, byCountry, members };
}

async function examHistory(kp, a) {
  const app = await toApplicationNumber(kp, a.number, a.number_type);
  const parts = new Set(list(a.parts).length ? list(a.parts) : ["notices", "reasons", "cited"]);
  const maxText = a.text_max_chars ?? 6000;
  const out = { applicationNumber: fmtKrNo(app) };
  const errors = [];
  const safe = async (name, fn) => {
    try {
      await fn();
    } catch (err) {
      if (err.code === "NO_CREDENTIALS") throw err;
      errors.push(`${name}: ${err.message}`);
    }
  };
  let notices = [];
  if (parts.has("notices") || parts.has("pdf")) {
    await safe("notices", async () => {
      const { root, noData } = await kp.call("openapi", OA, "bibliographicInfo", { applicationNumber: app });
      notices = noData
        ? []
        : records(root, "bibliographicInfo").map((r) => ({
            sendNumber: r.sendNumber,
            sendDate: fmtDate(r.sendDate),
            dueDate: fmtDate(r.submitDuedate),
            document: r.documentName,
            documentCode: r.documentCode || undefined,
          }));
      notices.sort((x, y) => (x.sendDate || "").localeCompare(y.sendDate || ""));
      if (parts.has("notices")) out.notices = notices;
    });
  }
  if (parts.has("reasons")) {
    await safe("reasons", async () => {
      const { root, noData } = await kp.call("openapi", OA, "examineResultInfo", { applicationNumber: app });
      out.examinationResults = noData
        ? []
        : records(root, "examineResultInfo").map((r) => {
            const o = { sendNumber: r.sendNumber };
            for (const [k, v] of Object.entries(r)) if (k !== "sendNumber" && k !== "applicationNumber" && typeof v === "string" && v.trim()) o[k] = clip(v.trim(), maxText);
            return o;
          });
    });
  }
  if (parts.has("reject")) {
    await safe("reject", async () => {
      const { root, noData } = await kp.call("openapi", OA, "rejectDecisionInfo", { applicationNumber: app });
      out.rejectDecisions = noData
        ? []
        : records(root, "rejectDecisionInfo").map((r) => {
            const o = {};
            for (const [k, v] of Object.entries(r)) if (k !== "applicationNumber" && typeof v === "string" && v.trim()) o[k] = clip(v.trim(), maxText);
            return o;
          });
    });
  }
  if (parts.has("pdf")) {
    out.noticePdfs = [];
    for (const n of notices.slice(0, 10)) {
      await safe(`pdf ${n.sendNumber}`, async () => {
        const { root, noData } = await kp.call("openapi", OA, "pdfInfoV2", { applicationNumber: app, sendNumber: n.sendNumber });
        if (noData) return;
        for (const r of records(root, "pdfInfoV2")) out.noticePdfs.push({ sendNumber: n.sendNumber, sendDate: n.sendDate, document: n.document, fileName: r.fileName, url: r.filePath });
      });
    }
    if (notices.length > 10) errors.push(`통지서가 ${notices.length}건이라 앞 10건의 PDF 링크만 받았습니다.`);
  }
  if (parts.has("cited")) {
    await safe("cited", async () => {
      const c = await citations(kp, { number: app, number_type: "application", direction: "backward" });
      out.citedInExamination = c.cited.filter((x) => /발송|조사/.test(x.source || ""));
      out.citedOther = c.cited.filter((x) => !/발송|조사/.test(x.source || ""));
    });
  }
  if (errors.length) out.errors = errors;
  return out;
}

async function raw(kp, a) {
  const { root, noData } = await kp.call(a.gateway || "kipo", a.service, a.operation, a.params || {});
  if (noData) return { records: [], noData: true };
  const body = findFirst(root, "body") || root;
  const items = findFirst(body, "items");
  const container = items || body;
  const recs = container.children.map((c) => ({ _tag: c.name, ...(c.children.length ? toRecord(c) : { value: c.text.trim() }) }));
  const max = a.max_records ?? 50;
  return { count: recs.length, records: recs.slice(0, max), truncated: recs.length > max || undefined, totalCount: childText(root, "totalCount") || undefined };
}

async function status(kp, a) {
  const out = { keyConfigured: kp.configured, keySource: kp.keySource === "request" ? "요청에 담긴 본인 키" : "서버 키(KIPRIS_API_KEY)", kipoBase: kp.bases.kipo, openapiBase: kp.bases.openapi };
  if (a.test_number) {
    const app = parseKrNumber(a.test_number, "application").value;
    const { root, noData } = await kp.call("kipo", PAT, "getBibliographySumryInfoSearch", { applicationNumber: app });
    out.testCall = noData ? "키는 통과, 해당 번호 데이터 없음" : `성공: ${childText(findFirst(root, "item"), "inventionTitle") || "(명칭 없음)"}`;
  }
  return out;
}

export async function callTool(kp, name, args, env = {}) {
  switch (name) {
    case "kplus_search":
      return search(kp, args);
    case "kplus_biblio":
      return biblio(kp, args);
    case "kplus_fulltext":
      return fulltext(kp, args, env);
    case "kplus_citations":
      return citations(kp, args);
    case "kplus_family":
      return family(kp, args);
    case "kplus_exam_history":
      return examHistory(kp, args);
    case "kplus_raw":
      return raw(kp, args);
    case "kplus_status":
      return status(kp, args);
    default:
      throw new KiprisError(`Unknown tool: ${name}`, "UNKNOWN_TOOL");
  }
}

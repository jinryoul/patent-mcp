// End-to-end test against a mock KIPRIS Plus server (no real key or network needed).
// Fixtures follow the XML shapes in the KIPRIS Plus service specs (response/header/body/items/...).
import http from "node:http";
import fs from "node:fs";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PORT = 18911;
const MCP_PORT = 18912;
const SECRET = "test-secret-token";
// Set EXTERNAL_MCP=http://host:port to test an already running server (e.g. `wrangler dev`) instead of the Node one.
const EXTERNAL = process.env.EXTERNAL_MCP || "";
const MCP_BASE = EXTERNAL || `http://localhost:${MCP_PORT}`;
const KEY = "test+key/==";
const PDF = fs.readFileSync(path.join(here, "fixtures", "sample-gazette.pdf"));

const ok = (body) => `<?xml version="1.0" encoding="UTF-8"?><response><header><successYN>Y</successYN><resultCode>00</resultCode><resultMsg>NORMAL SERVICE.</resultMsg></header><body>${body}</body></response>`;
const okOpenapi = (body) => `<?xml version="1.0" encoding="UTF-8"?><response><header><requestMsgID/><responseTime>2026-12-08 10:00:00</responseTime><resultCode/><resultMsg/></header><body><items>${body}</items></body></response>`;
const err = (code, msg) => `<?xml version="1.0" encoding="UTF-8"?><response><header><successYN>N</successYN><resultCode>${code}</resultCode><resultMsg>${msg}</resultMsg></header><body/></response>`;

const item = (o) => `<item>${Object.entries(o).map(([k, v]) => `<${k}>${v}</${k}>`).join("")}</item>`;
const SEARCH_ITEMS = {
  open: [
    { indexNo: 1, applicationNumber: "1020210094567", applicationDate: "20210720", inventionTitle: "세라믹 코팅 분리막 및 이를 포함하는 이차전지", astrtCont: "본 발명은 다공성 기재와 세라믹 코팅층을 포함하는 분리막에 관한 것이다. &lt;무기 입자&gt;", applicantName: "가나다 주식회사|라마바 연구소", ipcNumber: "H01M 50/449|H01M 50/403", openNumber: "1020230012345", openDate: "20230126", publicationNumber: "", publicationDate: "", registerNumber: "", registerDate: "", registerStatus: "공개" },
    // open date on the cutoff day: must be dropped by the safety filter (API returned it anyway)
    { indexNo: 2, applicationNumber: "1020210099999", applicationDate: "20210801", inventionTitle: "기준일 당일 공개 문헌", astrtCont: "x", applicantName: "A", ipcNumber: "H01M 50/40", openNumber: "1020230030000", openDate: "20230315", registerStatus: "공개" },
  ],
  publication: [
    { indexNo: 1, applicationNumber: "1020200011111", applicationDate: "20200110", inventionTitle: "조기 등록된 분리막", astrtCont: "공개 없이 등록공고된 문헌", applicantName: "사아자", ipcNumber: "H01M 50/449", openNumber: "", openDate: "", publicationNumber: "", publicationDate: "20201005", registerNumber: "1021234560000", registerDate: "20200928", registerStatus: "등록" },
    { indexNo: 2, applicationNumber: "1020210094567", applicationDate: "20210720", inventionTitle: "세라믹 코팅 분리막 및 이를 포함하는 이차전지", astrtCont: "dup", applicantName: "가나다 주식회사", ipcNumber: "H01M 50/449", openNumber: "1020230012345", openDate: "20230126", registerStatus: "공개" },
  ],
};

const BIBLIO = ok(`<item>
<biblioSummaryInfoArray><biblioSummaryInfo><applicationDate>2021.07.20</applicationDate><applicationNumber>1020210094567</applicationNumber><claimCount>3</claimCount><examinerName>홍길동</examinerName><finalDisposal></finalDisposal><inventionTitle>세라믹 코팅 분리막 및 이를 포함하는 이차전지</inventionTitle><inventionTitleEng>Ceramic coated separator</inventionTitleEng><openDate>2023.01.26</openDate><openNumber>1020230012345</openNumber><publicationDate></publicationDate><publicationNumber></publicationNumber><registerDate></registerDate><registerNumber></registerNumber><registerStatus>공개</registerStatus></biblioSummaryInfo></biblioSummaryInfoArray>
<ipcInfoArray><ipcInfo><ipcDate>2021.01.01</ipcDate><ipcNumber>H01M 50/449</ipcNumber></ipcInfo><ipcInfo><ipcDate>2021.01.01</ipcDate><ipcNumber>H01M 50/403</ipcNumber></ipcInfo></ipcInfoArray>
<familyInfoArray><familyInfo><familyApplicationNumber>1020220000001</familyApplicationNumber></familyInfo></familyInfoArray>
<abstractInfoArray><abstractInfo><astrtCont><![CDATA[본 발명은 <다공성> 기재와 세라믹 코팅층을 포함하는 분리막에 관한 것이다.]]></astrtCont></abstractInfo></abstractInfoArray>
<internationalInfoArray><internationalInfo><internationOpenDate/><internationOpenNumber/><internationalApplicationDate/><internationalApplicationNumber/></internationalInfo></internationalInfoArray>
<claimInfoArray><claimInfo><claim>1. 다공성 고분자 기재; 및 상기 기재의 적어도 일면에 형성되고 무기 입자와 바인더를 포함하는 코팅층을 포함하는, 분리막.</claim></claimInfo><claimInfo><claim>2. 제1항에 있어서, 상기 무기 입자는 알루미나인, 분리막.</claim></claimInfo><claimInfo><claim>3. 삭제</claim></claimInfo><claimInfo><claim>4. 양극, 음극 및 이들 사이에 개재된 분리막을 포함하는 이차전지.</claim></claimInfo></claimInfoArray>
<applicantInfoArray><applicantInfo><address>서울</address><code>120000000001</code><country>대한민국</country><engName>GANADA CO</engName><name>가나다 주식회사</name></applicantInfo></applicantInfoArray>
<inventorInfoArray><inventorInfo><address/><code/><country>대한민국</country><engName/><name>김발명</name></inventorInfo></inventorInfoArray>
<agentInfoArray/>
<priorityInfoArray><priorityInfo><priorityApplicationCountry>일본</priorityApplicationCountry><priorityApplicationNumber>JP-P-2020-123456</priorityApplicationNumber><priorityApplicationDate>2020.07.21</priorityApplicationDate></priorityInfo></priorityInfoArray>
<priorArtDocumentsInfoArray><priorArtDocumentsInfo><documentsNumber>KR1020180012345 A</documentsNumber><examinerQuotationFlag>Y</examinerQuotationFlag></priorArtDocumentsInfo><priorArtDocumentsInfo><documentsNumber>JP2019000123 A</documentsNumber><examinerQuotationFlag>N</examinerQuotationFlag></priorArtDocumentsInfo></priorArtDocumentsInfoArray>
<legalStatusInfoArray><legalStatusInfo><commonCodeName>수리 (Accepted)</commonCodeName><documentEngName>Patent Application</documentEngName><documentName>[특허출원]특허출원서</documentName><receiptDate>2021.07.20</receiptDate><receiptNumber>1-1-2021-0000000-11</receiptNumber></legalStatusInfo><legalStatusInfo><commonCodeName>발송처리완료</commonCodeName><documentName>의견제출통지서</documentName><receiptDate>2023.09.01</receiptDate><receiptNumber>9-5-2023-0000000-22</receiptNumber></legalStatusInfo></legalStatusInfoArray>
<imagePathInfo><docName>1020210094567.jpg</docName><largePath>http://plus.kipris.or.kr/kiprisplusws/fileToss.jsp?arg=big</largePath><path>http://plus.kipris.or.kr/kiprisplusws/fileToss.jsp?arg=small</path></imagePathInfo>
</item>`);

const state = { requests: [], fail500Once: true, mode: "normal" };

const mock = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${MOCK_PORT}`);
  state.requests.push(req.url);
  const send = (body, status = 200, type = "application/xml;charset=UTF-8") => {
    res.writeHead(status, { "Content-Type": type });
    res.end(body);
  };
  const p = url.searchParams;
  if (url.pathname === "/files/sample.pdf") return send(PDF, 200, "application/pdf");
  if (url.pathname === "/files/expired.pdf") return send("<html>expired</html>", 200, "text/html");

  const kipo = url.pathname.startsWith("/kipo-api/kipi/");
  const openapi = url.pathname.startsWith("/openapi/rest/");
  // Key must be the last parameter, with the gateway's own name.
  const keys = [...p.keys()];
  const keyName = kipo ? "ServiceKey" : "accessKey";
  if (keys[keys.length - 1] !== keyName || p.get(keyName) !== KEY) return send(err("30", "SERVICE_KEY_IS_NOT_REGISTERED_ERROR"));
  if (state.mode === "expired") return send(err("31", "DEADLINE_HAS_EXPIRED_ERROR"));
  if (state.mode === "quota") return send(err("22", "LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR"));

  const op = url.pathname.split("/").slice(-2).join("/");
  const app = p.get("applicationNumber");
  switch (op) {
    case "patUtiModInfoSearchSevice/getAdvancedSearch": {
      // Like the real API, refuse very early range starts (real cutoff unknown; mock uses 19800101).
      for (const k of ["openDate", "publicationDate", "applicationDate"]) {
        const v = p.get(k);
        if (v && v.includes("~") && v.split("~")[0] < "19800101") return send(err("10", "INVALID_REQUEST_PARAMETER_ERROR"));
      }
      if (p.get("openNumber") === "1020230012345") return send(ok(`<items>${item(SEARCH_ITEMS.open[0])}</items><count><numOfRows>5</numOfRows><pageNo>1</pageNo><totalCount>1</totalCount></count>`));
      if (p.get("registerNumber")) return send(ok(`<items/><count><totalCount>0</totalCount></count>`));
      if (p.get("word") === "고장") {
        if (state.fail500Once) {
          state.fail500Once = false;
          return send("oops", 503, "text/plain");
        }
        return send(ok(`<items>${item(SEARCH_ITEMS.open[0])}</items><count><totalCount>1</totalCount></count>`));
      }
      if (p.get("openDate")) return send(ok(`<items>${SEARCH_ITEMS.open.map(item).join("")}</items><count><numOfRows>30</numOfRows><pageNo>1</pageNo><totalCount>2</totalCount></count>`));
      if (p.get("publicationDate")) return send(ok(`<items>${SEARCH_ITEMS.publication.map(item).join("")}</items><count><numOfRows>30</numOfRows><pageNo>1</pageNo><totalCount>2</totalCount></count>`));
      return send(ok(`<items>${SEARCH_ITEMS.open.map(item).join("")}</items><count><totalCount>2</totalCount></count>`));
    }
    case "patUtiModInfoSearchSevice/getBibliographyDetailInfoSearch":
      if (app === "1020210094567") return send(BIBLIO);
      return send(err("03", "NODATA_ERROR"));
    case "patUtiModInfoSearchSevice/getBibliographySumryInfoSearch":
      return send(ok(`<items><item><applicationNumber>${app}</applicationNumber><inventionTitle>세라믹 코팅 분리막</inventionTitle></item></items>`));
    case "patUtiModInfoSearchSevice/getPubFullTextInfoSearch":
      if (app === "1020210094567") return send(ok(`<item><docName>1020230012345.pdf</docName><path>http://localhost:${MOCK_PORT}/files/sample.pdf</path></item>`));
      if (app === "1020200011111") return send(ok(`<item/>`));
      if (app === "1020210000002") return send(ok(`<item><docName>x.pdf</docName><path>http://localhost:${MOCK_PORT}/files/expired.pdf</path></item>`));
      return send(err("03", "NODATA_ERROR"));
    case "patUtiModInfoSearchSevice/getAnnFullTextInfoSearch":
      if (app === "1020200011111") return send(ok(`<item><docName>1021234560000.pdf</docName><path>http://localhost:${MOCK_PORT}/files/sample.pdf</path></item>`));
      return send(err("03", "NODATA_ERROR"));
    case "patUtiModInfoSearchSevice/patentCpcInfo":
      return send(ok(`<items><patentCpcInfo><CooperativepatentclassificationNumber>H01M50/449</CooperativepatentclassificationNumber></patentCpcInfo><patentCpcInfo><CooperativepatentclassificationNumber>H01M10/0525</CooperativepatentclassificationNumber></patentCpcInfo></items>`));
    case "CitationService/citationInfoV3":
      return send(okOpenapi(`<citationInfoV3><ApplicationNumber>${app}</ApplicationNumber><OriginalcitationLiteraturenumber>1020180012345</OriginalcitationLiteraturenumber><StandardCitationLiteraturenumber>1020180012345</StandardCitationLiteraturenumber><StandardCitationLiteratureCountryCode>KR</StandardCitationLiteratureCountryCode><StandardCitationLiteratureCountryCodeName>대한민국</StandardCitationLiteratureCountryCodeName><StandardCitationIdentificationCode>A</StandardCitationIdentificationCode><StandardCitationLiteraturePublicationDate>20180205</StandardCitationLiteraturePublicationDate><StandardStatusCode>20001</StandardStatusCode><StandardStatusCodeName>표준화</StandardStatusCodeName><CitationLiteratureTypeCode>E0801</CitationLiteratureTypeCode><CitationLiteratureTypeCodeName>발송문서</CitationLiteratureTypeCodeName></citationInfoV3><citationInfoV3><ApplicationNumber>${app}</ApplicationNumber><OriginalcitationLiteraturenumber>Smith, Battery separators, 2015</OriginalcitationLiteraturenumber><StandardStatusCode>20002</StandardStatusCode><StandardStatusCodeName>비특허문헌</StandardStatusCodeName><CitationLiteratureTypeCode>E0806</CitationLiteratureTypeCode><CitationLiteratureTypeCodeName>출원서인용문헌이력정보</CitationLiteratureTypeCodeName></citationInfoV3>`));
    case "CitingService/citingInfo":
      return send(okOpenapi(`<citingInfo><StandardCitationApplicationNumber>${p.get("standardCitationApplicationNumber")}</StandardCitationApplicationNumber><ApplicationNumber>1020240055555</ApplicationNumber><StandardStatusCode>20001</StandardStatusCode><StandardStatusCodeName>표준화</StandardStatusCodeName><CitationLiteratureTypeCode>E0801</CitationLiteratureTypeCode><CitationLiteratureTypeCodeName>발송문서</CitationLiteratureTypeCodeName></citingInfo>`));
    case "patFamInfoSearchService/getAppNoPatFamInfoSearch":
      return send(ok(`<items><item><docdbFamilyID>78901234</docdbFamilyID><applicationCountryCode>JP</applicationCountryCode><applicationDate>20200721</applicationDate><applicationKindCode>A</applicationKindCode><applicationNumber>2020123456</applicationNumber><publicationCountryCode>JP</publicationCountryCode><publicationDate>20220201</publicationDate><publicationKindCode>A</publicationKindCode><publicationNumber>2022012345</publicationNumber></item><item><docdbFamilyID>78901234</docdbFamilyID><applicationCountryCode>KR</applicationCountryCode><applicationDate>20210720</applicationDate><applicationNumber>20210094567</applicationNumber><publicationCountryCode>KR</publicationCountryCode><publicationDate>20230126</publicationDate><publicationKindCode>A</publicationKindCode><publicationNumber>20230012345</publicationNumber></item></items>`));
    case "IntermediateDocumentOPService/bibliographicInfo":
      return send(okOpenapi(`<bibliographicInfo><applicationNumber>${app}</applicationNumber><sendNumber>9520230000002</sendNumber><sendDate>20240301</sendDate><documentName>의견제출통지서</documentName><submitDuedate>20240501</submitDuedate></bibliographicInfo><bibliographicInfo><applicationNumber>${app}</applicationNumber><sendNumber>9520230000001</sendNumber><sendDate>20230901</sendDate><documentName>의견제출통지서</documentName><submitDuedate>20231101</submitDuedate></bibliographicInfo>`));
    case "IntermediateDocumentOPService/examineResultInfo":
      return send(okOpenapi(`<examineResultInfo><applicationNumber>${app}</applicationNumber><sendNumber>9520230000001</sendNumber><examinationTitle>심사결과</examinationTitle><examinationContent>청구항 1은 인용발명 1에 의해 진보성이 부정됩니다.</examinationContent><refusalLawTitle>특허법 제29조 제2항</refusalLawTitle><refusalLawTabularstatement></refusalLawTabularstatement></examineResultInfo>`));
    case "IntermediateDocumentOPService/rejectDecisionInfo":
      return send(err("03", "NODATA_ERROR"));
    case "IntermediateDocumentOPService/pdfInfoV2":
      return send(okOpenapi(`<pdfInfoV2><applicationNumber>${app}</applicationNumber><sendNumber>${p.get("sendNumber")}</sendNumber><fileName>${p.get("sendNumber")}.pdf</fileName><filePath>http://localhost:${MOCK_PORT}/files/oa-${p.get("sendNumber")}.pdf</filePath></pdfInfoV2>`));
    default:
      return send(err("12", "NO_OPENAPI_SERVICE_ERROR"));
  }
});

let rpcId = 0;
async function rpc(method, params, { auth = true } = {}) {
  const res = await fetch(`${MCP_BASE}/mcp${auth ? "/" + SECRET : ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}
async function tool(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.equal(r.status, 200);
  const result = r.body.result;
  if (result.isError) return { error: result.content[0].text };
  return result.structuredContent;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("health and auth", async () => {
  const h = await (await fetch(`${MCP_BASE}/health`)).json();
  assert.equal(h.kiprisKeyConfigured, true);
  const r = await rpc("tools/list", {}, { auth: false });
  assert.equal(r.status, 401);
});

test("initialize and tools/list", async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, "kipris-plus-mcp");
  const list = await rpc("tools/list", {});
  const names = list.body.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["kplus_search", "kplus_biblio", "kplus_fulltext", "kplus_citations", "kplus_family", "kplus_exam_history", "kplus_raw", "kplus_status"]);
});

test("search with cutoff (either basis) merges, dedupes and drops same-day", async () => {
  state.requests = [];
  const r = await tool("kplus_search", { word: "분리막*세라믹", ipc: "H01M", published_before: "2023-03-15" });
  const calls = state.requests.filter((u) => u.includes("getAdvancedSearch"));
  // First call tries the 19700101 start, is refused, and is retried from 19800101 (then remembered).
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[0], "http://x").searchParams.get("openDate"), "19700101~20230314");
  const q1 = new URL(calls[1], "http://x").searchParams;
  const q2 = new URL(calls[2], "http://x").searchParams;
  assert.equal(q1.get("openDate"), "19800101~20230314");
  assert.equal(q2.get("publicationDate"), "19800101~20230314");
  assert.equal(q1.get("word"), "분리막*세라믹");
  assert.equal(q1.get("ipcNumber"), "H01M");
  assert.equal(r.returned, 2);
  assert.equal(r.droppedOutsideWindow, 1);
  const nums = r.results.map((x) => x.applicationNumber);
  assert.deepEqual(nums, ["10-2021-0094567", "10-2020-0011111"]);
  const first = r.results[0];
  assert.equal(first.openDate, "2023-01-26");
  assert.equal(first.firstPublicDate, "2023-01-26");
  assert.deepEqual(first.applicant, ["가나다 주식회사", "라마바 연구소"]);
  assert.deepEqual(first.ipc, ["H01M 50/449", "H01M 50/403"]);
  assert.match(first.abstract, /<무기 입자>/);
  assert.equal(first.links.open, "https://patents.google.com/patent/KR20230012345A/ko");
  const early = r.results[1];
  assert.equal(early.firstPublicDate, "2020-10-05");
  assert.equal(early.links.registration, "https://patents.google.com/patent/KR102123456B1/ko");
  assert.equal(r._kiprisCalls.calls, 3);
  assert.equal(r.dateWindow.from, "(제한 없음)");
});

test("search open-basis only makes one call; empty query is an error", async () => {
  state.requests = [];
  const r = await tool("kplus_search", { title: "분리막", published_on_or_before: "2023-03-15", date_basis: "open" });
  assert.equal(state.requests.length, 1);
  assert.equal(new URL(state.requests[0], "http://x").searchParams.get("openDate"), "19800101~20230315");
  assert.equal(r.returned, 2); // same-day item kept when the day itself is included
  const e = await tool("kplus_search", { published_before: "2023-03-15" });
  assert.match(e.error, /검색 조건이 없습니다/);
  const d = await tool("kplus_search", { word: "x", published_before: "2023/3/15" });
  assert.match(d.error, /YYYY-MM-DD/);
});

test("retries a 503 once", async () => {
  const r = await tool("kplus_search", { word: "고장" });
  assert.equal(r.returned, 1);
  assert.equal(r._kiprisCalls.calls, 2);
});

test("biblio: claims, independent flags, prior art, legal status", async () => {
  const r = await tool("kplus_biblio", { number: "10-2021-0094567" });
  assert.equal(r.title, "세라믹 코팅 분리막 및 이를 포함하는 이차전지");
  assert.equal(r.openDate, "2023-01-26");
  assert.equal(r.applicationDate, "2021-07-20");
  assert.equal(r.firstPublicDate, "2023-01-26");
  assert.deepEqual(r.ipc, ["H01M 50/449", "H01M 50/403"]);
  assert.equal(r.applicants[0].name, "가나다 주식회사");
  assert.deepEqual(r.priorities, [{ country: "일본", number: "JP-P-2020-123456", date: "2020-07-21" }]);
  assert.equal(r.international.length, 0);
  assert.match(r.abstract, /<다공성>/);
  assert.deepEqual(r.independentClaims, [1, 4]);
  assert.equal(r.claims.length, 4);
  assert.equal(r.claims[2].deleted, true);
  assert.deepEqual(r.priorArtDocuments, [
    { number: "KR1020180012345 A", citedByExaminer: true },
    { number: "JP2019000123 A", citedByExaminer: false },
  ]);
  assert.equal(r.legalStatus[1].document, "의견제출통지서");
  assert.equal(r.legalStatus[1].date, "2023-09-01");
  assert.deepEqual(r.domesticFamily, ["1020220000001"]);
  const ind = await tool("kplus_biblio", { number: "1020210094567", independent_only: true, include_legal_status: false });
  assert.deepEqual(ind.claims.map((c) => c.number), [1, 4]);
  assert.equal(ind.legalStatus, undefined);
});

test("biblio by publication number resolves the application number", async () => {
  state.requests = [];
  const r = await tool("kplus_biblio", { number: "KR20230012345A" });
  assert.equal(r.applicationNumber, "10-2021-0094567");
  assert.equal(new URL(state.requests[0], "http://x").searchParams.get("openNumber"), "1020230012345");
  const nf = await tool("kplus_biblio", { number: "KR102999999B1" });
  assert.match(nf.error, /등록번호 .*찾지 못했습니다/);
  const nd = await tool("kplus_biblio", { number: "10-2099-0000001" });
  assert.match(nd.error, /서지정보가 없습니다/);
  const bad = await tool("kplus_biblio", { number: "12345" });
  assert.match(bad.error, /번호 형식/);
});

test("fulltext: link only, then claims/description text from PDF", async () => {
  const l = await tool("kplus_fulltext", { number: "10-2021-0094567", part: "link" });
  assert.equal(l.document, "공개전문");
  assert.equal(l.downloadUrl, `http://localhost:${MOCK_PORT}/files/sample.pdf`);
  assert.equal(l.text, undefined);

  const c = await tool("kplus_fulltext", { number: "10-2021-0094567", part: "claims" });
  assert.equal(c.pages, 2);
  assert.match(c.text, /다공성 고분자 기재/);
  assert.deepEqual(c.claimNumbers, [1, 2]);
  assert.deepEqual(c.independentClaims, [1]);

  const ci = await tool("kplus_fulltext", { number: "10-2021-0094567", part: "claims", independent_only: true });
  assert.ok(!/알루미나/.test(ci.text));

  const d = await tool("kplus_fulltext", { number: "10-2021-0094567", part: "description", max_chars: 1000 });
  assert.match(d.text, /\[0003\] 본 발명은 열수축을 줄인 분리막/);
  assert.ok(!/청구항 1/.test(d.text));
  assert.equal(d.part, "description");

  const ab = await tool("kplus_fulltext", { number: "10-2021-0094567", part: "abstract" });
  assert.match(ab.text, /다공성 기재와 세라믹 코팅층/);
});

test("fulltext: auto falls back to registration gazette; non-PDF link is reported", async () => {
  const r = await tool("kplus_fulltext", { number: "10-2020-0011111", part: "link" });
  assert.equal(r.document, "공고(등록)전문");
  const e = await tool("kplus_fulltext", { number: "10-2021-0000002", part: "all" });
  assert.match(e.error, /PDF가 아닙니다/);
  const n = await tool("kplus_fulltext", { number: "10-2021-0000003", kind: "publication" });
  assert.match(n.error, /공개전문 PDF가 없습니다/);
});

test("citations both directions use the openapi gateway (accessKey)", async () => {
  state.requests = [];
  const r = await tool("kplus_citations", { number: "10-2021-0094567" });
  assert.ok(state.requests.every((u) => u.startsWith("/openapi/rest/") && u.includes("accessKey=")));
  assert.equal(r.cited.length, 2);
  assert.equal(r.cited[0].number, "1020180012345");
  assert.equal(r.cited[0].publicationDate, "2018-02-05");
  assert.equal(r.cited[0].source, "발송문서");
  assert.equal(r.cited[1].nonPatent, true);
  assert.deepEqual(r.citedBy, [{ applicationNumber: "10-2024-0055555", source: "발송문서" }]);
});

test("family", async () => {
  const r = await tool("kplus_family", { number: "10-2021-0094567" });
  assert.equal(r.familyId, "78901234");
  assert.equal(r.count, 2);
  assert.deepEqual(r.byCountry, { JP: ["JP2022012345A"], KR: ["KR20230012345A"] });
  assert.equal(r.members[0].link, "https://patents.google.com/patent/JP2022012345A");
});

test("exam history: notices sorted, reasons, pdf links, examination citations", async () => {
  const r = await tool("kplus_exam_history", { number: "10-2021-0094567", parts: ["notices", "reasons", "reject", "pdf", "cited"] });
  assert.deepEqual(r.notices.map((n) => n.sendDate), ["2023-09-01", "2024-03-01"]);
  assert.match(r.examinationResults[0].examinationContent, /진보성이 부정/);
  assert.equal(r.examinationResults[0].refusalLawTitle, "특허법 제29조 제2항");
  assert.deepEqual(r.rejectDecisions, []);
  assert.equal(r.noticePdfs.length, 2);
  assert.match(r.noticePdfs[0].url, /oa-9520230000001\.pdf$/);
  assert.equal(r.citedInExamination.length, 1);
  assert.equal(r.citedOther.length, 1);
  assert.equal(r.errors, undefined);
});

test("raw call returns records", async () => {
  const r = await tool("kplus_raw", { service: "patUtiModInfoSearchSevice", operation: "patentCpcInfo", params: { applicationNumber: "1020210094567" } });
  assert.equal(r.count, 2);
  assert.equal(r.records[1].CooperativepatentclassificationNumber, "H01M10/0525");
});

test("API error codes become clear messages", async () => {
  state.mode = "expired";
  let e = await tool("kplus_biblio", { number: "10-2021-0094567" });
  assert.match(e.error, /활용 기간이 끝났습니다.*DEADLINE_HAS_EXPIRED_ERROR/);
  state.mode = "quota";
  e = await tool("kplus_search", { word: "x" });
  assert.match(e.error, /호출 한도를 넘었습니다/);
  state.mode = "normal";
  e = await tool("kplus_raw", { service: "NoSuchService", operation: "x" });
  assert.match(e.error, /NO_OPENAPI_SERVICE_ERROR/);
});

test("status with test call", async () => {
  const r = await tool("kplus_status", { test_number: "10-2021-0094567" });
  assert.equal(r.keyConfigured, true);
  assert.match(r.testCall, /성공: 세라믹 코팅 분리막/);
});

async function rawCall(pathAndQuery, { headers = {}, base = MCP_BASE } = {}) {
  const res = await fetch(`${base}${pathAndQuery}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "kplus_status", arguments: { test_number: "10-2021-0094567" } } }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("own key in X-KIPRIS-Key header works without the access token", async () => {
  const r = await rawCall("/mcp", { headers: { "X-KIPRIS-Key": KEY } });
  assert.equal(r.status, 200);
  assert.match(r.body.result.structuredContent.keySource, /본인 키/);
  assert.match(r.body.result.structuredContent.testCall, /성공/);
});

test("own key in the API key field (Authorization: Bearer) and X-API-Key", async () => {
  let r = await rawCall("/mcp", { headers: { Authorization: `Bearer ${KEY}` } });
  assert.equal(r.status, 200);
  assert.match(r.body.result.structuredContent.keySource, /본인 키/);
  assert.match(r.body.result.structuredContent.testCall, /성공/);
  r = await rawCall("/mcp", { headers: { "X-API-Key": KEY } });
  assert.match(r.body.result.structuredContent.keySource, /본인 키/);
  // The access token as Bearer still selects the server key.
  r = await rawCall("/mcp", { headers: { Authorization: `Bearer ${SECRET}` } });
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.body.result.structuredContent.keySource, /본인 키/);
});

test("own key at the end of the URL, raw or encoded", async () => {
  let r = await rawCall(`/mcp?kipris_key=${KEY}`);
  assert.equal(r.status, 200);
  assert.match(r.body.result.structuredContent.testCall, /성공/);
  r = await rawCall(`/mcp?kipris_key=${encodeURIComponent(KEY)}`);
  assert.match(r.body.result.structuredContent.testCall, /성공/);
});

test("a wrong own key is not echoed back; a malformed key is refused", async () => {
  const bad = "wrongKey+abc/123=";
  const r = await rawCall("/mcp", { headers: { "X-KIPRIS-Key": bad } });
  assert.equal(r.body.result.isError, true);
  assert.ok(!r.body.result.content[0].text.includes(bad));
  assert.ok(!r.body.result.content[0].text.includes(encodeURIComponent(bad)));
  const m = await rawCall("/mcp", { headers: { "X-KIPRIS-Key": "a b<c>" } });
  assert.equal(m.status, 400);
});

function startServer(port, extraEnv) {
  const child = spawn(process.execPath, [path.join(here, "..", "src", "node-server.js")], {
    env: { ...process.env, PORT: String(port), ...extraEnv },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve) => child.stdout.once("data", () => resolve(child)));
}

const baseEnv = {
  KIPRIS_KIPO_BASE: `http://localhost:${MOCK_PORT}/kipo-api/kipi`,
  KIPRIS_OPENAPI_BASE: `http://localhost:${MOCK_PORT}/openapi/rest`,
};

async function main() {
  await new Promise((r) => mock.listen(MOCK_PORT, r));
  const server = EXTERNAL ? { kill() {} } : await startServer(MCP_PORT, { ...baseEnv, KIPRIS_API_KEY: KEY, MCP_ACCESS_TOKEN: SECRET });
  let failed = 0;
  try {
    for (const t of tests) {
      try {
        await t.fn();
        console.log(`ok   - ${t.name}`);
      } catch (e) {
        failed++;
        console.log(`FAIL - ${t.name}\n${e.stack}`);
      }
    }
    if (EXTERNAL) throw Object.assign(new Error("skip"), { skip: true });
    // A server without the key must say so instead of calling out.
    const noKey = await startServer(MCP_PORT + 1, { ...baseEnv, KIPRIS_API_KEY: "" });
    try {
      const res = await fetch(`http://localhost:${MCP_PORT + 1}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kplus_search", arguments: { word: "x" } } }),
      });
      const j = await res.json();
      assert.equal(j.result.isError, true);
      assert.match(j.result.content[0].text, /KIPRIS_API_KEY/);
      console.log("ok   - missing key is reported");
    } catch (e) {
      failed++;
      console.log(`FAIL - missing key is reported\n${e.stack}`);
    } finally {
      noKey.kill();
    }
    // USER_KEYS=token and a tiny rate limit.
    const strict = await startServer(MCP_PORT + 2, { ...baseEnv, KIPRIS_API_KEY: "", MCP_ACCESS_TOKEN: SECRET, USER_KEYS: "token", RATE_LIMIT_PER_MIN: "2" });
    try {
      const base = `http://localhost:${MCP_PORT + 2}`;
      let r = await rawCall("/mcp", { base, headers: { "X-KIPRIS-Key": KEY } });
      assert.equal(r.status, 401);
      r = await rawCall(`/mcp/${SECRET}`, { base, headers: { "X-KIPRIS-Key": KEY } });
      assert.match(r.body.result.structuredContent.testCall, /성공/);
      r = await rawCall(`/mcp/${SECRET}`, { base, headers: { "X-KIPRIS-Key": KEY } });
      assert.equal(r.status, 200);
      r = await rawCall(`/mcp/${SECRET}`, { base, headers: { "X-KIPRIS-Key": KEY } });
      assert.equal(r.status, 429);
      console.log("ok   - USER_KEYS=token and rate limit");
    } catch (e) {
      failed++;
      console.log(`FAIL - USER_KEYS=token and rate limit\n${e.stack}`);
    } finally {
      strict.kill();
    }
  } catch (e) {
    if (!e.skip) throw e;
  } finally {
    server.kill();
    mock.close();
  }
  console.log(failed ? `\n${failed} test(s) failed` : `\nall ${tests.length + 2} tests passed`);
  process.exit(failed ? 1 : 0);
}

main();

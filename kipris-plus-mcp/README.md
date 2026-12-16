# KIPRIS Plus 한국특허 MCP 서버

KIPRIS Plus Open API(plus.kipris.or.kr)로 한국 특허·실용신안을 검색·조회하는 **원격 MCP 서버**입니다.
EPO OPS MCP(`../epo-ops-mcp`)와 같은 구조입니다. Claude의 커스텀 커넥터로 등록해 선행기술조사의 한국 문헌 검색, 출원명세서 수집, 심사 이력 확인에 씁니다.

- 같은 코드가 Cloudflare Workers와 Node 20+(Docker 포함)에서 돌아갑니다. 의존성은 PDF 텍스트 추출용 `unpdf` 하나입니다.
- MCP Streamable HTTP(무상태, JSON 응답). 주소: `/mcp` (본인 키) 또는 `/mcp/<접속토큰>` (서버 키)
- **각자 키 가져오기**: 사용자는 서버를 따로 만들 필요 없이, 커넥터에 본인 KIPRIS Plus 키를 붙여 이 서버를 같이 씁니다. 호출량은 각자의 키에서 차감되고, 서버는 키를 저장하거나 기록하지 않습니다. → [사용자용 등록 방법](#사용자용-본인-키로-커넥터-등록하기)
- 운영자 키(서버 비밀값 `KIPRIS_API_KEY`)는 접속토큰을 아는 사람만 씁니다. 키는 코드나 채팅에 넣지 마세요.

## 제공 도구

| 도구 | 하는 일 | KIPRIS Plus 호출 |
|---|---|---|
| `kplus_search` | 자유검색·명칭·요약·청구범위·IPC·출원인·발명자·출원일 조건 검색. `published_before`(기준일)로 기준일 전날까지 공개·공고된 문헌만 남김 | 1~2회 |
| `kplus_biblio` | 서지 상세: 번호·날짜, 우선권, 국제출원, 출원인·발명자·대리인, IPC, 요약, **청구항 전문(독립항 표시)**, 심사관 인용 선행문헌, 행정처리 이력, 국내 패밀리 | 1회 (+번호 변환 1회) |
| `kplus_fulltext` | **공개전문·공고(등록)전문 PDF 다운로드 링크**, 그리고 PDF에서 뽑은 **청구범위·발명의 설명·요약 텍스트** (`offset`으로 이어 읽기) | 1~2회 + PDF 1회 |
| `kplus_citations` | 인용문헌(심사 통지서·선행기술조사 인용 포함)과 피인용문헌 | 1~2회 |
| `kplus_family` | DOCDB 패밀리(해외 대응 문헌)와 Google Patents 링크 | 1회 |
| `kplus_exam_history` | 의견제출통지서 목록·발송일, 거절이유 본문, 거절결정, 통지서 PDF 링크, 통지서에 인용된 문헌 | parts에 따라 1~13회 |
| `kplus_raw` | 그 밖의 KIPRIS Plus 오퍼레이션 직접 호출 | 1회 |
| `kplus_status` | 키 설정 여부, 시험 호출 | 0~1회 |

번호는 출원번호(`10-2023-0012345`)가 기본입니다. 공개번호(`KR20230012345A`)나 등록번호(`KR102345678B1`, `10-2345678`)도 받으며, 13자리 공개번호는 `number_type: "open"`으로 지정합니다.

### 기준일 검색 예

```
kplus_search {
  "word": "분리막*(세라믹+무기입자)",
  "ipc": "H01M",
  "published_before": "2023-03-15"
}
```

- `published_before`는 기준일 **당일 제외**입니다. KIPRIS 범위 조건 `19000101~20230314`로 보냅니다. 당일 포함은 `published_on_or_before`.
- 기본 `date_basis: "either"`는 공개일 조건과 공고일 조건으로 두 번 검색해 합칩니다. 공개 없이 바로 등록공고된 문헌(조기 등록)도 빠지지 않게 하려는 것입니다. 호출을 아끼려면 `"open"`.
- 서버가 받은 결과를 공개일·공고일 중 빠른 날짜(`firstPublicDate`)로 한 번 더 걸러, 기준일에 걸리는 문헌은 버리고 `droppedOutsideWindow`에 건수를 적습니다.
- 보고서에 적을 날짜는 `kplus_biblio`로 실제 문헌에서 다시 확인하세요.

## 0. 필요한 KIPRIS Plus 서비스

plus.kipris.or.kr 에서 아래 서비스를 사용 신청합니다(서비스마다 신청·승인이 따로 있습니다).

| 서비스 (포털 이름) | 경로 | 쓰는 도구 |
|---|---|---|
| 특허·실용 공개·등록공보 | `kipo-api/kipi/patUtiModInfoSearchSevice` | search, biblio, fulltext, status |
| 특허·실용 인용문헌 | `openapi/rest/CitationService` | citations, exam_history(cited) |
| 특허·실용 피인용문헌 | `openapi/rest/CitingService` | citations |
| 특허 패밀리 | `kipo-api/kipi/patFamInfoSearchService` | family |
| 의견제출통지서 | `openapi/rest/IntermediateDocumentOPService` | exam_history |

공개·등록공보 하나만 신청해도 검색·서지·전문 PDF는 됩니다. 신청하지 않은 서비스를 부르면 도구가 "사용 신청하지 않았거나 승인되지 않았습니다"라고 알려 줍니다.

무료 호출량은 서비스별 월 1,000회 수준입니다(공공데이터포털 안내 기준, 신청 화면에서 확인). 각 도구 결과 끝의 `_kiprisCalls`에 그 요청에서 쓴 호출 수가 나옵니다.

## 1. KIPRIS Plus 키 발급

1. https://plus.kipris.or.kr 회원가입 후 로그인
2. 데이터 목록에서 위 서비스를 찾아 **활용 신청**(Open API). 승인되면 메일이 옵니다.
3. **마이페이지**에서 인증키(Access Key)를 확인합니다. 한 키로 위 서비스 전부를 씁니다.
4. IP 제한 설정이 있다면 끄세요. Cloudflare Workers는 고정 IP가 없어 IP 제한이 있으면 `UNREGISTERED_IP_ERROR`가 납니다.
5. 키에는 활용 기간이 있습니다. 끝나면 `DEADLINE_HAS_EXPIRED_ERROR`가 나므로 마이페이지에서 연장합니다.

## 2. 배포: Cloudflare Workers

필요한 것: Cloudflare 계정(**Workers Paid 플랜**, 월 5달러부터), PC에 Node.js 20 이상.

먼저 Cloudflare 대시보드 → **Workers & Pages** → **Plans**에서 Workers Paid로 올립니다. `wrangler.toml`에 요청당 CPU 한도 60초(`[limits] cpu_ms = 60000`)가 이미 들어 있어 PDF 본문 추출까지 됩니다.

```bash
# 이 폴더(kipris-plus-mcp)에서
npm install
npx wrangler login                 # 브라우저에서 Cloudflare 로그인
npx wrangler deploy                # 끝에 https://kipris-plus-mcp.<내계정>.workers.dev 주소가 나옴

# 비밀값 2개 등록 (값은 프롬프트에 붙여넣기. 화면·파일에 남지 않음)
npx wrangler secret put KIPRIS_API_KEY
npx wrangler secret put MCP_ACCESS_TOKEN
```

`MCP_ACCESS_TOKEN`은 커넥터 주소를 아는 사람만 쓸 수 있게 하는 긴 무작위 문자열입니다.

```bash
node -e "console.log(crypto.randomUUID().replace(/-/g,'') + crypto.randomUUID().replace(/-/g,''))"
```

확인: 브라우저에서 `https://kipris-plus-mcp.<내계정>.workers.dev/health` → `"kiprisKeyConfigured": true`

### PDF 텍스트 추출과 Workers 요금제

`kplus_fulltext`의 텍스트 추출(part가 `link`가 아닐 때)은 PDF를 서버에서 해석하므로 CPU를 씁니다. 30쪽 공보 기준 약 0.1~0.15초입니다.

- **Workers 무료 플랜**: 요청당 CPU 10ms로 고정이라 텍스트 추출은 대개 실패합니다. 무료 플랜으로 배포하려면 `wrangler.toml`의 `[limits]` 두 줄을 지워야 합니다. 이때 도구는 PDF 링크와 함께 `extractionError`를 돌려줍니다. 검색·서지·청구항(`kplus_biblio`)·인용·패밀리·심사 이력은 무료 플랜에서도 됩니다.
- **Workers Paid 플랜(월 5달러부터, 이 설정의 기본)**: `wrangler.toml`에 `cpu_ms = 60000`이 들어 있어 텍스트 추출까지 됩니다.
- **무료로 텍스트 추출까지 쓰려면**: 같은 코드를 아래 Docker나 내 PC(Node)로 띄우면 CPU 제한이 없습니다.

청구항만 필요하면 PDF 대신 `kplus_biblio`의 청구항 전문을 쓰면 됩니다(KIPRIS가 텍스트로 줌). 발명의 설명은 PDF에서만 얻을 수 있습니다.

한글 PDF용 CMap(KSC·UniKS·Adobe-Korea1)은 `src/cmaps-ko.js`에 들어 있어 외부 접속 없이 해석합니다. 스캔 이미지로만 된 옛 공보는 텍스트가 나오지 않으며, 도구가 그렇다고 알려 줍니다.

## 사용자용: 본인 키로 커넥터 등록하기

필요한 것은 **본인 KIPRIS Plus 키**(아래 1번 참고)와 운영자가 알려 준 **서버 주소**(예: `https://kipris-plus-mcp.<운영자계정>.workers.dev`)뿐입니다. Cloudflare 가입이나 설치는 필요 없습니다.

**방법 A. API 키 칸에 넣기 (권장, Claude)**
1. claude.ai → **Customize > Connectors** → **Add custom connector**
2. 이름: `KIPRIS Plus`, URL: `https://<서버 주소>/mcp`
3. 로그인 방식: **API 키**, API 키 칸에 `본인 키`, 전송 방식: **Authorization: Bearer**
4. 사용자 지정 헤더는 넣지 않고 **추가**

Claude는 `X-KIPRIS-Key` 같은 사용자 지정 헤더 이름을 승인 전에는 거절합니다. 서버는 `X-API-Key`, `X-KIPRIS-Key` 헤더도 계속 받습니다(Claude Code 등).

**방법 B. 주소 끝에 붙이기 (헤더 칸이 없을 때)**
- URL: `https://<서버 주소>/mcp?kipris_key=본인키`
- 키에 `+`, `/`, `=`가 있어도 그대로 붙이면 됩니다. 다만 주소에 넣은 키는 브라우저 기록·서버 접속 로그 등에 남을 수 있으니, 가능하면 방법 A를 쓰세요.

Claude Code에서:

```bash
claude mcp add --transport http kipris-plus https://<서버 주소>/mcp --header "Authorization: Bearer 본인키"
```

확인: "kplus_status를 test_number <알고 있는 출원번호>로 실행해줘" → `keySource: 요청에 담긴 본인 키`, `testCall: 성공: …`

### 운영자 설정 (선택)

Worker의 Settings > Variables and Secrets에 일반 변수(Text)로 넣습니다.

| 변수 | 기본값 | 뜻 |
|---|---|---|
| `USER_KEYS` | `open` | `open`: 본인 키를 보낸 요청은 접속토큰 없이 허용. `token`: 본인 키도 접속토큰이 있어야 허용(아는 사람끼리만). `off`: 본인 키 무시, 서버 키만 사용 |
| `RATE_LIMIT_PER_MIN` | `120` | 키(서버 키는 접속 IP)별 분당 요청 수. `0`이면 끔. Cloudflare 인스턴스마다 따로 세므로 대략적인 제한입니다 |

- 본인 키가 없는 요청은 `MCP_ACCESS_TOKEN`이 맞아야 서버 키(`KIPRIS_API_KEY`)를 씁니다. 서버 키를 남에게 쓰게 하고 싶지 않으면 `KIPRIS_API_KEY`를 아예 넣지 않아도 됩니다(그러면 본인 키 요청만 동작).
- `MCP_ACCESS_TOKEN`을 넣지 않으면 누구나 서버 키를 쓸 수 있으니, 서버 키를 넣었다면 토큰도 꼭 넣으세요.
- 요청 본문은 256KB, 한 번에 20개 요청까지 받습니다. 오류 메시지에서 키는 `***`로 가립니다.
- 인스턴스 공통 제한은 `wrangler.toml`의 Workers Rate Limiting 바인딩(`RATE_LIMITER`)으로 켜져 있습니다. 키(서버 키는 접속 IP)마다 분당 120회이며, Cloudflare 위치(지역)별로 집계됩니다. 한도를 바꾸려면 `[ratelimits.simple]`의 `limit`과 `RATE_LIMIT_PER_MIN`을 함께 고쳐 다시 배포합니다.

## 3. Claude에 커스텀 커넥터로 등록 (운영자 본인, 서버 키 사용)

1. claude.ai → **Customize > Connectors** → **Add custom connector**
   (Team/Enterprise는 소유자가 **Organization settings > Connectors**에서 추가)
2. 이름: `KIPRIS Plus`
3. URL: `https://kipris-plus-mcp.<내계정>.workers.dev/mcp/<MCP_ACCESS_TOKEN 값>`
4. 인증: OAuth 정보는 비워 둡니다(**No sign-in**).
   - 대화상자에 **Request headers**가 보이면, URL을 `.../mcp`로 하고 헤더 `authorization` = `Bearer <MCP_ACCESS_TOKEN 값>`으로 넣는 방식도 됩니다.
5. **Add** → 대화에서 + 버튼 > Connectors로 켭니다.
6. 연결 확인: "kplus_status를 test_number <알고 있는 출원번호>로 실행해줘" → `testCall: 성공: …`

Claude Code에서 쓰려면:

```bash
claude mcp add --transport http kipris-plus https://kipris-plus-mcp.<내계정>.workers.dev/mcp/<MCP_ACCESS_TOKEN 값>
```

## 다른 배포 방법

**Docker(Render, Google Cloud Run, Fly.io 등)**: 이 폴더의 `Dockerfile`을 그대로 씁니다. 환경변수 `KIPRIS_API_KEY`, `MCP_ACCESS_TOKEN`을 비밀값으로 넣고, 포트는 `PORT`(기본 8080)를 따릅니다.

**내 PC에서 실행**:

```bash
npm install
KIPRIS_API_KEY=... MCP_ACCESS_TOKEN=... npm start   # http://localhost:8787/mcp/<토큰>
```

claude.ai 커넥터로 쓰려면 Cloudflare Tunnel 등으로 공개 HTTPS 주소가 필요합니다. Claude Code에서는 localhost 주소를 바로 쓸 수 있습니다.

## 개발·테스트

```bash
npm test                                   # 가짜 KIPRIS Plus 서버로 전 도구 종단 테스트 (키·네트워크 불필요)
cp .dev.vars.example .dev.vars && npx wrangler dev --port 8788   # Workers 런타임으로 로컬 실행
EXTERNAL_MCP=http://127.0.0.1:8788 npm test   # 같은 테스트를 Workers 런타임에 대해 실행
                                              # (.dev.vars에 KIPRIS_KIPO_BASE / KIPRIS_OPENAPI_BASE를 가짜 서버 주소로)
```

테스트용 공보 PDF(`test/fixtures/sample-gazette.pdf`)는 비임베드 한글 CID 글꼴을 써서, 내장 CMap 경로까지 확인합니다. `test/fixtures/make-sample-pdf.py`로 다시 만들 수 있습니다.

`unpdf`를 올리면 그 안의 PDF.js 버전에 맞는 `pdfjs-dist`의 `cmaps` 폴더로 `node scripts/build-cmaps.mjs <경로>/cmaps`를 다시 실행하세요(현재 PDF.js 6.5.438).

## 한계와 확인할 점

- **실제 KIPRIS Plus 응답으로는 아직 시험하지 않았습니다.** 작성 환경에서 plus.kipris.or.kr 접속이 막혀 있어, 오퍼레이션 이름·파라미터·응답 태그는 KIPRIS Plus 서비스 명세(공개된 명세 정리본)와 실제 호출 기록에 맞춘 가짜 응답으로 검증했습니다. 키를 받으면 다음 순서로 확인하세요.
  1. `kplus_status` + `test_number` → 키가 통하는지
  2. `kplus_search`에 기준일 넣어 한 번 → `queries`의 `totalCount`가 0이 아닌지
  3. `kplus_biblio`, `kplus_fulltext`(part=link 후 description) 한 번씩
  4. 결과가 비거나 이상하면 `kplus_raw`로 같은 오퍼레이션을 불러 실제 태그 이름을 보고 알려 주세요. 파서는 태그 이름 대소문자와 위치에 너그럽게 만들어 두었습니다.
- `openDate`·`publicationDate` 범위 조건 형식(`YYYYMMDD~YYYYMMDD`)은 명세 기준입니다. 서버 쪽 날짜 재필터가 있어 형식이 달라도 기준일 이후 문헌이 섞이지는 않지만, 결과 수가 줄 수 있습니다.
- KIPRIS의 PDF 다운로드 링크는 시간이 지나면 만료될 수 있습니다. 받을 때마다 새로 호출하세요.
- 해외 문헌 본문은 이 서버 범위가 아닙니다. 패밀리 링크나 EPO OPS MCP를 쓰세요.

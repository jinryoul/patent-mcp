# EPO OPS 특허검색 MCP 서버

EPO Open Patent Services(OPS) v3.2로 전 세계 특허문헌(EP·WO·US·JP·CN·KR 등)을 검색·조회하는 **원격 MCP 서버**입니다.
Claude의 커스텀 커넥터로 등록해 선행기술조사에서 Espacenet·일본 문헌 검색에 씁니다.

- 의존성은 PDF 병합용 `pdf-lib` 하나(순수 JavaScript). 같은 코드가 Cloudflare Workers와 Node 18+(Docker 포함)에서 돌아갑니다.
- MCP Streamable HTTP(무상태, JSON 응답). 주소: `/mcp/<접속토큰>`
- OPS 키는 환경변수로만 받습니다. 코드나 채팅에 넣지 마세요.

## 제공 도구

| 도구 | 하는 일 |
|---|---|
| `ops_search` | CQL 검색. 키워드(`keywords_all`/`keywords_any`), IPC, CPC, 출원인, 국가, 공개일 조건(`published_before` 등)을 주면 CQL을 자동 생성. `cql`로 직접 입력도 가능. 결과별 명칭·출원인·공개일·분류·초록 일부 포함 |
| `ops_biblio` | 서지(공개일, 출원번호·출원일, 우선권, 출원인, 발명자, IPC/CPC, 명칭)와 초록, 심사 인용문헌. 최대 10건 일괄 |
| `ops_fulltext` | 청구항 또는 상세한 설명 본문 (EP·WO 등 일부 국가만. JP·US·KR 본문은 OPS에 대개 없음) |
| `ops_family` | INPADOC 패밀리 구성원(국가별 공개번호·공개일·출원번호) |
| `ops_convert_number` | 번호 형식 변환(original ↔ docdb ↔ epodoc). 일본 번호 정규화에 유용 |
| `ops_pdf` | 공보 원문(스캔 이미지) PDF 내려받기 링크. 전문/도면/첫 쪽, 일부 쪽만도 가능. 구간별 시작 쪽(설명·청구항·도면·조사보고서) 표시 |
| `ops_raw` | 기타 OPS 읽기 요청(법적상태 `legal/`, `equivalents` 등) |
| `ops_status` | 키 설정·토큰 발급 여부, 제한 상태(throttling), 주간 사용량 |

### 검색 예

```
ops_search {
  "keywords_all": "battery separator ceramic",
  "cpc": ["H01M50/409"],
  "countries": ["JP"],
  "published_before": "2023-03-15"
}
→ CQL: ta all "battery separator ceramic" and cpc=H01M50/409 and pn=JP and pd<20230315
```

- `published_before`는 해당일 **미포함**(기준일 이전), `published_on_or_before`는 당일 포함입니다.
- OPS의 `pd`는 문헌의 최초 공개일 기준입니다. 보고서에 쓸 공개일은 `ops_biblio`로 실제 문헌에서 다시 확인하세요.
- 일본 문헌도 영문 초록(PAJ 등)이 색인되어 있어 영문 키워드로 검색됩니다.

## 공보 PDF (`ops_pdf`)

- OPS는 공보 원문을 한 쪽씩만 줍니다. `ops_pdf`가 만든 `download_url`을 열면 서버가 쪽들을 받아 한 PDF로 합쳐 돌려줍니다(최대 150쪽, 넘으면 `pages`로 나눠 받기).
- 링크는 문헌·종류·쪽 범위별로 서명되어 있고 7일 뒤 만료됩니다. 접속 토큰은 링크에 들어가지 않습니다. 서명 키는 `PDF_SIGNING_KEY`입니다(없으면 `MCP_ACCESS_TOKEN`, 그것도 없으면 `OPS_CONSUMER_SECRET`). 서명 키를 바꾸면 이전 링크는 모두 무효가 됩니다. `PDF_SIGNING_KEY`를 따로 넣어 두면 접속 토큰을 바꿔도 이미 만든 링크는 그대로 열립니다.
- 스캔 이미지라 PDF 안의 글자는 검색되지 않습니다. 텍스트가 필요하면 `ops_fulltext`(EP·WO 등)를 쓰세요.
- 쪽마다 OPS 사용량이 듭니다(보통 한 쪽 수십~수백 KB).

## 사용자용: 본인 OPS 키로 커넥터 등록하기

각자 자기 OPS 키를 보내면 접속 토큰 없이 쓸 수 있고, 사용량(주당 4GB)도 각자 키에서 빠집니다. 서버는 키를 저장하지 않으며, 오류 문구에서도 키를 `***`로 가립니다.

1. https://developers.epo.org 에서 가입 → My Apps에서 앱 추가 → Consumer Key와 Consumer Secret 확인
2. 커넥터 등록(둘 중 하나)
   - **API 키 방식(권장, Claude)**: URL `https://epo-ops-mcp.<계정>.workers.dev/mcp`, 로그인 방식 **API 키**, API 키 칸에 `<Consumer Key>:<Consumer Secret>`(가운데 콜론), 전송 방식 **Authorization: Bearer**. 사용자 지정 헤더 승인이 필요 없습니다.
   - 다른 헤더도 받습니다: `X-API-Key: <Key>:<Secret>`, 또는 `X-OPS-Key`·`X-OPS-Secret`(Claude에서는 이 이름이 승인되지 않아 쓸 수 없음).
   - **주소 방식(헤더 칸이 없을 때, ChatGPT 등)**: `https://epo-ops-mcp.<계정>.workers.dev/mcp?ops_key=<Key>&ops_secret=<Secret>`. 키가 접속 기록에 남을 수 있어 헤더 방식을 권합니다.
3. 대화에서 `ops_status`를 불러 `keySource: 본인 키`, `tokenOk: true`인지 확인

`ops_pdf` 링크도 본인 키로 만든 경우 본인 사용량에서 차감됩니다(키는 암호화되어 링크에 들어가고, 주소로는 읽을 수 없음).

### 운영자 설정

- 키 없이 접속하면 `MCP_ACCESS_TOKEN`이 맞을 때만 서버 키(`OPS_CONSUMER_KEY`/`SECRET`)를 씁니다.
- `USER_KEYS`: `open`(기본, 본인 키는 토큰 불필요) | `token`(본인 키도 토큰 필요) | `off`(본인 키 무시)
- `RATE_LIMIT_PER_MIN`: 키(또는 IP)당 분당 요청 수, 기본 120(인스턴스별). 인스턴스 공통 제한은 `wrangler.toml`의 Workers Rate Limiting 바인딩 `RATE_LIMITER`로 켜져 있으며(분당 120회, Cloudflare 위치별 집계), 한도를 바꾸려면 두 값을 함께 고쳐 다시 배포합니다.

## 내장 처리

- **토큰**: OAuth2 client credentials(`/3.2/auth/accesstoken`)로 발급, 만료 1분 전 갱신, 만료·무효 응답을 받으면 한 번 재발급 후 재시도.
- **사용량 제한**: 응답 헤더 `X-Throttling-Control`을 읽어 서비스별 상태가 yellow/red/black이면 다음 요청 전 대기. 403 RobotDetected·429·503이면 `Retry-After` 또는 지수 백오프로 최대 3회 재시도. 주간 한도 초과는 즉시 알림.
- 각 도구 결과 끝에 `_opsUsage`(제한 상태, 주간 사용 MB)를 붙여 줍니다. 무료 한도는 주당 4GB입니다.

---

## 1. OPS 키 발급

1. https://developers.epo.org 에서 **Register** → OPS 전용 계정 생성(다른 EPO 계정과 별개). 무료 사용이면 대금 정보는 비워 둡니다.
2. 메일로 활성화 후 로그인 → **My Apps** → 앱 추가.
3. 앱의 **Consumer Key**와 **Consumer Secret**을 확인합니다. 이 두 값은 아래 배포 단계에서 비밀값으로만 넣습니다.

## 2. 배포: Cloudflare Workers (권장, 무료)

필요한 것: Cloudflare 무료 계정, PC에 Node.js 18 이상.

```bash
# 이 폴더(epo-ops-mcp)에서
npx wrangler login                 # 브라우저에서 Cloudflare 로그인
npx wrangler deploy                # 배포. 끝에 https://epo-ops-mcp.<내계정>.workers.dev 주소가 나옴

# 비밀값 3개 등록 (값은 프롬프트에 붙여넣기. 화면·파일에 남지 않음)
npx wrangler secret put OPS_CONSUMER_KEY
npx wrangler secret put OPS_CONSUMER_SECRET
npx wrangler secret put MCP_ACCESS_TOKEN
```

`MCP_ACCESS_TOKEN`은 커넥터 주소를 아는 사람만 쓸 수 있게 하는 긴 무작위 문자열입니다. 아래 명령으로 만들 수 있습니다.

```bash
node -e "console.log(crypto.randomUUID().replace(/-/g,'') + crypto.randomUUID().replace(/-/g,''))"
```

확인: 브라우저에서 `https://epo-ops-mcp.<내계정>.workers.dev/health` → `"opsCredentialsConfigured": true`

## 3. Claude에 커스텀 커넥터로 등록

1. claude.ai → **Customize > Connectors** → **Add custom connector**
   (Team/Enterprise는 소유자가 **Organization settings > Connectors**에서 추가)
2. 이름: `EPO OPS`
3. URL: `https://epo-ops-mcp.<내계정>.workers.dev/mcp/<MCP_ACCESS_TOKEN 값>`
4. 인증: OAuth 정보는 비워 둡니다(**No sign-in**).
   - 대화상자에 **Request headers**가 보이면, URL을 `.../mcp`로 하고 헤더 `authorization` = `Bearer <MCP_ACCESS_TOKEN 값>`으로 넣는 방식도 됩니다.
5. **Add** → 대화에서 + 버튼 > Connectors로 켜고, "ops_status 실행해줘"로 연결을 확인합니다.

Claude Code에서 쓰려면:

```bash
claude mcp add --transport http epo-ops https://epo-ops-mcp.<내계정>.workers.dev/mcp/<MCP_ACCESS_TOKEN 값>
```

## 다른 배포 방법

**Docker(Render, Google Cloud Run, Fly.io 등)**: 이 폴더의 `Dockerfile`을 그대로 씁니다. 서비스 환경변수에 `OPS_CONSUMER_KEY`, `OPS_CONSUMER_SECRET`, `MCP_ACCESS_TOKEN`을 비밀값으로 넣고, 포트는 `PORT`(기본 8080)를 따릅니다. 무료 등급이 잠드는 서비스는 첫 호출이 느려 실패할 수 있습니다.

**내 PC에서 실행**:

```bash
OPS_CONSUMER_KEY=... OPS_CONSUMER_SECRET=... MCP_ACCESS_TOKEN=... npm start   # http://localhost:8787/mcp/<토큰>
```

claude.ai 커넥터로 쓰려면 Cloudflare Tunnel 등으로 공개 HTTPS 주소가 필요합니다. Claude Code에서는 localhost 주소를 바로 쓸 수 있습니다.

## 개발·테스트

```bash
npm test          # 가짜 OPS 서버로 전 도구 종단 테스트 (키·네트워크 불필요)
npx wrangler dev  # Workers 런타임으로 로컬 실행 (.dev.vars.example을 .dev.vars로 복사해 값 입력)
```

## 한계

- 본문(청구항·설명)은 OPS가 제공하는 국가만 됩니다. JP·US·KR은 서지·초록·패밀리까지만 받고, 본문은 패밀리의 EP/WO 문헌이나 원문 사이트에서 확인하세요.
- 검색은 한 번에 100건, 전체 2000위까지입니다(OPS 제한).
- 비특허문헌은 OPS 검색 대상이 아닙니다(심사 인용문헌 목록의 NPL 표시는 `ops_biblio`에 나옴).
- 실제 OPS 응답으로는 아직 시험하지 않았습니다(작성 환경에서 ops.epo.org 접속 불가). 응답 구조는 OPS 3.2 JSON 형식에 맞춘 가짜 응답으로 검증했습니다. 키 발급 후 `ops_status`와 검색 한 번으로 확인하세요.

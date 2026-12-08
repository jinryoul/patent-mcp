# patent-mcp

선행기술조사용 원격 MCP 서버 두 개를 담은 저장소입니다.

| 폴더 | 용도 | Cloudflare Worker 이름 (wrangler.toml) |
|---|---|---|
| `kipris-plus-mcp/` | KIPRIS Plus (한국 특허 검색·공보 전문·심사이력) | `kipris-plus-mcp` |
| `epo-ops-mcp/` | EPO OPS (유럽·해외 특허 검색) | `epo-ops-mcp` |

Cloudflare Workers Builds에서 Worker마다 Root directory를 위 폴더로 지정합니다.
Worker 이름은 각 폴더 `wrangler.toml`의 `name`과 같아야 빌드가 통과합니다.
비밀값(API 키, MCP_ACCESS_TOKEN)은 저장소에 넣지 말고 Cloudflare 대시보드의 Variables and Secrets에 넣습니다.
자세한 내용은 각 폴더의 README.md를 보세요.

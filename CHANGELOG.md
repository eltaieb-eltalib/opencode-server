# Changelog

All notable changes to this project are documented here.

## [1.1.0] — 2026-12-19

### Changed
- **No Bun or `.exe` needed.** The OpenCode gate transport now runs entirely inside
  Node.js: `bun-tls-fetch.mjs` is a ~14 KB pure-Node HTTPS client (built-in
  `node:https`/`tls`/`net`/`zlib` only) that presents Bun's TLS cipher-suite list in
  Bun's order, ALPN `http/1.1` and Bun's default request headers, decompresses
  gzip/deflate/br/zstd, follows redirects and supports HTTP/HTTPS proxies via CONNECT.
  OpenCode's gateway accepts its requests exactly like Bun's fetch.
- Removed the Bun fetch helper process, `bun-fetch-helper.mjs`, the `bun.exe` runtime
  requirement, Bun runtime discovery and the `OPENCODE_BUN_BIN` / `BUN_BIN` overrides.
  Requirements are now just Node.js 18+ with zero npm dependencies.
- Documentation, in-app guides, `.env.example` and security notes updated for the
  pure-Node transport.

## [1.0.0] — 2026-12-19

First public release.

### Gateway
- Single-file Node.js HTTP gateway (`server.mjs`, no npm dependencies) on `127.0.0.1:28910`
  with automatic port fallback and `runtime.json` discovery.
- OpenAI-compatible `POST /v1/chat/completions` and model catalog `GET /v1/models`.
- Anthropic Messages API `POST /v1/messages` (native + translated providers) and local
  `POST /v1/messages/count_tokens`, so Claude Code and other Anthropic clients work.
- Observability/control endpoints: `GET /health`, `GET /v1/providers`,
  `POST /admin/reload`, plus English/Arabic HTML guides at `/doc` and `/doc/ar`.
- Provider configuration in `providers.json` with hot reload; secrets in `.env`.

### Routing and reliability
- Tolerant model resolution: exact id → `provider/model` or `provider:model` →
  case-insensitive → punctuation-insensitive → fuzzy match; OpenAI and `claude-*`
  aliases map to `aliasTarget`.
- Multi-provider failover on retryable upstream statuses
  (`401, 402, 403, 404, 408, 409, 429, 5xx`).
- Per-provider cooldown after `429`/`503` with `Retry-After`: fast local `429` until the
  window expires, visible in `/health` and `/v1/providers`.
- Empty-stream recovery: if an upstream streams only `data: [DONE]`, the request is
  retried once without streaming and replayed as SSE; plain-JSON replies to streaming
  requests are replayed as SSE too.
- Background catalog cache (5 min TTL, 60 s negative cache) that never blocks a request,
  with a bounded wait only for unknown model names.
- First-byte timeout (`OPENCODE_CONNECT_TIMEOUT_MS`, default 45 s) and low-latency SSE:
  immediate header flush, `TCP_NODELAY`, backpressure-aware writes, `: ping` heartbeat.

### OpenCode free tier
- `"gate": "opencode"` transport: OpenCode CLI headers and session ids, `<env>` system
  block, genuine captured tool definitions from `opencode-gate.json`, tool aliasing and
  filtering, and always-stream upstream calls with aggregation for non-streaming clients.
- Bun-compatible TLS transport (`bun-tls-fetch.mjs`) with Bun's cipher-suite order,
  ALPN `http/1.1` and default headers; native Bun fetch is still used if the gateway
  itself is launched under Bun. (Replaced in 1.1.0: the original 1.0.0 release spawned
  a Bun helper process and needed a Bun runtime.)

### Networking
- Upstream HTTP/HTTPS proxy support on the command line (`--proxy`) or via
  `OPENCODE_PROXY`, applied to every upstream request, with credentials never logged.

### Tooling and docs
- Windows launchers: `start-server.cmd`, `start-hidden.vbs`, `restart.cmd`, `reload.cmd`,
  and `claude-code.cmd` / `claude-code.ps1`.
- Documentation: `README.md`, `INTEGRATIONS.md`, `docs/API.md`, `docs/ARCHITECTURE.md`,
  `SECURITY.md`, bilingual in-app guides, `.env.example`, MIT license.
- `.gitignore` excludes `.env`, logs and `runtime.json`.

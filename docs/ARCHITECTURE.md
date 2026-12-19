# Architecture

`opencode-server` is a single-process HTTP gateway written in plain Node.js (no npm
dependencies). It exposes OpenAI-compatible and Anthropic-compatible APIs on
`127.0.0.1` and forwards each request to one of the configured upstream providers,
handling model routing, protocol translation, streaming, retries and failover.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                              Client applications                             │
│   OpenAI SDKs · Puter · Claude Code · curl · browser apps (CORS enabled)    │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │  http://127.0.0.1:28910/v1/...
                                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                         server.mjs  (Node.js process)                        │
│                                                                              │
│  HTTP layer ──► router / model resolution ──► provider attempt loop          │
│  (/health,      (aliases, provider/model,      (cooldown check, timeout,    │
│   /v1/models,    exact/case/punctuation/        failover on 401/402/403/404/ │
│   /v1/chat/…,    fuzzy matching)                408/409/429/5xx)             │
│   /v1/messages,                                       │                      │
│   /v1/providers,                                      ├──► plain provider   │
│   /admin/reload,                                      │    (Node fetch or   │
│   /doc, /doc/ar)                                      │     proxy helper)   │
│                                                       │                      │
│  SSE writer ◄── stream filter / Anthropic translator ◄┴──► gated provider   │
│  (flush, heartbeat, empty-stream recovery)                 (OpenCode gate)  │
└───────────────────────────────────────────────┬──────────────────────────────┘
                                                │  POST /fetch (JSON)
                                                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│              Bun fetch helper  (bun-fetch-helper.mjs under Bun)              │
│  persistent child process on 127.0.0.1:<random port>; performs the real     │
│  upstream fetch with Bun's TLS/HTTP fingerprint and optional HTTP proxy.     │
│  Auto-starts with the gateway and exits when the gateway exits.              │
└──────────────────────────────────────────────────────────────────────────────┘
```

## Files

| File | Role |
|---|---|
| `server.mjs` | The whole gateway: config loading, catalogs, routing, gate transport, protocol translation, streaming, failover, HTTP server. |
| `bun-fetch-helper.mjs` | Tiny Bun HTTP server used as a fetch bridge (`POST /fetch` → `fetch()`). |
| `opencode-gate.json` | Captured OpenCode CLI project id and genuine tool definitions used by the gate transport. |
| `providers.json` | Providers, their endpoints, credentials source (`apiKeyEnv`), model lists and feature flags. |
| `.env` | Local secrets and overrides (never committed). `.env.example` is the committed template. |
| `integrations.html`, `integrations-ar.html` | Bilingual integration guides served at `/doc` and `/doc/ar`. |
| Windows launchers | `start-server.cmd`, `start-hidden.vbs`, `restart.cmd`, `reload.cmd`, `claude-code.cmd`, `claude-code.ps1`. |
| `runtime.json`, `server.log`, `server.err.log` | Runtime state and logs (generated, never committed). |

## Request lifecycle (`POST /v1/chat/completions`)

1. **Parse and validate.** The body is read and parsed as JSON; invalid JSON returns
   `400`. `OPTIONS` requests get an empty CORS response. All responses carry permissive
   CORS headers.
2. **Resolve the model** (`resolveRoute`), in order:
   - empty model → `aliasTarget`;
   - known OpenAI / legacy names (`gpt-4o`, `gpt-4.1`, `gpt-5`, `o1`, `o3-mini`, …) →
     `aliasTarget`;
   - `provider/model` or `provider:model` → that provider, with failover candidates for
     any other provider that lists the same bare model;
   - bare name → default provider first, then any other provider listing it;
     matching goes exact → case-insensitive → punctuation-insensitive;
   - if still unknown, in-flight catalog refreshes are given a short bounded wait
     (`OPENCODE_CATALOG_WAIT_MS`), then the best fuzzy match (similarity ≥ 0.62) is used;
   - `claude[-.]*` names that match nothing are aliased to `aliasTarget` (Claude Code
     background calls);
   - anything else goes to the default provider unchanged so the upstream can return its
     real error.
3. **Attempt loop.** For each candidate provider in order:
   - skip providers with no key loaded;
   - skip providers whose cooldown window is active (local fast `429`);
   - build the upstream body with the resolved model;
   - apply a first-byte timeout (`OPENCODE_CONNECT_TIMEOUT_MS`) linked to the client's
     abort signal;
   - send the request (gated transport or plain provider call);
   - on a non-OK status, record cooldown if `429`/`503` with `Retry-After`; remember the
     last real failure; continue to the next candidate only for retryable statuses
     (`401, 402, 403, 404, 408, 409, 429, 5xx`).
4. **Respond.**
   - If every attempt failed, the last upstream failure is returned verbatim (status,
     body, `Retry-After`, rate-limit headers); network-only failures return `502` with an
     `upstream_error` body.
   - Streaming requests receive SSE (`text/event-stream`) with an immediate header flush,
     `TCP_NODELAY`, backpressure-aware writes, and a `: ping` comment every 10 s.
   - Non-streaming chat requests receive a normal `chat.completion` JSON object. For gated
     providers the SSE stream from upstream is aggregated back into that object.

The Anthropic endpoint (`POST /v1/messages`) follows the same routing, cooldown and
failover logic. Providers marked `"anthropic": "native"` receive the request directly;
providers marked `"anthropic": "translate"` get the request converted to OpenAI chat
format and the reply (JSON or SSE) converted back into Anthropic content blocks/events.
`POST /v1/messages/count_tokens` is answered locally with a token estimate.

## The OpenCode gate transport

OpenCode's free inference endpoint accepts calls only when they look like the real
OpenCode CLI. For providers with `"gate": "opencode"`, `prepareGatePayload` and
`gateFetch` transparently add what is needed:

- **Client identity** — `b3` / `traceparent` tracing headers, generated
  `ses_<12 hex><14 base62>` session ids (`x-opencode-session`,
  `x-opencode-session-id`, `x-session-affinity`, `x-session-id`), the CLI user agent
  and `x-opencode-project` from `opencode-gate.json` (or `gateProject`).
- **Environment block** — an `<env>…</env>` system block appended to the conversation
  (overridable per provider via `gateEnv`).
- **Genuine tool** — one captured OpenCode tool definition (`execute` or `read` from
  `opencode-gate.json`) is injected. Client tools whose names collide with injected
  tools are renamed to a private alias on the way out and mapped back on the way in;
  injected tool calls are filtered out of replies.
- **Always streaming upstream** — gated requests are always sent with `stream: true`.
  Non-streaming clients get the aggregated result; streaming clients get a filtered SSE
  pass-through.
- **Bun fetch fingerprint** — the request is tunnelled through `bun-fetch-helper.mjs`
  running under Bun so the TLS/HTTP fingerprint matches what the gate expects. The
  helper is warmed at startup and selected in this order:
  `OPENCODE_BUN_BIN`/`BUN_BIN` → bundled `bun.exe` (or `bun` on non-Windows) next to
  `server.mjs` → `~/.bun/bin/bun` → `~/.opencode/bin/opencode` → the npm
  `@opencode/cli` binary (run with `BUN_BE_BUN=1`) → `bun`/`opencode` on `PATH`.
  When the gateway itself runs under Bun (`bun server.mjs`), native Bun `fetch` is used
  and no helper is spawned.

The prebuilt `bun.exe` binary is **not stored in this repository**; see the Quick start
section of the [README](../README.md) for how to provide Bun.

### Helper protocol

`bun-fetch-helper.mjs` listens on `127.0.0.1:0` (random port), prints
`BUN_HELPER_READY {"port":…}`, and exposes:

- `GET /health` → `{ "ok": true, "pid": … }`
- `POST /fetch` with `{ url, method, headers, body, proxy? }` → streams the upstream
  response back with status and headers. Hop-by-hop headers are stripped; headers are
  flushed immediately and `TCP_NODELAY` is set for low-latency streaming. If the proxy
  is unreachable it returns `502` with `x-bun-helper-error: 1`.
- The helper polls its parent PID and exits if the gateway disappears.

## Empty-stream recovery

Some upstreams (notably AgentRouter) occasionally answer `stream: true` with a valid SSE
response that contains only `data: [DONE]`. The gateway detects that no usable data
arrived and recovers automatically:

- gated streams: retried once upstream with `stream: false` and replayed to the client as
  a normal SSE stream;
- gated non-streaming requests: an empty aggregated reply is retried once;
- translated/plain providers: streaming requests whose upstream yields nothing are
  retried once with a non-streaming call and replayed as SSE;
- upstreams that reply with plain JSON to a streaming request are replayed as SSE;
- if the retry is also empty, the client receives an explicit error chunk followed by
  `data: [DONE]` instead of a silent blank reply.

## Cooldown (per-provider circuit breaker)

When a provider responds `429` or `503` with a numeric `Retry-After` header, the gateway
stores `cooldownUntil = now + min(Retry-After, 6 h)` on that provider. While the window is
active, requests that would route to it fail fast locally with status `429`, a JSON
`FreeUsageLimitError`-style body and a matching `Retry-After` header — the upstream is
not called. Failover candidates are still tried first. Cooldown state is visible via
`cooldownUntil` and `cooldownRemainingSec` in `GET /health` and `GET /v1/providers`.

## Catalogs and model listing

- Each provider starts with the `models` declared in `providers.json`.
- Providers with `exposeAll: true` refresh their upstream catalog in the background
  every 5 minutes (`CATALOG_TTL`); failed refreshes are cached for 60 seconds
  (`CATALOG_FAIL_TTL`) so a broken endpoint is not retried on every request.
- Providers with `exposeAll: false` never fetch a remote catalog; their declared list is
  authoritative.
- `GET /v1/models` lists `provider/model` for every model and also the bare model name
  when only one provider serves it. Add `?refresh` to force a catalog refresh.
- `POST /admin/reload` re-reads `providers.json` and `.env` live and refreshes catalogs.

## Upstream proxy

With `--proxy <url>` (or `OPENCODE_PROXY`), every upstream call — gated requests, plain
provider calls, Anthropic calls and catalog refreshes — goes through the helper's
`fetch` with the `proxy` option. If the proxy is configured there is no silent direct
fallback. Credentials are kept in the full proxy URL used for requests and are never
written to logs, `runtime.json`, `/health` or `/v1/providers` (those only show
`protocol://host:port` and an `auth` boolean).

## Startup and shutdown

1. `.env` is loaded, CLI arguments and proxy are validated, and providers/aliases are
   built (a missing `.env` is fine; missing provider keys only disable that provider).
2. The HTTP server listens on `127.0.0.1:<preferred port>`; if the port is taken it walks
   upward up to `OPENCODE_SERVER_PORT_TRIES` (default 20) ports.
3. `runtime.json` is written with host, port, pid, preferred port, sanitized proxy and
   URL; `onListening` logs the configuration and warms the Bun helper if any provider
   uses the OpenCode gate.
4. Catalogs refresh in the background. On `SIGINT`/`SIGTERM`/`SIGHUP` or exit, the helper
   is stopped and `runtime.json` is removed if it belongs to this process.

## Source map (`server.mjs`)

| Area | Approx. lines |
|---|---|
| Config loading, CLI args, proxy normalization | 38–129 |
| Provider construction, logging, catalog cache | 131–245 |
| Model similarity, routing and aliases | 247–367 |
| CORS, JSON/SSE helpers, heartbeat, timeout, upstream call | 369–496 |
| Bun helper discovery, spawn, tunnel | 498–674 |
| OpenCode gate transport (headers, payload, tools) | 676–890 |
| Stream piping, aggregation, JSON replay | 890–1003 |
| Token estimate, cooldown | 1005–1057 |
| Anthropic ↔ OpenAI translation | 1059–1305 |
| HTTP request handler (all endpoints) | 1307–1838 |
| Runtime cleanup and startup | 1840–1894 |

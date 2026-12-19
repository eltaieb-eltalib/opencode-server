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
│   /admin/reload,                                      │    (global fetch or │
│   /doc, /doc/ar)                                      │     bunTlsFetch)    │
│                                                       │                      │
│  SSE writer ◄── stream filter / Anthropic translator ◄┴──► gated provider   │
│  (flush, heartbeat, empty-stream recovery)                 (OpenCode gate)  │
│                                                                              │
│  bun-tls-fetch.mjs (same process): HTTPS client with Bun's cipher list,     │
│  ALPN http/1.1, Bun default headers, gzip/deflate/br/zstd, CONNECT proxy.   │
└───────────────────────────────────────────────┬──────────────────────────────┘
                                                │  TLS (Bun-compatible ClientHello)
                                                ▼
                                 OpenCode / provider upstreams
```

## Files

| File | Role |
|---|---|
| `server.mjs` | The whole gateway: config loading, catalogs, routing, gate transport, protocol translation, streaming, failover, HTTP server. |
| `bun-tls-fetch.mjs` | Pure-Node Bun-compatible HTTPS transport (`bunTlsFetch`): Bun cipher list, ALPN `http/1.1`, default headers, decompression, redirects, CONNECT proxy. ~14 KB, zero dependencies. |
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
- **Bun-compatible TLS transport** — the gate only accepts requests whose TLS
  ClientHello carries Bun's cipher-suite list in Bun's order; a stock Node
  `fetch`/`https` sends a different list and is refused with `429 FreeUsageLimitError`.
  Gated requests are sent by `bunTlsFetch` from `bun-tls-fetch.mjs` — a fetch-like
  HTTPS client built on Node's own `node:https`/`tls`/`net`/`zlib` modules (about
  14 KB of plain JavaScript, no binary or helper process). It offers Bun's 17
  cipher suites in Bun's order (with `@SECLEVEL=0` so OpenSSL includes the legacy
  CBC suites), sets ALPN to `http/1.1`, adds Bun's default request headers when the
  caller omitted them (`Accept: */*`, `Accept-Encoding: gzip, deflate, br, zstd`,
  `Connection: keep-alive`), decodes gzip/deflate/br/zstd bodies, follows redirects
  and supports CONNECT-tunnelled proxies. When the gateway itself runs under Bun,
  native Bun `fetch` is used instead. Nothing needs to be installed.

### Bun-compatible TLS details

`bun-tls-fetch.mjs` exports `bunTlsFetch(url, { method, headers, body, signal, proxy })`,
`BUN_CIPHER_LIST` and `BUN_ACCEPT_ENCODING`. It returns a `SimResponse`
(`ok`, `status`, `statusText`, `url`, `headers` with `.get`/`.has`/iteration, an async
iterable `body`, and `text()` / `json()` / `arrayBuffer()`).

- **Cipher list** (Bun 1.4.x order): the three TLS 1.3 suites
  `TLS_AES_128_GCM_SHA256`, `TLS_AES_256_GCM_SHA384`, `TLS_CHACHA20_POLY1305_SHA256`,
  then BoringSSL's TLS 1.2 suites `ECDHE-ECDSA/RSA` AES-GCM/CHACHA20/CBC, `AES-GCM` and
  `AES-CBC`. The resulting JA4 cipher hash matches Bun's (`5b57614c22b0`).
- **Connections**: keep-alive `https.Agent`/`http.Agent` pools per process.
- **Proxy**: for HTTPS targets the client opens a CONNECT tunnel (with Basic
  `Proxy-Authorization` when the proxy URL carries credentials), then performs TLS to
  the target over that socket using the same Bun cipher list. For plain-HTTP targets it
  sends an absolute-form request to the proxy. Proxy failures are surfaced as errors
  (no direct fallback).
- **Abort**: `signal` cancels both the CONNECT/TLS handshake and an in-flight request.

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
provider calls, Anthropic calls and catalog refreshes — is sent through `bunFetchRaw`,
which passes the proxy to `bunTlsFetch` (or to native Bun `fetch` under Bun). If the
proxy is configured there is no silent direct fallback. Credentials are kept in the full
proxy URL used for requests and are never written to logs, `runtime.json`, `/health` or
`/v1/providers` (those only show `protocol://host:port` and an `auth` boolean).

## Startup and shutdown

1. `.env` is loaded, CLI arguments and proxy are validated, and providers/aliases are
   built (a missing `.env` is fine; missing provider keys only disable that provider).
2. The HTTP server listens on `127.0.0.1:<preferred port>`; if the port is taken it walks
   upward up to `OPENCODE_SERVER_PORT_TRIES` (default 20) ports.
3. `runtime.json` is written with host, port, pid, preferred port, sanitized proxy and
   URL; `onListening` logs the configuration and, when a provider uses the OpenCode
   gate, the active gate transport.
4. Catalogs refresh in the background. On `SIGINT`/`SIGTERM`/`SIGHUP` or exit,
   `runtime.json` is removed if it belongs to this process.

## Source map (`server.mjs`)

| Area | Approx. lines |
|---|---|
| Config loading, CLI args, proxy normalization | 1–172 |
| Provider construction, logging, catalog cache | 173–246 |
| Model similarity, routing and aliases | 247–368 |
| CORS, JSON/SSE helpers, heartbeat, timeout, upstream call | 369–497 |
| Bun-compatible TLS transport (`bunFetchRaw`) | 498–513 |
| OpenCode gate transport (headers, payload, tools) | 514–855 |
| Provider cooldown | 856–894 |
| Anthropic ↔ OpenAI translation | 895–1140 |
| HTTP request handler (all endpoints) | 1141–1675 |
| Runtime cleanup and startup | 1676–1719 |

# opencode-server

Local OpenAI-compatible gateway that defaults to **OpenCode Cloud's free models**
(no API key, no AgentRouter needed) and can also route to **AgentRouter** and any other
OpenAI-style provider — without installing opencode or any CLI for your clients.

```
http://127.0.0.1:28910/v1
```

**Documentation:** [Integrations guide](INTEGRATIONS.md) (Puter, Claude Code, SDKs, browser apps) ·
[API reference](docs/API.md) · [Architecture](docs/ARCHITECTURE.md) · [Security policy](SECURITY.md) ·
in-browser guides at [`/doc`](integrations.html) and [`/doc/ar`](integrations-ar.html)

## Quick start

**Requirements:** [Node.js](https://nodejs.org/) 18 or newer (tested on Node 24) and, for the
default free OpenCode provider, a [Bun](https://bun.sh/) runtime (the gateway runs its gate
fetch helper under Bun). The Windows launcher scripts need `wscript`/PowerShell; on Linux and
macOS run `node server.mjs` (or `bun server.mjs`) directly.

1. **Clone the repository**

   ```powershell
   git clone https://github.com/eltaieb-eltalib/opencode-server.git
   cd opencode-server
   ```

2. **Provide the Bun runtime** (only needed for the gated free OpenCode provider)

   The prebuilt `bun.exe` (~110 MB) is **not committed to this repository**. Put a Bun binary
   named `bun.exe` (Windows) or `bun` (Linux/macOS) next to `server.mjs`, or point
   `OPENCODE_BUN_BIN` at any Bun runtime. The server also finds Bun in `~/.bun/bin`, the
   OpenCode CLI's embedded Bun, or on `PATH`. You can also run the whole gateway under Bun
   (`bun server.mjs`): native Bun fetch is then used and no helper is spawned.

   ```powershell
   # Windows example: copy an installed Bun next to server.mjs
   Copy-Item "$env:USERPROFILE\.bun\bin\bun.exe" .\bun.exe
   ```

   Without Bun only the default gated provider is affected; plain providers such as AgentRouter
   still work.

3. **Configure keys** (skip for the free provider)

   ```powershell
   Copy-Item .env.example .env
   ```

   Free OpenCode models need no key. For extra providers, add their keys to `.env`, for example
   `AGENTROUTER_API_KEY=...`. `.env` is git-ignored — never commit it.

4. **Start the server**

   ```powershell
   node server.mjs           # foreground on http://127.0.0.1:28910
   wscript start-hidden.vbs  # or hidden in the background (Windows)
   ```

5. **Verify**

   ```powershell
   Invoke-RestMethod http://127.0.0.1:28910/health
   Invoke-RestMethod http://127.0.0.1:28910/v1/models
   ```

`.env`, `runtime.json`, `server.log`, `server.err.log` and `bun.exe` are local runtime files
and are listed in [`.gitignore`](.gitignore).

## Run

| Action | Command |
|---|---|
| Start hidden (background) | `wscript start-hidden.vbs` |
| Start hidden on a chosen port | `wscript start-hidden.vbs 3000` |
| Start in a console | `start-server.cmd` (optional port / `--proxy`) |
| Start in a console through a proxy | `start-server.cmd --proxy http://1.2.3.4:8080` |
| Start hidden through a proxy | `wscript start-hidden.vbs --proxy user:pass@1.2.3.4:8080` |
| **Restart cleanly** (stop old copies, start hidden, print URL) | `restart.cmd` |
| Reload config without restart | `reload.cmd` |
| Auto-start at login (optional, Windows) | put a shortcut to `start-hidden.vbs` in `shell:startup` |
| Run without the Windows scripts | `node server.mjs [port] [--proxy <url>]` |

Logs: `server.log` (timestamped requests), `server.err.log` (crashes).

### Reading `server.log`

Every request is written twice so you can watch what the server is doing in real time:

```
07:01:30.485Z -> /v1/chat/completions model="agentrouter/deepseek-v4.1-flash" -> agentrouter/deepseek-v4.1-flash stream=yes msgs=1 tools=0
07:01:33.256Z <- /v1/chat/completions [agentrouter/deepseek-v4.1-flash] stream first-token=1144ms total=1452ms frames=18
```

- `->` = request received: model asked for, where it was routed, streaming on/off, message/tool count
- `<-` = request finished: `first-token` (time to first token — the number that matters for perceived
  speed), `total`, and how many SSE frames streamed through
- `stream empty, retrying without stream` / `empty-stream retry recovered` = the upstream returned an
  empty stream and the gateway recovered automatically (see *Empty-stream recovery* below)
- `route: "…" matched "…"` = a model name was resolved fuzzily to a real model id
- Set `OPENCODE_LOG_STREAM=1` in `.env` to also log every single SSE frame with its arrival time.

## Speed: what was slow and what changed

The hot path no longer does any network work except the actual model call:

- **Catalogs are cached and never block a request.** Previously every request could await a
  `/models` fetch from each provider (and a *failing* fetch was retried on every single request,
  adding its full latency each time). Now catalogs are seeded from `providers.json`, refreshed in
  the background every 5 minutes, and failures are negative-cached for 60 s.
  `exposeAll: false` providers (the free OpenCode list) never fetch a catalog at all.
- **The Bun gate helper is started at boot**, not on the first gated request, so the first message
  after a server start is not seconds slower than the rest.
- **Streams flush immediately**: response headers are flushed before the first token, `TCP_NODELAY`
  is set on the client socket, and frames are written with backpressure handling. A `: ping` SSE
  comment is sent every 10 s while waiting for the first token so nothing times out silently.
- **No deep-cloning of conversations** for the gate (`prepareGatePayload` is now shallow).
- **First-byte timeout** (`OPENCODE_CONNECT_TIMEOUT_MS`, default 45000): a dead upstream fails over
  instead of hanging a request for minutes.

### Empty-stream recovery (fixes "no streaming" / blank replies)

AgentRouter (and occasionally other gateways) answers `stream: true` with a valid-looking
`text/event-stream` that contains **only `data: [DONE]`** — no content at all. Measured on this
machine: about half of streaming requests. Clients saw an empty answer (or nothing until a retry).

The gateway now detects that nothing but `[DONE]` arrived, and automatically repeats the call once
with `stream: false` on the same provider, then replays the result as a normal SSE stream. The
client just sees the answer arrive, typically ~1–3 s later. If the non-streaming call also comes
back empty, the client receives an explicit error chunk instead of a blank response.

The same recovery exists for non-streaming requests and for the gated (free-model) provider, and
for upstreams that ignore `stream: true` and reply with plain JSON.

### Tolerant model names

Clients sometimes send a display label instead of a model id (e.g. Puter's
`DeepSeek V4.1 Flash 1214 Free`). Routing tries, in order: exact id → `provider/id` prefix →
case-insensitive → punctuation-insensitive → best fuzzy match (logged as `route: … matched …`).
So `DeepSeek V4.1 Flash 1214 Free` now resolves to `opencode/deepseek-v4.1-flash-free` instead of
failing upstream.

### Tunables (`.env` or environment)

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_CONNECT_TIMEOUT_MS` | `45000` | max wait for upstream response headers before failing over |
| `OPENCODE_CATALOG_WAIT_MS` | `1200` | max wait for a catalog refresh when a model name is unknown |
| `OPENCODE_LOG_STREAM` | off | `1` logs every SSE frame with arrival time |
| `OPENCODE_SERVER_PORT` | `28910` | preferred port |
| `OPENCODE_PROXY` | – | upstream proxy when `--proxy` is not passed |

## Ports

Preferred port is **28910**. If it is already taken, the server walks upward
(28911, 28912, … up to 20 tries) instead of failing, then records the port it
actually got in `runtime.json`:

```json
{ "host": "127.0.0.1", "port": 28911, "pid": 14948, "preferredPort": 28910, "proxy": null, "url": "http://127.0.0.1:28911" }
```

Ways to choose the port, highest priority first:

1. CLI argument — `node server.mjs 3000`
2. `OPENCODE_SERVER_PORT` in `.env`
3. default `28910`

`GET /health` always reports the live port, `reload.cmd` reads it from
`runtime.json`, and `start-hidden.vbs` refuses to launch a second copy if a
`server.mjs` node process is already running.

## Upstream proxy

Route every upstream request (OpenCode free gate, AgentRouter, other providers,
model catalogs) through an HTTP/HTTPS proxy to change the egress IP:

```powershell
start-server.cmd --proxy http://1.2.3.4:8080
start-server.cmd 3000 --proxy user:pass@1.2.3.4:8080
wscript start-hidden.vbs --proxy http://1.2.3.4:8080
node server.mjs --proxy=1.2.3.4:8080
```

- `--proxy <url>` / `--proxy=<url>` uses an `http://` or `https://` proxy. A
  scheme-less `IP:PORT` becomes `http://IP:PORT`; URL credentials
  (`user:pass@host:port`) are supported.
- Precedence: CLI `--proxy` → `OPENCODE_PROXY` (environment or `.env`) → direct.
  `--proxy direct` (also `off`/`none`) forces direct and ignores `OPENCODE_PROXY`.
- The local listener stays `127.0.0.1:28910`; only upstream egress changes. Gated
  free-model calls (Bun fetch helper) and keyed/native providers all use the proxy,
  and nothing falls back to direct if the proxy is unreachable.
- Credentials are never logged: startup logs, `runtime.json`, `GET /health`, and
  `GET /v1/providers` show only the sanitized `protocol://host:port` (plus
  `auth: true/false`).
- Restart the server to change the proxy (`reload.cmd` only reloads providers and
  keys). OpenCode's free limit is counted per egress IP, so a proxy with a
  different exit IP gets a different quota bucket.

`GET /health` reports the active proxy:

```json
"proxy": { "enabled": true, "url": "http://1.2.3.4:8080", "auth": false }
```

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | liveness, active proxy, providers, gate mode, key status, cooldown windows |
| GET | `/v1/models` | merged catalog from all providers (`provider/model` and bare names) |
| POST | `/v1/chat/completions` | OpenAI-style chat, streaming supported |
| POST | `/v1/messages` | Anthropic Messages API — Claude Code, streaming supported |
| POST | `/v1/messages/count_tokens` | local token estimate (upstreams have no such endpoint) |
| GET | `/v1/providers` | active proxy + configured providers with `gate`/`anthropic`/cooldown info (keys never shown) |
| GET | `/doc` | integration guide (English), served from `integrations.html` |
| GET | `/doc/ar` | Arabic (RTL) integration guide, served from `integrations-ar.html` |
| POST | `/admin/reload` | re-read `providers.json` + `.env` live |

## Free OpenCode Cloud models (default)

`providers.json` sets `"defaultProvider": "opencode"` and
`"aliasTarget": "opencode/deepseek-v4.1-flash-free"`. Use them like any other model:

```
base_url: http://127.0.0.1:28910/v1
api_key:  anything            (free models need no key; other providers' keys come from .env)
model:    deepseek-v4.1-flash-free   or   opencode/deepseek-v4.1-flash-free
```

The free catalog is static in `providers.json` (10 models: `deepseek-v4.1-flash-free`,
`mimo-v2.6-flash-free`, `iceman-free`, `nemotron-3.5-super-vl-free`, `jev-1.13-free`,
`nemotron-3.5-lightning-free`, `hy4-flash-free`, `subq-savant-1.4-free`,
`muse-ember-1.1-free`, `flint-v1.1-free`); `/v1/models` lists both prefixed and bare names.

### How the OpenCode gate works

OpenCode's free inference endpoint is not a plain OpenAI endpoint — it only accepts
requests that look like the real OpenCode CLI:

- OpenCode's client headers (`Authorization: Bearer public`,
  `User-Agent: opencode/latest/2.2.3/cli`, `b3`/`traceparent`, project + session headers)
  and real-format timestamp-prefixed `ses_…` session IDs;
- a system message containing an `<env>` block (appended automatically at the end);
- a genuine captured OpenCode tool definition (stored in `opencode-gate.json`);
- Bun's fetch/TLS fingerprint, and upstream `stream: true` only.

The gateway transparently handles all of this for the provider marked `"gate": "opencode"`:

- **Bun fetch helper** — Node's fetch is rejected by the gate, so for gated providers the
  gateway spawns `bun-fetch-helper.mjs` under a Bun runtime and tunnels upstream requests
  through it. A standalone **`bun.exe`** (Bun 1.4.4, ~110 MB) placed next to `server.mjs`
  is used automatically — no install, no AppData/temp/PATH dependency, no opencode needed.
  The binary is **not committed to this repository** (see [Quick start](#quick-start));
  download Bun from <https://bun.sh> or reuse an existing install. Runner lookup order:
  `OPENCODE_BUN_BIN` / `BUN_BIN` override → bundled `bun.exe`/`bun` next to
  `server.mjs` → `~/.bun/bin/bun.exe` → `~/.opencode/bin/opencode.exe` → the npm OpenCode
  CLI's embedded Bun (`%APPDATA%\npm\node_modules\@opencode\cli\bin\opencode.exe`, run with
  `BUN_BE_BUN=1`) → `bun.exe`/`opencode.exe` on `PATH`. If the gateway itself runs under
  Bun (`bun.exe server.mjs`), native Bun fetch is used and no helper is spawned. The
  helper is started and warmed when the gateway boots, listens on a random localhost port, and
  exits with the gateway; startup logs the chosen runner (`gate transport: … runner bun: …\bun.exe`).
  **Clients need nothing installed**, and the gateway only needs a Bun runtime available
  in its own folder or on the machine (nothing else from the OpenCode CLI is used).
- **Non-streaming clients** — upstream is always called with `stream: true`; the gateway
  aggregates the SSE stream into a normal `chat.completion` JSON response.
- **Tool handling** — the injected gate tool is filtered out of responses. If a client
  defines its own tool named `execute` or `read`, the gateway exposes it upstream under a
  private alias and maps the name back, so client tool calls work normally.
- **Streaming** — gated SSE streams are passed through after filtering injected tool calls.

Optional provider fields for the gate: `gate: "opencode"`, `gateProject` (defaults to the
project id in `opencode-gate.json`), `gateEnv` (custom `<env>…</env>` block; defaults to the
Windows env block in `server.mjs`). Put `OPENCODE_BUN_BIN` in `.env` or the environment only
if you want to override the Bun runtime; it is not needed for normal use.

### Rate limits and cooldown

When a provider answers `429` or `503` with `Retry-After`, the server remembers the window
and fails fast locally with a `429` + matching `Retry-After` until it expires — no upstream
calls are made during cooldown. `GET /health` and `GET /v1/providers` report
`cooldownUntil` and `cooldownRemainingSec` per provider.

## Claude Code

```powershell
$env:ANTHROPIC_BASE_URL   = "http://127.0.0.1:28910"
$env:ANTHROPIC_AUTH_TOKEN = "local"
$env:ANTHROPIC_MODEL      = "deepseek-v4.1-flash-free"

claude -p "Reply with exactly: PONG" --model claude-sonnet-4-5
```

Or skip the env vars entirely:

```powershell
.\claude-code.cmd -p "Reply with exactly: PONG" --model claude-sonnet-4-5
```

`claude-code.cmd` reads the live port from `runtime.json`, checks the server is up, and
forwards every argument to `claude`.

The base URL has **no** `/v1` — Claude Code appends `/v1/messages` itself. `claude-*`
model names are aliased to `aliasTarget` (`opencode/deepseek-v4.1-flash-free` by default).
To use AgentRouter explicitly, pass `--model agentrouter/deepseek-v4.1-flash` (or set
`ANTHROPIC_MODEL=agentrouter/deepseek-v4.1-flash`). Model-name warnings from Claude Code
are cosmetic.

The free OpenCode provider is marked `"anthropic": "translate"`: Anthropic requests are
converted to OpenAI `/chat/completions` (system, images, tools, tool results) and the
gated reply/SSE is converted back to Anthropic content blocks and events. AgentRouter
speaks Anthropic natively. Use from any OpenAI client:

```
base_url: http://127.0.0.1:28910/v1
api_key:  anything            (the real key is injected from .env for keyed providers)
model:    deepseek-v4.1-flash-free            (free, default)
          agentrouter/deepseek-v4.1-flash     (AgentRouter, needs key in .env)
```

## Adding a provider (3 steps)

1. **Add the key** to `.env` (skip for free/keyless providers):

   ```ini
   AGENTROUTER_API_KEY=sk-...
   ```

2. **Declare the provider** in `providers.json`:

   ```json
   {
     "defaultProvider": "opencode",
     "aliasTarget": "opencode/deepseek-v4.1-flash-free",
     "providers": {
       "opencode": {
         "name": "OpenCode Cloud (free, no key)",
         "baseURL": "https://opencode.ai/inference",
         "modelsPath": "/v1/models",
         "chatPath": "/openai/v1/chat/completions",
         "apiKey": "public",
         "userAgent": "opencode/latest/2.2.3/cli",
         "gate": "opencode",
         "headers": { "x-opencode-client": "cli" },
         "anthropic": "translate",
         "exposeAll": false,
         "models": ["deepseek-v4.1-flash-free", "mimo-v2.6-flash-free"]
       },
       "agentrouter": {
         "name": "AgentRouter",
         "baseURL": "https://agentrouter.org/v1",
         "apiKeyEnv": "AGENTROUTER_API_KEY",
         "userAgent": "claude-cli/2.0.14 (external, cli)",
         "anthropic": "native",
         "exposeAll": true,
         "models": ["deepseek-v4.1-flash"]
       }
     }
   }
   ```

3. **Reload:** run `reload.cmd` (or `POST /admin/reload`).

New models appear at `/v1/models` as `provider/model` immediately — no restart, no code change.

### Provider fields

| Field | Meaning |
|---|---|
| `baseURL` | OpenAI-style base, e.g. `https://host/v1` |
| `apiKeyEnv` | name of the variable in `.env` (or set `apiKey` directly) |
| `modelsPath` / `chatPath` / `messagesPath` | override paths, default `/models`, `/chat/completions`, `/messages` |
| `userAgent` | UA sent upstream — some gateways whitelist clients |
| `headers` | extra static headers, e.g. `{"X-Title":"opencode-server"}` |
| `models` | curated list; always exposed, even if the upstream catalog is incomplete |
| `exposeAll` | `true` (default) merges the upstream catalog; `false` exposes only `models` |
| `anthropic` | `native` (provider speaks `/v1/messages`) or `translate` (convert to `/chat/completions`) — gives Claude Code access to any provider |
| `gate` | `"opencode"` enables the OpenCode free-tier transport (Bun fetch helper, CLI headers, env block, injected genuine tool) |
| `gateProject` | project header for the gate; defaults to the id in `opencode-gate.json` |
| `gateEnv` | custom `<env>…</env>` system block for the gate; defaults to the local Windows block |
| `enabled` | set `false` to keep a provider configured but off |

## Routing rules

1. `provider/model` or `provider:model` → that provider, with failover to any other
   provider that serves the same bare model name.
2. Bare `model` → the default provider if it lists it, otherwise the first provider that does.
3. Common OpenAI names (`gpt-4o`, `gpt-4.1`, `gpt-5`, `o1`, `o3-mini`, …) and
   `claude-*` names → `aliasTarget` (`opencode/deepseek-v4.1-flash-free` by default).
4. Anything unknown → the default provider, unchanged.

Failover covers `401/402/403/404/408/409/429/5xx`, so an exhausted quota on one
provider falls through to another that serves the same model. If every provider
fails, the last upstream status and body are passed through unchanged (including
`Retry-After`). Upstream `429`/`503` responses with `Retry-After` also start the
provider cooldown described above.

## Notes

- Free OpenCode models need no key and no AgentRouter account. AgentRouter rejects
  requests from unknown clients (`401 unauthorized client detected`); it accepts
  `claude-cli/*` and `opencode/*` user agents, which is why `userAgent` is set.
- **Self-contained runtime** — put a standalone Bun binary (`bun.exe`, or `bun` on
  Linux/macOS) beside `server.mjs` and it is preferred over anything in AppData, temp or
  PATH. The binary is not stored in this repository; the only external requirements are
  Node.js to run `server.mjs` and Bun for the gated free provider (plus `wscript` for the
  Windows background launcher). Copy the whole folder to move the gateway; delete nothing
  inside it.
- The OpenCode gate is strict: requests must use Bun fetch and carry OpenCode's
  headers/session/env/genuine-tool shape. That is all handled inside the gateway
  (see `opencode-gate.json`, `bun-fetch-helper.mjs`, and the Bun runtime); clients stay
  plain OpenAI or Anthropic clients.
- Model names are not guessed: if a model 404s or 503s upstream, the provider simply
  does not serve it on your plan. The server forwards the real error message.
- `.env` holds live keys — do not commit or share it (it is listed in `.gitignore`).
  See [SECURITY.md](SECURITY.md).

## Documentation

| Document | Contents |
|---|---|
| [`README.md`](README.md) | This file — setup, endpoints, routing, gate, proxy, providers |
| [`INTEGRATIONS.md`](INTEGRATIONS.md) | Step-by-step setup for Puter, Claude Code, Python/Node SDKs, curl, browser apps, troubleshooting |
| [`docs/API.md`](docs/API.md) | HTTP API reference: every endpoint, payloads, streaming, errors |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Internals: request lifecycle, gate transport, helper protocol, streaming, recovery, cooldown, source map |
| [`SECURITY.md`](SECURITY.md) | Secret handling, network exposure, reporting vulnerabilities |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history |
| `/doc` and `/doc/ar` | The integration guide served by the running server (English / Arabic RTL) |

## License

[MIT](LICENSE) © 2026 Eltaieb Mohammed

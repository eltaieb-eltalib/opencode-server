# Using opencode-server with Puter, Claude Code and other agents

A practical guide to pointing clients at the local gateway at
`http://127.0.0.1:28910/v1` — free **OpenCode Cloud** models work out of the box
(no API key, no AgentRouter account), **AgentRouter** stays available as an optional
provider, and nothing extra has to be installed for your clients.

- [1. What this server is](#1-what-this-server-is)
- [2. The connection basics](#2-the-connection-basics)
- [3. Puter](#3-puter)
- [4. Claude Code](#4-claude-code)
- [5. Other agents and tools](#5-other-agents-and-tools)
- [6. Websites and browser apps](#6-websites-and-browser-apps)
- [7. Ports and background running](#7-ports-and-background-running)
- [8. Adding models and providers](#8-adding-models-and-providers)
- [9. Troubleshooting](#9-troubleshooting)
- [10. File map](#10-file-map)

---

## 1. What this server is

It is a small Node.js process that pretends to be an OpenAI API (and an Anthropic
Messages API) and forwards requests to one or more real providers. The default
provider is **OpenCode Cloud's free models**, which need no key; **AgentRouter**
and any other OpenAI-style provider can be added alongside it.

```
Client (Puter / Cline / SDK / Claude Code / curl)
        │  OpenAI or Anthropic format
        ▼
http://127.0.0.1:28910/v1      ← this server
        │  provider format + key / gate shape + accepted User-Agent
        ▼
opencode.ai/inference (free, gated — via built-in Bun-compatible TLS)
agentrouter.org/v1    (optional, key from .env)
```

What it takes care of that a plain "base URL swap" cannot:

1. **Key injection** — clients send any dummy key; real keys never leave `.env`.
   The free OpenCode provider needs no key at all (`apiKey: "public"`).
2. **Client fingerprinting / the OpenCode gate** — AgentRouter rejects unknown
   clients with `401 unauthorized client detected`, so the server sends an accepted
   `User-Agent` (`claude-cli/…`). OpenCode's free endpoint is stricter: it requires
   OpenCode CLI headers, a timestamp-prefixed `ses_…` session ID, an `<env>` system
   block, a genuine captured OpenCode tool definition, `stream: true`, and Bun's
   fetch/TLS fingerprint. The server adds all of that transparently for providers
   marked `"gate": "opencode"` (see below).
3. **Model routing** — one endpoint, many providers, with `provider/model` syntax,
   aliases, failover between providers, and a local cooldown circuit breaker.

Protocol support today:

| API | Supported | Notes |
|---|---|---|
| `GET /v1/models` | yes | merged catalog from all providers (`provider/model` + bare names) |
| `POST /v1/chat/completions` | yes | streaming + non-streaming |
| `GET /v1/providers` | yes | active proxy + configured providers with `gate`/`anthropic`/cooldown info, never keys |
| `POST /admin/reload` | yes | reload `providers.json` + `.env` live |
| `GET /health` | yes | port, active proxy, providers, key status, gate mode, cooldown windows |
| `POST /v1/messages` (Anthropic) | yes | native or translated per provider, streaming both ways |
| `POST /v1/messages/count_tokens` | yes | local estimate (`chars / 4`) |
| `GET /doc` | yes | integration guide (English) served from `integrations.html` |
| `GET /doc/ar` | yes | Arabic (RTL) integration guide served from `integrations-ar.html` |
| `POST /v1/embeddings` | no | not proxied |

### Free OpenCode Cloud models (default)

`providers.json` ships with `"defaultProvider": "opencode"` and
`"aliasTarget": "opencode/deepseek-v4.1-flash-free"`. The configured free models
are: `deepseek-v4.1-flash-free`, `mimo-v2.6-flash-free`, `iceman-free`,
`nemotron-3.5-super-vl-free`, `jev-1.13-free`, `nemotron-3.5-lightning-free`,
`hy4-flash-free`, `subq-savant-1.4-free`, `muse-ember-1.1-free`, `flint-v1.1-free`.

How the gate transport works:

- **Bun-compatible TLS transport** — the gate accepts only requests whose TLS
  ClientHello carries Bun's cipher-suite list in Bun's order; a stock Node `fetch`
  is refused with `429 FreeUsageLimitError`. When the gateway runs under Node it
  sends gated requests with `bun-tls-fetch.mjs`, a pure-Node HTTPS client (built-in
  `node:https`/`tls`/`net`/`zlib` only, ~14 KB) that offers Bun's 17 cipher suites
  in Bun's order, advertises ALPN `http/1.1`, adds Bun's default headers
  (`Accept: */*`, `Accept-Encoding: gzip, deflate, br, zstd`,
  `Connection: keep-alive`) and decodes compressed responses. There is **no helper
  process, no `bun.exe` and no Bun runtime requirement** — plain Node.js is enough.
  If the gateway itself runs under Bun (`bun server.mjs`), native Bun fetch is
  used. Startup logs `gate transport: built-in Bun-compatible TLS` in `server.log`.
- **Genuine tool injection** — `opencode-gate.json` holds captured authentic
  OpenCode `execute` and `read` tool definitions plus the project ID. The gateway
  appends one of them to `tools`, appends an `<env>` block + note to the system
  message, and filters any call to the injected tool out of responses. Client tools
  named `execute` or `read` are transparently aliased upstream and mapped back.
- **Always stream upstream** — the gate only accepts `stream: true`. Non-streaming
  OpenAI/Anthropic clients get an aggregated JSON response built from the stream.
- **Proxy egress** — `--proxy` or `OPENCODE_PROXY` sends every upstream request
  (gate, model catalogs, Anthropic/OpenAI providers) through an HTTP/HTTPS proxy
  via the built-in Bun-compatible TLS transport; no direct fallback if the proxy
  fails (see §7).

---

## 2. The connection basics

Every OpenAI-style client needs these three values:

```ini
base_url = http://127.0.0.1:28910/v1
api_key  = anything                    # ignored for free models; real keys come from .env
model    = deepseek-v4.1-flash-free    # or opencode/deepseek-v4.1-flash-free
```

Model name forms the server understands:

| Form | Example | Meaning |
|---|---|---|
| bare | `deepseek-v4.1-flash-free` | default provider (`opencode`) first, then whoever lists it |
| bare | `deepseek-v4.1-flash` | not in the free catalog → served by `agentrouter` (needs key) |
| provider-prefixed | `opencode/deepseek-v4.1-flash-free` | force a provider, with failover |
| provider-prefixed | `agentrouter/deepseek-v4.1-flash` | force AgentRouter |
| colon form | `agentrouter:deepseek-v4.1-flash` | same as above |
| OpenAI alias | `gpt-4o`, `gpt-4.1`, `gpt-5`, `o1`, `o3-mini` | mapped to `aliasTarget` (`opencode/deepseek-v4.1-flash-free`) |
| `claude-*` | `claude-sonnet-4-5` | mapped to `aliasTarget` |
| unknown | `my-model` | sent to the default provider unchanged |

Quick check from PowerShell:

```powershell
Invoke-RestMethod http://127.0.0.1:28910/health | ConvertTo-Json
Invoke-RestMethod http://127.0.0.1:28910/v1/models | % { $_.data.id }

$body = '{"model":"deepseek-v4.1-flash-free","messages":[{"role":"user","content":"Say OK"}]}'
Invoke-RestMethod http://127.0.0.1:28910/v1/chat/completions -Method Post -ContentType 'application/json' -Body $body
```

---

## 3. Puter

The Puter agent's OpenAI-compatible `opencode` provider now talks directly to
this server at `http://127.0.0.1:28910/v1`. The old `scripts/opencode-bridge.mjs`
(port **28900**) is gone — no bridge process and no `opencode serve` needed. The
active install is `F:\puter agent for windows` (`F:\puter-agent` is an older copy).

### 3.1 Point Puter at this server

`providers/compatible.js` already defaults the `opencode` preset to
`http://127.0.0.1:28910/v1`, and `.env` can still override it:

```ini
OPENCODE_BASE_URL=http://127.0.0.1:28910/v1

# the server ignores this value; any non-empty string works
OPENCODE_API_KEY=local
```

Puter's `.env` loader is first-occurrence-wins: if `OPENCODE_BASE_URL` appears
twice, the **first** line is the one used. Keep exactly one active line pointing
at `http://127.0.0.1:28910/v1` and comment out any duplicates (a later
`28911`/`28900` line silently does nothing).

Leave `AGENT_PROVIDER` unset so `config/connect.json` — written by the GUI —
decides the startup provider. With provider `opencode`, startup resolves to
`opencode/deepseek-v4.1-flash-free` by default.

### 3.2 Choose provider and model in the Puter web GUI

Start the web UI with `rub web.bat` (it runs `node open-puter-web.mjs`; no model
is hard-coded in the launcher) and open the printed
`http://127.0.0.1:8787/?token=…` link. The header's provider and model selects
are filled from `GET http://127.0.0.1:28910/v1/models`:

- **Provider:** pick `opencode`; the other providers stay available.
- **Model:** every model this server returns — OpenCode Cloud free models and
  AgentRouter models, each as `provider/id` and bare `id` (30 entries with the
  default OpenCode + AgentRouter setup).
- **Selection:** picking a model posts `/api/connect`, which runs the same
  `/connect` command as the terminal, saves `config/connect.json`, and updates
  the active session.

`web/server.js` no longer spawns a bridge when `opencode` is selected; switching
goes straight to `/connect`.

Use `deepseek-v4.1-flash-free`, `opencode/deepseek-v4.1-flash-free`,
`subq-savant-1.4-free` or any other model from the list — no AgentRouter key or
credit required. A stale name such as `subq-savant-latest` saved in an older
session is not served by `opencode`; pick a model from the dropdown once to
replace it.

### 3.3 Old bridge cleanup

If an older Puter setup still runs the bridge on port **28900**, stop it:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*opencode-bridge.mjs*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

Nothing else needs to change: the bridge only implemented `/v1/models` and
`/v1/chat/completions`, and this server implements both (plus real streaming,
which the bridge faked by sending one chunk at the end, and Anthropic support).

### 3.4 Puter's own web app

The hosted Puter app is a public website over https, so it cannot call
`http://127.0.0.1` from your browser (mixed content) unless you run Puter
locally and open it on `http://localhost:…`. For the local desktop agent, the
config above is all you need.

---

## 4. Claude Code

### 4.1 Why it is different

Claude Code does not speak OpenAI. It speaks the **Anthropic Messages API**:

```
POST /v1/messages
x-api-key: <key>
anthropic-version: 2023-06-01
```

So it cannot use `/v1/chat/completions` at all. It needs a `/v1/messages`
endpoint on the server.

Measured behaviour of the upstreams:

| Upstream | `POST /v1/messages` | Result |
|---|---|---|
| `https://agentrouter.org/v1` | **200 OK** | returns Anthropic-format content blocks |
| `https://opencode.ai/inference/v1` | 401 | no Anthropic API — OpenAI only |

Conclusion: Claude Code works with **free OpenCode Cloud models by default** through
translation (`"anthropic": "translate"`) **plus the gate transport**, and with
AgentRouter natively if you ask for an `agentrouter/...` model.

### 4.2 Status: implemented and verified

`POST /v1/messages` is live and tested end-to-end (streaming, non-streaming, tools,
multi-turn tool results, and with real Claude Code).

| Piece | Behaviour |
|---|---|
| `POST /v1/messages` | native providers are proxied and SSE passed through chunk by chunk; translated providers are converted to `/chat/completions` and the reply is rebuilt as Anthropic blocks + SSE |
| `POST /v1/messages/count_tokens` | answered locally (`chars / 4`) |
| `claude-*` aliases | `claude-sonnet-4-5` and similar map to `aliasTarget` = `opencode/deepseek-v4.1-flash-free` |
| free default | Claude Code requests route to the free OpenCode provider, translated and gated automatically (`gate: "opencode"`) |
| header translation | client key replaced with the provider key; `anthropic-version` / `anthropic-beta` forwarded for native providers |
| tool use | Anthropic `tools`/`tool_use`/`tool_result` are mapped to OpenAI tools/tool_calls and back; the injected gate tool never reaches the client, and client tools named `execute`/`read` are aliased and mapped back |
| non-streaming clients | upstream is always streamed for the gate; non-stream replies are aggregated locally |
| failover | a 429/402 on one provider retries the same request on another that serves the model |
| cooldown | upstream 429/503 with `Retry-After` parks that provider locally and fails fast with 429 + `Retry-After` until the window expires |
| empty-stream fallback | if an upstream answers a stream with zero content chunks, the server retries without streaming and emits the text as one `text_delta` |

Verified locally: `claude -p "Reply with exactly: PONG"` returned `PONG` with exit code `0`, and
`server.log` shows the `POST /v1/messages` translate/gated streaming path.

Claude Code prints `[claude-code:unrecognized_model]` for non-`claude-*` names and a
"retired" notice for `claude-sonnet-4-5`; both are cosmetic and the reply still arrives.

### 4.3 Client config

```powershell
$env:ANTHROPIC_BASE_URL   = "http://127.0.0.1:28910"
$env:ANTHROPIC_AUTH_TOKEN = "local"
$env:ANTHROPIC_MODEL      = "deepseek-v4.1-flash-free"

claude -p "Reply with exactly: PONG" --model claude-sonnet-4-5
```

To force AgentRouter for a run, pass `--model agentrouter/deepseek-v4.1-flash` (its key
must be in `.env`).

Or persist it in `%USERPROFILE%\.claude\settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:28910",
    "ANTHROPIC_AUTH_TOKEN": "anything",
    "ANTHROPIC_MODEL": "deepseek-v4.1-flash-free"
  }
}
```

Note on `ANTHROPIC_BASE_URL`: Claude Code appends `/v1/messages` itself, so the
value is the host root (no `/v1`), unlike OpenAI clients.

---

## 5. Other agents and tools

Anything with an "OpenAI compatible / custom provider" option:

| Tool | Fields to fill |
|---|---|
| **Cline / Roo Code** (VS Code) | Provider: `OpenAI Compatible` · Base URL: `http://127.0.0.1:28910/v1` · API Key: `local` · Model: `deepseek-v4.1-flash-free` |
| **Continue** | `models[].provider: "openai"`, `apiBase: http://127.0.0.1:28910/v1`, `apiKey: local` |
| **Cursor** | OpenAI override → same base URL and key |
| **LibreChat / Open WebUI** | Custom endpoint, base URL as above |
| **LangChain / LlamaIndex** | `base_url="http://127.0.0.1:28910/v1"` |
| **curl / scripts** | see below |

### 5.1 Python (OpenAI SDK)

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:28910/v1", api_key="local")
print(client.chat.completions.create(
    model="deepseek-v4.1-flash-free",
    messages=[{"role": "user", "content": "Say OK"}],
).choices[0].message.content)
```

### 5.2 Node.js

```js
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://127.0.0.1:28910/v1", apiKey: "local" });
const res = await client.chat.completions.create({
  model: "deepseek-v4.1-flash-free",
  messages: [{ role: "user", content: "Say OK" }],
  stream: true,
});
for await (const part of res) process.stdout.write(part.choices[0]?.delta?.content ?? "");
```

### 5.3 curl

```bash
curl http://127.0.0.1:28910/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer local" \
  -d '{"model":"deepseek-v4.1-flash-free","messages":[{"role":"user","content":"Say OK"}]}'
```

### 5.4 OpenAI Codex CLI / other OpenAI-first CLIs

They read `OPENAI_BASE_URL` and `OPENAI_API_KEY`:

```powershell
$env:OPENAI_BASE_URL = "http://127.0.0.1:28910/v1"
$env:OPENAI_API_KEY  = "local"
```

---

## 6. Websites and browser apps

CORS is fully open on this server:

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Headers: Authorization, Content-Type, …
Access-Control-Allow-Methods: GET, POST, OPTIONS
```

So a page served from `http://localhost:3000` can call it directly:

```js
const r = await fetch("http://127.0.0.1:28910/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
  body: JSON.stringify({
    model: "deepseek-v4.1-flash-free",
    messages: [{ role: "user", content: "hello" }],
  }),
});
console.log(await r.json());
```

### Limits you cannot code around

| Situation | Works? | Why |
|---|---|---|
| `http://localhost:…` page → `http://127.0.0.1:28910` | yes | same-origin-ish, no mixed content |
| `https://some-site.com` page → `http://127.0.0.1` | **no** | browser blocks http from https |
| Someone else's browser → your localhost | **no** | 127.0.0.1 is your machine only |
| Phone on the same Wi-Fi | **no** | server binds to `127.0.0.1`, not `0.0.0.0` |

To expose it to a public site you must tunnel it:

```powershell
cloudflared tunnel --url http://127.0.0.1:28910
```

That URL is **publicly reachable**, so before doing it add a real token check to
the server (and still keep provider keys server-side). Without that, anyone with
the link can spend your AgentRouter credit or drain the shared free-model limits.

---

## 7. Ports and background running

| Action | Command |
|---|---|
| start hidden | `wscript start-hidden.vbs` |
| start hidden on a chosen port | `wscript start-hidden.vbs 3000` |
| start in a console | `start-server.cmd` / `start-server.cmd 3000` |
| start through a proxy | `start-server.cmd --proxy http://1.2.3.4:8080` / `start-server.cmd 3000 --proxy user:pass@1.2.3.4:8080` |
| start hidden through a proxy | `wscript start-hidden.vbs --proxy http://1.2.3.4:8080` |
| reload config | `reload.cmd` |
| restart cleanly (stop old copies, start hidden) | `restart.cmd` |
| auto-start at login | shortcut in `shell:startup\opencode-server.lnk` |

Port precedence: CLI argument → `OPENCODE_SERVER_PORT` in `.env` → `28910`.
If the port is busy, the server walks upward (`28911`, `28912`, … up to 20 tries,
`OPENCODE_SERVER_PORT_TRIES`) and records the live value along with the active
proxy (sanitized, never credentials) in `runtime.json`:

```json
{ "host": "127.0.0.1", "port": 28911, "pid": 14948, "preferredPort": 28910, "proxy": null }
```

`GET /health` reports the live port, `reload.cmd` reads it from `runtime.json`,
and `start-hidden.vbs` refuses to start a second copy. `restart.cmd` stops every
running copy, starts one hidden instance on the preferred port and prints its URL.

### Upstream proxy

```powershell
start-server.cmd --proxy http://1.2.3.4:8080
start-server.cmd 3000 --proxy user:pass@1.2.3.4:8080
wscript start-hidden.vbs --proxy http://1.2.3.4:8080
node server.mjs --proxy=1.2.3.4:8080
```

- `--proxy <url>` / `--proxy=<url>` accepts an `http://` or `https://` proxy; a
  scheme-less `IP:PORT` becomes `http://IP:PORT`. Credentials in the URL
  (`user:pass@host:port`) are supported.
- Precedence: CLI `--proxy` → `OPENCODE_PROXY` in the environment or `.env` →
  direct. `--proxy direct` (also `off`/`none`) forces direct and ignores
  `OPENCODE_PROXY`.
- All upstream traffic uses the proxy: OpenCode gate via the built-in
  Bun-compatible TLS transport,
  AgentRouter/other OpenAI providers, native Anthropic `/v1/messages`, and model
  catalog fetches. If the proxy is unreachable, requests fail with `502`; they
  never fall back to a direct connection. Clients still connect only to
  `127.0.0.1:28910`.
- Startup logs, `runtime.json`, `GET /health`, and `GET /v1/providers` show only
  the sanitized `protocol://host:port` plus `auth: true/false` — credentials are
  never logged.

`GET /health` example:

```json
"proxy": { "enabled": true, "url": "http://1.2.3.4:8080", "auth": false }
```

Restart the server to change the proxy (`reload.cmd` only reloads providers and
keys). OpenCode's free quota is counted per egress IP, so a proxy with a different
exit IP switches to that IP's free bucket.

---

## 8. Adding models and providers

Three steps, no code change:

1. Key in `.env` (skip for keyless providers):

   ```ini
   MYPROVIDER_API_KEY=sk-...
   ```

2. Provider block in `providers.json`:

   ```json
   "myprovider": {
     "name": "My Provider",
     "baseURL": "https://api.example.com/v1",
     "apiKeyEnv": "MYPROVIDER_API_KEY",
     "userAgent": "claude-cli/2.0.14 (external, cli)",
     "anthropic": "translate",
     "models": ["model-a", "model-b"],
     "exposeAll": true
   }
   ```

   The built-in free provider looks like this:

   ```json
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
     "models": ["deepseek-v4.1-flash-free", "…"]
   }
   ```

3. `reload.cmd`

New models appear immediately as `myprovider/model-a`, and as bare `model-a`
when the name is unique across providers (or when it is served by the default provider).

Provider fields:

| Field | Meaning |
|---|---|
| `baseURL` | OpenAI-style base URL |
| `apiKeyEnv` | variable name in `.env` (or use `apiKey` directly) |
| `modelsPath` / `chatPath` | override paths; default `/models`, `/chat/completions` |
| `userAgent` | sent upstream; some gateways whitelist clients |
| `headers` | extra static headers |
| `models` | curated list, always exposed even if the upstream catalog is incomplete |
| `exposeAll` | `true` merges the upstream catalog; `false` exposes only `models` |
| `anthropic` | `native` or `translate` — decides how Claude Code requests reach this provider |
| `gate` | `"opencode"` enables the free-tier gate transport (headers, session id, `<env>`, genuine tool, built-in Bun-compatible TLS) |
| `gateProject` | project header for the gate; defaults to the id in `opencode-gate.json` |
| `gateEnv` | custom `<env>…</env>` system block for the gate; defaults to the local Windows block |
| `enabled` | `false` keeps it configured but off |

No extra runtime or environment variables are needed for the gate transport: `bun-tls-fetch.mjs`
ships in this folder and is loaded automatically by `server.mjs`.

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `401 unauthorized client detected` | request reached AgentRouter without an accepted User-Agent | set `userAgent` to `claude-cli/2.0.14 (external, cli)` in `providers.json` |
| `402 balance is empty` | provider account has no credit | add credit, or use a free model (default) |
| `429 FreeUsageLimitError` + `Retry-After` | upstream quota window exhausted (or gate rejected the request shape) | wait for the cooldown, use another model/provider; free-tier 429s start the local cooldown |
| `429 … cooling down … (server-side circuit breaker, upstream was not called)` | a previous 429/503 started the cooldown | wait `retry_after_seconds`; check `cooldownRemainingSec` in `/health`; no upstream call is made until it expires |
| `502` + proxy CONNECT/TLS error when a proxy is set | proxy unreachable, wrong URL, or bad credentials | verify `proxy.url` in `/health` and test the proxy; requests never fall back to direct |
| server exits at startup with `unsupported proxy protocol` | `--proxy` / `OPENCODE_PROXY` is not `http://` or `https://` | use an HTTP/HTTPS proxy URL (scheme optional for `IP:PORT`); check `server.err.log` when launched hidden |
| `404 model not found` / `503 no available channel` | that provider does not serve the model on your plan | pick another model (see `/v1/models`) |
| `502 All providers failed` | every provider rejected the request | inspect `server.log` for the upstream message |
| `/v1/messages` returns 404 | old server build or wrong base URL | restart the server; `ANTHROPIC_BASE_URL` must be the host root without `/v1` |
| `[claude-code:unrecognized_model]` | Claude Code only knows `claude-*` names | cosmetic; use `--model claude-sonnet-4-5` to silence it |
| `/doc/ar` returns 404 | old server build or `integrations-ar.html` is missing | restart the server and keep `integrations-ar.html` next to `server.mjs` |
| connection refused | server not running | `wscript start-hidden.vbs`, then `Invoke-RestMethod …/health` |
| client cannot list models | client hardcodes a different path | set base URL to `…/v1` (with the `/v1` suffix) |
| streaming arrives all at once | upstream ignored `stream`, or client didn't set `stream: true` | check `server.log` for the `stream` line |
| free models fail while AgentRouter works | free-tier cooldown active, or `bun-tls-fetch.mjs` missing next to `server.mjs` | check `server.log` for `gate transport:` and cooldown lines, and `/health` `cooldownRemainingSec` |

Logs: `server.log` (every request: a `->` line with model, route, stream, message/tool
counts, then a `<-` line with `first-token`, `total` and streamed `frames`, plus
cooldown lines), `server.err.log` (crashes).

---

## 10. File map

| File | Role |
|---|---|
| `server.mjs` | the gateway itself (routing, gate transport, translation, cooldown) |
| `bun-tls-fetch.mjs` | pure-Node Bun-compatible TLS transport used for the OpenCode gate and all proxied upstream requests (~14 KB, no dependencies, no binary) |
| `opencode-gate.json` | captured genuine OpenCode tool definitions + project id for the gate |
| `providers.json` | provider + model configuration (free OpenCode default + AgentRouter) |
| `.env` / `.env.example` | API keys and optional overrides (never share `.env`; it is git-ignored) |
| `runtime.json` | live port/pid written at startup (generated, git-ignored) |
| `server.log` / `server.err.log` | request log / crash log (generated, git-ignored) |
| `start-hidden.vbs` | background launcher (used by the startup shortcut); forwards port / `--proxy` args |
| `start-server.cmd` | foreground launcher, optional port and `--proxy` arguments |
| `reload.cmd` | reload config without restart |
| `restart.cmd` | stop every running copy and start one hidden instance on the preferred port |
| `claude-code.cmd` / `claude-code.ps1` | launch Claude Code against this gateway |
| `README.md` | reference for endpoints and config |
| `INTEGRATIONS.md` | this file |
| `docs/API.md` | HTTP API reference |
| `docs/ARCHITECTURE.md` | internals and source map |
| `SECURITY.md` / `LICENSE` / `CHANGELOG.md` | security policy, MIT license, release notes |
| `integrations.html` | HTML guide served at `/doc` |
| `integrations-ar.html` | Arabic (RTL) HTML guide served at `/doc/ar` |

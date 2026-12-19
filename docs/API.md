# API reference

Base URL: `http://127.0.0.1:28910` (the preferred port; if it is busy the server walks up
and records the port it actually bound in `runtime.json` and in `GET /health`).

- **No local authentication.** The server only listens on `127.0.0.1`. Clients may send
  any dummy API key; the gateway injects the real provider keys from `.env`.
- **CORS** is open (`Access-Control-Allow-Origin: *`), and `OPTIONS` requests return `204`.
- All request and response bodies are JSON unless noted otherwise.

| Method | Path | Purpose |
|---|---|---|
| GET | [`/health`](#get-health) | Liveness, runtime, proxy, provider and cooldown status |
| GET | [`/v1/models`](#get-v1models) | Merged model catalog |
| POST | [`/v1/chat/completions`](#post-v1chatcompletions) | OpenAI-style chat (streaming supported) |
| POST | [`/v1/messages`](#post-v1messages) | Anthropic Messages API (streaming supported) |
| POST | [`/v1/messages/count_tokens`](#post-v1messagescount_tokens) | Local input-token estimate |
| GET | [`/v1/providers`](#get-v1providers) | Configured providers (keys never shown) |
| POST | [`/admin/reload`](#post-adminreload) | Re-read `providers.json` and `.env` live |
| GET | `/doc`, `/doc/ar`, `/`, `/index.html` | HTML integration guides (English / Arabic RTL) |

---

## `GET /health`

```json
{
  "ok": true,
  "port": 28910,
  "url": "http://127.0.0.1:28910",
  "runtime": "node v24.14.1",
  "defaultProvider": "opencode",
  "proxy": { "enabled": false, "url": null, "auth": false },
  "providers": {
    "agentrouter": {
      "keyLoaded": true,
      "models": 20,
      "anthropic": "native",
      "gate": null,
      "cooldownUntil": null,
      "cooldownRemainingSec": 0
    },
    "opencode": {
      "keyLoaded": true,
      "models": 10,
      "anthropic": "translate",
      "gate": "opencode",
      "cooldownUntil": null,
      "cooldownRemainingSec": 0
    }
  }
}
```

`proxy.url` is always sanitized (`protocol://host:port`); credentials are never exposed.
`runtime` is `"bun <version>"` when the gateway runs under Bun.

---

## `GET /v1/models`

Returns the merged catalog. Each model is listed as `provider/model`; the bare model
name is also added when only one provider serves it. Add `?refresh` to force a catalog
refresh before responding.

```json
{
  "object": "list",
  "data": [
    { "id": "opencode/deepseek-v4.1-flash-free", "object": "model", "created": 0, "owned_by": "OpenCode Cloud (free, no key)", "provider": "opencode" },
    { "id": "deepseek-v4.1-flash-free", "object": "model", "created": 0, "owned_by": "OpenCode Cloud (free, no key)", "provider": "opencode" }
  ]
}
```

---

## `POST /v1/chat/completions`

OpenAI Chat Completions compatible. `model`, `messages`, `tools`, `tool_choice`,
`temperature`, `max_tokens` and the other usual fields are forwarded to the resolved
provider. `stream: true` returns `text/event-stream`.

```bash
curl http://127.0.0.1:28910/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer anything" \
  -d '{
    "model": "deepseek-v4.1-flash-free",
    "messages": [{ "role": "user", "content": "Say hi in five words." }],
    "stream": false
  }'
```

```powershell
$body = @{
  model    = 'deepseek-v4.1-flash-free'
  messages = @(@{ role = 'user'; content = 'Say hi in five words.' })
  stream   = $true
} | ConvertTo-Json -Depth 5

Invoke-WebRequest -Uri 'http://127.0.0.1:28910/v1/chat/completions' `
  -Method Post -ContentType 'application/json' -Body $body
```

**Model names.** Anything accepted by the router works: a full `provider/model`, a bare
model id, a display label that fuzzy-matches a real id, or an OpenAI/Claude alias
(`gpt-4o`, `claude-sonnet-4-5`, …) that maps to `aliasTarget`.
See [Routing rules](../README.md#routing-rules).

**Streaming details**

- Response headers are flushed immediately before the first token.
- While waiting for the first upstream token, an SSE comment `: ping` is sent every 10 s.
- If the upstream replies to `stream: true` with an empty stream (only `data: [DONE]`)
  or with plain JSON, the gateway retries once without streaming and replays the answer
  as SSE. If the retry is also empty, the stream contains an error chunk before
  `data: [DONE]`:

  ```text
  data: {"error":{"message":"Upstream returned an empty stream twice","type":"upstream_error"}}

  data: [DONE]
  ```

**Errors**

- Invalid JSON → `400` `{ "error": { "message": "Invalid JSON body" } }`
- All providers failed with an upstream response → that response's status, body and
  `Retry-After` are returned unchanged (for example `429` from a rate-limited provider).
- No upstream response at all (network error, missing key, timeout) → `502`
  `{ "error": { "message": "…", "type": "upstream_error" } }`.
- A provider in cooldown → local `429` with `Retry-After` and a JSON body:

  ```json
  {
    "type": "error",
    "error": {
      "type": "FreeUsageLimitError",
      "message": "OpenCode Cloud (free, no key) is cooling down after a rate limit. Retry in 42s (server-side circuit breaker, upstream was not called).",
      "retry_after_seconds": 42
    }
  }
  ```

---

## `POST /v1/messages`

Anthropic Messages API, intended for Claude Code and other Anthropic clients. Set the
client's base URL to `http://127.0.0.1:28910` (**without** `/v1` — Anthropic clients
append `/v1/messages` themselves).

```bash
curl http://127.0.0.1:28910/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: local" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4-5",
    "max_tokens": 100,
    "messages": [{ "role": "user", "content": "Reply with exactly: PONG" }]
  }'
```

- **Native providers** (`"anthropic": "native"`, e.g. AgentRouter) receive the request
  as-is at `baseURL + messagesPath` (default `/messages`, i.e. `/v1/messages`).
- **Translated providers** (`"anthropic": "translate"`, e.g. the free OpenCode provider)
  have the request converted to OpenAI chat format — system prompts, text/image
  content, tools, tool_use and tool_result blocks — and the reply converted back into
  Anthropic content blocks. `stream: true` produces Anthropic SSE events
  (`message_start`, `content_block_start`, `content_block_delta`, …).
- `claude*` model names are aliased to `aliasTarget` when no provider serves them.
- Pass `anthropic-beta` and `anthropic-version` headers through for native providers;
  the gateway forwards them.

**Errors** follow the Anthropic shape
`{ "type": "error", "error": { "type": "api_error", "message": "…" } }`, or the
upstream's own error body/status when an upstream was reached.

---

## `POST /v1/messages/count_tokens`

Anthropic's token-counting endpoint is not offered by upstreams, so the gateway answers
locally with a heuristic estimate:

```json
{ "input_tokens": 123 }
```

The request body uses the same shape as `/v1/messages`.

---

## `GET /v1/providers`

Lists active providers without any secrets.

```json
{
  "defaultProvider": "opencode",
  "proxy": { "enabled": false, "url": null, "auth": false },
  "providers": [
    {
      "id": "opencode",
      "name": "OpenCode Cloud (free, no key)",
      "baseURL": "https://opencode.ai/inference",
      "keyLoaded": true,
      "anthropic": "translate",
      "gate": "opencode",
      "models": 10,
      "cooldownUntil": null,
      "cooldownRemainingSec": 0
    }
  ]
}
```

---

## `POST /admin/reload`

Re-reads `providers.json` and `.env` without restarting the process, rebuilds providers
and aliases, and refreshes catalogs. (`reload.cmd` calls this on the live port from
`runtime.json`.) Proxy settings and the listening port require a restart.

```json
{
  "ok": true,
  "defaultProvider": "opencode",
  "providers": [
    { "id": "agentrouter", "models": 20, "keyLoaded": true },
    { "id": "opencode", "models": 10, "keyLoaded": true }
  ]
}
```

On a bad `providers.json` it returns `400` `{ "ok": false, "error": "…" }`.

---

## Unknown routes

```json
{ "error": { "message": "No route for GET /v1/unknown" } }
```

with status `404`.

# Security policy

## Secrets

- **Never commit `.env`.** It holds live provider API keys. The repository ships a
  template, [`.env.example`](.env.example); copy it to `.env` locally and fill in your
  own values.
- `.gitignore` excludes `.env`, `.env.*` (except `.env.example`), logs, `runtime.json`
  and the Bun binary. Check `git status` before every commit.
- The gateway never prints, logs or returns API keys. `GET /health` and
  `GET /v1/providers` only report `keyLoaded: true/false`.
- Proxy credentials (`user:pass@host:port`) are used for upstream requests only and are
  never written to logs, `runtime.json`, `/health` or `/v1/providers` — those show the
  sanitized `protocol://host:port` and an `auth` flag.
- Client requests to the gateway do not need a real key; any non-empty placeholder works.

If a key is accidentally committed, **revoke and rotate it immediately** at the provider
(AgentRouter, OpenCode, …). Deleting the commit is not enough — treat the key as
compromised.

## Network exposure

- The server listens only on `127.0.0.1` (loopback) and has **no authentication** by
  design. Do not expose it to untrusted networks. To share it, put an authenticating
  reverse proxy in front of it.
- CORS is open (`*`) so local browser apps can call it. Combined with the fixed loopback
  bind, the risk is limited to pages running on the same machine — be mindful of which
  websites you keep open while the gateway runs.
- `POST /admin/reload`, `/health`, `/v1/providers` and the docs pages are unauthenticated
  as well.
- The upstream proxy (`--proxy` / `OPENCODE_PROXY`) is used for **all** upstream
  traffic when set; there is no direct fallback. Use a proxy you trust, since it sees
  your upstream API keys and prompts.

## Logs and local data

`server.log` records request metadata (model names, routing, timing, message/tool counts,
and upstream error text), not message contents or keys. Set `OPENCODE_LOG_STREAM=1`
only for debugging: it logs every SSE frame, which includes response content. Logs are
ignored by git.

## Reporting a vulnerability

Please open a private security advisory on the repository
(`Security` → `Report a vulnerability`) rather than a public issue, and include steps to
reproduce. Non-security bugs can be reported as normal GitHub issues.

## Third-party services

The gateway forwards requests to the providers you configure (OpenCode Cloud,
AgentRouter, …). Your use of those providers is governed by their own terms and privacy
policies. The OpenCode free tier is accessed through the `"gate": "opencode"` transport,
which relies on `opencode-gate.json` and the built-in Bun-compatible TLS transport
(`bun-tls-fetch.mjs`); make sure such use is acceptable
for your situation.

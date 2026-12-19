// opencode-server: a local OpenAI-compatible gateway for one or more upstream providers.
// Lets puter-agent (or any OpenAI-style client) use models from OpenCode Cloud (free),
// AgentRouter, etc. WITHOUT installing opencode or any other CLI for the client.
//
//   node server.mjs [port] [--proxy <url>]  -> listens on http://127.0.0.1:28910
//   --proxy routes all upstream traffic through an HTTP/HTTPS proxy, e.g.
//     node server.mjs --proxy http://1.2.3.4:8080    (IP:PORT defaults to http://)
//   Fallback when --proxy is not given: OPENCODE_PROXY in the environment or .env.
//
// Endpoints:
//   GET  /v1/models                 -> merged model catalog from every provider
//   POST /v1/chat/completions       -> routed to the right provider (streaming supported)
//   POST /v1/messages               -> Anthropic Messages API for Claude Code (translated)
//   GET  /v1/providers              -> configured providers (keys never shown)
//   GET  /health                    -> { ok: true, providers, cooldowns }
//   GET  /doc, /doc/ar              -> integration guide (English / Arabic RTL)
//
// Providers are declared in providers.json next to this file. Keys live in .env:
//   <PROVIDER>_API_KEY, e.g. AGENTROUTER_API_KEY, OPENCODE_API_KEY
//
// OpenCode's free-model provider uses a gate transport (field "gate": "opencode"):
// requests are fetched with Bun's native fetch (spawned helper using a Bun binary, or
// native when this file itself runs under Bun) and carry OpenCode's client headers,
// an <env> system block and a genuine captured OpenCode tool definition. See README.md.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_CFG = JSON.parse(fs.readFileSync(path.join(HERE, 'opencode-gate.json'), 'utf8'));
const IS_BUN = typeof globalThis.Bun !== 'undefined';
const HELPER_PATH = path.join(HERE, 'bun-fetch-helper.mjs');

function loadEnv() {
  const out = {};
  const envPath = path.join(HERE, '.env');
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

const ENV = loadEnv();
const CFG_PATH = path.join(HERE, 'providers.json');
let CFG = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
const HOST = '127.0.0.1';

function parseCliArgs(argv) {
  const out = { port: null, proxy: null, proxySet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--proxy' || a === '-proxy' || a === '--proxy-url') {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value, e.g. --proxy http://1.2.3.4:8080`);
      out.proxy = argv[++i];
      out.proxySet = true;
    } else if (a.startsWith('--proxy=') || a.startsWith('-proxy=')) {
      out.proxy = a.slice(a.indexOf('=') + 1);
      out.proxySet = true;
    } else if (a === '--port' || a === '-port') {
      const v = Number(argv[++i]);
      if (Number.isInteger(v) && v > 0 && v < 65536) out.port = v;
    } else if (a.startsWith('--port=')) {
      const v = Number(a.slice('--port='.length));
      if (Number.isInteger(v) && v > 0 && v < 65536) out.port = v;
    } else if (/^\d+$/.test(a) && !out.port) {
      const v = Number(a);
      if (Number.isInteger(v) && v > 0 && v < 65536) out.port = v;
    }
  }
  return out;
}

function normalizeProxy(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^(direct|none|off)$/i.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
  let u;
  try { u = new URL(s); } catch { throw new Error('invalid proxy URL (expected [http://]IP:PORT or [http://]user:pass@IP:PORT)'); }
  const proto = u.protocol.toLowerCase();
  if (!['http:', 'https:'].includes(proto)) {
    throw new Error(`unsupported proxy protocol "${proto}" (use http:// or https://)`);
  }
  if (!u.hostname) throw new Error('invalid proxy URL (missing host)');
  const auth = u.username || u.password ? `${u.username}${u.password ? ':' + u.password : ''}@` : '';
  return {
    url: `${proto}//${auth}${u.host}`,
    display: `${proto}//${u.host}`,
    auth: Boolean(auth),
  };
}

let CLI;
let PROXY;
try {
  CLI = parseCliArgs(process.argv.slice(2));
  const rawProxy = CLI.proxySet ? CLI.proxy : (process.env.OPENCODE_PROXY || ENV.OPENCODE_PROXY || '');
  PROXY = normalizeProxy(rawProxy);
} catch (err) {
  console.error(`opencode-server: ${err.message}`);
  process.exit(1);
}
const UPSTREAM_PROXY = PROXY?.url || null;
const PROXY_DISPLAY = PROXY?.display || null;
const PROXY_AUTH = Boolean(PROXY?.auth);
// Port precedence: CLI arg/--port > OPENCODE_SERVER_PORT > 28910. If it is taken, walk upward.
const PREFERRED_PORT = CLI.port || Number(process.env.OPENCODE_SERVER_PORT || ENV.OPENCODE_SERVER_PORT || 28910);
const MAX_PORT_TRIES = Number(process.env.OPENCODE_SERVER_PORT_TRIES || ENV.OPENCODE_SERVER_PORT_TRIES || 20);
const RUNTIME_FILE = path.join(HERE, 'runtime.json');
let PORT = PREFERRED_PORT;
let DEFAULT_PROVIDER = CFG.defaultProvider;
const CATALOG_TTL = 5 * 60 * 1000;
// After a failed catalog fetch, wait this long before trying again. Without a negative
// cache every single request re-ran the failing fetch and paid its latency.
const CATALOG_FAIL_TTL = 60 * 1000;
// How long a request may wait for a catalog refresh when the model name is unknown.
const CATALOG_WAIT_MS = Number(process.env.OPENCODE_CATALOG_WAIT_MS || ENV.OPENCODE_CATALOG_WAIT_MS || 1200);
// How long to wait for upstream response headers before failing over. Without this a dead
// connection could hang a request for minutes with nothing visible to the client.
const CONNECT_TIMEOUT_MS = Number(process.env.OPENCODE_CONNECT_TIMEOUT_MS || ENV.OPENCODE_CONNECT_TIMEOUT_MS || 45000);
// Log every SSE frame arrival (noisy; for diagnosing "is it actually streaming?").
const LOG_STREAM_FRAMES = /^(1|true|yes|on)$/i.test(String(process.env.OPENCODE_LOG_STREAM || ENV.OPENCODE_LOG_STREAM || ''));

function buildProviders(cfg) {
  return Object.entries(cfg.providers || {})
    .filter(([, c]) => c.enabled !== false)
    .map(([id, c]) => ({
      id,
      name: c.name || id,
      baseURL: String(c.baseURL || '').replace(/\/+$/, ''),
      modelsPath: c.modelsPath || '/models',
      chatPath: c.chatPath || '/chat/completions',
      messagesPath: c.messagesPath || '/messages',
      anthropic: c.anthropic === 'translate' ? 'translate' : 'native',
      gate: c.gate || null,
      gateProject: c.gateProject || GATE_CFG.project,
      gateEnv: typeof c.gateEnv === 'string' && c.gateEnv.trim() ? c.gateEnv : null,
      key: (process.env[c.apiKeyEnv] || ENV[c.apiKeyEnv] || c.apiKey || '').trim(),
      headers: { 'User-Agent': c.userAgent || 'opencode/1.0.180', ...(c.headers || {}) },
      staticModels: Array.isArray(c.models) ? c.models : [],
      exposeAll: c.exposeAll !== false,
      // Seeded from providers.json so routing never has to wait for a network round trip.
      catalog: Array.isArray(c.models) ? [...c.models] : [],
      fetchedAt: 0,
      catalogFailed: false,
      inflight: null,
      cooldownUntil: 0,
    }));
}

let PROVIDERS = buildProviders(CFG);

if (!PROVIDERS.length) {
  console.error('providers.json has no enabled providers');
  process.exit(1);
}

const byId = (id) => PROVIDERS.find((p) => p.id === id);

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(path.join(HERE, 'server.log'), line + '\n'); } catch {}
}

// ---------- catalogs ----------

// Route upstream requests through the configured proxy. The OpenCode gate always uses
// Bun's fetch helper; when a proxy is set, every other provider/catalog fetch uses the
// same helper so Node's fetch never bypasses the proxy.
async function upstreamFetch(url, opts = {}) {
  if (UPSTREAM_PROXY) return bunFetchRaw(url, { ...opts, proxy: UPSTREAM_PROXY });
  return fetch(url, opts);
}

async function fetchCatalog(p) {
  // Providers with exposeAll:false publish a fixed list in providers.json. Fetching their
  // /models endpoint and throwing the answer away used to add an upstream round trip to
  // the request path — now it costs nothing.
  if (!p.exposeAll) return p.staticModels;
  if (!p.key) return p.staticModels;
  const ctrl = AbortSignal.timeout(8000);
  const res = await upstreamFetch(p.baseURL + p.modelsPath, {
    headers: { ...p.headers, Authorization: `Bearer ${p.key}` },
    signal: ctrl,
  });
  if (!res.ok) throw new Error(`${res.status}`);
  const data = await res.json();
  const ids = (data.data || data.models || [])
    .map((m) => (typeof m === 'string' ? m : m.id))
    .filter(Boolean);
  if (!ids.length) return p.staticModels;
  // Some gateways publish an incomplete catalog, so locally declared models are always kept.
  return [...new Set([...ids, ...p.staticModels])];
}

// Fire-and-forget refresh. Callers never block on the network: they get the catalog we
// already know and the fresh one lands a moment later.
function refreshCatalog(p) {
  if (p.inflight) return p.inflight;
  p.inflight = (async () => {
    try {
      const next = await fetchCatalog(p);
      if (Array.isArray(next) && next.length) p.catalog = next;
      p.catalogFailed = false;
    } catch (err) {
      p.catalogFailed = true;
      if (!p.catalog.length) p.catalog = p.staticModels;
      log(`catalog ${p.id} failed (${err.message}); using ${p.catalog.length} cached/static models`);
    } finally {
      // Always stamp the attempt: this doubles as the negative cache for failures.
      p.fetchedAt = Date.now();
      p.inflight = null;
    }
    return p.catalog;
  })();
  return p.inflight;
}

function catalogIsStale(p) {
  const age = Date.now() - p.fetchedAt;
  return age >= (p.catalogFailed ? CATALOG_FAIL_TTL : CATALOG_TTL);
}

function ensureCatalog(p, force = false) {
  if (force) return refreshCatalog(p);
  if (p.inflight) return p.catalog.length ? p.catalog : p.inflight;
  if (!p.catalog.length || catalogIsStale(p)) refreshCatalog(p);
  return p.catalog;
}

// Give in-flight catalog refreshes a short, bounded chance to finish (used only when the
// requested model is unknown everywhere, e.g. a name that exists only upstream).
async function waitForCatalogs(ms) {
  const pending = PROVIDERS.map((p) => p.inflight).filter(Boolean);
  if (!pending.length) return;
  await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, ms))]);
}

// ---------- routing ----------

const buildAliases = (cfg) => ({
  'gpt-3.5-turbo': cfg.aliasTarget,
  'gpt-4': cfg.aliasTarget,
  'gpt-4-turbo': cfg.aliasTarget,
  'gpt-4o': cfg.aliasTarget,
  'gpt-4o-mini': cfg.aliasTarget,
  'gpt-4.1': cfg.aliasTarget,
  'gpt-4.1-mini': cfg.aliasTarget,
  'gpt-5': cfg.aliasTarget,
  'gpt-5-mini': cfg.aliasTarget,
  o1: cfg.aliasTarget,
  'o1-mini': cfg.aliasTarget,
  'o3-mini': cfg.aliasTarget,
  'text-davinci-003': cfg.aliasTarget,
});

let ALIASES = buildAliases(CFG);

const normModel = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
const lowerModel = (s) => String(s).toLowerCase().trim();

// Cheap similarity used only as a last resort for names clients invent from a UI label
// (e.g. "DeepSeek V4.1 Flash 1214 Free" -> "deepseek-v4.1-flash-free").
function modelSimilarity(a, b) {
  if (!a || !b) return 0;
  let lcp = 0;
  while (lcp < a.length && lcp < b.length && a[lcp] === b[lcp]) lcp++;
  const bigrams = (s) => {
    const out = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      out.set(g, (out.get(g) || 0) + 1);
    }
    return out;
  };
  const A = bigrams(a);
  const B = bigrams(b);
  let hit = 0;
  for (const [g, n] of A) hit += Math.min(n, B.get(g) || 0);
  const total = Math.max(1, a.length - 1) + Math.max(1, b.length - 1);
  const dice = (2 * hit) / total;
  return 0.5 * (lcp / Math.max(a.length, b.length)) + 0.5 * dice;
}

// Which providers serve this model, using the catalog we already have (no network).
function findHosts(name) {
  const ordered = [byId(DEFAULT_PROVIDER), ...PROVIDERS.filter((p) => p.id !== DEFAULT_PROVIDER)].filter(Boolean);
  const pick = (test) => {
    const out = [];
    for (const p of ordered) {
      const hit = p.catalog.find((id) => test(id));
      if (hit) out.push({ p, model: hit });
    }
    return out;
  };
  let hosts = pick((id) => id === name);
  if (hosts.length) return hosts;
  const lower = lowerModel(name);
  hosts = pick((id) => lowerModel(id) === lower);
  if (hosts.length) return hosts;
  const norm = normModel(name);
  if (!norm) return hosts;
  return pick((id) => normModel(id) === norm);
}

function fuzzyModel(name) {
  const norm = normModel(name);
  if (norm.length < 4) return null;
  let best = null;
  for (const p of PROVIDERS) {
    for (const id of p.catalog) {
      const score = modelSimilarity(norm, normModel(id));
      const bias = p.id === DEFAULT_PROVIDER ? 0.03 : 0;
      if (!best || score + bias > best.score) best = { score: score + bias, raw: score, provider: p, id };
    }
  }
  return best && best.raw >= 0.62 ? best : null;
}

async function resolveRoute(requested) {
  let name = String(requested || '').trim();
  if (!name) name = CFG.aliasTarget;
  if (ALIASES[name]) name = ALIASES[name];

  // Kick background refreshes; nothing below waits on them unless the name is unknown.
  for (const p of PROVIDERS) ensureCatalog(p);

  // "provider/model" or "provider:model"
  const m = name.match(/^([a-z0-9_-]+)[/:](.+)$/i);
  if (m) {
    const p = byId(m[1].toLowerCase());
    if (p) {
      const bare = m[2];
      const others = PROVIDERS.filter((x) => x !== p && x.catalog.includes(bare));
      return { provider: p, model: bare, attempts: [{ p, model: bare }, ...others.map((p2) => ({ p: p2, model: bare }))] };
    }
  }

  // bare name: default provider wins, then anyone else that lists it
  let hosts = findHosts(name);
  if (!hosts.length) {
    await waitForCatalogs(CATALOG_WAIT_MS);
    hosts = findHosts(name);
  }
  if (!hosts.length) {
    const fuzzy = fuzzyModel(name);
    if (fuzzy) {
      log(`route: "${name}" matched "${fuzzy.id}" on ${fuzzy.provider.id} (score ${fuzzy.raw.toFixed(2)})`);
      return resolveRoute(`${fuzzy.provider.id}/${fuzzy.id}`);
    }
  }
  if (hosts.length) {
    return { provider: hosts[0].p, model: hosts[0].model, attempts: hosts.map((h) => ({ p: h.p, model: h.model })) };
  }
  // Claude Code background calls use real Anthropic model ids that no provider serves.
  if (/^claude[-.]/i.test(name)) return resolveRoute(CFG.aliasTarget);
  const fallback = byId(DEFAULT_PROVIDER) || PROVIDERS[0];
  return { provider: fallback, model: name, attempts: [{ p: fallback, model: name }] };
}

// ---------- http helpers ----------

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, X-Requested-With, OpenAI-Beta, x-api-key',
  'Access-Control-Max-Age': '86400',
};

const PASS_HEADERS = ['content-type', 'retry-after', 'x-ratelimit-limit-requests', 'x-ratelimit-remaining-requests', 'request-id', 'x-request-id'];

function upstreamHeaders(upstream, extra = {}) {
  const out = { ...CORS, ...extra };
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  for (const [k, v] of upstream.headers) {
    if (k.toLowerCase().startsWith('anthropic-')) out[k] = v;
  }
  return out;
}

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...CORS, ...extra });
  res.end(body);
}

// ---------- streaming helpers ----------
// Everything here exists to make token #1 leave the process the instant it arrives:
// headers flushed explicitly (some runtimes hold them until the first body write), Nagle
// disabled on the client socket, and writes awaited so a slow client cannot balloon memory.

function startSSE(res, extraHeaders = {}) {
  // Drop duplicates of the headers we set ourselves so Node does not emit
  // "text/event-stream; charset=utf-8, text/event-stream".
  const extra = { ...extraHeaders };
  for (const key of Object.keys(extra)) {
    if (/^(content-type|cache-control|connection|x-accel-buffering)$/i.test(key)) delete extra[key];
  }
  res.writeHead(200, {
    ...CORS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...extra,
  });
  try { res.flushHeaders(); } catch {}
  try { res.socket?.setNoDelay?.(true); } catch {}
  try { res.socket?.setKeepAlive?.(true, 15000); } catch {}
}

async function writeChunk(res, text) {
  if (res.writableEnded || res.destroyed) return false;
  let ok;
  try { ok = res.write(text); } catch { return false; }
  // Only wait for 'drain' when the runtime explicitly says the buffer is full.
  if (ok !== false) return true;
  await new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
  });
  return !res.destroyed && !res.writableEnded;
}

// SSE comment frames while waiting for the first token. They keep proxies/clients from
// timing out on a slow model and make it obvious in a client that the request is alive.
function startHeartbeat(res, ms = 10000) {
  const timer = setInterval(() => {
    try {
      if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    } catch {}
  }, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

// Abort signal that follows the client signal and additionally fires when upstream has
// sent nothing for too long, so a dead network fails fast instead of hanging for minutes.
function attemptSignal(parent, ms) {
  const ctrl = new AbortController();
  const relay = () => { try { ctrl.abort(parent?.reason); } catch { ctrl.abort(); } };
  if (parent) {
    if (parent.aborted) relay();
    else parent.addEventListener('abort', relay, { once: true });
  }
  let timer = null;
  if (ms > 0) {
    timer = setTimeout(() => {
      try { ctrl.abort(new Error(`upstream sent no response within ${ms}ms`)); } catch {}
    }, ms);
  }
  return {
    signal: ctrl.signal,
    clear() {
      if (timer) clearTimeout(timer);
      timer = null;
      try { parent?.removeEventListener?.('abort', relay); } catch {}
    },
  };
}

function metricsLine(started, m) {
  return `first-token=${m?.firstFrameAt ? `${m.firstFrameAt - started}ms` : 'n/a'} total=${Date.now() - started}ms frames=${m?.frames || 0}`;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function callUpstream(p, payload, signal) {
  return upstreamFetch(p.baseURL + p.chatPath, {
    method: 'POST',
    headers: {
      ...p.headers,
      Authorization: `Bearer ${p.key}`,
      'Content-Type': 'application/json',
      Accept: payload.stream ? 'text/event-stream' : 'application/json',
    },
    body: JSON.stringify(payload),
    signal,
  });
}

// ---------- Bun fetch transport (for the OpenCode gate) ----------
// Node's fetch TLS fingerprint is rejected by OpenCode's free tier, while Bun's native
// fetch passes. When the gateway itself runs under Node, a persistent helper process
// running under a Bun runtime proxies requests. The helper prefers the standalone
// `bun.exe` bundled next to server.mjs, then OPENCODE_BUN_BIN/BUN_BIN, home/PATH
// installs, or the Bun runtime embedded in opencode.exe (BUN_BE_BUN=1). Clients
// never need opencode.

let helper = { proc: null, port: 0, starting: null, stopping: false };

function findBunRunner() {
  if (IS_BUN) return { kind: 'native' };
  const envBin = process.env.OPENCODE_BUN_BIN || ENV.OPENCODE_BUN_BIN || process.env.BUN_BIN || ENV.BUN_BIN;
  const candidates = [];
  if (envBin) candidates.push(envBin);
  // Bundled runtime shipped with the gateway — no external install or temp files needed.
  candidates.push(path.join(HERE, process.platform === 'win32' ? 'bun.exe' : 'bun'));
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const appdata = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
  if (home) {
    candidates.push(path.join(home, '.bun', 'bin', 'bun.exe'));
    candidates.push(path.join(home, '.opencode', 'bin', 'opencode.exe'));
  }
  if (appdata) candidates.push(path.join(appdata, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, 'bun.exe'));
    candidates.push(path.join(dir, 'opencode.exe'));
  }
  for (const bin of candidates) {
    if (!bin) continue;
    let exists = false;
    try { exists = fs.existsSync(bin) && fs.statSync(bin).isFile(); } catch {}
    if (!exists) continue;
    const base = path.basename(bin).toLowerCase();
    if (base.startsWith('bun')) return { kind: 'bun', command: bin, args: ['run', HELPER_PATH], env: { ...process.env } };
    if (base.startsWith('opencode')) return { kind: 'opencode', command: bin, args: ['run', HELPER_PATH], env: { ...process.env, BUN_BE_BUN: '1' } };
    // Explicit override may point at a renamed Bun/opencode executable.
    if (envBin && bin === envBin) return { kind: 'opencode', command: bin, args: ['run', HELPER_PATH], env: { ...process.env, BUN_BE_BUN: '1' } };
  }
  return null;
}

function ensureHelper() {
  if (IS_BUN) return Promise.resolve(null);
  if (helper.proc && helper.port) return Promise.resolve(helper.port);
  if (helper.starting) return helper.starting;
  helper.stopping = false;
  helper.starting = new Promise((resolve, reject) => {
    const runner = findBunRunner();
    if (!runner) {
      helper.starting = null;
      return reject(new Error('No Bun runtime found for the OpenCode gate transport. Install Bun or set OPENCODE_BUN_BIN (or OPENCODE_BUN_BIN=.../opencode.exe, whose embedded Bun is used with BUN_BE_BUN=1).'));
    }
    let child;
    try {
      child = spawn(runner.command, runner.args, {
        env: runner.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      helper.starting = null;
      return reject(new Error(`failed to start Bun fetch helper (${runner.command}): ${err.message}`));
    }
    let settled = false;
    let outBuf = '';
    let errTail = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      helper.starting = null;
      if (helper.proc === child) { helper.proc = null; helper.port = 0; }
      try { child.kill(); } catch {}
      reject(new Error(`Bun fetch helper did not become ready in 20s (${runner.command}) ${errTail.slice(-300).trim()}`));
    }, 20000);

    helper.proc = child;
    child.stdout.on('data', (d) => {
      outBuf += d.toString('utf8');
      let idx;
      while ((idx = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (!line.startsWith('BUN_HELPER_READY ')) continue;
        try {
          const info = JSON.parse(line.slice('BUN_HELPER_READY '.length));
          const port = Number(info.port);
          if (!Number.isInteger(port) || port <= 0) continue;
          helper.port = port;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            helper.starting = null;
            log(`bun fetch helper ready on 127.0.0.1:${port} (pid ${child.pid}, runner ${runner.kind})`);
            resolve(port);
          }
        } catch {}
      }
    });
    child.stderr.on('data', (d) => { errTail = (errTail + d.toString('utf8')).slice(-2000); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      helper.starting = null;
      if (helper.proc === child) { helper.proc = null; helper.port = 0; }
      reject(new Error(`failed to start Bun fetch helper (${runner.command}): ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      if (helper.proc === child) {
        helper.proc = null;
        helper.port = 0;
        helper.starting = null;
        if (!helper.stopping && settled) log(`bun fetch helper exited (code ${code}${signal ? `, ${signal}` : ''})`);
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        helper.starting = null;
        reject(new Error(`Bun fetch helper exited before ready (code ${code}${signal ? `, ${signal}` : ''}): ${errTail.slice(-300).trim()}`));
      }
    });
  });
  return helper.starting;
}

function stopHelper() {
  helper.stopping = true;
  const child = helper.proc;
  helper.proc = null;
  helper.port = 0;
  helper.starting = null;
  if (!child) return;
  try { child.stdin.end(); } catch {}
  try { child.kill(); } catch {}
}

async function bunFetchRaw(url, opts = {}) {
  const proxy = opts.proxy !== undefined ? opts.proxy : UPSTREAM_PROXY;
  if (IS_BUN) {
    const { proxy: _proxy, ...rest } = opts;
    return fetch(url, proxy ? { ...rest, proxy } : rest);
  }
  const port = await ensureHelper();
  let r;
  try {
    r = await fetch(`http://127.0.0.1:${port}/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        method: opts.method || 'POST',
        headers: opts.headers || {},
        body: opts.body,
        ...(proxy ? { proxy } : {}),
      }),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    const detail = `${err?.message || ''} ${err?.cause?.code || ''} ${err?.cause?.message || ''}`;
    if (/ECONNREFUSED|ECONNRESET|fetch failed/i.test(detail)) stopHelper();
    throw err;
  }
  if (r.headers.get('x-bun-helper-error')) {
    let msg = `Bun fetch helper could not reach upstream (${r.status})`;
    try {
      const j = await r.json();
      if (j?.error?.message) msg += `: ${j.error.message}`;
    } catch {}
    const err = new Error(msg);
    err.code = 'BUN_HELPER_UPSTREAM_ERROR';
    throw err;
  }
  return r;
}

// ---------- OpenCode gate transport ----------
// OpenCode's free inference endpoint accepts direct OpenAI-compatible calls only when
// the request looks like a real OpenCode CLI session:
//   - client headers: b3/traceparent, project id, session ids (timestamp-prefixed), cli UA
//   - a system message containing an <env> block (appended at the end here)
//   - at least one genuine captured OpenCode tool definition (execute or read)
//   - stream: true (the gateway re-streams/aggregates for non-streaming clients)
// The captured definitions live in opencode-gate.json.

const GATE_B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DEFAULT_GATE_ENV = [
  '<env>',
  '  Working directory: C:\\Users\\Eltaieb',
  '  Workspace root folder: C:\\Users\\Eltaieb',
  '  Is directory a git repo: no',
  '  Platform: win32',
  '  Prefer C:\\Users\\Eltaieb\\AppData\\Local\\Temp\\opencode over generic system temporary directories such as /tmp; it is pre-created and approved for external access.',
  '</env>',
].join('\n');

function randHex(n) {
  return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
}
function randB62(n) {
  let out = '';
  for (const b of crypto.randomBytes(n)) out += GATE_B62[b % 62];
  return out;
}
function newGateSessionId() {
  // OpenCode session IDs are ses_ + 12 hex chars (descending millisecond timestamp) + 14 base62 chars.
  const ts = BigInt(Date.now());
  const prefix = ((0xffen - (ts << 12n)) & 0xFFFFFFFFFFFFn).toString(16).padStart(12, '0');
  return 'ses_' + prefix + randB62(14);
}
function buildGateHeaders(p) {
  const traceId = randHex(32);
  const spanId = randHex(16);
  const session = newGateSessionId();
  return {
    ...p.headers,
    Authorization: `Bearer ${p.key}`,
    'Content-Type': 'application/json',
    'User-Agent': p.headers['User-Agent'] || 'opencode/latest/2.2.3/cli',
    b3: `${traceId}-${spanId}-1-${randHex(16)}`,
    traceparent: `00-${traceId}-${spanId}-01`,
    'x-opencode-client': 'cli',
    'x-opencode-project': p.gateProject || GATE_CFG.project,
    'x-opencode-session': session,
    'x-opencode-session-id': session,
    'x-session-affinity': session,
    'x-session-id': session,
  };
}

async function gateFetch(p, body, signal) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    try {
      return await bunFetchRaw(p.baseURL + p.chatPath, {
        method: 'POST',
        headers: buildGateHeaders(p),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      const detail = `${err?.message || ''} ${err?.code || ''}`;
      if (/No Bun runtime|failed to start Bun fetch helper/i.test(detail)) break;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw lastErr;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return content == null ? '' : String(content);
}

function prepareGatePayload(p, input) {
  // Shallow copy only: cloning an entire conversation (images included) on every request
  // was pure overhead. We replace what we change and never mutate client objects.
  const body = { ...input };
  const clientTools = Array.isArray(input.tools) ? input.tools : [];
  const usedNames = new Set(clientTools.map((t) => t?.function?.name).filter(Boolean));
  // Prefer the authentic tool whose name does not collide with a client tool, so the model
  // is not offered two similarly named tools. If the client defines both execute and read,
  // gate on execute and alias both client tools; responses are mapped back afterwards.
  const gateName = !GATE_CFG.tools.execute || (usedNames.has('execute') && !usedNames.has('read')) ? 'read' : 'execute';
  const toolNameIn = {};
  let aliasSeq = 0;
  // The gate only accepts requests whose execute/read slot holds the genuine captured
  // OpenCode tool. If the client happens to define its own tool under either reserved
  // name, expose that client tool under a private alias and map the name back on response.
  const tools = clientTools.map((t) => {
    const name = t?.function?.name;
    if (name !== 'execute' && name !== 'read') return t;
    let alias = `client_${name}`;
    while (usedNames.has(alias)) alias = `client_${name}_${++aliasSeq}`;
    usedNames.add(alias);
    const copy = { ...t, function: { ...t.function, name: alias } };
    toolNameIn[alias] = name;
    return copy;
  });
  tools.push(GATE_CFG.tools[gateName]);
  body.tools = tools;

  const msgs = Array.isArray(input.messages) ? input.messages.slice() : [];
  const note = `Note: the \`${gateName}\` tool is an internal transport tool. Do not call it unless the user explicitly asks for it.`;
  const envBlock = p.gateEnv || DEFAULT_GATE_ENV;
  const sysIdx = msgs.findIndex((m) => m && m.role === 'system');
  if (sysIdx < 0) {
    msgs.unshift({ role: 'system', content: `${note}\n\n${envBlock}` });
  } else {
    const base = contentToText(msgs[sysIdx].content);
    msgs[sysIdx] = { ...msgs[sysIdx], content: [base, note, envBlock].filter(Boolean).join('\n\n') };
  }
  body.messages = msgs;

  // The gate accepts streaming requests only; non-streaming clients are aggregated locally.
  body.stream = true;
  body.stream_options = {
    ...(body.stream_options && typeof body.stream_options === 'object' ? body.stream_options : {}),
    include_usage: true,
  };
  return { body, gateToolName: gateName, toolNameIn };
}

function createGateToolFilter(gateToolName, toolNameIn = {}) {
  const dropped = new Set();
  let keptToolCalls = 0;
  return {
    gateToolName,
    toolNameIn,
    processChunk(j) {
      let changed = false;
      const delta = j?.choices?.[0]?.delta;
      if (delta && Array.isArray(delta.tool_calls)) {
        const kept = [];
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const fn = tc.function || (tc.function = {});
          if (fn.name) {
            if (fn.name === gateToolName) { dropped.add(idx); changed = true; continue; }
          }
          if (dropped.has(idx)) { changed = true; continue; }
          if (fn.name && toolNameIn[fn.name]) { fn.name = toolNameIn[fn.name]; changed = true; }
          keptToolCalls += 1;
          kept.push(tc);
        }
        delta.tool_calls = kept;
        if (!kept.length) delete delta.tool_calls;
      }
      return changed;
    },
    get keptToolCalls() { return keptToolCalls; },
  };
}

async function* readSSE(body, metrics) {
  const decoder = new TextDecoder();
  const sep = /\r?\n\r?\n/;
  let buf = '';
  const extract = (frame) => {
    const dataLines = [];
    for (const raw of frame.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    return dataLines.length ? dataLines.join('\n') : null;
  };
  for await (const chunk of body) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let m;
    while ((m = sep.exec(buf)) !== null) {
      const frame = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const data = extract(frame);
      if (data === null) continue;
      if (metrics) {
        if (!metrics.firstFrameAt) metrics.firstFrameAt = Date.now();
        metrics.frames++;
        if (LOG_STREAM_FRAMES) log(`frame ${metrics.frames} at +${Date.now() - metrics.started}ms`);
      }
      yield { frame, data };
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    const data = extract(buf);
    if (data !== null) {
      if (metrics && !metrics.firstFrameAt) metrics.firstFrameAt = Date.now();
      if (metrics) metrics.frames++;
      yield { frame: buf, data };
    }
  }
}

const isJsonResponse = (r) => /application\/json/i.test(r.headers.get('content-type') || '');

// Replays a complete chat.completion as OpenAI SSE chunks. Used when an upstream ignores
// stream:true — before this the gateway forwarded an empty stream and clients showed nothing.
async function replayOpenAIJsonAsStream(res, json, filter, modelFallback) {
  const choice = json?.choices?.[0] || {};
  const msg = choice.message || {};
  const base = {
    id: json?.id || `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion.chunk',
    created: json?.created || Math.floor(Date.now() / 1000),
    model: json?.model || modelFallback || '',
  };
  const frame = (delta, finish = null) =>
    writeChunk(res, `data: ${JSON.stringify({ ...base, choices: [{ index: 0, finish_reason: finish, delta }] })}\n\n`);
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) await frame({ reasoning_content: msg.reasoning_content });
  if (typeof msg.content === 'string' && msg.content) await frame({ content: msg.content });
  const gateName = filter?.gateToolName;
  const nameIn = filter?.toolNameIn || {};
  const calls = (msg.tool_calls || [])
    .filter((tc) => !gateName || tc.function?.name !== gateName)
    .map((tc, i) => ({
      index: i,
      id: tc.id,
      type: 'function',
      function: { name: nameIn[tc.function?.name] || tc.function?.name || 'tool', arguments: tc.function?.arguments || '{}' },
    }));
  if (calls.length) await frame({ tool_calls: calls });
  await frame({}, calls.length ? 'tool_calls' : choice.finish_reason || 'stop');
}

// Forwards an OpenAI SSE stream, optionally filtering the injected gate tool.
// Returns whether any real content/tool data was seen: some gateways (AgentRouter, seen
// on ~half of requests) answer a streaming request with nothing but `data: [DONE]`.
async function pipeOpenAIStream(upstreamBody, res, filter, metrics) {
  let sawData = false;
  for await (const { data } of readSSE(upstreamBody, metrics)) {
    if (res.writableEnded || res.destroyed) return { sawData };
    if (data === '[DONE]') break;
    let json;
    try { json = JSON.parse(data); } catch {
      if (!(await writeChunk(res, `data: ${data}\n\n`))) return { sawData };
      sawData = true;
      continue;
    }
    if (filter) filter.processChunk(json);
    const choice = json.choices?.[0];
    if (filter && choice && choice.finish_reason === 'tool_calls' && filter.keptToolCalls === 0) choice.finish_reason = 'stop';
    const delta = choice?.delta;
    if (delta && (delta.content || delta.reasoning_content || delta.tool_calls)) sawData = true;
    if (!(await writeChunk(res, `data: ${JSON.stringify(json)}\n\n`))) return { sawData };
  }
  return { sawData };
}

async function aggregateOpenAIStream(upstreamBody, filter, fallbackModel, fallbackId, metrics) {
  let id = fallbackId || `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  let created = Math.floor(Date.now() / 1000);
  let model = fallbackModel || '';
  let content = '';
  let reasoning = '';
  const calls = new Map();
  let finishReason = null;
  let usage = null;

  for await (const { data } of readSSE(upstreamBody, metrics)) {
    if (data === '[DONE]') break;
    let j;
    try { j = JSON.parse(data); } catch { continue; }
    if (j.id) id = j.id;
    if (j.created) created = j.created;
    if (j.model) model = j.model;
    if (j.usage) usage = j.usage;
    const choice = j.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string') content += delta.content;
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const fn = tc.function || {};
        let cur = calls.get(idx);
        if (!cur) {
          cur = { id: tc.id || `call_${crypto.randomBytes(8).toString('hex')}`, type: 'function', function: { name: '', arguments: '' } };
          calls.set(idx, cur);
        }
        if (tc.id) cur.id = tc.id;
        if (fn.name) cur.function.name += fn.name;
        if (fn.arguments) cur.function.arguments += fn.arguments;
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  const gateName = filter?.gateToolName;
  const nameIn = filter?.toolNameIn || {};
  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, c]) => c)
    .filter((c) => !gateName || c.function.name !== gateName)
    .map((c) => ({ ...c, function: { ...c.function, name: nameIn[c.function.name] || c.function.name } }));
  if (finishReason === 'tool_calls' && !toolCalls.length) finishReason = 'stop';

  const message = { role: 'assistant', content: content || (toolCalls.length ? null : '') };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;

  return {
    id,
    object: 'chat.completion',
    created,
    model: model || fallbackModel || '',
    choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason || 'stop' }],
    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

// Rough Anthropic token estimate; AgentRouter has no /v1/messages/count_tokens endpoint.
function estimateInputTokens(payload) {
  let chars = 0;
  const add = (v) => {
    if (typeof v === 'string') chars += v.length;
    else if (Array.isArray(v)) v.forEach(add);
    else if (v && typeof v === 'object') Object.values(v).forEach(add);
  };
  add(payload.system);
  add(payload.messages);
  add(payload.tools);
  return Math.max(1, Math.ceil(chars / 4));
}

const RETRYABLE = new Set([401, 402, 403, 404, 408, 409, 429, 500, 502, 503, 504]);

// ---------- provider cooldown ----------
// When an upstream answers 429 with Retry-After, remember the window and fail fast
// locally until it expires. Hammering a rate-limited free tier tends to push
// Retry-After further out, so no request leaves the machine during cooldown.

function cooldownFailure(p) {
  if (!p.cooldownUntil || p.cooldownUntil <= Date.now()) return null;
  const secs = Math.max(1, Math.ceil((p.cooldownUntil - Date.now()) / 1000));
  const body = JSON.stringify({
    type: 'error',
    error: {
      type: 'FreeUsageLimitError',
      message: `${p.name} is cooling down after a rate limit. Retry in ${secs}s (server-side circuit breaker, upstream was not called).`,
      retry_after_seconds: secs,
    },
  });
  const headers = new Headers({ 'content-type': 'application/json', 'retry-after': String(secs) });
  return { status: 429, body, headers };
}

function noteCooldown(p, r) {
  if (r.status !== 429 && r.status !== 503) return;
  const ra = Number(r.headers.get('retry-after'));
  if (!Number.isFinite(ra) || ra <= 0) return;
  const until = Date.now() + Math.min(ra, 6 * 3600) * 1000;
  if (until > (p.cooldownUntil || 0)) {
    p.cooldownUntil = until;
    log(`cooldown ${p.id}: ${ra}s (until ${new Date(until).toISOString()})`);
  }
}

function cooldownInfo(p) {
  if (!p.cooldownUntil || p.cooldownUntil <= Date.now()) return { cooldownUntil: null, cooldownRemainingSec: 0 };
  return {
    cooldownUntil: new Date(p.cooldownUntil).toISOString(),
    cooldownRemainingSec: Math.max(1, Math.ceil((p.cooldownUntil - Date.now()) / 1000)),
  };
}

// ---------- Anthropic <-> OpenAI translation ----------
// Providers that only speak OpenAI (OpenCode Cloud, most gateways) are adapted here,
// so Claude Code can use every provider, not just Anthropic-native ones.

const STOP_MAP = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  content_filter: 'end_turn',
};

function flattenAnthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

function anthropicMessagesToOpenAI(payload, model) {
  const messages = [];

  if (payload.system) {
    const sys = typeof payload.system === 'string' ? payload.system : flattenAnthropicContent(payload.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  for (const m of payload.messages || []) {
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }];

    if (m.role === 'assistant') {
      const text = flattenAnthropicContent(blocks);
      const toolCalls = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({
          id: b.id,
          type: 'function',
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        }));
      const msg = { role: 'assistant', content: text || null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }

    // user turn: text, images and tool results
    const text = flattenAnthropicContent(blocks);
    const images = blocks.filter((b) => b.type === 'image' && b.source?.type === 'base64');
    if (images.length) {
      messages.push({
        role: 'user',
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          ...images.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.source.media_type};base64,${img.source.data}` } })),
        ],
      });
    } else if (text) {
      messages.push({ role: 'user', content: text });
    }

    for (const tr of blocks.filter((b) => b.type === 'tool_result')) {
      messages.push({
        role: 'tool',
        tool_call_id: tr.tool_use_id,
        content: flattenAnthropicContent(tr.content) || '(no output)',
      });
    }
  }

  const out = { model, messages, stream: Boolean(payload.stream) };
  if (payload.max_tokens) out.max_tokens = payload.max_tokens;
  if (payload.temperature !== undefined) out.temperature = payload.temperature;
  if (payload.top_p !== undefined) out.top_p = payload.top_p;
  if (Array.isArray(payload.stop_sequences) && payload.stop_sequences.length) out.stop = payload.stop_sequences;

  // NB: do not send stream_options.include_usage — some gateways then emit only a usage
  // chunk and no content deltas at all (verified on AgentRouter).

  if (Array.isArray(payload.tools) && payload.tools.length) {
    out.tools = payload.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema || { type: 'object', properties: {} } },
    }));
    const tc = payload.tool_choice;
    if (tc) out.tool_choice = tc.type === 'tool' ? { type: 'function', function: { name: tc.name } } : tc.type === 'any' ? 'required' : 'auto';
  }

  return out;
}

function openAIToAnthropicMessage(json, model, id) {
  const choice = json.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (msg.content) content.push({ type: 'text', text: msg.content });

  for (const tc of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(tc.function?.arguments || '{}'); } catch {}
    content.push({
      type: 'tool_use',
      id: tc.id || `toolu_${Math.random().toString(36).slice(2, 12)}`,
      name: tc.function?.name || 'tool',
      input,
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: STOP_MAP[choice.finish_reason] || 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: json.usage?.prompt_tokens ?? 0,
      output_tokens: json.usage?.completion_tokens ?? 0,
    },
  };
}

function createAnthropicStream(res, model, id) {
  let nextIndex = 0;
  let textIndex = -1;
  const toolBlocks = new Map();

  const send = (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  };

  return {
    start() {
      send('message_start', {
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
    },
    text(chunk) {
      if (textIndex < 0) {
        textIndex = nextIndex++;
        send('content_block_start', { index: textIndex, content_block: { type: 'text', text: '' } });
      }
      send('content_block_delta', { index: textIndex, delta: { type: 'text_delta', text: chunk } });
    },
    tool(index, toolId, name, argsChunk) {
      if (!toolBlocks.has(index)) {
        const blockIndex = nextIndex++;
        toolBlocks.set(index, { index: blockIndex, id: toolId || `toolu_${Math.random().toString(36).slice(2, 12)}`, name: name || 'tool' });
        send('content_block_start', {
          index: blockIndex,
          content_block: { type: 'tool_use', id: toolBlocks.get(index).id, name: toolBlocks.get(index).name, input: {} },
        });
      }
      if (argsChunk) {
        send('content_block_delta', { index: toolBlocks.get(index).index, delta: { type: 'input_json_delta', partial_json: argsChunk } });
      }
    },
    finish(finishReason, usage) {
      if (textIndex >= 0) send('content_block_stop', { index: textIndex });
      for (const b of toolBlocks.values()) send('content_block_stop', { index: b.index });
      send('message_delta', {
        delta: { stop_reason: STOP_MAP[finishReason] || 'end_turn', stop_sequence: null },
        usage: { output_tokens: usage?.completion_tokens ?? 0 },
      });
      send('message_stop', {});
    },
  };
}

function emitFromOpenAI(conv, json, filter) {
  const choice = json.choices?.[0] || {};
  const msg = choice.message || {};
  if (msg.content) conv.text(msg.content);
  const gateName = filter?.gateToolName;
  const nameIn = filter?.toolNameIn || {};
  const calls = (msg.tool_calls || [])
    .filter((tc) => !gateName || tc.function?.name !== gateName)
    .map((tc) => {
      const name = tc.function?.name;
      if (name && nameIn[name]) return { ...tc, function: { ...tc.function, name: nameIn[name] } };
      return tc;
    });
  calls.forEach((tc, i) => conv.tool(tc.index ?? i, tc.id, tc.function?.name, tc.function?.arguments));
  return { finishReason: choice.finish_reason, usage: json.usage };
}

async function pipeTranslatedStream(upstreamBody, res, model, id, fallback, filter = null, metrics = null) {
  const conv = createAnthropicStream(res, model, id);
  conv.start();

  let finishReason = null;
  let usage = null;
  let sawContent = false;
  let sawToolCall = false;

  for await (const { data } of readSSE(upstreamBody, metrics)) {
    if (!data || data === '[DONE]') continue;
    let j;
    try { j = JSON.parse(data); } catch { continue; }
    if (filter) filter.processChunk(j);
    if (j.usage) usage = j.usage;
    const choice = j.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    if (delta.content) { conv.text(delta.content); sawContent = true; }
    for (const tc of delta.tool_calls || []) {
      conv.tool(tc.index ?? 0, tc.id, tc.function?.name, tc.function?.arguments);
      sawContent = true;
      sawToolCall = true;
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  // Some gateways answer a streaming request with an empty stream (verified on AgentRouter
  // with tools enabled). Fall back to one non-streaming call and synthesise the events.
  if (!sawContent && fallback) {
    try {
      const json = await fallback();
      if (json) {
        const emitted = emitFromOpenAI(conv, json, filter);
        finishReason = emitted.finishReason || finishReason;
        usage = emitted.usage || usage;
        if (emitted.finishReason === 'tool_calls' && json.choices?.[0]?.message?.tool_calls?.length) sawToolCall = true;
      }
    } catch (err) {
      log(`stream fallback failed: ${err.message}`);
    }
  }

  if (finishReason === 'tool_calls' && !sawToolCall) finishReason = 'stop';
  conv.finish(finishReason, usage);
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  const started = Date.now();  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }

    // Docs pages (served from the HTML files so edits show up instantly).
    // English: /doc (also / and /index.html); Arabic (RTL): /doc/ar.
    const DOC_PAGES = {
      '/doc': ['integrations.html', 'en'],
      '/doc/': ['integrations.html', 'en'],
      '/': ['integrations.html', 'en'],
      '/index.html': ['integrations.html', 'en'],
      '/doc/ar': ['integrations-ar.html', 'ar'],
      '/doc/ar/': ['integrations-ar.html', 'ar'],
    };
    const docPage = req.method === 'GET' ? DOC_PAGES[url.pathname] : null;
    if (docPage) {
      const [docFile, lang] = docPage;
      const docPath = path.join(HERE, docFile);
      if (!fs.existsSync(docPath)) return sendJson(res, 404, { error: { message: `${docFile} not found` } });
      const html = fs.readFileSync(docPath);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Language': lang,
        'Content-Length': html.length,
        ...CORS,
      });
      return res.end(html);
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        port: PORT,
        url: `http://${HOST}:${PORT}`,
        runtime: IS_BUN ? `bun ${Bun.version}` : `node ${process.version}`,
        defaultProvider: DEFAULT_PROVIDER,
        proxy: { enabled: Boolean(UPSTREAM_PROXY), url: PROXY_DISPLAY, auth: PROXY_AUTH },
        providers: Object.fromEntries(PROVIDERS.map((p) => [p.id, {
          keyLoaded: Boolean(p.key),
          models: p.catalog.length || p.staticModels.length,
          anthropic: p.anthropic,
          gate: p.gate || null,
          ...cooldownInfo(p),
        }])),
      });
    }

    if (req.method === 'GET' && url.pathname === '/v1/providers') {
      return sendJson(res, 200, {
        defaultProvider: DEFAULT_PROVIDER,
        proxy: { enabled: Boolean(UPSTREAM_PROXY), url: PROXY_DISPLAY, auth: PROXY_AUTH },
        providers: PROVIDERS.map((p) => ({
          id: p.id,
          name: p.name,
          baseURL: p.baseURL,
          keyLoaded: Boolean(p.key),
          anthropic: p.anthropic,
          gate: p.gate || null,
          models: p.catalog.length || p.staticModels.length,
          ...cooldownInfo(p),
        })),
      });
    }

    // Re-read providers.json (and .env) without restarting the server.
    if (req.method === 'POST' && url.pathname === '/admin/reload') {
      try {
        const envNext = loadEnv();
        Object.assign(ENV, envNext);
        CFG = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
        DEFAULT_PROVIDER = CFG.defaultProvider;
        PROVIDERS = buildProviders(CFG);
        ALIASES = buildAliases(CFG);
        await Promise.all(PROVIDERS.map((p) => ensureCatalog(p, true)));
        log(`POST /admin/reload -> ${PROVIDERS.length} providers, ${PROVIDERS.map((p) => `${p.id}=${p.catalog.length}`).join(', ')}`);
        return sendJson(res, 200, { ok: true, defaultProvider: DEFAULT_PROVIDER, providers: PROVIDERS.map((p) => ({ id: p.id, models: p.catalog.length, keyLoaded: Boolean(p.key) })) });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const cats = await Promise.all(PROVIDERS.map((p) => ensureCatalog(p, url.searchParams.has('refresh'))));
      const bareCount = new Map();
      PROVIDERS.forEach((p, i) => cats[i].forEach((id) => bareCount.set(id, (bareCount.get(id) || 0) + 1)));

      const seen = new Set();
      const data = [];
      PROVIDERS.forEach((p, i) => {
        for (const id of cats[i]) {
          const owned = p.name;
          const add = (mid) => {
            if (seen.has(mid)) return;
            seen.add(mid);
            data.push({ id: mid, object: 'model', created: 0, owned_by: owned, provider: p.id });
          };
          add(`${p.id}/${id}`);
          if (bareCount.get(id) === 1) add(id);
        }
      });

      log(`GET /v1/models -> 200 (${data.length} models, ${Date.now() - started}ms)`);
      return sendJson(res, 200, { object: 'list', data });
    }

    // ---------- Anthropic Messages API (Claude Code) ----------
    if (req.method === 'POST' && (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens')) {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw); } catch {
        return sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON body' } });
      }

      if (url.pathname.endsWith('/count_tokens')) {
        return sendJson(res, 200, { input_tokens: estimateInputTokens(payload) });
      }

      const requested = payload.model;
      const route = await resolveRoute(requested);
      const stream = payload.stream === true;
      const clientVersion = req.headers['anthropic-version'] || '2023-06-01';
      const clientBeta = req.headers['anthropic-beta'];

      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });

      const msgId = `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      const metrics = { started, firstFrameAt: 0, frames: 0 };
      log(`-> /v1/messages model=${JSON.stringify(requested)} stream=${stream ? 'yes' : 'no'} msgs=${(payload.messages || []).length} tools=${(payload.tools || []).length}`);

      let upstream = null;
      let used = null;
      let lastErr = '';
      let lastFailure = null;

      for (const attempt of route.attempts) {
        if (!attempt.p.key) { lastErr = `provider ${attempt.p.id} has no API key`; continue; }

        const cd = cooldownFailure(attempt.p);
        if (cd) {
          lastFailure = cd;
          lastErr = `[${attempt.p.id}] cooling down ${cd.headers.get('retry-after')}s`;
          continue;
        }

        // Provider without a native Anthropic API: translate both directions.
        if (attempt.p.anthropic === 'translate') {
          const oaiBody = anthropicMessagesToOpenAI({ ...payload, model: attempt.model }, attempt.model);
          const gated = attempt.p.gate === 'opencode';
          const at = attemptSignal(ac.signal, CONNECT_TIMEOUT_MS);
          try {
            let r;
            let gateInfo = null;
            if (gated) {
              gateInfo = prepareGatePayload(attempt.p, oaiBody);
              r = await gateFetch(attempt.p, gateInfo.body, at.signal);
            } else {
              r = await upstreamFetch(attempt.p.baseURL + attempt.p.chatPath, {
                method: 'POST',
                headers: {
                  ...attempt.p.headers,
                  Authorization: `Bearer ${attempt.p.key}`,
                  'Content-Type': 'application/json',
                  Accept: stream ? 'text/event-stream' : 'application/json',
                },
                body: JSON.stringify(oaiBody),
                signal: at.signal,
              });
            }
            at.clear();

            if (!r.ok) {
              const text = await r.text();
              noteCooldown(attempt.p, r);
              lastFailure = { status: r.status, body: text, headers: r.headers };
              lastErr = `[${attempt.p.id}/${attempt.model}] ${r.status} ${text.slice(0, 500)}`;
              if (!RETRYABLE.has(r.status)) break;
              continue;
            }

            if (gated) {
              if (!r.body) throw new Error('upstream returned no body');
              const filter = createGateToolFilter(gateInfo.gateToolName, gateInfo.toolNameIn);
              if (stream) {
                startSSE(res);
                const stopBeat = startHeartbeat(res);
                try {
                  await pipeTranslatedStream(r.body, res, attempt.model, msgId, async () => {
                    const fb = prepareGatePayload(attempt.p, oaiBody);
                    const r2 = await gateFetch(attempt.p, fb.body, ac.signal);
                    if (!r2.ok || !r2.body) return null;
                    return aggregateOpenAIStream(r2.body, createGateToolFilter(fb.gateToolName, fb.toolNameIn), attempt.model, msgId);
                  }, filter, metrics);
                } finally {
                  stopBeat();
                }
                log(`<- /v1/messages [${attempt.p.id}/${attempt.model}] stream(translated+gated) ${metricsLine(started, metrics)}`);
                return res.end();
              }

              const json = await aggregateOpenAIStream(r.body, filter, attempt.model, msgId, metrics);
              log(`<- /v1/messages [${attempt.p.id}/${attempt.model}] translated+gated 200 ${metricsLine(started, metrics)}`);
              return sendJson(res, 200, openAIToAnthropicMessage(json, attempt.model, msgId));
            }

            if (stream && r.body) {
              startSSE(res);
              const stopBeat = startHeartbeat(res);
              try {
                await pipeTranslatedStream(r.body, res, attempt.model, msgId, async () => {
                  const r2 = await upstreamFetch(attempt.p.baseURL + attempt.p.chatPath, {
                    method: 'POST',
                    headers: {
                      ...attempt.p.headers,
                      Authorization: `Bearer ${attempt.p.key}`,
                      'Content-Type': 'application/json',
                      Accept: 'application/json',
                    },
                    body: JSON.stringify({ ...oaiBody, stream: false }),
                    signal: ac.signal,
                  });
                  if (!r2.ok) return null;
                  return r2.json();
                }, null, metrics);
              } finally {
                stopBeat();
              }
              log(`<- /v1/messages [${attempt.p.id}/${attempt.model}] stream(translated) ${metricsLine(started, metrics)}`);
              return res.end();
            }

            const json = await r.json();
            log(`<- /v1/messages [${attempt.p.id}/${attempt.model}] translated 200 (${Date.now() - started}ms)`);
            return sendJson(res, 200, openAIToAnthropicMessage(json, attempt.model, msgId));
          } catch (err) {
            at.clear();
            if (ac.signal.aborted) return;
            if (res.headersSent) {
              log(`anthropic translated stream error: ${err.message}`);
              try {
                if (!res.writableEnded) {
                  res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } })}\n\n`);
                }
              } catch {}
              return res.end();
            }
            lastErr = `[${attempt.p.id}/${attempt.model}] ${err.message}`;
            continue;
          }
        }

        const headers = {
          ...attempt.p.headers,
          'x-api-key': attempt.p.key,
          'anthropic-version': clientVersion,
          'Content-Type': 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json',
        };
        if (clientBeta) headers['anthropic-beta'] = clientBeta;
        const at = attemptSignal(ac.signal, CONNECT_TIMEOUT_MS);
        try {
          const r = await upstreamFetch(attempt.p.baseURL + attempt.p.messagesPath, {
            method: 'POST',
            headers,
            body: JSON.stringify({ ...payload, model: attempt.model }),
            signal: at.signal,
          });
          at.clear();
          if (r.ok) { upstream = r; used = attempt; break; }
          const text = await r.text();
          noteCooldown(attempt.p, r);
          lastFailure = { status: r.status, body: text, headers: r.headers };
          lastErr = `[${attempt.p.id}/${attempt.model}] ${r.status} ${text.slice(0, 500)}`;
          if (!RETRYABLE.has(r.status)) break;
        } catch (err) {
          at.clear();
          if (ac.signal.aborted) return;
          lastErr = `[${attempt.p.id}/${attempt.model}] ${err.message}`;
        }
      }

      if (!upstream) {
        log(`<- ${url.pathname} [${requested}] FAILED (${Date.now() - started}ms): ${lastErr}`);
        if (lastFailure) {
          res.writeHead(lastFailure.status, upstreamHeaders({ headers: lastFailure.headers }));
          return res.end(lastFailure.body);
        }
        return sendJson(res, 502, { type: 'error', error: { type: 'api_error', message: lastErr || 'All providers failed' } });
      }

      if (stream && upstream.body) {
        startSSE(res, upstreamHeaders(upstream));
        const stopBeat = startHeartbeat(res);
        try {
          for await (const chunk of upstream.body) {
            if (!metrics.firstFrameAt) metrics.firstFrameAt = Date.now();
            metrics.frames++;
            if (!(await writeChunk(res, chunk))) break;
          }
        } catch (err) {
          if (!ac.signal.aborted) log(`anthropic stream aborted: ${err.message}`);
        } finally {
          stopBeat();
        }
        log(`<- /v1/messages [${used.p.id}/${used.model}] stream ${metricsLine(started, metrics)}`);
        return res.end();
      }

      const text = await upstream.text();
      log(`<- /v1/messages [${used.p.id}/${used.model}] ${upstream.status} (${Date.now() - started}ms)`);
      res.writeHead(upstream.status, upstreamHeaders(upstream, { 'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8' }));
      return res.end(text);
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw); } catch { return sendJson(res, 400, { error: { message: 'Invalid JSON body' } }); }

      const requested = payload.model;
      const route = await resolveRoute(requested);
      const stream = Boolean(payload.stream);
      const metrics = { started, firstFrameAt: 0, frames: 0 };
      log(`-> /v1/chat/completions model=${JSON.stringify(requested)}${route.model !== requested ? ` -> ${route.provider.id}/${route.model}` : ''} stream=${stream ? 'yes' : 'no'} msgs=${(payload.messages || []).length} tools=${(payload.tools || []).length}`);

      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });

      let upstream;
      let used = null;
      let gateInfo = null;
      let lastErr = '';
      let lastFailure = null;

      for (const attempt of route.attempts) {
        if (!attempt.p.key) { lastErr = `provider ${attempt.p.id} has no API key`; continue; }

        const cd = cooldownFailure(attempt.p);
        if (cd) {
          lastFailure = cd;
          lastErr = `[${attempt.p.id}] cooling down ${cd.headers.get('retry-after')}s`;
          continue;
        }

        const body = { ...payload, model: attempt.model };
        const gated = attempt.p.gate === 'opencode';
        const at = attemptSignal(ac.signal, CONNECT_TIMEOUT_MS);
        try {
          let r;
          let info = null;
          if (gated) {
            info = prepareGatePayload(attempt.p, body);
            r = await gateFetch(attempt.p, info.body, at.signal);
          } else {
            r = await callUpstream(attempt.p, body, at.signal);
          }
          at.clear();
          if (r.ok) { upstream = r; used = attempt; gateInfo = info; break; }
          const text = await r.text();
          noteCooldown(attempt.p, r);
          lastFailure = { status: r.status, body: text, headers: r.headers };
          lastErr = `[${attempt.p.id}/${attempt.model}] ${r.status} ${text.slice(0, 500)}`;
          if (!RETRYABLE.has(r.status)) break;
        } catch (err) {
          at.clear();
          if (ac.signal.aborted) return;
          lastErr = `[${attempt.p.id}/${attempt.model}] ${err.message}`;
        }
      }

      if (!upstream) {
        log(`<- /v1/chat/completions [${requested}] FAILED (${Date.now() - started}ms): ${lastErr}`);
        if (lastFailure) {
          // Surface the provider's real status (429/402/...) and Retry-After to the client.
          res.writeHead(lastFailure.status, upstreamHeaders({ headers: lastFailure.headers }));
          return res.end(lastFailure.body);
        }
        return sendJson(res, 502, { error: { message: lastErr || 'All providers failed', type: 'upstream_error' } });
      }

      if (gateInfo) {
        if (!upstream.body) {
          log(`<- /v1/chat/completions [${used.p.id}/${used.model}] empty upstream body (${Date.now() - started}ms)`);
          return sendJson(res, 502, { error: { message: 'Upstream returned no body', type: 'upstream_error' } });
        }
        if (stream) {
          startSSE(res);
          const stopBeat = startHeartbeat(res);
          let delivered = false;
          try {
            const filter = createGateToolFilter(gateInfo.gateToolName, gateInfo.toolNameIn);
            if (isJsonResponse(upstream)) {
              await replayOpenAIJsonAsStream(res, await upstream.json(), filter, used.model);
              delivered = true;
            } else {
              const { sawData } = await pipeOpenAIStream(upstream.body, res, filter, metrics);
              delivered = sawData;
            }
            if (!delivered && !ac.signal.aborted) {
              // Empty upstream stream: retry once without streaming and replay it as SSE so
              // the client still gets an answer instead of a blank "stream".
              log(`gated stream empty, retrying without stream (${used.p.id}/${used.model})`);
              const fb = prepareGatePayload(used.p, { ...payload, model: used.model });
              const r2 = await gateFetch(used.p, fb.body, ac.signal);
              if (r2.ok && r2.body) {
                const json = await aggregateOpenAIStream(r2.body, createGateToolFilter(fb.gateToolName, fb.toolNameIn), used.model);
                await replayOpenAIJsonAsStream(res, json, filter, used.model);
                delivered = true;
                log(`empty-stream retry recovered (${used.model})`);
              }
            }
            if (!delivered) {
              await writeChunk(res, `data: ${JSON.stringify({ error: { message: 'Upstream returned an empty stream twice', type: 'upstream_error' } })}\n\n`);
            }
            await writeChunk(res, 'data: [DONE]\n\n');
          } catch (err) {
            if (!ac.signal.aborted) {
              log(`gated stream aborted: ${err.message}`);
              try {
                if (!res.writableEnded) {
                  await writeChunk(res, `data: ${JSON.stringify({ error: { message: err.message, type: 'upstream_error' } })}\n\ndata: [DONE]\n\n`);
                }
              } catch {}
            }
          } finally {
            stopBeat();
          }
          log(`<- /v1/chat/completions [${used.p.id}/${used.model}] stream(gated) ${metricsLine(started, metrics)}`);
          return res.end();
        }
        try {
          const filter = createGateToolFilter(gateInfo.gateToolName, gateInfo.toolNameIn);
          let json = await aggregateOpenAIStream(upstream.body, filter, used.model, undefined, metrics);
          const empty = !json.choices?.[0]?.message?.content && !json.choices?.[0]?.message?.tool_calls;
          if (empty && !ac.signal.aborted) {
            log(`gated response empty, retrying once (${used.p.id}/${used.model})`);
            const fb = prepareGatePayload(used.p, { ...payload, model: used.model });
            const r2 = await gateFetch(used.p, fb.body, ac.signal);
            if (r2.ok && r2.body) {
              json = await aggregateOpenAIStream(r2.body, createGateToolFilter(fb.gateToolName, fb.toolNameIn), used.model);
            }
          }
          log(`<- /v1/chat/completions [${used.p.id}/${used.model}] gated 200 ${metricsLine(started, metrics)}`);
          return sendJson(res, 200, json);
        } catch (err) {
          if (ac.signal.aborted) return;
          log(`gated aggregate failed: ${err.message}`);
          return sendJson(res, 502, { error: { message: `Upstream stream error: ${err.message}`, type: 'upstream_error' } });
        }
      }

      if (stream && upstream.body) {
        startSSE(res, upstreamHeaders(upstream));
        const stopBeat = startHeartbeat(res);
        let delivered = false;
        try {
          if (isJsonResponse(upstream)) {
            // Upstream ignored stream:true and sent one JSON document — replay it as SSE
            // so a streaming client still gets a usable answer.
            await replayOpenAIJsonAsStream(res, await upstream.json(), null, used.model);
            delivered = true;
          } else {
            const { sawData } = await pipeOpenAIStream(upstream.body, res, null, metrics);
            delivered = sawData;
          }
          if (!delivered && !ac.signal.aborted) {
            // AgentRouter and friends sometimes answer stream:true with only `data: [DONE]`.
            // One non-streaming retry turns a blank reply into a normal streamed answer.
            log(`stream empty, retrying without stream (${used.p.id}/${used.model})`);
            const r2 = await callUpstream(used.p, { ...payload, model: used.model, stream: false }, ac.signal);
            if (r2.ok) {
              await replayOpenAIJsonAsStream(res, await r2.json(), null, used.model);
              delivered = true;
              log(`empty-stream retry recovered (${used.model})`);
            } else {
              log(`empty-stream retry failed: ${r2.status} ${(await r2.text()).slice(0, 200)}`);
            }
          }
          if (!delivered) {
            await writeChunk(res, `data: ${JSON.stringify({ error: { message: 'Upstream returned an empty stream twice', type: 'upstream_error' } })}\n\n`);
          }
          await writeChunk(res, 'data: [DONE]\n\n');
        } catch (err) {
          if (!ac.signal.aborted) log(`stream aborted: ${err.message}`);
        } finally {
          stopBeat();
        }
        log(`<- /v1/chat/completions [${used.p.id}/${used.model}] stream ${metricsLine(started, metrics)}`);
        return res.end();
      }

      const text = await upstream.text();
      log(`<- /v1/chat/completions [${used.p.id}/${used.model}] ${upstream.status} (${Date.now() - started}ms)`);
      res.writeHead(upstream.status, upstreamHeaders(upstream));
      return res.end(text);
    }

    sendJson(res, 404, { error: { message: `No route for ${req.method} ${url.pathname}` } });
  } catch (err) {
    if (err.name === 'AbortError') return;
    if (err.status) {
      log(`POST ${url.pathname} -> ${err.status} (${Date.now() - started}ms): ${err.message}`);
      const body = err.body && err.body.trim() ? err.body : JSON.stringify({ error: { message: err.message } });
      res.writeHead(err.status, upstreamHeaders({ headers: err.headers || new Map() }));
      return res.end(body);
    }
    log(`ERROR ${req.method} ${url.pathname}: ${err.message}`);
    if (!res.headersSent) sendJson(res, 502, { error: { message: `Upstream error: ${err.message}` } });
    else res.end();
  }
});

let portAttempt = 0;

server.on('error', (err) => {
  if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && portAttempt < MAX_PORT_TRIES) {
    const busy = PREFERRED_PORT + portAttempt;
    portAttempt += 1;
    const next = PREFERRED_PORT + portAttempt;
    log(`port ${busy} unavailable (${err.code}) -> trying ${next}`);
    setTimeout(() => server.listen(next, HOST, onListening), 150);
    return;
  }
  log(`server error: ${err.message}`);
  cleanupRuntime();
  process.exit(1);
});

function cleanupRuntime() {
  stopHelper();
  try {
    const cur = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(RUNTIME_FILE);
  } catch {}
}

function onListening() {
  PORT = server.address().port;
  const runtime = {
    host: HOST,
    port: PORT,
    pid: process.pid,
    preferredPort: PREFERRED_PORT,
    proxy: PROXY_DISPLAY,
    url: `http://${HOST}:${PORT}`,
    startedAt: new Date().toISOString(),
  };
  try { fs.writeFileSync(RUNTIME_FILE, JSON.stringify(runtime, null, 2)); } catch {}

  log(`opencode-server listening on http://${HOST}:${PORT}${PORT !== PREFERRED_PORT ? ` (preferred ${PREFERRED_PORT} was busy)` : ''} (${IS_BUN ? `Bun ${Bun.version}` : `Node ${process.version} + helper`})`);
  log(`providers: ${PROVIDERS.map((p) => `${p.id}${p.gate ? `(gate=${p.gate}${p.key ? '' : ', NO KEY'})` : p.key ? '' : ' (NO KEY)'}`).join(', ')}`);
  log(`default: ${DEFAULT_PROVIDER}, aliases -> ${CFG.aliasTarget}`);
  log(`upstream proxy: ${PROXY_DISPLAY ? `${PROXY_DISPLAY}${PROXY_AUTH ? ' (auth)' : ''}` : 'none (direct)'}`);
  if (PROVIDERS.some((p) => p.gate === 'opencode')) {
    if (IS_BUN) log('gate transport: native Bun fetch (no helper hop)');
    else {
      const runner = findBunRunner();
      log(runner
        ? `gate transport: Bun fetch helper (runner ${runner.kind}: ${runner.command})`
        : 'gate transport: Bun fetch helper (NO Bun runtime found — bundled bun.exe is missing)');
      if (runner) {
        // Warm the helper now so the first real request does not pay the process start.
        ensureHelper()
          .then((port) => log(`gate helper warm and ready on 127.0.0.1:${port}`))
          .catch((err) => log(`gate helper warmup failed: ${err.message}`));
      }
    }
  }
  if (PORT !== PREFERRED_PORT) {
    log(`note: clients configured for ${PREFERRED_PORT} will not reach this instance — point them at http://${HOST}:${PORT}/v1 or free the port`);
  }

  Promise.all(PROVIDERS.map((p) => refreshCatalog(p))).then(() => {
    log(`catalog: ${PROVIDERS.map((p) => `${p.id}=${p.catalog.length}`).join(', ')}`);
  });
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { cleanupRuntime(); process.exit(0); });
}
process.on('exit', cleanupRuntime);

server.listen(PREFERRED_PORT, HOST, onListening);

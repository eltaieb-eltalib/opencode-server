// bun-tls-fetch.mjs — pure-Node HTTPS transport that presents Bun's TLS fingerprint.
//
// OpenCode's free inference gate accepts requests only when the TLS ClientHello carries
// Bun's cipher-suite list in Bun's order. Node's default list is different, so stock
// Node fetch/https is refused with `429 FreeUsageLimitError` even when headers and body
// are identical to a request that succeeds under Bun.
//
// This module is a small fetch()-compatible client built only on Node's built-in
// http/https/tls/net/zlib modules: no native code, no binaries, no dependencies. It
// sends the cipher list Bun 1.4.x offers (the three TLS 1.3 suites in Bun's order,
// followed by BoringSSL's TLS 1.2 compatibility suites), advertises ALPN http/1.1 like
// Bun, and adds the same default request headers Bun's fetch adds. OpenCode's gateway
// then accepts the request from plain Node.js.
//
// API:
//   bunTlsFetch(url, { method, headers, body, signal, proxy }) -> Promise<SimResponse>
//   SimResponse: { ok, status, statusText, url, headers, body, text(), json(), arrayBuffer() }
//
// `proxy` is an optional http:// or https:// proxy URL; https targets are tunnelled
// with CONNECT and the TLS handshake to the target still uses the Bun cipher list.

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import zlib from 'node:zlib';

// Bun 1.4.x ClientHello cipher suites, in order:
//   0x1301 0x1302 0x1303
//   0xc02b 0xc02f 0xc02c 0xc030 0xcca9 0xcca8 0xc009 0xc013 0xc00a 0xc014
//   0x009c 0x009d 0x002f 0x0035
// @SECLEVEL=0 lets OpenSSL offer the legacy CBC suites in the list too.
export const BUN_CIPHER_LIST = [
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-ECDSA-AES128-SHA',
  'ECDHE-RSA-AES128-SHA',
  'ECDHE-ECDSA-AES256-SHA',
  'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256',
  'AES256-GCM-SHA384',
  'AES128-SHA',
  'AES256-SHA',
].join(':') + ':@SECLEVEL=0';

const HAS_ZSTD = typeof zlib.createZstdDecompress === 'function';
// What Bun's fetch sends when the caller does not set Accept-Encoding.
export const BUN_ACCEPT_ENCODING = HAS_ZSTD ? 'gzip, deflate, br, zstd' : 'gzip, deflate, br';

const TLS_OPTS = { ciphers: BUN_CIPHER_LIST, ALPNProtocols: ['http/1.1'] };
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, ...TLS_OPTS });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

class SimHeaders {
  constructor(source) {
    this._map = new Map();
    for (const [k, v] of Object.entries(source || {})) {
      if (v === undefined || v === null) continue;
      this._map.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
    }
  }
  get(name) {
    const v = this._map.get(String(name).toLowerCase());
    return v === undefined ? null : v;
  }
  has(name) {
    return this._map.has(String(name).toLowerCase());
  }
  entries() { return this._map.entries(); }
  keys() { return this._map.keys(); }
  values() { return this._map.values(); }
  forEach(cb, thisArg) { for (const [k, v] of this._map) cb.call(thisArg, v, k, this); }
  [Symbol.iterator]() { return this._map.entries(); }
}

class SimResponse {
  constructor({ status, statusText, headers, stream, raw, url }) {
    this.status = status;
    this.statusText = statusText || '';
    this.ok = status >= 200 && status < 300;
    this.headers = new SimHeaders(headers);
    this.url = url;
    this._stream = stream;
    this._raw = raw;
  }
  // Async iterable of decoded body chunks; creating it does not consume the stream until iterated.
  get body() {
    const stream = this._stream;
    if (!stream) return null;
    const raw = this._raw;
    return (async function* () {
      try {
        for await (const chunk of stream) yield chunk;
      } finally {
        for (const s of [stream, raw]) {
          if (s && !s.destroyed) { try { s.destroy(); } catch {} }
        }
      }
    })();
  }
  async arrayBuffer() {
    const chunks = [];
    for await (const c of this.body || []) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const buf = Buffer.concat(chunks);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  async text() {
    const chunks = [];
    for await (const c of this.body || []) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    return Buffer.concat(chunks).toString('utf8');
  }
  async json() {
    return JSON.parse(await this.text());
  }
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const pair of input) if (pair && pair[1] !== undefined) out[String(pair[0])] = String(pair[1]);
    return out;
  }
  if (typeof input !== 'string' && typeof input.entries === 'function' && typeof input[Symbol.iterator] === 'function') {
    for (const [k, v] of input.entries()) if (v !== undefined) out[String(k)] = String(v);
    return out;
  }
  for (const [k, v] of Object.entries(input)) if (v !== undefined && v !== null) out[k] = String(v);
  return out;
}

const hasHeader = (headers, name) => Object.keys(headers).some((k) => k.toLowerCase() === name);

function createDecoder(encoding) {
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'zstd':
      return typeof zlib.createZstdDecompress === 'function' ? zlib.createZstdDecompress() : null;
    default:
      return null;
  }
}

function wrapResponse(res, url) {
  const rawHeaders = res.headers || {};
  const enc = String(rawHeaders['content-encoding'] || '').split(',')[0].trim().toLowerCase();
  const headers = { ...rawHeaders };
  let stream = res;
  if (enc && enc !== 'identity') {
    const decoder = createDecoder(enc);
    if (decoder) {
      res.on('error', (err) => { try { decoder.destroy(err); } catch {} });
      res.pipe(decoder);
      stream = decoder;
      // The body exposed to callers is decoded, so these no longer apply.
      delete headers['content-encoding'];
      delete headers['content-length'];
    }
  }
  return new SimResponse({ status: res.statusCode, statusText: res.statusMessage, headers, stream, raw: res, url });
}

function basicProxyAuth(proxy) {
  if (!proxy.username && !proxy.password) return null;
  let user = proxy.username, pass = proxy.password;
  try { user = decodeURIComponent(user); pass = decodeURIComponent(pass); } catch {}
  return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
}

// Open an HTTP CONNECT tunnel through `proxy` to targetHost:targetPort.
function openTunnel(proxy, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const proxyTls = proxy.protocol === 'https:';
    const proxyPort = Number(proxy.port) || (proxyTls ? 443 : 80);
    let sock;
    let done = false;
    let buf = Buffer.alloc(0);

    const cleanup = () => {
      done = true;
      signal?.removeEventListener('abort', onAbort);
      sock.off('data', onData);
      sock.off('error', onFail);
    };
    const onFail = (err) => {
      if (done) return;
      cleanup();
      try { sock.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => onFail(abortError(signal));

    const onConnected = () => {
      const auth = basicProxyAuth(proxy);
      sock.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
        `Host: ${targetHost}:${targetPort}\r\n` +
        (auth ? `Proxy-Authorization: ${auth}\r\n` : '') +
        '\r\n'
      );
    };

    const onData = (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buf.length > 64 * 1024) onFail(new Error('proxy CONNECT response too large'));
        return;
      }
      const head = buf.subarray(0, idx).toString('latin1');
      const rest = buf.subarray(idx + 4);
      const status = Number((head.split('\r\n')[0].match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/) || [])[1] || 0);
      if (status !== 200) return onFail(new Error(`proxy CONNECT failed with status ${status || 'unknown'}`));
      cleanup();
      if (rest.length) sock.unshift(rest);
      resolve(sock);
    };

    try {
      if (proxyTls) {
        sock = tls.connect({ host: proxy.hostname, port: proxyPort, servername: net.isIP(proxy.hostname) ? undefined : proxy.hostname, ...TLS_OPTS });
        sock.once('secureConnect', onConnected);
      } else {
        sock = net.connect({ host: proxy.hostname, port: proxyPort });
        sock.once('connect', onConnected);
      }
    } catch (err) {
      return reject(err);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.on('error', onFail);
    sock.on('data', onData);
  });
}

function tlsOverSocket(socket, host, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { try { socket.destroy(); } catch {} return reject(abortError(signal)); }
    const t = tls.connect({ socket, servername: net.isIP(host) ? undefined : host, ...TLS_OPTS });
    const cleanup = () => {
      t.off('error', onErr);
      t.off('secureConnect', onSecure);
      signal?.removeEventListener('abort', onAbort);
    };
    const onErr = (err) => { cleanup(); reject(err); };
    const onAbort = () => { cleanup(); try { t.destroy(); } catch {} reject(abortError(signal)); };
    const onSecure = () => { cleanup(); resolve(t); };
    t.once('error', onErr);
    t.once('secureConnect', onSecure);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function requestOnce(urlStr, opts) {
  const url = new URL(urlStr);
  const isHttps = url.protocol === 'https:';
  if (!isHttps && url.protocol !== 'http:') throw new Error(`unsupported protocol "${url.protocol}"`);
  const method = String(opts.method || 'GET').toUpperCase();
  const signal = opts.signal;

  const headers = normalizeHeaders(opts.headers);
  // Defaults Bun's fetch adds when the caller did not provide them.
  if (!hasHeader(headers, 'accept')) headers['Accept'] = '*/*';
  if (!hasHeader(headers, 'accept-encoding')) headers['Accept-Encoding'] = BUN_ACCEPT_ENCODING;
  if (!hasHeader(headers, 'connection')) headers['Connection'] = 'keep-alive';
  if (!hasHeader(headers, 'host')) headers['Host'] = url.host;

  let bodyBuf = null;
  if (opts.body !== undefined && opts.body !== null) {
    if (Buffer.isBuffer(opts.body)) bodyBuf = opts.body;
    else if (opts.body instanceof Uint8Array) bodyBuf = Buffer.from(opts.body);
    else bodyBuf = Buffer.from(String(opts.body), 'utf8');
    if (!hasHeader(headers, 'content-length')) headers['Content-Length'] = String(bodyBuf.length);
  }

  if (signal?.aborted) throw abortError(signal);

  const targetPort = Number(url.port) || (isHttps ? 443 : 80);
  const path = url.pathname + url.search;
  let proxy = null;
  if (opts.proxy) {
    try { proxy = new URL(String(opts.proxy)); } catch { throw new Error('invalid proxy URL'); }
  }

  let transport;
  let reqOptions;
  if (!proxy) {
    transport = isHttps ? https : http;
    reqOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: targetPort,
      path,
      method,
      headers,
      agent: isHttps ? httpsAgent : httpAgent,
    };
    if (isHttps) Object.assign(reqOptions, TLS_OPTS);
  } else if (isHttps) {
    // HTTPS target through an HTTP/HTTPS proxy: CONNECT, then TLS to the target with Bun's cipher list.
    const rawSocket = await openTunnel(proxy, url.hostname, targetPort, signal);
    let tlsSocket;
    try {
      tlsSocket = await tlsOverSocket(rawSocket, url.hostname, signal);
    } catch (err) {
      try { rawSocket.destroy(); } catch {}
      throw err;
    }
    transport = http;
    // No `agent` here: with `createConnection` supplied and no agent, http.request
    // uses the pre-established TLS socket directly (agent:false would create a default
    // agent that ignores createConnection and dials the target in plaintext).
    reqOptions = { host: url.hostname, port: targetPort, path, method, headers, createConnection: () => tlsSocket };
  } else {
    // Plain HTTP target through a proxy: absolute-form request to the proxy.
    const auth = basicProxyAuth(proxy);
    if (auth && !hasHeader(headers, 'proxy-authorization')) headers['Proxy-Authorization'] = auth;
    const proxyTls = proxy.protocol === 'https:';
    transport = proxyTls ? https : http;
    reqOptions = {
      hostname: proxy.hostname,
      port: Number(proxy.port) || (proxyTls ? 443 : 80),
      path: url.toString(),
      method,
      headers,
      agent: false,
    };
    if (proxyTls) Object.assign(reqOptions, TLS_OPTS);
  }

  return new Promise((resolve, reject) => {
    let req;
    const onAbort = () => { try { req.destroy(abortError(signal)); } catch {} };
    const cleanup = () => { signal?.removeEventListener('abort', onAbort); };
    try {
      req = transport.request(reqOptions, (res) => {
        cleanup();
        resolve(wrapResponse(res, urlStr));
      });
    } catch (err) {
      cleanup();
      return reject(err);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      cleanup();
      reject(signal?.aborted ? abortError(signal) : err);
    });
    if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
    req.end();
  });
}

export async function bunTlsFetch(urlStr, opts = {}) {
  let current = String(urlStr);
  for (let redirects = 0; ; redirects++) {
    const res = await requestOnce(current, opts);
    const location = res.headers.get('location');
    if (location && [301, 302, 303, 307, 308].includes(res.status) && redirects < 5) {
      const method = String(opts.method || 'GET').toUpperCase();
      if (method === 'GET' || method === 'HEAD') {
        for await (const _ of res.body || []) { /* drain */ }
        current = new URL(location, current).toString();
        continue;
      }
    }
    return res;
  }
}

export default bunTlsFetch;

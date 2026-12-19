// Local HTTP -> Bun fetch bridge for opencode-server.
//
// Some upstreams (OpenCode's free-model inference endpoint) only accept requests whose
// TLS/HTTP fingerprint looks like Bun's fetch. Node's built-in fetch is rejected, so the
// Node gateway spawns this tiny helper with Bun (preferring the standalone `bun.exe`
// bundled next to server.mjs; OPENCODE_BUN_BIN/BUN_BIN, a Bun in ~/.bun/bin or PATH, or
// the Bun embedded in `opencode.exe` via BUN_BE_BUN=1 also work) and tunnels requests.
//
// Run with Bun:
//   bun.exe run bun-fetch-helper.mjs
//   BUN_BE_BUN=1 opencode.exe run bun-fetch-helper.mjs
//
// It listens on 127.0.0.1:<random port>, prints one line:
//   BUN_HELPER_READY {"port":12345,...}
// and serves POST /fetch with JSON { url, method, headers, body, proxy? }.
// When `proxy` is present (http:// or https://), Bun routes that request via it.

import http from 'node:http';

const HOST = '127.0.0.1';
let parentPid = null;
try { parentPid = process.ppid; } catch {}

function stripHopByHop(headers) {
  const out = {};
  for (const [k, v] of headers) {
    const lk = k.toLowerCase();
    if (lk === 'content-encoding' || lk === 'content-length' || lk === 'transfer-encoding' || lk === 'connection' || lk === 'keep-alive' || lk === 'date' || lk === 'set-cookie') continue;
    out[k] = v;
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, pid: process.pid }));
  }
  if (req.method !== 'POST' || req.url !== '/fetch') {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: { message: 'not found' } }));
  }

  const chunks = [];
  try {
    for await (const c of req) chunks.push(c);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: { message: 'bad request body' } }));
  }

  let job;
  try { job = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: { message: 'invalid JSON job' } }));
  }

  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });

  try {
    const fetchOpts = {
      method: job.method || 'POST',
      headers: job.headers || {},
      body: job.body,
      signal: ac.signal,
    };
    if (typeof job.proxy === 'string' && job.proxy) fetchOpts.proxy = job.proxy;
    const upstream = await fetch(job.url, fetchOpts);

    res.writeHead(upstream.status, stripHopByHop(upstream.headers));
    // Flush immediately: without this the first tokens can sit in the runtime's buffer
    // while the model is still writing, which shows up as "no streaming" in the client.
    try { res.flushHeaders?.(); } catch {}
    try { res.socket?.setNoDelay?.(true); } catch {}
    if (upstream.body) {
      try {
        for await (const chunk of upstream.body) {
          if (ac.signal.aborted) break;
          // Only honour backpressure when the runtime explicitly reports a full buffer.
          if (res.write(chunk) === false) {
            // Respect backpressure from the Node gateway.
            await new Promise((resolve) => {
              const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
              res.on('drain', done);
              res.on('close', done);
            });
            if (ac.signal.aborted) break;
          }
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          // Headers already sent; end the stream so the gateway notices via missing data/finish.
          try { res.destroy(err); } catch {}
          return;
        }
      }
    }
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (ac.signal.aborted) {
      try { res.destroy(); } catch {}
      return;
    }
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'x-bun-helper-error': '1' });
      res.end(JSON.stringify({ error: { message: err?.message || String(err), code: err?.code || err?.cause?.code || null } }));
    } else {
      try { res.destroy(); } catch {}
    }
  }
});

server.on('error', (err) => {
  console.error('bun-fetch-helper error:', err?.message || String(err));
  process.exit(1);
});

server.listen(0, HOST, () => {
  const addr = server.address();
  console.log('BUN_HELPER_READY ' + JSON.stringify({ port: addr.port, pid: process.pid, bun: typeof Bun !== 'undefined' ? Bun.version : null }));
});

// Exit automatically if the gateway process disappears.
if (parentPid) {
  const timer = setInterval(() => {
    try { process.kill(parentPid, 0); } catch { process.exit(0); }
  }, 5000);
  timer.unref?.();
}

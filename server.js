// Training platform host — Phase 1
// Responsibilities:
//   1. Serve the student client, instructor console, and training lessons over HTTPS.
//   2. Relay WebRTC signaling + chat between peers over a WebSocket.
//   3. Reverse-proxy Ollama at /ollama/* (same-origin => no CORS, no mixed-content).
//
// Zero-friction: a self-signed cert is generated on first run if missing.

import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8443;
const OLLAMA_HOST = process.env.OLLAMA_HOST || '127.0.0.1';
const OLLAMA_PORT = process.env.OLLAMA_PORT || 11434;
// How many inference requests may hit the single GPU at once. 1 = strict
// serialize (clearest "you're #N in line"); bump to 2 for small models.
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 1);
// xAI / Grok cloud backend. The key lives ONLY here (from .env), is injected
// server-side, and is never sent to any browser. Cloud handles its own
// concurrency, so these requests skip the local GPU queue.
const XAI_API_KEY = process.env.XAI_API_KEY || '';
const XAI_BASE = process.env.XAI_BASE || 'api.x.ai';
// Fallback Grok model. If a request asks for a non-Grok model (e.g. a demo flow
// with baked-in Ollama model names), the /grokc shim substitutes this instead
// of letting xAI 404.
const XAI_MODEL = process.env.XAI_MODEL || 'grok-4.20-non-reasoning-latest';

const PUBLIC_DIR = path.join(__dirname, 'public');
const TRAINING_DIR = path.join(__dirname, 'training');
const CERT_DIR = path.join(__dirname, 'certs');

// --- TLS cert (self-signed, auto-generated) -------------------------------
function ensureCert() {
  const key = path.join(CERT_DIR, 'key.pem');
  const cert = path.join(CERT_DIR, 'cert.pem');
  if (fs.existsSync(key) && fs.existsSync(cert)) return { key, cert };
  fs.mkdirSync(CERT_DIR, { recursive: true });
  console.log('No cert found — generating a self-signed one...');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '3650',
    '-subj', '/CN=training-platform',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'inherit' });
  return { key, cert };
}

// --- Static file serving --------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      // Dev-friendly: never let the browser serve a stale client/lesson.
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

// Resolve a URL path against a base dir, blocking path traversal.
function safeJoin(base, urlPath) {
  const resolved = path.join(base, path.normalize(decodeURIComponent(urlPath)));
  if (!resolved.startsWith(base)) return null;
  return resolved;
}

// --- Ollama reverse proxy + request queue ---------------------------------
// Everything under /ollama/ is forwarded to the local Ollama HTTP API.
// Keeping it same-origin means lessons served over HTTPS can call the model
// without CORS headers or a mixed-content block.
//
// Heavy inference endpoints go through a concurrency-limited queue so a single
// GPU isn't swamped. While a request waits, we stream synthetic NDJSON lines
// ({"queue":{"position":N}}) so the student sees "you're #N in line". Light
// endpoints (tags/ps/show) skip the queue entirely.
const QUEUED_PATHS = ['/api/generate', '/api/chat', '/api/embeddings', '/api/embed'];
const isQueued = (p) => QUEUED_PATHS.some((q) => p === q || p.startsWith(q + '?'));

let active = 0;
const queue = []; // tickets: { grant, notify(pos), cancelled }

function tryStart() {
  while (active < MAX_CONCURRENT && queue.length) {
    const t = queue.shift();
    active++;
    t.grant();
  }
}
function releaseSlot() {
  active = Math.max(0, active - 1);
  tryStart();
  notifyWaiters();
  broadcastQueueStats();
}
function notifyWaiters() {
  queue.forEach((t, i) => t.notify(i + 1));
}
function broadcastQueueStats() {
  broadcast({ type: 'queue', running: active, waiting: queue.length }, (p) => p.role === 'instructor');
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

function ollamaHeaders(src, extra = {}) {
  // Strip Origin/Referer: Ollama enforces its own origin allowlist and 403s
  // unknown origins. This proxy is trusted and same-machine, so forward clean.
  const headers = { ...src, host: `${OLLAMA_HOST}:${OLLAMA_PORT}`, ...extra };
  delete headers.origin;
  delete headers.referer;
  return headers;
}

// Non-queued pass-through: copy upstream status + headers verbatim.
function forwardRaw(req, res, upstreamPath) {
  const proxyReq = http.request(
    { host: OLLAMA_HOST, port: OLLAMA_PORT, method: req.method, path: upstreamPath, headers: ollamaHeaders(req.headers) },
    (proxyRes) => { res.writeHead(proxyRes.statusCode || 502, proxyRes.headers); proxyRes.pipe(res); }
  );
  proxyReq.on('error', () => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Ollama not reachable. Is `ollama serve` running?' }));
  });
  req.pipe(proxyReq);
}

// Queued path: headers already sent as 200 NDJSON; write the buffered body to
// Ollama and stream its response chunks through, then free the slot.
function forwardBuffered(body, reqHeaders, upstreamPath, res, onDone) {
  let done = false;
  const finish = () => { if (done) return; done = true; try { res.end(); } catch {} onDone(); };
  const proxyReq = http.request(
    { host: OLLAMA_HOST, port: OLLAMA_PORT, method: 'POST', path: upstreamPath,
      headers: ollamaHeaders(reqHeaders, { 'content-length': Buffer.byteLength(body) }) },
    (proxyRes) => {
      proxyRes.on('data', (c) => { try { res.write(c); } catch {} });
      proxyRes.on('end', finish);
      proxyRes.on('error', finish);
    }
  );
  proxyReq.on('error', () => { try { res.write(JSON.stringify({ error: 'Ollama not reachable.' }) + '\n'); } catch {} finish(); });
  proxyReq.end(body);
}

async function proxyOllama(req, res) {
  const upstreamPath = req.url.replace(/^\/ollama/, '') || '/';
  if (req.method !== 'POST' || !isQueued(upstreamPath)) return forwardRaw(req, res, upstreamPath);

  const body = await readBody(req);
  let streaming = true;
  try { streaming = JSON.parse(body.toString()).stream !== false; } catch {}

  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  // Only inject queue lines for streaming requests; a stream:false client
  // expects one JSON object and prepended lines would break its parser.
  const writePos = (pos) => { if (streaming) { try { res.write(JSON.stringify({ queue: { position: pos } }) + '\n'); } catch {} } };

  const ticket = { grant: null, notify: writePos, cancelled: false };
  const ready = new Promise((r) => { ticket.grant = r; });
  queue.push(ticket);
  tryStart();               // may grant immediately if a slot is free
  notifyWaiters();
  broadcastQueueStats();
  const startPos = queue.indexOf(ticket);
  if (startPos >= 0) writePos(startPos + 1); // only report a position if actually waiting

  let clientGone = false;
  req.on('close', () => {
    const i = queue.indexOf(ticket);
    if (i >= 0) { queue.splice(i, 1); ticket.cancelled = true; ticket.grant(); notifyWaiters(); broadcastQueueStats(); }
    else clientGone = true;
  });

  await ready;
  if (ticket.cancelled) return;            // left while waiting; slot never taken
  if (clientGone) { releaseSlot(); return; } // left after being granted; free the slot
  writePos(0);                             // 0 = your turn
  forwardBuffered(body, req.headers, upstreamPath, res, releaseSlot);
}

// --- Grok / xAI proxy -----------------------------------------------------
// Forwards /grok/* to https://api.x.ai/* with the Authorization header added
// server-side. The browser only ever sees /grok/* on our own origin, so the
// key cannot be read from client code or DevTools. OpenAI-compatible, so the
// same shape works if you ever point XAI_BASE at another provider.
function proxyGrok(req, res) {
  if (!XAI_API_KEY) {
    req.resume(); // drain the body so the socket frees
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No xAI key configured. Put XAI_API_KEY in .env and start with `node --env-file=.env server.js`.' }));
    return;
  }
  const upstreamPath = req.url.replace(/^\/grok/, '') || '/';
  const headers = { ...req.headers, host: XAI_BASE, authorization: `Bearer ${XAI_API_KEY}` };
  delete headers.origin;
  delete headers.referer;
  const proxyReq = https.request(
    { host: XAI_BASE, port: 443, method: req.method, path: upstreamPath, headers },
    (proxyRes) => { res.writeHead(proxyRes.statusCode || 502, proxyRes.headers); proxyRes.pipe(res); }
  );
  proxyReq.on('error', (e) => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Could not reach xAI: ' + e.message }));
  });
  req.pipe(proxyReq);
}

// --- Grok, Ollama-compatible shim (/grokc) --------------------------------
// c0fi speaks Ollama's native API (GET /api/tags, POST /api/chat with NDJSON
// {message:{content}} chunks). This shim lets c0fi talk to Grok UNCHANGED: it
// accepts Ollama-shaped requests and translates to/from xAI's OpenAI format.
function grokTags(res) {
  const preq = https.request(
    { host: XAI_BASE, port: 443, method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${XAI_API_KEY}` } },
    (pres) => {
      let data = '';
      pres.on('data', (c) => (data += c));
      pres.on('end', () => {
        try {
          const models = (JSON.parse(data).data || []).map((m) => ({ name: m.id })); // -> Ollama /api/tags shape
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models }));
        } catch { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [] })); }
      });
    }
  );
  preq.on('error', () => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [] })); });
  preq.end();
}

function grokChat(body, res) {
  let payload = {};
  try { payload = JSON.parse(body.toString()); } catch {}
  // Demo flows bake Ollama model names per node; anything that isn't a grok-* model
  // gets mapped to a valid default so the cloud lesson never 404s on a stale name.
  const model = /^grok/i.test(payload.model || '') ? payload.model : XAI_MODEL;
  const xaiBody = JSON.stringify({
    model,
    messages: payload.messages || [],
    stream: true,
    temperature: payload.options?.temperature,
    max_tokens: payload.options?.num_predict,
    ...(payload.format === 'json' ? { response_format: { type: 'json_object' } } : {}),
  });
  const preq = https.request(
    { host: XAI_BASE, port: 443, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${XAI_API_KEY}`, 'content-length': Buffer.byteLength(xaiBody) } },
    (pres) => {
      if ((pres.statusCode || 0) >= 400) { // surface errors in a shape c0fi shows
        res.writeHead(pres.statusCode, { 'Content-Type': 'application/json' });
        pres.pipe(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
      let buf = '';
      pres.on('data', (c) => {
        buf += c.toString();
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const p = line.slice(5).trim();
          if (p === '[DONE]') continue;
          let j; try { j = JSON.parse(p); } catch { continue; }
          const delta = j.choices?.[0]?.delta?.content;
          if (delta) res.write(JSON.stringify({ message: { role: 'assistant', content: delta }, done: false }) + '\n');
        }
      });
      pres.on('end', () => { try { res.write(JSON.stringify({ message: { content: '' }, done: true }) + '\n'); res.end(); } catch {} });
      pres.on('error', () => { try { res.end(); } catch {} });
    }
  );
  preq.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(e.message) })); });
  preq.end(xaiBody);
}

async function proxyGrokCompat(req, res) {
  if (!XAI_API_KEY) {
    req.resume();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No xAI key configured. Put XAI_API_KEY in .env and restart.' }));
    return;
  }
  const p = req.url.replace(/^\/grokc/, '') || '/';
  if (req.method === 'GET' && p.startsWith('/api/tags')) return grokTags(res);
  if (req.method === 'POST' && p.startsWith('/api/chat')) return grokChat(await readBody(req), res);
  req.resume();
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'grokc shim supports /api/tags and /api/chat only' }));
}

// --- Lessons API ----------------------------------------------------------
function listLessons() {
  if (!fs.existsSync(TRAINING_DIR)) return [];
  return fs.readdirSync(TRAINING_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(TRAINING_DIR, d.name, 'index.html')))
    .map((d) => {
      const metaPath = path.join(TRAINING_DIR, d.name, 'lesson.json');
      let meta = {};
      if (fs.existsSync(metaPath)) { try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {} }
      return { id: d.name, title: meta.title || d.name, description: meta.description || '', url: `/training/${d.name}/` };
    });
}

// --- HTTP routing ---------------------------------------------------------
function handleRequest(req, res) {
  const url = new URL(req.url, `https://${req.headers.host}`);
  const pathname = url.pathname;

  if (pathname.startsWith('/ollama/') || pathname === '/ollama') return proxyOllama(req, res);
  if (pathname.startsWith('/grokc/') || pathname === '/grokc') return proxyGrokCompat(req, res);
  if (pathname.startsWith('/grok/') || pathname === '/grok') return proxyGrok(req, res);

  if (pathname === '/api/lessons') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(listLessons()));
  }

  if (pathname === '/' ) return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
  if (pathname === '/console' || pathname === '/console/') return serveFile(res, path.join(PUBLIC_DIR, 'console.html'));

  if (pathname.startsWith('/training/')) {
    let target = safeJoin(TRAINING_DIR, pathname.replace(/^\/training/, ''));
    if (!target) { res.writeHead(403); return res.end('Forbidden'); }
    if (target.endsWith(path.sep) || pathname.endsWith('/')) target = path.join(target, 'index.html');
    return serveFile(res, target);
  }

  const publicTarget = safeJoin(PUBLIC_DIR, pathname);
  if (!publicTarget) { res.writeHead(403); return res.end('Forbidden'); }
  return serveFile(res, publicTarget);
}

// --- WebSocket signaling + chat ------------------------------------------
// Peers: students (share screen) and instructors (view + chat). The server is
// a dumb relay — it assigns ids, tracks a roster, and forwards signal/chat
// messages. WebRTC negotiation logic lives in the clients.
// Prefer a real Tailscale-issued cert (no browser warning on the tailnet) if present;
// otherwise fall back to the auto-generated self-signed one.
function pickCert() {
  const tsCert = path.join(CERT_DIR, 'ts.crt'), tsKey = path.join(CERT_DIR, 'ts.key');
  if (fs.existsSync(tsCert) && fs.existsSync(tsKey)) {
    console.log('Using Tailscale HTTPS cert — no browser warning over the tailnet.');
    return { cert: tsCert, key: tsKey };
  }
  return ensureCert();
}
const { key, cert } = pickCert();
const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, handleRequest);
const wss = new WebSocketServer({ server });

let nextId = 1;
const peers = new Map(); // id -> { ws, role, name, sharing }

function send(ws, msg) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); }
function broadcast(msg, filter = () => true) {
  for (const p of peers.values()) if (filter(p)) send(p.ws, msg);
}
function rosterOf() {
  return [...peers.entries()].map(([id, p]) => ({ id, role: p.role, name: p.name, sharing: p.sharing }));
}
function pushRoster() {
  // Instructors get the full roster so they can render a tile per student.
  broadcast({ type: 'roster', peers: rosterOf() }, (p) => p.role === 'instructor');
}

wss.on('connection', (ws) => {
  let id = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'join') {
      id = nextId++;
      peers.set(id, { ws, role: msg.role === 'instructor' ? 'instructor' : 'student', name: (msg.name || 'anon').slice(0, 40), sharing: false });
      send(ws, { type: 'welcome', id, peers: rosterOf() });
      broadcast({ type: 'peer-joined', id, role: peers.get(id).role, name: peers.get(id).name }, (p) => p.ws !== ws);
      pushRoster();
      return;
    }

    if (!id || !peers.has(id)) return;
    const self = peers.get(id);

    switch (msg.type) {
      case 'signal': {
        // Route a signaling blob to one specific peer.
        const target = peers.get(msg.to);
        if (target) send(target.ws, { type: 'signal', from: id, data: msg.data });
        break;
      }
      case 'sharing': {
        self.sharing = !!msg.value;
        pushRoster();
        break;
      }
      case 'chat': {
        broadcast({ type: 'chat', from: id, name: self.name, role: self.role, text: String(msg.text || '').slice(0, 2000) });
        break;
      }
      case 'status': {
        // e.g. "launched lesson X" — surfaced on the instructor console.
        broadcast({ type: 'status', from: id, name: self.name, text: String(msg.text || '').slice(0, 200) }, (p) => p.role === 'instructor');
        break;
      }
    }
  });

  ws.on('close', () => {
    if (id && peers.has(id)) {
      peers.delete(id);
      broadcast({ type: 'peer-left', id });
      pushRoster();
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Training platform running:`);
  console.log(`    Students : https://<your-lan-ip>:${PORT}/`);
  console.log(`    You      : https://<your-lan-ip>:${PORT}/console`);
  console.log(`    Local    : https://localhost:${PORT}/console`);
  console.log(`\n  (Self-signed cert: click through the browser warning once.)\n`);
});

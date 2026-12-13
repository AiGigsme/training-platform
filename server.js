// Training platform host — Phase 1
// Responsibilities:
//   1. Serve the student client, instructor console, and training lessons over HTTPS.
//   2. Relay WebRTC signaling + chat between peers over a WebSocket.
//   3. Reverse-proxy Ollama at /ollama/* (same-origin => no CORS, no mixed-content).
//
// Zero-friction: a self-signed cert is generated on first run if missing.
//
// Hardening (public-shape pass):
//   - Proxies are allowlisted (paths + methods) and bounded (body size, upstream
//     timeouts) — see "Security model" in README. This server is designed for a
//     trusted LAN/Tailscale network, NOT the public internet.
//   - Set INSTRUCTOR_TOKEN to gate the instructor console (see .env.example).

import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Parse an integer env var with clamping; falls back to the default on garbage
// (a NaN here previously could silently deadlock the request queue).
function intEnv(name, def, min, max) {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

const PORT = intEnv('PORT', 8443, 1, 65535);
const OLLAMA_HOST = process.env.OLLAMA_HOST || '127.0.0.1';
const OLLAMA_PORT = intEnv('OLLAMA_PORT', 11434, 1, 65535);
// How many inference requests may hit the single GPU at once. 1 = strict
// serialize (clearest "you're #N in line"); bump to 2 for small models.
const MAX_CONCURRENT = intEnv('MAX_CONCURRENT', 1, 1, 16);
// Largest request body buffered for a queued/heavy endpoint (bytes). Bounds
// memory against a client streaming an unbounded body at the proxy.
const MAX_BODY_BYTES = intEnv('MAX_BODY_BYTES', 4 * 1024 * 1024, 1024, 64 * 1024 * 1024);
// Socket-inactivity timeout for upstream (Ollama/xAI) requests. Generation can
// legitimately run for minutes; this only kills genuinely hung upstreams so a
// stuck request cannot hold a queue slot forever.
const PROXY_TIMEOUT_MS = intEnv('PROXY_TIMEOUT_MS', 600000, 1000, 3600000);
// xAI / Grok cloud backend. The key lives ONLY here (from .env), is injected
// server-side, and is never sent to any browser. Cloud handles its own
// concurrency, so these requests skip the local GPU queue.
const XAI_API_KEY = process.env.XAI_API_KEY || '';
const XAI_BASE = process.env.XAI_BASE || 'api.x.ai';
const XAI_PORT = intEnv('XAI_PORT', 443, 1, 65535);
// Fallback Grok model. If a request asks for a non-Grok model (e.g. a demo flow
// with baked-in Ollama model names), the /grokc shim substitutes this instead
// of letting xAI 404.
const XAI_MODEL = process.env.XAI_MODEL || 'grok-4.20-non-reasoning-latest';
// Shared secret gating the instructor console. Unset = open console (trusted
// network assumption) with a loud startup warning. Set it for any deployment
// beyond a fully trusted LAN: open /console?token=<value> once and the server
// sets an HttpOnly cookie for that browser.
const INSTRUCTOR_TOKEN = process.env.INSTRUCTOR_TOKEN || '';

const PUBLIC_DIR = path.join(__dirname, 'public');
const TRAINING_DIR = path.join(__dirname, 'training');
const CERT_DIR = path.join(__dirname, 'certs');
// Operator state that survives restarts (chat backlog + activity record).
// Gitignored; override with TP_DATA_DIR (used by tests for isolation).
const DATA_DIR = process.env.TP_DATA_DIR || path.join(__dirname, 'data');
const BACKLOG_FILE = path.join(DATA_DIR, 'chat-backlog.json');
const ACTIVITY_FILE = path.join(DATA_DIR, 'activity.jsonl');
let ollamaStatus = 'unknown'; // set by the startup probe; surfaced at /api/health

// --- TLS cert (self-signed, auto-generated) -------------------------------
// SANs include this host's hostname and LAN addresses so the cert matches the
// name/IP students actually type. It is still self-signed (one click-through),
// but it avoids the scarier name-mismatch variant of the browser warning.
// For a warning-free remote URL, prefer the Tailscale cert path (pickCert).
function certSans() {
  const sans = ['DNS:localhost', 'IP:127.0.0.1'];
  const hn = os.hostname();
  if (/^[A-Za-z0-9_.-]+$/.test(hn)) sans.push(`DNS:${hn}`);
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal && net.isIP(i.address) === 4) sans.push(`IP:${i.address}`);
    }
  }
  return [...new Set(sans)].join(',');
}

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
    '-addext', `subjectAltName=${certSans()}`,
  ], { stdio: 'inherit' });
  return { key, cert };
}

// Is this cert still within its validity window? An expired cert produces a
// hard-to-bypass browser error — worse than the self-signed click-through —
// so pickCert falls back (with a warning) instead of serving it silently.
function certUnexpired(certFile) {
  try { return new Date(new crypto.X509Certificate(fs.readFileSync(certFile)).validTo) > new Date(); }
  catch { return false; }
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

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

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

// Resolve a URL path against a base dir, blocking path traversal and symlink
// escapes. Malformed percent-encoding returns null instead of throwing (an
// uncaught URIError here previously crashed the process — a one-packet DoS).
function safeJoin(base, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  const resolved = path.join(base, path.normalize(decoded));
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
  // Symlink escape: if the target exists, its real path must stay inside the
  // real base. Non-existent targets fall through and 404 in serveFile.
  try {
    const realBase = fs.realpathSync(base);
    const real = fs.realpathSync(resolved);
    if (real !== realBase && !real.startsWith(realBase + path.sep)) return null;
    return real;
  } catch { return resolved; }
}

// --- Instructor token -------------------------------------------------------
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function tokenMatches(presented) {
  if (!INSTRUCTOR_TOKEN) return true;
  if (!presented) return false;
  const a = Buffer.from(String(presented));
  const b = Buffer.from(INSTRUCTOR_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --- Ollama reverse proxy + request queue ---------------------------------
// Everything under /ollama/ is forwarded to the local Ollama HTTP API, but only
// an allowlist of paths/methods: model *administration* (pull/push/delete/
// create/copy) is deliberately blocked — manage models on the host directly.
// Keeping it same-origin means lessons served over HTTPS can call the model
// without CORS headers or a mixed-content block.
//
// Heavy inference endpoints go through a concurrency-limited queue so a single
// GPU isn't swamped. While a request waits, we stream synthetic NDJSON lines
// ({"queue":{"position":N}}) so the student sees "you're #N in line". Light
// endpoints (tags/ps/show) skip the queue entirely.
const QUEUED_PATHS = ['/api/generate', '/api/chat', '/api/embeddings', '/api/embed'];
const isQueued = (p) => QUEUED_PATHS.some((q) => p === q || p.startsWith(q + '?'));

const OLLAMA_GET_OK = new Set(['/', '/api/tags', '/api/ps', '/api/version', '/v1/models']);
const OLLAMA_POST_OK = new Set([...QUEUED_PATHS, '/api/show']);
function ollamaAllowed(method, upstreamPath) {
  const p = upstreamPath.split('?')[0];
  if (method === 'GET') return OLLAMA_GET_OK.has(p);
  if (method === 'POST') return OLLAMA_POST_OK.has(p);
  return false;
}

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
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        req.destroy();
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
  });
}

function bodyTooLarge(res) {
  if (!res.headersSent) res.writeHead(413, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Request body too large.' }));
}

function upstreamOpts(opts) {
  return { ...opts, timeout: PROXY_TIMEOUT_MS };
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
    upstreamOpts({ host: OLLAMA_HOST, port: OLLAMA_PORT, method: req.method, path: upstreamPath, headers: ollamaHeaders(req.headers) }),
    (proxyRes) => { res.writeHead(proxyRes.statusCode || 502, proxyRes.headers); proxyRes.pipe(res); }
  );
  proxyReq.on('timeout', () => proxyReq.destroy(new Error('Ollama upstream timeout')));
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Ollama not reachable. Is `ollama serve` running?' }));
    } else { try { res.destroy(); } catch {} }
  });
  req.pipe(proxyReq);
}

// Queued path: headers already sent as 200 NDJSON; write the buffered body to
// Ollama and stream its response chunks through, then free the slot.
function forwardBuffered(body, reqHeaders, upstreamPath, res, onDone) {
  let done = false;
  const finish = () => { if (done) return; done = true; try { res.end(); } catch {} onDone(); };
  const proxyReq = http.request(
    upstreamOpts({ host: OLLAMA_HOST, port: OLLAMA_PORT, method: 'POST', path: upstreamPath,
      headers: ollamaHeaders(reqHeaders, { 'content-length': Buffer.byteLength(body) }) }),
    (proxyRes) => {
      proxyRes.on('data', (c) => { try { res.write(c); } catch {} });
      proxyRes.on('end', finish);
      proxyRes.on('error', finish);
    }
  );
  proxyReq.on('timeout', () => proxyReq.destroy(new Error('Ollama upstream timeout')));
  proxyReq.on('error', () => { try { res.write(JSON.stringify({ error: 'Ollama not reachable.' }) + '\n'); } catch {} finish(); });
  // Client disconnected mid-generation: stop wasting GPU time and free the slot.
  res.on('close', () => { if (!done) { try { proxyReq.destroy(); } catch {} finish(); } });
  proxyReq.end(body);
}

async function proxyOllama(req, res) {
  const upstreamPath = req.url.replace(/^\/ollama/, '') || '/';
  if (!ollamaAllowed(req.method, upstreamPath)) {
    req.resume();
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'This endpoint is not exposed by the training platform proxy. See README → Security model.' }));
  }
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    req.resume();
    return bodyTooLarge(res);
  }
  if (req.method !== 'POST' || !isQueued(upstreamPath)) return forwardRaw(req, res, upstreamPath);

  let body;
  try { body = await readBody(req); }
  catch (e) { if (e.statusCode === 413) return bodyTooLarge(res); throw e; }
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

// --- Grok / xAI proxy -------------------------------------------------------
// Forwards /grok/* to https://api.x.ai/* with the Authorization header added
// server-side, restricted to the chat/model endpoints lessons use. The browser
// only ever sees /grok/* on our own origin, so the key cannot be read from
// client code or DevTools. OpenAI-compatible, so the same shape works if you
// ever point XAI_BASE at another provider.
const GROK_OK = ['/v1/chat/completions', '/v1/completions', '/v1/embeddings', '/v1/responses', '/v1/models'];
function noKeyGrok(res) {
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'No xAI key configured. Put XAI_API_KEY in .env and start with `node --env-file-if-exists=.env server.js`.' }));
}

function proxyGrok(req, res) {
  if (!XAI_API_KEY) {
    req.resume(); // drain the body so the socket frees
    return noKeyGrok(res);
  }
  const upstreamPath = req.url.replace(/^\/grok/, '') || '/';
  const p = upstreamPath.split('?')[0];
  if (!GROK_OK.some((x) => p === x || p.startsWith(x + '/'))) {
    req.resume();
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'This xAI path is not exposed by the training platform proxy. See README → Security model.' }));
  }
  const headers = { ...req.headers, host: XAI_BASE, authorization: `Bearer ${XAI_API_KEY}` };
  delete headers.origin;
  delete headers.referer;
  delete headers.cookie;
  const proxyReq = https.request(
    upstreamOpts({ host: XAI_BASE, port: XAI_PORT, method: req.method, path: upstreamPath, headers }),
    (proxyRes) => { res.writeHead(proxyRes.statusCode || 502, proxyRes.headers); proxyRes.pipe(res); }
  );
  proxyReq.on('timeout', () => proxyReq.destroy(new Error('xAI upstream timeout')));
  proxyReq.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Could not reach xAI: ' + e.message }));
    } else { try { res.destroy(); } catch {} }
  });
  req.pipe(proxyReq);
}

// --- Grok, Ollama-compatible shim (/grokc) --------------------------------
// c0fi speaks Ollama's native API (GET /api/tags, POST /api/chat with NDJSON
// {message:{content}} chunks). This shim lets c0fi talk to Grok UNCHANGED: it
// accepts Ollama-shaped requests and translates to/from xAI's OpenAI format.
function grokTags(res) {
  const preq = https.request(
    upstreamOpts({ host: XAI_BASE, port: XAI_PORT, method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${XAI_API_KEY}` } }),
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
  preq.on('timeout', () => preq.destroy(new Error('xAI upstream timeout')));
  preq.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [] })); } });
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
    upstreamOpts({ host: XAI_BASE, port: XAI_PORT, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${XAI_API_KEY}`, 'content-length': Buffer.byteLength(xaiBody) } }),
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
  preq.on('timeout', () => preq.destroy(new Error('xAI upstream timeout')));
  preq.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(e.message) }));
    } else { try { res.end(); } catch {} }
  });
  preq.end(xaiBody);
}

async function proxyGrokCompat(req, res) {
  if (!XAI_API_KEY) {
    req.resume();
    return noKeyGrok(res);
  }
  const p = req.url.replace(/^\/grokc/, '') || '/';
  if (req.method === 'GET' && p.startsWith('/api/tags')) return grokTags(res);
  if (req.method === 'POST' && p.startsWith('/api/chat')) {
    let body;
    try { body = await readBody(req); }
    catch (e) { if (e.statusCode === 413) return bodyTooLarge(res); throw e; }
    return grokChat(body, res);
  }
  req.resume();
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'grokc shim supports /api/tags and /api/chat only' }));
}

// --- Lessons API ----------------------------------------------------------
function listLessons() {
  if (!fs.existsSync(TRAINING_DIR)) return [];
  return fs.readdirSync(TRAINING_DIR, { withFileTypes: true })
    // Folders starting with "_" are scaffolding (e.g. _template) — never listed.
    .filter((d) => d.isDirectory() && !d.name.startsWith('_') && fs.existsSync(path.join(TRAINING_DIR, d.name, 'index.html')))
    .map((d) => {
      const metaPath = path.join(TRAINING_DIR, d.name, 'lesson.json');
      let meta = {};
      if (fs.existsSync(metaPath)) { try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {} }
      return { id: d.name, title: meta.title || d.name, description: meta.description || '', url: `/training/${d.name}/` };
    });
}

// --- HTTP routing ---------------------------------------------------------
function handleRequest(req, res) {
  securityHeaders(res);
  let url;
  try { url = new URL(req.url, `https://${req.headers.host || 'localhost'}`); }
  catch { res.writeHead(400); return res.end('Bad request'); }
  const pathname = url.pathname;

  if (pathname.startsWith('/ollama/') || pathname === '/ollama') return proxyOllama(req, res);
  if (pathname.startsWith('/grokc/') || pathname === '/grokc') return proxyGrokCompat(req, res);
  if (pathname.startsWith('/grok/') || pathname === '/grok') return proxyGrok(req, res);

  if (pathname === '/api/lessons') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(listLessons()));
  }

  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      uptimeSec: Math.floor(process.uptime()),
      peers: peers.size,
      queue: { running: active, waiting: queue.length },
      chatBacklog: chatBacklog.length,
      ollama: ollamaStatus,
    }));
  }

  if (pathname === '/api/activity') {
    // Instructor-facing record (names + lesson launches). Token-gated when
    // INSTRUCTOR_TOKEN is set (cookie from /console, or ?token=); open on a
    // trusted LAN deployment without a token, like the console itself.
    if (INSTRUCTOR_TOKEN && !tokenMatches(url.searchParams.get('token') || parseCookies(req.headers.cookie).tp_instructor)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Instructor token required.' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ events: activityLog.slice(-100) }));
  }

  if (pathname === '/' ) return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));

  if (pathname === '/console' || pathname === '/console/') {
    if (INSTRUCTOR_TOKEN) {
      const presented = url.searchParams.get('token') || parseCookies(req.headers.cookie).tp_instructor;
      if (!tokenMatches(presented)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Instructor token required. Open /console?token=<INSTRUCTOR_TOKEN> once in this browser — the server then remembers it with a cookie.');
      }
      if (url.searchParams.get('token')) {
        // Token accepted via URL: move it into an HttpOnly cookie and bounce
        // to the clean URL so the secret leaves the address bar/history view.
        res.writeHead(302, {
          Location: '/console',
          'Set-Cookie': `tp_instructor=${INSTRUCTOR_TOKEN}; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=2592000`,
        });
        return res.end();
      }
    }
    return serveFile(res, path.join(PUBLIC_DIR, 'console.html'));
  }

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
// Prefer a real Tailscale-issued cert (no browser warning on the tailnet) if present
// and unexpired; otherwise fall back to the auto-generated self-signed one.
function pickCert() {
  const tsCert = path.join(CERT_DIR, 'ts.crt'), tsKey = path.join(CERT_DIR, 'ts.key');
  if (fs.existsSync(tsCert) && fs.existsSync(tsKey)) {
    if (certUnexpired(tsCert)) {
      console.log('Using Tailscale HTTPS cert — no browser warning over the tailnet.');
      return { cert: tsCert, key: tsKey };
    }
    console.log('WARNING: the Tailscale cert in certs/ts.crt has expired — falling back to the');
    console.log('self-signed cert (students will see a click-through warning). Renew it with');
    console.log('scripts/renew-cert.sh or `tailscale cert` for your tailnet hostname.');
  }
  return ensureCert();
}
const { key, cert } = pickCert();
const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, handleRequest);
const wss = new WebSocketServer({ server });

let nextId = 1;
const peers = new Map(); // id -> { ws, role, name, sharing, canShare }

// Chat backlog: last N messages replayed to late joiners in the welcome
// payload, so an instructor/student joining mid-session sees context instead
// of an empty log. In-memory only (cleared on restart); each entry carries a
// monotonic seq so clients can de-dupe replays across reconnects.
const CHAT_BACKLOG_MAX = 50;
const chatBacklog = [];
let chatSeq = 0;

// --- Persistent chat backlog + activity record ---------------------------
// Loaded once at boot (missing/corrupt files start empty). Writes are
// best-effort: a data-dir failure must never break the classroom.
function loadBacklog() {
  try {
    const saved = JSON.parse(fs.readFileSync(BACKLOG_FILE, 'utf8'));
    if (Array.isArray(saved.messages)) {
      for (const m of saved.messages) {
        if (m && typeof m.text === 'string') chatBacklog.push(m);
      }
      chatBacklog.splice(0, Math.max(0, chatBacklog.length - CHAT_BACKLOG_MAX));
      for (const m of chatBacklog) if (Number.isInteger(m.seq)) chatSeq = Math.max(chatSeq, m.seq);
      if (Number.isInteger(saved.seq)) chatSeq = Math.max(chatSeq, saved.seq);
    }
  } catch {}
}
loadBacklog();

let backlogTimer = null;
function persistBacklog() {
  clearTimeout(backlogTimer);
  backlogTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = BACKLOG_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ seq: chatSeq, messages: chatBacklog }));
      fs.renameSync(tmp, BACKLOG_FILE);
    } catch {}
  }, 250);
}

// Instructor activity feed (join/leave/lesson-launch/progress/rename):
// in-memory tail for the console + append-only JSONL on disk (restart-safe).
const ACTIVITY_MAX = 200;
const activityLog = [];
function loadActivity() {
  try {
    const lines = fs.readFileSync(ACTIVITY_FILE, 'utf8').split('\n').filter(Boolean);
    for (const line of lines.slice(-ACTIVITY_MAX)) {
      try { activityLog.push(JSON.parse(line)); } catch {}
    }
  } catch {}
}
loadActivity();

function recordActivity(evt) {
  const rec = { ts: new Date().toISOString(), ...evt };
  activityLog.push(rec);
  if (activityLog.length > ACTIVITY_MAX) activityLog.splice(0, activityLog.length - ACTIVITY_MAX);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(ACTIVITY_FILE, JSON.stringify(rec) + '\n');
  } catch {}
  return rec;
}

// Display label for the roster/chat: when two connected peers share a name,
// suffix with #id so the instructor can tell their tiles apart.
function labelOf(id, p) {
  for (const [oid, op] of peers) if (oid !== id && op.name === p.name) return `${p.name} #${id}`;
  return p.name;
}

function send(ws, msg) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); }
function broadcast(msg, filter = () => true) {
  for (const p of peers.values()) if (filter(p)) send(p.ws, msg);
}
function rosterOf() {
  return [...peers.entries()].map(([id, p]) => ({
    id, role: p.role, name: p.name, label: labelOf(id, p), sharing: p.sharing, canShare: !!p.canShare,
  }));
}
function pushRoster() {
  // Instructors get the full roster so they can render a tile per student.
  broadcast({ type: 'roster', peers: rosterOf() }, (p) => p.role === 'instructor');
}

wss.on('connection', (ws, req) => {
  let id = null;
  // Instructor joins must present the token (cookie set by /console, or
  // ?token= on the socket URL) when INSTRUCTOR_TOKEN is configured. Without
  // this, anyone who can reach the server could claim the instructor role.
  let wsToken = null;
  try { wsToken = new URL(req.url, 'https://localhost').searchParams.get('token'); } catch {}
  const cookieToken = parseCookies(req.headers.cookie).tp_instructor;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'join') {
      const role = msg.role === 'instructor' ? 'instructor' : 'student';
      if (role === 'instructor' && INSTRUCTOR_TOKEN && !tokenMatches(wsToken || cookieToken)) {
        send(ws, { type: 'error', message: 'Instructor token required. Open /console?token=… in this browser first.' });
        try { ws.close(4401, 'instructor token required'); } catch {}
        return;
      }
      id = nextId++;
      peers.set(id, {
        ws, role,
        name: (msg.name || 'anon').slice(0, 40),
        sharing: false,
        // Client-reported capability (getDisplayMedia present?). Lets the
        // console distinguish "phone that cannot share" from "not sharing yet".
        canShare: msg.canShare === true,
      });
      recordActivity({ type: 'join', id, role, name: peers.get(id).name, canShare: peers.get(id).canShare });
      send(ws, { type: 'welcome', id, peers: rosterOf(), backlog: chatBacklog.slice() });
      broadcast({ type: 'peer-joined', id, role: peers.get(id).role, name: peers.get(id).name, label: labelOf(id, peers.get(id)) }, (p) => p.ws !== ws);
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
      case 'rename': {
        const name = String(msg.name || '').trim().slice(0, 40);
        if (name) {
          const from = self.name;
          self.name = name;
          recordActivity({ type: 'rename', id, from, to: name });
          pushRoster();
        }
        break;
      }
      case 'ping':
      case 'request-share': {
        // Instructor attention signals to one student. Students cannot use
        // these (a student "pinging" another student would be noise/abuse).
        if (self.role !== 'instructor') break;
        const target = peers.get(msg.to);
        if (target) send(target.ws, { type: msg.type, from: id, name: labelOf(id, self) });
        break;
      }
      case 'chat': {
        const out = {
          type: 'chat', seq: ++chatSeq, from: id,
          name: labelOf(id, self), role: self.role,
          text: String(msg.text || '').slice(0, 2000),
        };
        chatBacklog.push(out);
        if (chatBacklog.length > CHAT_BACKLOG_MAX) chatBacklog.shift();
        persistBacklog();
        broadcast(out);
        break;
      }
      case 'status': {
        // e.g. "launched lesson X" — surfaced on the instructor console.
        const text = String(msg.text || '').slice(0, 200);
        recordActivity({ type: 'status', id, name: labelOf(id, self), text });
        broadcast({ type: 'status', from: id, name: labelOf(id, self), text }, (p) => p.role === 'instructor');
        break;
      }
      case 'progress': {
        // Student lesson self-report (relayed from the stage iframe via
        // postMessage — see docs/LESSONS.md). Recorded + shown to instructors.
        const text = String(msg.text || '').slice(0, 200);
        const rec = recordActivity({ type: 'progress', id, name: labelOf(id, self), text });
        broadcast({ type: 'progress', from: id, name: labelOf(id, self), text, ts: rec.ts }, (p) => p.role === 'instructor');
        break;
      }
    }
  });

  ws.on('close', () => {
    if (id && peers.has(id)) {
      const leaving = peers.get(id);
      recordActivity({ type: 'leave', id, name: leaving.name, role: leaving.role });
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
  if (!INSTRUCTOR_TOKEN) {
    console.log('  WARNING: INSTRUCTOR_TOKEN is not set — anyone who can reach this server can open the');
    console.log('  instructor console and watch student screens. Set INSTRUCTOR_TOKEN in .env for any');
    console.log('  deployment beyond a fully trusted LAN (see .env.example).\n');
  }
  if (!XAI_API_KEY) {
    console.log('  Note: no XAI_API_KEY configured — /grok and /grokc return 503 (local Ollama lessons unaffected).\n');
  }
  // Prerequisite probe: fail loudly at startup if Ollama is down, instead of
  // letting every student discover it lesson-by-lesson. Fire-and-forget.
  (async () => {
    try {
      const tags = await new Promise((resolve, reject) => {
        const r = http.request({ host: OLLAMA_HOST, port: OLLAMA_PORT, path: '/api/tags', timeout: 3000 }, (res) => {
          let d = '';
          res.on('data', (c) => { d += c; });
          res.on('end', () => resolve(d));
        });
        r.on('timeout', () => r.destroy(new Error('timeout')));
        r.on('error', reject);
        r.end();
      });
      const n = (JSON.parse(tags).models || []).length;
      ollamaStatus = `reachable (${n} models)`;
      console.log(`  Ollama reachable at ${OLLAMA_HOST}:${OLLAMA_PORT} (${n} model(s)).\n`);
    } catch {
      ollamaStatus = 'unreachable';
      console.log(`  WARNING: Ollama not reachable at ${OLLAMA_HOST}:${OLLAMA_PORT} — local lessons will fail`);
      console.log(`  until 'ollama serve' is running there (cloud/Grok lessons unaffected).\n`);
    }
  })();
});

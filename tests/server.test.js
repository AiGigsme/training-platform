// Integration tests for server.js. Spawns real server instances on ephemeral
// ports against stub Ollama/xAI upstreams — no GPU, real API key, or network
// needed. Written with node:test so the same suite runs under `node --test`
// (CI) and `bun test` (local dev without a working Node, if needed).
//
// Run: npm test   (or: bun test)

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function httpsReq(port, urlPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const req = https.request(
      {
        host: '127.0.0.1', port, path: urlPath, method, rejectUnauthorized: false, agent: false,
        headers: { ...headers, ...(data ? { 'content-length': data.length } : {}) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function ndjsonLines(text) {
  return text.split('\n').filter((l) => l.trim()).map((l) => {
    try { return JSON.parse(l); } catch { return { _raw: l }; }
  });
}

// --- Stub Ollama -------------------------------------------------------------
function startStubOllama() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const p = req.url.split('?')[0];
      if (req.method === 'GET' && p === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ models: [{ name: 'stub:1b' }] }));
      }
      if (req.method === 'POST' && p === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ name: 'stub:1b', size: 123 }));
      }
      if (req.method === 'POST' && (p === '/api/generate' || p === '/api/chat')) {
        // Delay so the client-side queue test can observe position signaling.
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          if (p === '/api/generate') {
            res.write(JSON.stringify({ response: 'hello ', done: false }) + '\n');
            res.end(JSON.stringify({ response: 'world', done: true }) + '\n');
          } else {
            res.end(JSON.stringify({ message: { role: 'assistant', content: 'hi' }, done: true }) + '\n');
          }
        }, 400);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'stub: unknown path ' + p }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// --- Stub xAI (HTTPS; the server under test trusts it via
// NODE_TLS_REJECT_UNAUTHORIZED=0 in the child env, scoped to the test) --------
function startStubXai(cert, key) {
  const seen = { authorization: null };
  const server = https.createServer({ cert, key }, (req, res) => {
    seen.authorization = req.headers.authorization || null;
    const p = req.url.split('?')[0];
    if (req.method === 'GET' && p === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'grok-stub' }] }));
    }
    if (req.method === 'POST' && p === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"cloud "}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"world"}}]}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'stub-xai: unknown path ' + p }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}

// --- Server instance -----------------------------------------------------------
async function startServer(envExtra = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      OLLAMA_HOST: '127.0.0.1',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      ...envExtra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      const r = await httpsReq(port, '/api/lessons');
      if (r.status === 200) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`server on :${port} did not become ready:\n${output}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port,
    stop: () => { try { child.kill('SIGTERM'); } catch {} },
  };
}

function wsJoin(port, urlSuffix, joinMsg) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${urlSuffix}`, { rejectUnauthorized: false });
    const messages = [];
    let settled = false;
    const done = (extra = {}) => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch {}
      resolve({ messages, ...extra });
    };
    const timer = setTimeout(() => done({ timedOut: true }), 6000);
    ws.on('open', () => ws.send(JSON.stringify(joinMsg)));
    ws.on('message', (raw) => {
      try { messages.push(JSON.parse(String(raw))); } catch {}
      if (messages.some((m) => m.type === 'welcome' || m.type === 'error')) {
        clearTimeout(timer);
        done();
      }
    });
    ws.on('close', (code) => { clearTimeout(timer); done({ closeCode: code }); });
    ws.on('error', () => {});
  });
}

let stubOllama, stubXai, serverA, serverB;

before(async () => {
  stubOllama = await startStubOllama();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-test-certs-'));
  const keyPath = path.join(tmp, 'key.pem');
  const certPath = path.join(tmp, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
  stubXai = await startStubXai(fs.readFileSync(certPath), fs.readFileSync(keyPath));

  // Instance A: no instructor token; tiny body cap for the 413 test; Grok
  // pointed at the stub so shim translation is exercised end to end.
  serverA = await startServer({
    OLLAMA_PORT: String(stubOllama.port),
    XAI_API_KEY: 'test-key',
    XAI_BASE: '127.0.0.1',
    XAI_PORT: String(stubXai.port),
    INSTRUCTOR_TOKEN: '',
    MAX_CONCURRENT: '1',
    MAX_BODY_BYTES: '2048',
    TP_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-a-')),
  });

  // Instance B: instructor token set, no xAI key.
  serverB = await startServer({
    OLLAMA_PORT: String(stubOllama.port),
    XAI_API_KEY: '',
    INSTRUCTOR_TOKEN: 'testtoken123',
    TP_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-b-')),
  });
});

after(() => {
  serverA?.stop();
  serverB?.stop();
  stubOllama?.server.close();
  stubXai?.server.close();
});

describe('lessons + static serving', () => {
  test('GET /api/lessons lists the bundled hello lessons', async () => {
    const r = await httpsReq(serverA.port, '/api/lessons');
    assert.equal(r.status, 200);
    const lessons = JSON.parse(r.body);
    const ids = lessons.map((l) => l.id);
    assert.ok(ids.includes('hello-ollama'), `expected hello-ollama in ${ids}`);
    assert.ok(ids.includes('hello-grok'), `expected hello-grok in ${ids}`);
  });

  test('GET / serves the student join page', async () => {
    const r = await httpsReq(serverA.port, '/');
    assert.equal(r.status, 200);
    assert.match(r.body, /Join the session/);
  });

  test('path traversal does not escape the lesson dir', async () => {
    for (const p of ['/training/..%2f..%2fserver.js', '/training/%2e%2e%2f%2e%2e%2fserver.js']) {
      const r = await httpsReq(serverA.port, p);
      assert.notEqual(r.status, 200, `${p} returned 200`);
      assert.ok(!r.body.includes('Training platform host'), `${p} leaked server.js`);
    }
  });

  test('malformed percent-encoding is rejected, not a crash (regression)', async () => {
    const r = await httpsReq(serverA.port, '/training/%E0%A4%A');
    assert.ok([400, 403, 404].includes(r.status), `expected 400/403/404, got ${r.status}`);
    const alive = await httpsReq(serverA.port, '/api/lessons');
    assert.equal(alive.status, 200, 'server died after malformed encoding');
  });
});

describe('Ollama proxy allowlist + queue + body limit', () => {
  test('GET /ollama/api/tags is proxied to Ollama', async () => {
    const r = await httpsReq(serverA.port, '/ollama/api/tags');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).models[0].name, 'stub:1b');
  });

  test('POST /ollama/api/show is proxied (raw forward)', async () => {
    const r = await httpsReq(serverA.port, '/ollama/api/show', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'stub:1b' }),
    });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).name, 'stub:1b');
  });

  test('model-admin endpoints are blocked (pull/delete)', async () => {
    const pull = await httpsReq(serverA.port, '/ollama/api/pull', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'whatever' }),
    });
    assert.equal(pull.status, 403);
    const del = await httpsReq(serverA.port, '/ollama/api/delete', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'stub:1b' }),
    });
    assert.equal(del.status, 403);
  });

  test('queue: second concurrent generation is told its position', async () => {
    const payload = JSON.stringify({ model: 'stub:1b', prompt: 'x', stream: true });
    const headers = { 'content-type': 'application/json' };
    const first = httpsReq(serverA.port, '/ollama/api/generate', { method: 'POST', headers, body: payload });
    await new Promise((r) => setTimeout(r, 120));
    const second = httpsReq(serverA.port, '/ollama/api/generate', { method: 'POST', headers, body: payload });
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const lines2 = ndjsonLines(r2.body);
    assert.ok(
      lines2.some((l) => l.queue && l.queue.position === 1),
      `expected a {"queue":{"position":1}} line in second response, got: ${r2.body}`
    );
    const text2 = lines2.filter((l) => l.response).map((l) => l.response).join('');
    assert.equal(text2, 'hello world');
  });

  test('oversized body is rejected with 413', async () => {
    const r = await httpsReq(serverA.port, '/ollama/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'stub:1b', messages: [{ role: 'user', content: 'x'.repeat(5000) }] }),
    });
    assert.equal(r.status, 413);
  });
});

describe('Grok proxy + /grokc shim', () => {
  test('GET /grok/v1/models injects the server-side key', async () => {
    const r = await httpsReq(serverA.port, '/grok/v1/models');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).data[0].id, 'grok-stub');
    assert.equal(stubXai.seen.authorization, 'Bearer test-key');
  });

  test('non-allowlisted xAI paths are blocked', async () => {
    const r = await httpsReq(serverA.port, '/grok/v1/files');
    assert.equal(r.status, 403);
  });

  test('shim: GET /grokc/api/tags speaks Ollama shape', async () => {
    const r = await httpsReq(serverA.port, '/grokc/api/tags');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).models[0].name, 'grok-stub');
  });

  test('shim: POST /grokc/api/chat translates SSE to NDJSON', async () => {
    const r = await httpsReq(serverA.port, '/grokc/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'llama3:latest', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    assert.equal(r.status, 200);
    const lines = ndjsonLines(r.body);
    const text = lines.filter((l) => l.message).map((l) => l.message.content).join('');
    assert.equal(text, 'cloud world');
    assert.equal(lines.at(-1).done, true);
  });
});

describe('instructor token gate', () => {
  test('GET /console without token is 401', async () => {
    const r = await httpsReq(serverB.port, '/console');
    assert.equal(r.status, 401);
  });

  test('GET /console?token=wrong is 401', async () => {
    const r = await httpsReq(serverB.port, '/console?token=wrong');
    assert.equal(r.status, 401);
  });

  test('GET /console?token=<good> sets cookie and redirects; cookie then opens console', async () => {
    const r = await httpsReq(serverB.port, '/console?token=testtoken123');
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/console');
    const setCookie = String(r.headers['set-cookie'] || '');
    assert.match(setCookie, /tp_instructor=testtoken123/);
    assert.match(setCookie, /HttpOnly/);

    const withCookie = await httpsReq(serverB.port, '/console', {
      headers: { cookie: 'tp_instructor=testtoken123' },
    });
    assert.equal(withCookie.status, 200);
    assert.match(withCookie.body, /Instructor Console/);
  });

  test('WebSocket instructor join without token is rejected (4401)', async () => {
    const r = await wsJoin(serverB.port, '', { type: 'join', role: 'instructor', name: 'Mallory' });
    assert.ok(
      r.messages.some((m) => m.type === 'error') || r.closeCode === 4401,
      `expected error/4401, got messages=${JSON.stringify(r.messages)} close=${r.closeCode}`
    );
  });

  test('WebSocket instructor join with ?token= is welcomed', async () => {
    const r = await wsJoin(serverB.port, '?token=testtoken123', { type: 'join', role: 'instructor', name: 'Teach' });
    assert.ok(r.messages.some((m) => m.type === 'welcome'), `expected welcome, got ${JSON.stringify(r.messages)}`);
  });

  test('WebSocket student join needs no token', async () => {
    const r = await wsJoin(serverB.port, '', { type: 'join', role: 'student', name: 'Sam' });
    assert.ok(r.messages.some((m) => m.type === 'welcome'), `expected welcome, got ${JSON.stringify(r.messages)}`);
  });

  test('Grok endpoints return 503 when no key is configured', async () => {
    const r = await httpsReq(serverB.port, '/grok/v1/models');
    assert.equal(r.status, 503);
  });
});

// --- Acceptance-pass helpers ---------------------------------------------------
function connectClient(port, suffix = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${suffix}`, { rejectUnauthorized: false });
    const client = {
      ws,
      messages: [],
      waiters: [],
      send(obj) { ws.send(JSON.stringify(obj)); },
      waitFor(pred, ms = 4000) {
        const hit = client.messages.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('waitFor timed out; types=' + JSON.stringify(client.messages.map((m) => m.type)))), ms);
          client.waiters.push({ pred, res: (v) => { clearTimeout(t); res(v); } });
        });
      },
      async expectSilence(pred, ms = 700) {
        await new Promise((r) => setTimeout(r, ms));
        assert.ok(!client.messages.some(pred), 'expected no matching message, got ' + JSON.stringify(client.messages));
      },
      close() { try { ws.terminate(); } catch {} },
    };
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(String(raw)); } catch { return; }
      client.messages.push(m);
      client.waiters = client.waiters.filter((w) => { if (w.pred(m)) { w.res(m); return false; } return true; });
    });
    ws.on('open', () => resolve(client));
    ws.on('error', reject);
  });
}

async function joinClient(port, joinMsg, suffix = '') {
  const c = await connectClient(port, suffix);
  c.send({ type: 'join', ...joinMsg });
  const welcome = await c.waitFor((m) => m.type === 'welcome');
  return { c, welcome };
}

describe('acceptance fixes: roster labels, capability, rename, ping', () => {
  test('duplicate names get #id labels; canShare is reported', async () => {
    const s1 = await joinClient(serverA.port, { role: 'student', name: 'Sam', canShare: false });
    const s2 = await joinClient(serverA.port, { role: 'student', name: 'Sam', canShare: true });
    const ins = await joinClient(serverA.port, { role: 'instructor', name: 'Teach' });
    try {
      const students = ins.welcome.peers.filter((p) => p.role === 'student');
      const mine = students.filter((p) => [s1.welcome.id, s2.welcome.id].includes(p.id));
      assert.equal(mine.length, 2);
      for (const p of mine) assert.match(p.label, /^Sam #\d+$/, `expected disambiguated label, got ${p.label}`);
      assert.equal(mine.find((p) => p.id === s1.welcome.id).canShare, false);
      assert.equal(mine.find((p) => p.id === s2.welcome.id).canShare, true);
    } finally {
      s1.c.close(); s2.c.close(); ins.c.close();
    }
  });

  test('rename updates the roster instructors see', async () => {
    const ins = await joinClient(serverA.port, { role: 'instructor', name: 'Instructor' });
    try {
      ins.c.send({ type: 'rename', name: 'Professor X' });
      const roster = await ins.c.waitFor(
        (m) => m.type === 'roster' && m.peers.some((p) => p.id === ins.welcome.id && p.name === 'Professor X')
      );
      assert.ok(roster);
    } finally { ins.c.close(); }
  });

  test('ping/request-share relay from instructor only', async () => {
    const ins = await joinClient(serverA.port, { role: 'instructor', name: 'Teach' });
    const s1 = await joinClient(serverA.port, { role: 'student', name: 'Sam', canShare: true });
    const s2 = await joinClient(serverA.port, { role: 'student', name: 'Pat', canShare: true });
    try {
      ins.c.send({ type: 'ping', to: s1.welcome.id });
      const ping = await s1.c.waitFor((m) => m.type === 'ping');
      assert.equal(ping.name, 'Teach');

      ins.c.send({ type: 'request-share', to: s1.welcome.id });
      await s1.c.waitFor((m) => m.type === 'request-share');

      // A student must not be able to ping another student.
      s1.c.send({ type: 'ping', to: s2.welcome.id });
      await s2.c.expectSilence((m) => m.type === 'ping');
    } finally {
      ins.c.close(); s1.c.close(); s2.c.close();
    }
  });
});

describe('chat backlog', () => {
  test('late joiner receives recent chat in the welcome backlog', async () => {
    const s1 = await joinClient(serverA.port, { role: 'student', name: 'Early', canShare: true });
    try {
      s1.c.send({ type: 'chat', text: 'backlog-hello' });
      // The sender receives its own broadcast — waiting for the echo proves
      // the server has buffered the message before the late joiner arrives.
      await s1.c.waitFor((m) => m.type === 'chat' && m.text === 'backlog-hello');
      const late = await joinClient(serverA.port, { role: 'student', name: 'Late', canShare: true });
      try {
        const hit = (late.welcome.backlog || []).find((m) => m.text === 'backlog-hello');
        assert.ok(hit, `backlog missing hello: ${JSON.stringify(late.welcome.backlog)}`);
        assert.equal(hit.name, 'Early');
        assert.ok(Number.isInteger(hit.seq) && hit.seq >= 1, `expected seq>=1, got ${hit.seq}`);
      } finally { late.c.close(); }
    } finally { s1.c.close(); }
  });

  test('backlog keeps only the last 50 messages, seq ascending', async () => {
    const s = await joinClient(serverA.port, { role: 'student', name: 'Spammer', canShare: true });
    try {
      for (let i = 0; i < 55; i++) s.c.send({ type: 'chat', text: 'm' + i });
      await s.c.waitFor((m) => m.type === 'chat' && m.text === 'm54');
      const late = await joinClient(serverA.port, { role: 'student', name: 'Late2', canShare: true });
      try {
        const backlog = late.welcome.backlog || [];
        assert.equal(backlog.length, 50);
        assert.equal(backlog.at(-1).text, 'm54');
        for (let i = 1; i < backlog.length; i++) {
          assert.ok(backlog[i].seq > backlog[i - 1].seq, 'seqs must strictly ascend');
        }
      } finally { late.c.close(); }
    } finally { s.c.close(); }
  });
});

describe('health + activity + progress', () => {
  test('GET /api/health reports shape', async () => {
    const r = await httpsReq(serverA.port, '/api/health');
    assert.equal(r.status, 200);
    const h = JSON.parse(r.body);
    assert.equal(h.ok, true);
    assert.equal(typeof h.uptimeSec, 'number');
    assert.equal(typeof h.peers, 'number');
    assert.equal(typeof h.queue.running, 'number');
    assert.equal(typeof h.ollama, 'string');
  });

  test('_template lesson is not listed', async () => {
    const r = await httpsReq(serverA.port, '/api/lessons');
    const ids = JSON.parse(r.body).map((l) => l.id);
    assert.ok(!ids.includes('_template'), `template leaked into menu: ${ids}`);
  });

  test('activity records join/status/progress; progress relays to instructors', async () => {
    const ins = await joinClient(serverA.port, { role: 'instructor', name: 'TeachAct' });
    const s = await joinClient(serverA.port, { role: 'student', name: 'ActStudent', canShare: true });
    try {
      s.c.send({ type: 'status', text: 'launched "gap-closure-test"' });
      s.c.send({ type: 'progress', text: 'reached step 2' });
      const prog = await ins.c.waitFor((m) => m.type === 'progress' && m.text === 'reached step 2');
      assert.match(prog.name, /^ActStudent( #\d+)?$/);
      assert.ok(prog.ts, 'progress broadcast should carry ts');
      const r = await httpsReq(serverA.port, '/api/activity');
      assert.equal(r.status, 200);
      const events = JSON.parse(r.body).events;
      assert.ok(events.some((e) => e.type === 'progress' && e.text === 'reached step 2'));
      assert.ok(events.some((e) => e.type === 'status' && e.text.includes('gap-closure-test')));
      assert.ok(events.some((e) => e.type === 'join' && e.name === 'ActStudent'));
    } finally { ins.c.close(); s.c.close(); }
  });

  test('/api/activity is token-gated when INSTRUCTOR_TOKEN is set', async () => {
    const denied = await httpsReq(serverB.port, '/api/activity');
    assert.equal(denied.status, 401);
    const ok = await httpsReq(serverB.port, '/api/activity?token=testtoken123');
    assert.equal(ok.status, 200);
    assert.ok(Array.isArray(JSON.parse(ok.body).events));
  });
});

describe('backlog persistence', () => {
  test('chat backlog survives a server restart (same TP_DATA_DIR)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-persist-'));
    const envC = { OLLAMA_PORT: String(stubOllama.port), XAI_API_KEY: '', INSTRUCTOR_TOKEN: '', TP_DATA_DIR: dir };
    const first = await startServer(envC);
    try {
      const s = await joinClient(first.port, { role: 'student', name: 'Persist', canShare: true });
      s.c.send({ type: 'chat', text: 'survive-restart' });
      await s.c.waitFor((m) => m.type === 'chat' && m.text === 'survive-restart');
      await new Promise((r) => setTimeout(r, 600)); // debounce (250ms) + write
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'chat-backlog.json'), 'utf8'));
      assert.ok(saved.messages.some((m) => m.text === 'survive-restart'));
      s.c.close();
    } finally { first.stop(); }
    await new Promise((r) => setTimeout(r, 300));
    const second = await startServer(envC);
    try {
      const late = await joinClient(second.port, { role: 'student', name: 'AfterRestart', canShare: true });
      try {
        assert.ok((late.welcome.backlog || []).some((m) => m.text === 'survive-restart'), 'backlog lost across restart');
      } finally { late.c.close(); }
    } finally { second.stop(); }
  });
});

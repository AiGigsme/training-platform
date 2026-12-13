// Instructor console: renders a tile per student, receives their screen via
// WebRTC (student initiates the offer, we answer), and shows chat + activity.

const RTC_CONFIG = { iceServers: [] };
const el = (id) => document.getElementById(id);

let ws, myId = null, myName = 'Instructor';
let lastChatSeq = 0; // highest chat seq rendered (de-dupes backlog replay on reconnect)
let lastActivityTs = ''; // highest activity ts rendered (de-dupes /api/activity refetch)
const pcs = new Map();      // studentId -> RTCPeerConnection
const students = new Map(); // studentId -> { name, sharing, canShare }

let reconnectTimer = null;
function connect() {
  ws = new WebSocket(`wss://${location.host}`);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'join', role: 'instructor', name: el('nameInput').value.trim() || 'Instructor' }));
  ws.onerror = () => { try { ws.close(); } catch {} };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'welcome':
        myId = msg.id; updateRoster(msg.peers); // rebuild tiles on (re)connect
        for (const m of msg.backlog || []) renderChat(m); // mid-session context (seq-de-duped)
        loadActivity(); // session history (join/launch/progress), de-duped by ts
        break;
      case 'roster':  updateRoster(msg.peers); break;
      case 'signal':  await onSignal(msg.from, msg.data); break;
      case 'peer-left': removeStudent(msg.id); break;
      case 'chat':    renderChat(msg); break;
      case 'status':  addSystem(`${msg.name} ${msg.text}`); break;
      case 'queue':   updateQueue(msg); break;
      case 'progress': renderActivity({ ts: msg.ts, type: 'progress', name: msg.name, text: msg.text }); break;
    }
  };
  ws.onclose = () => {
    ws = null;
    // Clear tiles/peer connections; the fresh roster on reconnect rebuilds them.
    for (const pc of pcs.values()) { try { pc.close(); } catch {} }
    pcs.clear();
    for (const id of [...students.keys()]) removeStudent(id);
    if (reconnectTimer) return;
    addSystem('Connection lost — reconnecting…');
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 1500);
  };
}
function sendWs(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }

// --- Roster / tiles --------------------------------------------------------
function updateRoster(peers) {
  const current = new Set();
  for (const p of peers) {
    if (p.role !== 'student') continue;
    current.add(p.id);
    // label disambiguates duplicate names server-side ("Sam #3"); canShare
    // defaults true for older clients that don't report it.
    students.set(p.id, { name: p.label || p.name, sharing: p.sharing, canShare: p.canShare !== false });
    ensureTile(p.id);
  }
  for (const id of [...students.keys()]) if (!current.has(id)) removeStudent(id);
  refreshCount();
}

function ensureTile(id) {
  if (document.getElementById(`tile-${id}`)) { syncTile(id); return; }
  el('emptyMsg').style.display = 'none';
  const tile = document.createElement('div');
  tile.className = 'tile'; tile.id = `tile-${id}`;
  tile.tabIndex = 0;
  tile.setAttribute('role', 'button');
  tile.setAttribute('aria-label', 'Student screen — press Enter to enlarge');
  tile.innerHTML = `
    <video id="video-${id}" autoplay playsinline muted></video>
    <div class="waiting" id="waiting-${id}">not sharing yet</div>
    <div class="label"><span class="name"></span><span class="pill" id="pill-${id}"></span>
      <button type="button" class="tile-btn" id="ping-${id}" title="Get this student's attention">Ping</button>
      <button type="button" class="tile-btn" id="share-${id}" title="Ask this student to share their screen">Ask to share</button></div>`;
  tile.querySelector('video').onclick = () => tile.classList.toggle('focused');
  tile.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tile.classList.toggle('focused'); }
  });
  // Buttons in the label bar shouldn't trigger the tile's focus toggle.
  tile.querySelector('.label').addEventListener('click', (e) => e.stopPropagation());
  document.getElementById(`ping-${id}`).onclick = () => sendWs({ type: 'ping', to: id });
  document.getElementById(`share-${id}`).onclick = () => sendWs({ type: 'request-share', to: id });
  el('grid').appendChild(tile);
  syncTile(id);
}

function syncTile(id) {
  const s = students.get(id); if (!s) return;
  const tile = document.getElementById(`tile-${id}`); if (!tile) return;
  tile.querySelector('.name').textContent = s.name;
  const pill = document.getElementById(`pill-${id}`);
  const shareBtn = document.getElementById(`share-${id}`);
  if (shareBtn) shareBtn.hidden = s.sharing || !s.canShare;
  if (s.sharing) { pill.textContent = 'live'; pill.className = 'pill live'; }
  else if (!s.canShare) { pill.textContent = 'no-share'; pill.className = 'pill'; }
  else { pill.textContent = 'idle'; pill.className = 'pill'; }
  const hasVideo = !!document.getElementById(`video-${id}`).srcObject;
  const waiting = document.getElementById(`waiting-${id}`);
  waiting.style.display = hasVideo ? 'none' : 'grid';
  if (!hasVideo) {
    waiting.textContent = s.canShare
      ? 'not sharing yet'
      : "can't share their screen on this device (lessons + chat only)";
  }
}

function removeStudent(id) {
  students.delete(id);
  if (pcs.has(id)) { pcs.get(id).close(); pcs.delete(id); }
  document.getElementById(`tile-${id}`)?.remove();
  refreshCount();
  if (students.size === 0) el('emptyMsg').style.display = 'block';
}

function refreshCount() {
  el('countPill').textContent = `${students.size} student${students.size === 1 ? '' : 's'}`;
}

// LLM load: how many inference requests are running vs waiting in the queue.
function updateQueue(msg) {
  const pill = el('queuePill');
  const busy = msg.running > 0 || msg.waiting > 0;
  pill.hidden = !busy;
  if (busy) pill.textContent = `LLM: ${msg.running} running${msg.waiting ? ` · ${msg.waiting} queued` : ''}`;
}

// --- WebRTC (we answer the student's offer) --------------------------------
async function onSignal(from, data) {
  let pc = pcs.get(from);
  if (data.kind === 'offer') {
    if (pc) pc.close();
    pc = new RTCPeerConnection(RTC_CONFIG);
    pcs.set(from, pc);
    pc.onicecandidate = (e) => { if (e.candidate) sendWs({ type: 'signal', to: from, data: { kind: 'ice', candidate: e.candidate } }); };
    pc.ontrack = (e) => {
      const v = document.getElementById(`video-${from}`);
      if (v) {
        v.srcObject = e.streams[0];
        // Student shared with audio (lesson sound): unmute so the instructor hears it.
        if (e.streams[0].getAudioTracks().length) v.muted = false;
        syncTile(from);
      }
      // Student stopped sharing: clear the stale frame instead of freezing it.
      e.track.addEventListener('ended', () => {
        const vv = document.getElementById(`video-${from}`);
        if (vv) { vv.srcObject = null; syncTile(from); }
      });
    };
    await pc.setRemoteDescription(data.sdp);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendWs({ type: 'signal', to: from, data: { kind: 'answer', sdp: pc.localDescription } });
  } else if (data.kind === 'ice' && pc) {
    try { await pc.addIceCandidate(data.candidate); } catch {}
  }
}

// --- Chat ------------------------------------------------------------------
// Render a chat message once: live messages and welcome-backlog replays share
// the server seq, so a reconnect replay of already-shown history is skipped.
function renderChat(msg) {
  if (msg.seq) {
    if (msg.seq <= lastChatSeq) return;
    lastChatSeq = msg.seq;
  }
  addChat(msg);
}
function addChat(msg) {
  const div = document.createElement('div');
  const mine = msg.from === myId;
  div.className = 'msg ' + (mine ? 'me' : msg.role);
  const who = document.createElement('span'); who.className = 'who'; who.textContent = (mine ? 'You' : msg.name) + ': ';
  const text = document.createElement('span'); text.textContent = msg.text;
  div.append(who, text);
  const log = el('chatLog'); log.appendChild(div); log.scrollTop = log.scrollHeight;
}
// Activity feed rendering: persisted history from /api/activity plus live
// progress events, de-duped by ISO timestamp (lexicographic order works).
function renderActivity(evt) {
  if (!evt || !evt.ts || evt.ts <= lastActivityTs) return;
  lastActivityTs = evt.ts;
  const glyph = { join: '→', leave: '←', progress: '📈' }[evt.type] || '•';
  let label;
  if (evt.type === 'rename') label = `${evt.from} → ${evt.to}`;
  else if (evt.type === 'join') label = `${evt.name} joined`;
  else if (evt.type === 'leave') label = `${evt.name} left`;
  else label = `${evt.name} ${evt.text || ''}`;
  addSystem(`${glyph} ${label}`.trim());
}
async function loadActivity() {
  try {
    const r = await fetch('/api/activity');
    if (!r.ok) return; // token gate — live progress events still render via WS
    const { events } = await r.json();
    for (const evt of events || []) renderActivity(evt);
  } catch {}
}
function addSystem(text) {
  const div = document.createElement('div'); div.className = 'msg system'; div.textContent = text;
  const log = el('chatLog'); log.appendChild(div); log.scrollTop = log.scrollHeight;
}
function sendChat() {
  const input = el('chatInput'); const text = input.value.trim();
  if (!text) return; sendWs({ type: 'chat', text }); input.value = '';
}
el('sendBtn').onclick = sendChat;
el('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

// The name field joins with whatever it holds at connect time; wire edits to
// a live rename so changing it mid-session actually takes effect.
el('nameInput').addEventListener('change', () => {
  const name = el('nameInput').value.trim();
  if (name) sendWs({ type: 'rename', name });
});

connect();

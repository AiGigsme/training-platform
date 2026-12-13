// Student client: joins the session, launches lessons, shares screen to the
// instructor(s), and chats. WebRTC: the student holds the media track, so the
// student *initiates* an offer to every instructor it knows about.

const RTC_CONFIG = { iceServers: [] }; // LAN/Tailscale => host candidates suffice.

const el = (id) => document.getElementById(id);
const gate = el('gate'), app = el('app');
let ws, myId = null, myName = '';
let lastChatSeq = 0; // highest chat seq rendered (de-dupes backlog replay on reconnect)
let localStream = null;
const pcs = new Map();        // instructorId -> RTCPeerConnection
const instructors = new Set();

const canShareScreen = () => !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);

// --- Join ------------------------------------------------------------------
function join() {
  if (ws) return; // guard against double-join spawning extra connections
  const name = el('nameInput').value.trim();
  if (!name) { el('nameInput').focus(); return; }
  myName = name;
  try { localStorage.setItem('tp_name', name); } catch {} // remember across reloads
  gate.hidden = true; app.hidden = false;
  el('youPill').textContent = name;
  connect();
  loadLessons();
  // We no longer hide the button on mobile — let the device actually try, and
  // report the real outcome (below). Some browsers surprise you.
}
// Prefill a remembered name so a reload/revisit is one click, not retyping.
try { const saved = localStorage.getItem('tp_name'); if (saved) el('nameInput').value = saved; } catch {}
el('joinBtn').onclick = join;
el('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });

// --- Signaling socket ------------------------------------------------------
let reconnectTimer = null;
function connect() {
  ws = new WebSocket(`wss://${location.host}`);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'join', role: 'student', name: myName, canShare: canShareScreen() }));
  ws.onerror = () => { try { ws.close(); } catch {} };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'welcome':
        myId = msg.id;
        for (const p of msg.peers) if (p.role === 'instructor') instructors.add(p.id);
        for (const m of msg.backlog || []) renderChat(m); // late-joiner context (seq-de-duped)
        if (localStream) for (const iid of instructors) offerTo(iid);
        break;
      case 'peer-joined':
        if (msg.role === 'instructor') {
          instructors.add(msg.id);
          if (localStream) offerTo(msg.id); // new instructor joined mid-session
        }
        break;
      case 'peer-left':
        instructors.delete(msg.id);
        if (pcs.has(msg.id)) { pcs.get(msg.id).close(); pcs.delete(msg.id); }
        break;
      case 'signal':
        await onSignal(msg.from, msg.data);
        break;
      case 'chat':
        renderChat(msg);
        break;
      case 'ping':
        addSystem(`📣 ${msg.name || 'Your instructor'} is trying to get your attention.`);
        flashAttention();
        break;
      case 'request-share':
        addSystem(`📣 ${msg.name || 'Your instructor'} asked you to share your screen.`);
        flashAttention();
        if (!localStream) startShare(); // picker opens; friendly error below if declined
        break;
    }
  };
  ws.onclose = () => {
    ws = null;
    // Drop stale peer connections; we'll re-offer once reconnected. Note the
    // server assigns us a fresh id on rejoin, so instructors get a new tile.
    for (const pc of pcs.values()) { try { pc.close(); } catch {} }
    pcs.clear();
    instructors.clear();
    if (reconnectTimer) return;
    addSystem('Connection lost — reconnecting…');
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 1500);
  };
}

function sendWs(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }

// Lesson progress self-reports: a lesson page posts
// {type:'tp-progress', text:'…'} to its parent at milestones (see
// docs/LESSONS.md); relay to the server for the instructor activity record.
// Source + origin checks so only the stage iframe can report.
window.addEventListener('message', (ev) => {
  const frame = el('stageFrame');
  if (!frame || ev.source !== frame.contentWindow) return;
  if (ev.origin !== location.origin) return;
  const d = ev.data;
  if (!d || d.type !== 'tp-progress') return;
  const text = String(d.text || d.state || 'lesson progress').slice(0, 200);
  sendWs({ type: 'progress', text });
  addSystem('Progress reported: ' + text);
});

// Briefly highlight the share controls so an instructor ping is hard to miss
// even when the student is looking at the lesson, not the chat.
function flashAttention() {
  el('shareBtn').classList.add('attention-pulse');
  setTimeout(() => el('shareBtn').classList.remove('attention-pulse'), 4000);
}

// --- Screen sharing --------------------------------------------------------
async function startShare() {
  if (localStream) return;
  // Try regardless of device. If the API simply isn't there (typical on iOS
  // Safari / Android Chrome), say so plainly instead of guessing beforehand.
  if (!canShareScreen()) {
    addSystem("This browser doesn't expose screen capture (getDisplayMedia is undefined) — usually a phone/tablet limitation. Lessons and chat still work; you'll show up on the instructor's console as a connected name.");
    el('shareWhy').textContent = "This browser can't capture its screen — but you're still connected.";
    el('shareHint').hidden = true;
    return;
  }
  let stream;
  try {
    try {
      // Prefer system/tab audio where the chosen source supports it (Chrome
      // resolves without an audio track for sources that have none, so
      // lessons with sound reach the instructor). A NotAllowedError means
      // the user cancelled the picker — never re-prompt after a cancel.
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: true });
    } catch (audioErr) {
      if (audioErr && audioErr.name === 'NotAllowedError') throw audioErr;
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false });
    }
  } catch (err) {
    // Map the DOMException to plain language — raw error names ("NotAllowedError:
    // Permission denied") are a hard stop for a student mid-class. Unknown
    // errors keep the detail for diagnosability.
    const code = err && err.name ? err.name : '';
    const friendly = {
      NotAllowedError: 'Screen sharing was cancelled or blocked by the browser. Tap "Share my screen" again and pick Entire Screen so your instructor can see the lesson.',
      AbortError: 'Screen sharing was cancelled. Tap "Share my screen" to try again.',
      NotFoundError: 'No screen or window was available to share on this device.',
      NotReadableError: 'Your screen could not be read right now (another app may be capturing it). Wait a moment and try again.',
    }[code];
    addSystem(friendly || ('Screen share didn\'t start (' + code + '). Tap "Re-share screen" to try again.'));
    el('reshareBtn').hidden = false;
    return;
  }
  localStream = stream;
  setSharingUI(true);
  sendWs({ type: 'sharing', value: true });

  // Self-preview so the student can confirm they're sharing the right thing.
  const preview = el('selfPreview');
  if (preview) { preview.srcObject = stream; preview.hidden = false; }

  // If the user stops via the browser's own "Stop sharing" control.
  localStream.getVideoTracks()[0].addEventListener('ended', () => {
    localStream = null;
    if (preview) { preview.srcObject = null; preview.hidden = true; }
    setSharingUI(false);
    sendWs({ type: 'sharing', value: false });
    for (const [iid, pc] of pcs) { pc.close(); pcs.delete(iid); }
  });

  for (const iid of instructors) offerTo(iid);
  showMenu();
}

function setSharingUI(on) {
  el('sharePill').textContent = on ? 'sharing' : 'not sharing';
  el('sharePill').classList.toggle('live', on);
  el('reshareBtn').hidden = on;
}

el('shareBtn').onclick = startShare;
el('reshareBtn').onclick = startShare;
el('skipShare').onclick = showMenu;

function newPc(instructorId) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  pc.onicecandidate = (e) => { if (e.candidate) sendWs({ type: 'signal', to: instructorId, data: { kind: 'ice', candidate: e.candidate } }); };
  pcs.set(instructorId, pc);
  return pc;
}

async function offerTo(instructorId) {
  if (!localStream || pcs.has(instructorId)) return;
  const pc = newPc(instructorId);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendWs({ type: 'signal', to: instructorId, data: { kind: 'offer', sdp: pc.localDescription } });
}

async function onSignal(from, data) {
  const pc = pcs.get(from);
  if (!pc) return;
  if (data.kind === 'answer') await pc.setRemoteDescription(data.sdp);
  else if (data.kind === 'ice') { try { await pc.addIceCandidate(data.candidate); } catch {} }
}

// --- Lessons ---------------------------------------------------------------
function showMenu() { el('shareStep').hidden = true; el('menu').hidden = false; }

async function loadLessons() {
  const list = el('lessonList');
  try {
    const lessons = await (await fetch('/api/lessons')).json();
    if (!lessons.length) { list.innerHTML = '<p class="muted">No lessons in the training folder yet.</p>'; return; }
    list.innerHTML = '';
    for (const l of lessons) {
      const b = document.createElement('button');
      b.className = 'lesson';
      b.innerHTML = `<span class="title"></span><span class="desc"></span>`;
      b.querySelector('.title').textContent = l.title;
      b.querySelector('.desc').textContent = l.description;
      b.onclick = () => launch(l);
      list.appendChild(b);
    }
  } catch { list.innerHTML = '<p class="muted">Could not load lessons.</p>'; }
}

function launch(lesson) {
  el('stageFrame').src = lesson.url;
  el('menu').hidden = true;
  sendWs({ type: 'status', text: `launched "${lesson.title}"` });
  addSystem(`Launched ${lesson.title}.`);
}
el('lessonsBtn').onclick = () => { el('menu').hidden = !el('menu').hidden; };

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

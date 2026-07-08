# Training Platform — Phase 1

Reverse-Zoom classroom: students open a URL, launch a lesson that talks to **your**
Ollama, and share their screen so you can watch and chat. No install on their end
(one click to share screen). Built to extend to remote friends via Tailscale later.

## Run

```bash
npm install      # once
npm start        # serves HTTPS on :8443, auto-generates a self-signed cert
```

- **Students:** `https://<your-lan-ip>:8443/`
- **You (instructor):** `https://<your-lan-ip>:8443/console`

Your current LAN IP is **192.168.12.192**, so today that's:
`https://192.168.12.192:8443/` for students, `…/console` for you.

Everyone clicks through the browser's "not secure" warning **once** — that's the
self-signed cert. The page is still a secure context afterward, which is what lets
screen-sharing work.

## How it fits together

- `server.js` — HTTPS static server + WebSocket signaling/chat relay + a same-origin
  Ollama reverse proxy at `/ollama/*` (dodges CORS and HTTPS mixed-content).
- `public/` — student client (`index.html`/`client.js`) and instructor console
  (`console.html`/`console.js`).
- `training/<lesson>/index.html` — each lesson is a self-contained page. Add a
  `lesson.json` with `{ "title", "description" }` for a nice menu card. Lessons call
  the model at the relative path `/ollama/api/...` — no host/port to configure.

Drop a c0fi-style app into `training/my-lesson/` and it shows up in the menu
automatically.

## WebRTC model

Students hold the screen track, so **the student initiates** the offer to each
instructor; the console answers. `iceServers` is empty on purpose — on a LAN (and
over Tailscale) host candidates connect directly, no STUN/TURN needed.

## Request queue (Phase 2 — done)

Heavy inference endpoints (`/api/generate`, `/api/chat`, `/api/embeddings`) run through
a concurrency-limited queue so the single GPU isn't swamped. Light endpoints
(`/api/tags`, etc.) skip it. While waiting, a streaming request receives synthetic
`{"queue":{"position":N}}` NDJSON lines, so lessons can show **"you're #N in line."**
The instructor console shows an `LLM: X running · Y queued` pill.

- `MAX_CONCURRENT` (default **1**) sets how many inference requests hit Ollama at once.
  1 = strict serialize (clearest queue positions). Bump to 2 for small models.

## Architecture note — why phones can't share their screen

Screen capture on the web uses `getDisplayMedia`, which **mobile browsers (iOS Safari,
Android Chrome) do not implement**. Zoom shares a phone screen only because it's a
*native app* using OS frameworks (iOS ReplayKit / Android MediaProjection) that
browsers don't expose to web pages. Since this platform is deliberately zero-install
(a web page), the trade is: **desktop students share screens; phone/tablet students
still do lessons + chat and appear as a connected named tile (no video preview).**
Phone screen sharing would require pivoting to a native app — a separate, much larger
build. Not planned.

## Cloud model — Grok / xAI (alongside Ollama)

`/grok/*` proxies to `https://api.x.ai/*` with the `Authorization` header added
**server-side**. The browser only ever sees `/grok/*` on this origin, so the key
cannot be read from client code or DevTools. Cloud handles its own concurrency,
so these requests skip the local GPU queue.

**Setup (do this yourself — the key is a secret):**
```bash
cp .env.example .env
# edit .env, set XAI_API_KEY=xai-...your real key...
npm start          # reads .env automatically
```
Then launch the **Hello, Grok (cloud)** lesson. Local `Hello, Ollama` still works
too — students pick per lesson.

**Security model:**
- The key lives only in `.env` (gitignored) and `process.env`. Never sent to a browser, never logged.
- Anyone who can *reach* the proxy can *spend* your tokens (without seeing the key). So:
  keep the proxy private (LAN + Tailscale, not public internet) and set a spend cap in the xAI console.

## C0fi lessons (local + cloud)

Two lessons run the C0fi workflow builder unchanged, each pinned to a backend:

- **C0fi — Local (Ollama)** → `state.cfg.url = /ollama`
- **C0fi — Cloud (Grok)** → `state.cfg.url = /grokc`

C0fi speaks Ollama's native API. The `/grokc` shim accepts Ollama-shaped calls
(`GET /api/tags`, `POST /api/chat` NDJSON) and translates them to/from xAI's
OpenAI format, so C0fi talks to Grok with **zero code changes**. A small injected
bootstrap forces each lesson's backend and namespaces its saved settings
(`c0fi.cfgollama` vs `c0fi.cfggrokc`) so the two don't clobber each other.

To refresh the copies after editing C0fi, re-run:
`node <scratchpad>/inject-c0fi.mjs` (reads `~/c0fi/c0fi-v6.1.html`).

## Remote access — Tailscale (Phase 3b — done)

Remote people (your wife, friends) reach the platform over a private Tailscale
network — no public exposure, no port-forwarding. The server binds `0.0.0.0`, so
it's already reachable on the tailnet with no changes.

**This Mac on the tailnet:**
- IP: `100.65.206.116`
- Name: `mackbooks-macbook-pro.tailcd7014.ts.net`

**Remote students open (trusted cert, no warning):**
`https://mackbooks-macbook-pro.tailcd7014.ts.net:8443/`
**Instructor console:** `https://mackbooks-macbook-pro.tailcd7014.ts.net:8443/console`

Use the **hostname**, not the IP — the Let's Encrypt cert is issued to the name, so
`https://100.65.206.116:8443` would still warn, but the hostname URL is clean.
(Same-WiFi students keep using the LAN IP `192.168.12.192:8443`.)

**To add a remote person:** they install Tailscale and sign in, then you share this
machine with them: Tailscale admin console → Machines → this Mac → ⋯ → **Share** →
send the share link. Once they accept, the hostname URL above works from their home.

## Runs as a service + auto-renewing cert (launchd)

The server and cert renewal are managed by two LaunchAgents, so the platform
survives reboots and the HTTPS cert renews itself.

- `~/Library/LaunchAgents/com.trainingplatform.server.plist` — runs `node
  --env-file-if-exists=.env server.js` in `~/training-platform`, `KeepAlive` +
  `RunAtLoad` (restarts on crash, starts at login). Logs to `/tmp/tp.log`.
- `~/Library/LaunchAgents/com.trainingplatform.certrenew.plist` — runs
  `scripts/renew-cert.sh` weekly (Sun 03:15). The script renews the Tailscale/Let's
  Encrypt cert only when it's within 30 days of expiry, then reloads the server with
  `launchctl kickstart`. Logs to `certs/renew.log`.

**Handy commands:**
```bash
# status
launchctl list | grep trainingplatform
# restart the server manually
launchctl kickstart -k gui/$(id -u)/com.trainingplatform.server
# force a cert-renewal check now
~/training-platform/scripts/renew-cert.sh
# stop / uninstall the service(s)
launchctl bootout gui/$(id -u)/com.trainingplatform.server
launchctl bootout gui/$(id -u)/com.trainingplatform.certrenew
```

Because the server is launchd-managed now, don't start it with `npm start` as well —
that would fight for port 8443. Use `kickstart` to restart it.

## Config

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8443` | HTTPS port |
| `OLLAMA_HOST` | `127.0.0.1` | where Ollama listens |
| `OLLAMA_PORT` | `11434` | Ollama port |

Ollama can stay bound to localhost — the host app proxies it, so you don't need
`OLLAMA_HOST=0.0.0.0` and you don't expose the model server to the network.

## Stop

```bash
kill $(pgrep -f 'node server.js')
```

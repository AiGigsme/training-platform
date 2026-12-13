# Training Platform

A reverse-Zoom classroom: students open a URL, launch a lesson that talks to
**your** Ollama (or to Grok in xAI's cloud, with your key kept server-side),
and share their screen so you can watch and chat. No install on their end —
one click to share the screen. Built to extend to remote friends over a
private [Tailscale](https://tailscale.com) network. Runs as a single Node
process with one dependency (`ws`).

## Screenshots

| Student join screen | Instructor console (empty session) |
|---|---|
| ![Student join screen](assets/student-join.jpg) | ![Instructor console](assets/instructor-console.jpg) |

*Static renders of the real UI (no live session or backend attached). In a
live session the console grid fills with one tile per student screen.*

## Quick start

Requirements:

- **Node 22 or newer** (`engines` in `package.json`; `npm start` uses the
  `--env-file-if-exists` flag from recent 22.x releases — older Node fails
  with `bad option`). With nvm: `nvm use` reads `.nvmrc`.
- **Ollama** running locally (`ollama serve`) — only needed for local lessons.
- Optional: an **xAI API key** for the Grok lessons.

```bash
git clone https://github.com/AiGigsme/training-platform.git
cd training-platform
cp .env.example .env     # fill in XAI_API_KEY (optional) and INSTRUCTOR_TOKEN (recommended)
npm install              # once
npm start                # HTTPS on :8443, auto-generates a self-signed cert if missing
```

- **Students:** `https://<your-host>:8443/`
- **You (instructor):** `https://<your-host>:8443/console`

**Two ways to reach it** — pick based on who your students are:

- **Same LAN (quickest):** the auto-generated cert is self-signed (its SANs
  include this host's hostname and LAN addresses on freshly generated certs —
  delete `certs/cert.pem` + `certs/key.pem` and restart to regenerate).
  Browsers show a "not secure" warning once per student — click through it;
  the page is still a secure context afterward, which is what lets
  screen-sharing work.
- **Remote via Tailscale (recommended for anyone not on your Wi-Fi):** use a
  real Let's Encrypt cert for your tailnet hostname — no warning at all. See
  [Remote access](#remote-access--tailscale) and
  [Runs as a service](#runs-as-a-service--auto-renewing-cert-launchd-macos)
  below. (An expired Tailscale cert is detected at startup and the server
  falls back to the self-signed cert with a warning, rather than serving a
  hard-to-bypass expired-cert error.)
- **Trusted cert on your LAN (mkcert):** `scripts/make-local-cert.sh` mints a
  cert for this host's hostname + LAN addresses from a local CA
  ([mkcert](https://github.com/FiloSottile/mkcert)). Students who trust that
  CA once (it's a one-time, per-device step) get no warning; students who
  don't trust it see the same click-through as the self-signed cert — never
  worse. Note the server prefers an unexpired Tailscale cert over
  `certs/cert.pem`, so rename `certs/ts.crt` aside to use the mkcert pair.

**Instructor token:** set `INSTRUCTOR_TOKEN` in `.env` (generate with
`openssl rand -hex 16`) and open `/console?token=<value>` once — the server
sets an HttpOnly cookie and bounces you to the clean URL. Without a token,
anyone who can reach the server can open the console (see
[Security model](#security-model)).

## Security model

This platform is designed for a **trusted network** (your LAN, or Tailscale).
It is not hardened for direct public-internet exposure — do not port-forward
it. What is true by design:

- **The xAI key never leaves the server.** It lives in `.env` (gitignored) and
  is injected into `/grok/*` requests server-side; browsers only ever see
  same-origin `/grok/*` paths. *Anyone who can reach the proxy can spend your
  tokens* (without seeing the key), so keep the proxy on a private network and
  set a spend cap in the xAI console.
- **Proxies are allowlisted.** `/ollama/*` exposes only inference/read
  endpoints (`/api/generate`, `/api/chat`, `/api/embed*`, `/api/show`,
  `/api/tags`, `/api/ps`, `/api/version`). Model administration
  (`pull`/`push`/`delete`/`create`/`copy`, and any non-GET/POST method) is
  blocked — manage models on the host directly. `/grok/*` is restricted to the
  chat/models endpoints the lessons use. Ollama itself can stay bound to
  localhost; the proxy is same-origin, so no CORS or mixed-content issues and
  no need to expose port 11434.
- **The instructor role needs the token** when `INSTRUCTOR_TOKEN` is set:
  both the `/console` page and WebSocket instructor joins are gated (the
  socket accepts the cookie or a `?token=` parameter). Students need no
  credentials — joining a classroom is meant to be frictionless — so the
  network perimeter (LAN/Tailnet ACLs) is still your classroom door.
- **Abuse bounds:** request bodies are capped (`MAX_BODY_BYTES`), upstream
  calls time out (`PROXY_TIMEOUT_MS`) so a hung generation can't hold the
  queue slot forever, heavy inference is concurrency-limited (below), and
  static lesson serving blocks path traversal and symlink escapes.

If you need internet-facing deployment, put this behind your own authenticated
reverse proxy and treat the token above as defense-in-depth, not the barrier.

## How it fits together

- `server.js` — HTTPS static server + WebSocket signaling/chat relay + the
  `/ollama/*` and `/grok/*` reverse proxies (the `/grokc` shim below). Chat
  keeps the last 50 messages in memory and replays them to late joiners.
- `public/` — student client (`index.html`/`client.js`) and instructor console
  (`console.html`/`console.js`).
- `training/<lesson>/` — each lesson is a self-contained page (below).

## Lessons

Drop a folder into `training/` with an `index.html` and it shows up in the
student menu automatically. Add a `lesson.json` with
`{ "title": "...", "description": "..." }` for a nice menu card. Lessons call
the model at the same-origin relative paths `/ollama/api/...` (local) or
`/grok/v1/...` (cloud) — no host/port to configure on the student side.

Included examples: `hello-ollama` and `hello-grok`.

Any single-file web app works as a lesson this way. For example,
[C0fi](https://github.com/AiGigsme/c0fi) (MIT) — a visual workflow builder —
can be dropped in as `training/c0fi-local/index.html` to run against
`/ollama`, or pointed at the `/grokc` shim (below) to run against Grok with
(no code changes needed on C0fi's side beyond its backend URL setting).
Lesson copies downloaded onto the host are operator content: this repo
gitignores `training/c0fi-grok/` and `training/c0fi-ollama/` by default so
your copies stay local (remove those two `.gitignore` lines to version your
own copies).

For the full lesson-author contract — endpoint allowlist, the queue-position
protocol, streaming/SSE reader patterns, and browser constraints — see
[docs/LESSONS.md](docs/LESSONS.md).

## WebRTC model

Students hold the screen track, so **the student initiates** the offer to each
instructor; the console answers. `iceServers` is empty on purpose — on a LAN
(and over Tailscale) host candidates connect directly, no STUN/TURN needed.

## Request queue

Heavy inference endpoints (`/api/generate`, `/api/chat`, `/api/embeddings`,
`/api/embed`) run through a concurrency-limited queue so the single GPU isn't
swamped. Light endpoints (`/api/tags`, etc.) skip it. While waiting, a
streaming request receives synthetic `{"queue":{"position":N}}` NDJSON lines,
so lessons can show **"you're #N in line."** The instructor console shows an
`LLM: X running · Y queued` pill.

- `MAX_CONCURRENT` (default **1**) sets how many inference requests hit Ollama
  at once. 1 = strict serialize (clearest queue positions). Bump to 2 for
  small models.

## Architecture note — why phones can't share their screen

Screen capture on the web uses `getDisplayMedia`, which **mobile browsers
(iOS Safari, Android Chrome) do not implement**. Zoom shares a phone screen
only because it's a *native app* using OS frameworks (iOS ReplayKit / Android
MediaProjection) that browsers don't expose to web pages. Since this platform
is deliberately zero-install (a web page), the trade is: **desktop students
share screens; phone/tablet students still do lessons + chat and appear as a
connected named tile (no video preview).** Phone screen sharing would require
pivoting to a native app — a separate, much larger build. Not planned.

## Cloud model — Grok / xAI (alongside Ollama)

`/grok/*` proxies to `https://api.x.ai/*` with the `Authorization` header
added **server-side** (see the security note above for the allowlist and the
spend-your-tokens caveat). Cloud handles its own concurrency, so these
requests skip the local GPU queue.

**Setup:**

```bash
cp .env.example .env
# edit .env, set XAI_API_KEY=xai-...your real key...
npm start          # reads .env automatically
```

Then launch the **Hello, Grok (cloud)** lesson. Local `Hello, Ollama` still
works too — students pick per lesson.

The **`/grokc` shim** lets Ollama-native apps (like C0fi) talk to Grok
unchanged: it accepts Ollama-shaped calls (`GET /api/tags`,
`POST /api/chat` NDJSON) and translates them to/from xAI's OpenAI format.
Non-Grok model names in requests are mapped to `XAI_MODEL` so baked-in demo
flows don't 404.

## Remote access — Tailscale

Remote people reach the platform over a private Tailscale network — no public
exposure, no port-forwarding. The server binds `0.0.0.0`, so it's reachable
on the tailnet with no changes.

1. Install Tailscale on this host and on each remote student's device; sign
   both into the same tailnet (or share this machine: Tailscale admin console
   → Machines → this Mac → ⋯ → **Share** → send the share link).
2. Students open `https://<your-machine>.<your-tailnet>.ts.net:8443/` using
   the **hostname**, not an IP — the Let's Encrypt cert (next section) is
   issued to the name, so the hostname URL is warning-free while a raw IP
   still warns.
3. Same-WiFi students can keep using the LAN address.

## Runs as a service + auto-renewing cert (launchd, macOS)

Two LaunchAgent templates live in `scripts/launchd/` (the server, and a weekly
cert-renewal check). Install them by substituting your paths:

```bash
REPO=$PWD   # this repo's absolute path
NODE=$(command -v node)
sed -e "s|__REPO_DIR__|$REPO|g" -e "s|__NODE_BIN__|$NODE|g" \
  scripts/launchd/com.trainingplatform.server.plist.example \
  > ~/Library/LaunchAgents/com.trainingplatform.server.plist
sed -e "s|__REPO_DIR__|$REPO|g" \
  scripts/launchd/com.trainingplatform.certrenew.plist.example \
  > ~/Library/LaunchAgents/com.trainingplatform.certrenew.plist
cp scripts/renew.env.example certs/renew.env   # then set TP_DOMAIN to your tailnet hostname
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.trainingplatform.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.trainingplatform.certrenew.plist
```

The renewal script (`scripts/renew-cert.sh`) renews the Tailscale/Let's
Encrypt cert (`certs/ts.crt`/`ts.key`, gitignored) only when it's within 30
days of expiry, then reloads the server with `launchctl kickstart`. Per-machine
values live in `certs/renew.env` (gitignored) — never commit real values.

**Handy commands:**

```bash
# status
launchctl list | grep trainingplatform
# restart the server manually
launchctl kickstart -k gui/$(id -u)/com.trainingplatform.server
# force a cert-renewal check now
scripts/renew-cert.sh
# stop / uninstall the service(s)
launchctl bootout gui/$(id -u)/com.trainingplatform.server
launchctl bootout gui/$(id -u)/com.trainingplatform.certrenew
```

Because the server can be launchd-managed, don't also start it with
`npm start` — the two will fight for port 8443. Use `kickstart` to restart a
launchd-managed server.

### On Linux (systemd)

Templates mirroring the launchd setup live in `scripts/systemd/` (server
unit, weekly renewal oneshot + timer):

```bash
REPO=$PWD; NODE_BIN=$(command -v node); SVC_USER=$(id -un)
for f in scripts/systemd/*.example; do
  sudo sed -e "s|__REPO_DIR__|$REPO|g" -e "s|__NODE_BIN__|$NODE_BIN|g" \
           -e "s|__USER__|$SVC_USER|g" "$f" \
    | sudo tee "/etc/systemd/system/$(basename "$f" .example)" >/dev/null
done
cp scripts/renew.env.example certs/renew.env   # set TP_DOMAIN and TP_LAUNCH_LABEL=training-platform.service
sudo systemctl daemon-reload
sudo systemctl enable --now training-platform.service training-platform-renew.timer
journalctl -u training-platform -f
```

Notes: `certs/` must be writable by the service user (the renewal script
writes `ts.crt`/`ts.key` there and restarts `training-platform.service` via
`systemctl try-restart` when `launchctl` is absent — the timer unit runs as
that same user, so under the default `User=` templating the restart needs
permission; run the timer as root if your policy requires it). Instances are
managed with `systemctl restart/stop training-platform` thereafter.

## Config

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8443` | HTTPS port |
| `OLLAMA_HOST` | `127.0.0.1` | where Ollama listens |
| `OLLAMA_PORT` | `11434` | Ollama port |
| `MAX_CONCURRENT` | `1` | inference requests allowed against Ollama at once |
| `MAX_BODY_BYTES` | `4194304` | max buffered request body for proxied inference calls |
| `PROXY_TIMEOUT_MS` | `600000` | upstream (Ollama/xAI) socket-inactivity timeout |
| `XAI_API_KEY` | *(unset)* | xAI key, server-side only (`.env`); unset disables `/grok*` (503) |
| `XAI_BASE` | `api.x.ai` | xAI (or compatible) API host |
| `XAI_PORT` | `443` | upstream port for `XAI_BASE` |
| `XAI_MODEL` | `grok-4.20-non-reasoning-latest` | fallback model for the `/grokc` shim |
| `INSTRUCTOR_TOKEN` | *(unset)* | shared secret gating `/console`; unset = open console + startup warning |

Numeric settings are clamped to sane ranges; a garbage value falls back to
the default instead of wedging the queue.

## Test

```bash
npm run check   # syntax-check server + browser scripts
npm test        # node:test suite (stub Ollama/xAI upstreams; no GPU or key needed)
```

The suite spawns real server instances on ephemeral ports against stub
upstreams and covers: lesson listing, path-traversal and malformed-encoding
handling, the proxy allowlists, the request queue's position signaling, body
limits, the Grok/Ollama shim translation, and the instructor-token gate
(HTTP + WebSocket).

## Troubleshooting

- **`ollama` lessons fail with "Ollama not reachable"** — the host's
  `ollama serve` isn't running, or `OLLAMA_HOST`/`OLLAMA_PORT` in `.env`
  point elsewhere.
- **Grok lessons return 503** — `XAI_API_KEY` is unset; set it in `.env` and
  restart with `npm start` (which passes `--env-file-if-exists=.env`).
- **`bad option: --env-file-if-exists`** — your Node is too old; upgrade to
  Node 22+ (`nvm use` picks up `.nvmrc`).
- **Port 8443 already in use** — a launchd-managed instance is probably
  already running; use `launchctl kickstart` instead of `npm start`.
- **Instructor console redirects to a 401** — that's the token gate: open
  `/console?token=<INSTRUCTOR_TOKEN>` once in that browser.
- **cert warnings on the LAN** — expected with the self-signed cert (it only
  covers `localhost`); use the Tailscale hostname + cert above for a
  warning-free remote URL.

## Stop

```bash
# foreground run: Ctrl-C.  launchd run:
launchctl bootout gui/$(id -u)/com.trainingplatform.server
# or, if you started it by hand in a terminal:
kill $(pgrep -f 'node server.js')
```

## License

MIT — see [LICENSE](LICENSE).

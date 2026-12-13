# Writing lessons

A lesson is a folder in `training/` containing an `index.html`. That's the
whole contract — the server discovers it automatically, and it appears in the
student's lesson menu. Add a `lesson.json` next to it for a menu card:

```json
{ "title": "Hello, Ollama", "description": "Your first prompt against the instructor's shared LLM." }
```

(`title` defaults to the folder name, `description` to empty.) Lessons are
served same-origin at `/training/<folder>/` inside the student client's
stage iframe, over HTTPS, with `Cache-Control: no-store` (every load is
fresh — no stale-code surprises, but also no HTTP caching to lean on).

The two bundled lessons — `training/hello-ollama/` and
`training/hello-grok/` — are working references. Read them before writing
yours.

## Talking to a model: same-origin only

Lessons must call the host server with **relative paths** — never a backend
host/port. The server proxies to Ollama (and optionally xAI) for you, which
is what makes HTTPS pages able to reach a localhost model server without
CORS or mixed-content problems, and keeps API keys server-side where
students can't read them.

### Local models (Ollama)

| Method & path (relative to this origin) | Notes |
|---|---|
| `GET /ollama/api/tags` | list installed models |
| `GET /ollama/api/ps` | currently loaded models |
| `GET /ollama/api/version` | Ollama version |
| `POST /ollama/api/show` | model metadata (`{name}`) |
| `POST /ollama/api/generate` | **queued** — see below |
| `POST /ollama/api/chat` | **queued** |
| `POST /ollama/api/embeddings`, `POST /ollama/api/embed` | **queued** |

Request/response shapes are Ollama's native HTTP API. **Everything else is
blocked (403)** — including model administration (`/api/pull`, `/api/push`,
`/api/delete`, `/api/create`, `/api/copy`) and any non-GET/POST method. If a
lesson needs a model the host doesn't have, that's an instructor task (run
`ollama pull` on the host), not something a lesson may do itself.

#### The queue contract (read this before streaming)

The host has one GPU, so heavy endpoints are concurrency-limited
(`MAX_CONCURRENT`, default 1). For **streaming** requests the proxy injects
synthetic NDJSON lines while you wait:

```json
{"queue":{"position":2}}
{"queue":{"position":1}}
{"queue":{"position":0}}
```

`position > 0` means "you are Nth in line"; `position: 0` means "your turn —
the model is loading/generating now". Handle these lines explicitly or your
students will stare at a blank page during waits (which can be a minute for
a cold-loading large model). Non-streaming requests (`stream: false`) get
no queue lines — they expect exactly one JSON object back — so a
non-streaming lesson simply waits silently; prefer streaming for anything
user-facing.

Minimal NDJSON reader with queue handling:

```js
async function askOllama(prompt, model, onText) {
  const res = await fetch('/ollama/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, stream: true }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const j = JSON.parse(line);
      if (j.queue) { setStatus(j.queue.position > 0 ? `Waiting — you're #${j.queue.position} in line…` : 'Your turn — loading model…'); continue; }
      if (j.error) throw new Error(j.error);
      if (j.response) onText(j.response);
    }
  }
}
```

### Cloud models (Grok / xAI)

The OpenAI-compatible surface, key injected server-side:

- `GET /grok/v1/models`
- `POST /grok/v1/chat/completions` (Server-Sent Events: `data: {…}` lines,
  terminated by `data: [DONE]`; delta text at `choices[0].delta.content`)
- `POST /grok/v1/completions`, `POST /grok/v1/embeddings`,
  `POST /grok/v1/responses` — also allowlisted

Cloud requests skip the local GPU queue (xAI handles its own concurrency)
and return **503** when the host has no `XAI_API_KEY` configured — surface
that error to the student instead of spinning forever. Note the trust
model: anyone who can reach the host can spend the instructor's xAI quota
(the key itself is never exposed). Lessons should not encourage abusive
usage patterns; see "Security model" in the README.

#### The `/grokc` shim — Ollama-shaped access to Grok

For Ollama-native apps you want to run against Grok **without code changes**
(e.g. a dropped-in single-file workflow builder), the server offers an
Ollama-compatible shim:

- `GET /grokc/api/tags` → `{models:[{name}]}` translated from `/v1/models`
- `POST /grokc/api/chat` → accepts Ollama chat shape
  (`{model, messages, stream, options:{temperature, num_predict}, format}`)
  and replies with Ollama-style NDJSON (`{message:{content}, done}`)
- Any non-`grok*` model name in a request is mapped to the host's
  `XAI_MODEL` fallback, so baked-in demo flows with Ollama model names don't
  404. Everything else under `/grokc` returns 404 by design.

## Browser environment constraints

- **No camera/microphone/geolocation.** Host pages send
  `Permissions-Policy: camera=(), microphone=(), geolocation=()` and lesson
  pages served by this server carry the same header. A lesson that needs
  webcam/mic input will be denied — by design: the student already shares
  their whole screen to the instructor; lessons are viewers/workbenches, not
  capture surfaces.
- **Clipboard** rides the stage iframe's `allow="clipboard-read;
  clipboard-write"`.
- **Same-origin trust:** a lesson's JavaScript can call `/ollama/*` and
  `/grok/*` like any other lesson code. Only drop in lesson apps you trust
  (the instructor's host, the instructor's key).
- **Instructor sees ~15 fps**, screen-shared, possibly scaled down. Keep
  text large, avoid relying on fast animation or precise pointer trails,
  and remember phone/tablet students may be following along *without*
  sharing — they'll still see the lesson and chat.

## Error shapes

Host-generated errors are JSON `{ "error": "..." }` with honest statuses:
`403` allowlist, `413` body too large (default cap 4 MiB —
`MAX_BODY_BYTES`), `502` upstream unreachable (Ollama down / xAI timeout),
`503` no xAI key configured. Show `error` text to the student; do not retry
blindly on 502/503.

## Reporting progress to the instructor

Lessons run in an iframe inside the student client. To signal a milestone
(started, finished a step, completed the lesson), post a message to the
parent page:

```js
window.parent.postMessage(
  { type: 'tp-progress', text: 'finished step 2' },
  window.location.origin
);
```

The student client verifies the message came from the stage iframe on this
origin, relays it to the server, and it lands in three places: the student's
own chat log ("Progress reported: …"), the instructor console's activity
feed (live, as `📈 Name: …`), and the persistent activity record
(`data/activity.jsonl`, also served at `GET /api/activity` to the
instructor console on load — token-gated when `INSTRUCTOR_TOKEN` is set).
`text` is truncated to 200 chars server-side; keep it short and write it as
the student would say it ("finished step 2"). See `training/_template/` for
a working demonstration.

Note: lesson *launches* are recorded automatically (the student client
announces them) — only in-lesson milestones need the postMessage above.

## Checklist for a new lesson

1. Folder `training/<id>/` with `index.html`; `lesson.json` with title +
   description.
2. All backend calls are same-origin relative (`/ollama/…`, `/grok/…`).
3. Model pickers are populated from `/api/tags` (or `/models`) and rendered
   with `textContent`/DOM APIs — **never `innerHTML`** with server-provided
   names (see `hello-ollama`'s `setModels`).
4. Streaming readers handle `queue` lines (local) and show a status line
   during cold-start waits.
5. Works when the other backend is down (e.g. a Grok lesson shouldn't
   hard-fail just because Ollama is stopped, and vice versa).
6. Legible at screen-share scale; usable on a phone-sized stage.
7. Milestones reported via `tp-progress` postMessage (see above) — or a
   deliberate decision not to report.

## Dropping in an existing single-file app

Any self-contained HTML app works: save it as
`training/<id>/index.html`. Its backend URL setting (if any) should point at
`/ollama` for local models or `/grokc` for the Ollama-shaped Grok shim.
C0fi (<https://github.com/AiGigsme/c0fi>, MIT) is one known-good example.
Note these copies are operator content — this repo gitignores
`training/c0fi-grok/` and `training/c0fi-ollama/` by default; remove those
two `.gitignore` lines if you want your copies versioned.

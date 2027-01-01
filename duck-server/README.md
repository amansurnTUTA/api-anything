# Duck Image-Edit Server

Self-contained Duck.ai image edit client and concurrent HTTP server. Uses local copies of the ultra tier-1 transport (`transport.ts`, `proxy.ts`) and browser helpers (`browser.ts`); no imports from `../src`.

## Folder layout

| file | purpose |
|---|---|
| `server.ts` | HTTP server, job queue, concurrency limits, retries, JSON + multipart API |
| `image-edit.ts` | standalone CLI image edit |
| `ultra-client.ts` | Duck.ai challenge solver, chat request, SSE/image extraction |
| `cookie-manager.ts` | cached cookie loading, singleflight Playwright cookie refresh |
| `media.ts` | upload saving, WebP conversion via Pillow, cleanup |
| `config.ts` | runtime paths and env configuration |
| `transport.ts`, `proxy.ts` | local copies of the ultra TLS transport and proxy helper |
| `browser.ts` | local Chromium discovery and fresh-profile helpers |
| `Dockerfile` | Render/Docker image with Chromium, Python, Pillow, Node dependencies |
| `package.json` | folder dependencies (`playwright-core`, `impersonated-fetch`, `tsx`) |
| `data/` | runtime cookies, chat state, uploads/outputs (gitignored) |

## Requirements

- Node.js >= 22.13
- Dependencies installed: from `duck-server/`, run `npm install` (or use repo root dependencies when running from repo root)
- A Chromium browser available to `playwright-core` (Chrome by default; override with `API_ANYTHING_BROWSER`)
- Python 3 with Pillow for image conversion:

```sh
python3 -m pip install pillow
```

## Instructions

### 1. Run a CLI edit (optional, warms cookies)

From the repo root:

```sh
node --import tsx duck-server/image-edit.ts photo.jpg "Make the apple bright green, keep everything else the same" \
  --out result.jpg
```

Cookies are loaded from `duck-server/data/cookies.json`; if missing/expired, the CLI captures them headlessly with Playwright automatically.

Useful flags:

- `--fresh-chat` — clear the saved conversation state and start a new chat
- `--refresh-cookies` — force a fresh Playwright cookie capture
- `--headed` — show the browser while capturing cookies
- `--json` — print one JSON result object
- `--max-attempts <n>` — retry budget (default 5)

### 2. Start the server

From the repo root:

```sh
PORT=8787 MAX_CONCURRENCY=2 node --import tsx duck-server/server.ts
```

On startup the server reads cached cookies from `duck-server/data/cookies.json`. If they are missing, it captures them on the first request (one Playwright run, shared by concurrent requests).

Health check:

```sh
curl -s http://localhost:8787/health
```

### 3. API endpoints

#### `POST /v1/image-edits`

Accepts either JSON or `multipart/form-data`.

JSON body:

```json
{
  "prompt": "Make the apple bright green",
  "image": "data:image/jpeg;base64,...",
  "sessionId": "optional-session-id",
  "freshChat": false,
  "wait": true
}
```

Multipart fields:

- `image` — image file
- `prompt` — edit instruction
- `sessionId` — optional conversation session key
- `freshChat` — optional `true` to reset that session's chat
- `wait` — optional `true` to wait for the image instead of returning a job id

Async (default): returns `202` with `jobId` and `poll` URL. Poll with:

```sh
curl -s http://localhost:8787/v1/image-edits/<jobId>
```

Wait for result:

```sh
curl -s -X POST 'http://localhost:8787/v1/image-edits?wait=1' \
  -F 'image=@photo.jpg' \
  -F 'prompt=Make the apple bright green'
```

JSON example:

```sh
IMG=$(base64 -i photo.jpg | tr -d '\n')
curl -s -X POST 'http://localhost:8787/v1/image-edits?wait=1' \
  -H 'content-type: application/json' \
  -d "{\"prompt\":\"Make the apple bright green\",\"image\":\"data:image/jpeg;base64,$IMG\"}"
```

Result shape when succeeded:

```json
{
  "ok": true,
  "id": "job-id",
  "status": "succeeded",
  "attempts": 1,
  "image": {
    "mime": "jpg",
    "bytes": 106802,
    "base64": "...",
    "dataUrl": "data:image/jpeg;base64,..."
  }
}
```

#### `GET /v1/image-edits/:id`

Returns job status and result. Jobs stay in memory for `JOB_TTL_MS` (default 15 minutes).

### Concurrency and sessions

- `MAX_CONCURRENCY` (default `2`) limits simultaneous Duck.ai edits.
- `MAX_QUEUE` (default `50`) limits waiting jobs; when full the server returns `429`.
- Each job is isolated and its result is returned only for its own job id.
- Without a `sessionId`, every request starts a fresh conversation (parallel-safe).
- With a `sessionId`, conversation state is reused and requests for that same session are serialized so they do not collide.
- Retries use a shared backoff gate and singleflight cookie refresh, so one worker does not stampede Duck.ai.

### Authentication

Set `API_KEY` to require authentication on edit routes (health remains public):

```sh
API_KEY=secret node --import tsx duck-server/server.ts
```

Send either:

```sh
-H 'Authorization: Bearer secret'
# or
-H 'x-api-key: secret'
```

### Environment variables

| variable | default | purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | bind address |
| `MAX_CONCURRENCY` | `2` | simultaneous edits |
| `MAX_QUEUE` | `50` | max waiting jobs |
| `MAX_ATTEMPTS` | `5` | retry attempts per job |
| `MAX_BODY_BYTES` | `31457280` | request body limit (30 MiB) |
| `MAX_PROMPT_CHARS` | `4000` | prompt length limit |
| `JOB_TTL_MS` | `900000` | finished job retention |
| `API_KEY` | unset | optional bearer/API-key auth |
| `DUCK_DATA_DIR` | `duck-server/data` | runtime data directory |
| `DUCK_COOKIES` | `$DUCK_DATA_DIR/cookies.json` | cookie JSON file |
| `DUCK_COOKIES_JSON` | unset | cookie JSON (array, or base64 of it) used when the disk copy is missing, e.g. after a restart on an ephemeral disk |
| `DUCK_HEADED` | unset | `1` shows browser during cookie capture |
| `DUCK_CHAT_TIMEOUT_MS` | `180000` | per-request Duck.ai timeout |
| `DUCK_DNS_PIN` | on when `RENDER=true` | pin `duck.ai`/`duckduckgo.com` to a reachable edge IP in `/etc/hosts` (DoH + probe at startup); `0` disables, `1` forces |
| `DUCK_PIN_IP` | unset | extra candidate IP tried first for the DNS pin |
| `DUCK_BASE` | `https://duck.ai` | override upstream base URL |
| `API_ANYTHING_TLS` | `TLS_CHROME_122` | TLS profile for ultra transport |
| `API_ANYTHING_BROWSER` | Chrome | browser used for cookie capture |

## Hosting notes

- Run from the repo root (or deploy the repo including `src/` and `duck-server/`); the folder imports `../src/transport.ts` and `../src/browser.ts`.
- Jobs are in-memory. A restart loses queued/finished jobs, but cookies are persisted under `data/`.
- Keep `data/` private and gitignored; it contains session cookies. Do not commit it.
- Experiment cookies are optional: a job runs with no cookies and Playwright capture is only attempted when Duck.ai asks for a refresh, so a cold free instance still edits images.
- Duck.ai rate limits are tied to the egress IP/cookie jar. Start at `MAX_CONCURRENCY=2`; if you see `418 ERR_BN_LIMIT`, reduce concurrency or add more egress IPs rather than raising it.
- For multi-instance hosting, use one cookie jar/egress per instance and an external queue/object store instead of sharing `data/` files.

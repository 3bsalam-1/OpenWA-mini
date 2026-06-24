# OpenWA Mini v1.0.0 — Minimal WhatsApp OTP Gateway

A self-hosted, single-container REST API for sending WhatsApp OTPs (and bulk text messages) to multiple phone numbers. Built on [whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js) and NestJS.

> **Scope** — This is a stripped-down build focused on OTP delivery. It keeps only what you need: multi-session management, QR-code authentication, single-text send, and bulk-text send. No Redis, no S3, no dashboard, no sidecar services — just SQLite and a single Docker container.

---

## Features

| Capability | Detail |
|---|---|
| **Multi-session** | Run multiple WhatsApp numbers on one instance |
| **QR authentication** | Scan from a browser — `/qr/scan` auto-refreshes every 15 s |
| **Text send** | Single message to one recipient |
| **Bulk send** | Up to 100 recipients per batch, variable substitution, configurable delay |
| **Message history** | Queryable log of sent/received messages (SQLite) |
| **API key auth** | OPERATOR / ADMIN roles — set your key in `.env` or let it auto-generate |
| **Rate limiting** | Three-tier (per-second, per-minute, per-hour) |
| **Proxy support** | Per-session HTTP/SOCKS proxy |
| **Plugin hooks** | Internal event lifecycle hooks (`message:sending`, `session:ready`, …) — for engine plugins, not HTTP |
| **Health checks** | `/api/health`, `/api/health/live`, `/api/health/ready` |
| **Swagger UI** | Interactive docs at `/api/docs` |

---

## Quick Start

### Docker (recommended)

```bash
# 1. Clone
git clone https://github.com/3bsalam-1/OpenWA-mini.git
cd OpenWA-mini

# 2. Set your API key (optional — auto-generated if omitted)
echo "API_KEY=your-secret-key" > .env

# 3. Start
docker compose up -d
```

```
API:   http://localhost:2785/api
Docs:  http://localhost:2785/api/docs
```

If you skipped step 2, retrieve the auto-generated key from the logs:

```bash
docker compose logs openwa-mini-api | grep "API Key" -A1
```

### Local development

> **Requires Node.js 20+** (22 LTS recommended). NestJS 11 relies on a global `crypto`, so older runtimes fail at boot with `ReferenceError: crypto is not defined`. The Docker image already uses Node 22.

```bash
cp .env.minimal .env        # edit API_KEY and any other vars
npm install
npm run start:dev
```

---

## API Key

The API key controls access to all protected endpoints. There are two ways to manage it.

### Set a fixed key in `.env`

Add `API_KEY` to your `.env` file (or Docker Compose environment):

```env
API_KEY=your-strong-secret-key
```

On every restart the server reads this value and ensures it is the active default admin key. Changing the value and restarting replaces the old key automatically — no database cleanup needed.

### Auto-generated key (no `API_KEY` set)

On first boot the server generates a random key, prints it in the startup banner, and saves it to `data/.api-key`. Subsequent restarts re-display the saved key. Use this mode for quick local testing; pin it via `API_KEY` for any persistent deployment.

### Creating additional keys via API

```bash
curl -s -X POST http://localhost:2785/api/auth/api-keys \
  -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "backend-service", "role": "operator"}'
```

The raw key is returned once — save it immediately.

| Role | Permissions |
|---|---|
| `admin` | Full access including key management |
| `operator` | Create sessions, send messages |
| `viewer` | Read-only (list sessions, message history) |

---

## Configuration

Copy `.env.minimal` to `.env` and edit what you need. **Every value has a sensible default** — an empty `.env` works for local testing.

```env
# Server
PORT=2785
NODE_ENV=production

# SQLite databases
DATABASE_TYPE=sqlite
DATABASE_NAME=./data/openwa-mini.sqlite

# Chromium / Puppeteer
PUPPETEER_HEADLESS=true
PUPPETEER_ARGS=--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage,--disable-gpu

# API key — fixed key for all restarts.
# Remove this line to auto-generate a random key on first boot.
API_KEY=your-strong-secret-key
```

### All environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `2785` | HTTP port |
| `NODE_ENV` | — | Set to `production` for production behaviour: random `owa_k1_…` keys, suppressed validation error detail, HTTPS-upgrade CSP |
| `API_KEY` | auto | Fixed default admin key. Unset → a key is generated on first boot and saved to `data/.api-key` |
| `QR_TOKEN_SECRET` | `API_KEY` / random | HMAC secret for signing browser QR-scan tokens. Set a fixed value for stable tokens across restarts/instances |
| `QR_TOKEN_TTL_MS` | `600000` | Lifetime (ms) of a QR scan link before it must be re-minted via `/qr/link` (default 10 min) |
| `CORS_ORIGINS` | `*` | Comma-separated list of allowed origins |
| `DATABASE_TYPE` | `sqlite` | Engine for the **data** DB (sessions/messages): `sqlite` or `postgres` |
| `DATABASE_NAME` | `./data/openwa-mini.sqlite` | Data DB path (SQLite only) |
| `DATABASE_HOST` | `localhost` | Postgres host (when `DATABASE_TYPE=postgres`) |
| `DATABASE_PORT` | `5432` | Postgres port |
| `DATABASE_USERNAME` | — | Postgres username |
| `DATABASE_PASSWORD` | — | Postgres password |
| `DATABASE_POOL_SIZE` | `10` | Postgres connection pool size |
| `DATABASE_SYNCHRONIZE` | `false` | Auto-sync schema for the data DB (leave off in production — migrations run automatically) |
| `MAIN_DATABASE_SYNCHRONIZE` | `true` | Auto-sync schema for the auth DB. Keep `true` unless you manage the `api_keys` schema yourself (no migrations ship for it) |
| `DATABASE_LOGGING` | `false` | Log SQL queries |
| `ENGINE_TYPE` | `whatsapp-web.js` | WhatsApp engine (only `whatsapp-web.js` is bundled) |
| `SESSION_DATA_PATH` | `./data/sessions` | Directory for whatsapp-web.js LocalAuth/browser state |
| `SESSION_SETTLE_TIMEOUT_MS` | `90000` | Fail a session if it hangs in `initializing`/`authenticating` past this (ms); frees a stuck Chromium and stops the auto-start loop |
| `PUPPETEER_HEADLESS` | `true` | Run Chromium headless (`false` to show a window) |
| `PUPPETEER_ARGS` | `--no-sandbox,--disable-setuid-sandbox` | Comma-separated Chromium launch flags |
| `RATE_LIMIT_SHORT_TTL` / `RATE_LIMIT_SHORT_LIMIT` | `1000` / `10` | Per-second window (ms) and request cap — see [Rate Limiting](#rate-limiting) |
| `RATE_LIMIT_MEDIUM_TTL` / `RATE_LIMIT_MEDIUM_LIMIT` | `60000` / `100` | Per-minute window and cap |
| `RATE_LIMIT_LONG_TTL` / `RATE_LIMIT_LONG_LIMIT` | `3600000` / `1000` | Per-hour window and cap |
| `BASE_URL` | `http://localhost:{PORT}` | Base URL for generating QR scan URLs |

Data is persisted in the `openwa-mini-data` Docker volume (or `./data/` locally).

> **Note:** Two SQLite files are created at runtime — `data/main.sqlite` stores API keys and auth data (path is fixed, **not configurable**), and `data/openwa-mini.sqlite` stores sessions, messages, and batches (path set via `DATABASE_NAME`). Setting `DATABASE_TYPE=postgres` moves only the **data** DB to Postgres; the auth DB always stays on SQLite.

---

## Rate Limiting

All endpoints share a global three-tier rate limit (per IP). Defaults:

| Tier | Window | Limit | Tune with |
|---|---|---|---|
| Short | 1 second | 10 requests | `RATE_LIMIT_SHORT_TTL` / `RATE_LIMIT_SHORT_LIMIT` |
| Medium | 1 minute | 100 requests | `RATE_LIMIT_MEDIUM_TTL` / `RATE_LIMIT_MEDIUM_LIMIT` |
| Long | 1 hour | 1000 requests | `RATE_LIMIT_LONG_TTL` / `RATE_LIMIT_LONG_LIMIT` |

Exceeding any tier returns `429 Too Many Requests`. The `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` response headers are exposed via CORS for browser clients.

---

## API Reference

Base URL: `http://localhost:2785/api` (every route below is relative to `/api`). Interactive docs live at `/api/docs`.

### Conventions

**Authentication** — every endpoint except the health probes requires an API key. Pass it as a header:

```http
X-API-Key: <key>
```

`Authorization: Bearer <key>` is also accepted. A missing or invalid key returns `401 Unauthorized`.

**Roles** — keys are `admin`, `operator`, or `viewer`, and the hierarchy is cumulative: `admin` ⊃ `operator` ⊃ `viewer`. A higher role satisfies any endpoint that asks for a lower one (an `admin` key can call `operator` routes). Routes marked **any** in the tables below accept any valid key; calling a route with too low a role returns `401` with `Insufficient permissions. Required: <role>`.

**Responses** are returned as raw JSON — there is no wrapper envelope. Errors use NestJS's default shape:

```json
{ "statusCode": 404, "message": "Session not found", "error": "Not Found" }
```

Validation failures return `400` with `message` as an array of per-field errors (the detail is suppressed when `NODE_ENV=production`). Rate-limited requests return `429 Too Many Requests` — see [Rate Limiting](#rate-limiting).

### Sessions

| Method | Route | Role | Description |
|---|---|---|---|
| `POST` | `/api/sessions` | operator | Create a session |
| `GET` | `/api/sessions` | any | List all sessions |
| `GET` | `/api/sessions/:id` | any | Get session details |
| `DELETE` | `/api/sessions/:id` | operator | Delete a session |
| `POST` | `/api/sessions/:id/start` | operator | Start WhatsApp connection |
| `POST` | `/api/sessions/:id/stop` | operator | Disconnect |
| `GET` | `/api/sessions/:id/qr` | any | QR code as JSON `{ qrCode: "data:image/png;base64,…", status: "qr_ready" }` |
| `GET` | `/api/sessions/:id/qr/link` | operator | Mint a short-lived, browser-openable scan URL (signed token) — returns `{ scanUrl, imageUrl, expiresAt }` |
| `GET` | `/api/sessions/:id/qr/image?token=…` | token | QR code as raw PNG. No API key, but requires the signed `token` from `/qr/link` |
| `GET` | `/api/sessions/:id/qr/scan?token=…` | token | HTML page — shows QR, auto-refreshes, polls status, and has a "Check status" button. Requires the `token` from `/qr/link` |
| `GET` | `/api/sessions/:id/status` | public | Lightweight `{ status }` for the scan page (no key) — `qr_ready` / `authenticating` / `ready` / `failed` / `disconnected` |
| `GET` | `/api/sessions/stats/overview` | any | Session counts + memory usage |

### Messages

| Method | Route | Role | Description |
|---|---|---|---|
| `POST` | `/api/sessions/:sessionId/messages/send-text` | operator | Send one text message |
| `POST` | `/api/sessions/:sessionId/messages/send-bulk` | operator | Send to multiple recipients (async) |
| `GET` | `/api/sessions/:sessionId/messages` | any | Message history |
| `GET` | `/api/sessions/:sessionId/messages/batch/:batchId` | any | Bulk send status |
| `POST` | `/api/sessions/:sessionId/messages/batch/:batchId/cancel` | operator | Cancel running batch |

`GET /api/sessions/:sessionId/messages` accepts optional query parameters: `chatId` (filter to one conversation), `limit`, and `offset` (pagination).

### Auth / API Keys

All `/api/auth/api-keys` endpoints require the `admin` role.

| Method | Route | Description |
|---|---|---|
| `POST` | `/api/auth/validate` | Validate the current API key — returns role info (any role) |
| `POST` | `/api/auth/api-keys` | Create a new key (returns raw key once) |
| `GET` | `/api/auth/api-keys` | List all keys |
| `GET` | `/api/auth/api-keys/:id` | Get a single key by ID |
| `PUT` | `/api/auth/api-keys/:id` | Update name, role, or IP restrictions |
| `DELETE` | `/api/auth/api-keys/:id` | Delete a key |
| `POST` | `/api/auth/api-keys/:id/revoke` | Revoke without deleting |

### Health

These endpoints are **public** — no API key required — and are intended for load balancers and Kubernetes probes.

| Method | Route | Description |
|---|---|---|
| `GET` | `/api/health` | Basic health check — `{ status: "ok", timestamp }` |
| `GET` | `/api/health/live` | Liveness probe — `{ status: "ok" }` |
| `GET` | `/api/health/ready` | Readiness probe — pings both databases; `200` `{ status: "ok", details: { main, data } }` when up, `503` if either DB is unreachable |

---

## Usage Examples

```bash
KEY="your-secret-key"   # whatever you set in API_KEY
BASE="http://localhost:2785/api"
```

### 1. Create and authenticate a session

```bash
# Create
curl -s -X POST $BASE/sessions \
  -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "otp-sender"}'

# Start — Puppeteer launches Chromium in the background
SESSION_ID="<id from above response>"
curl -s -X POST $BASE/sessions/$SESSION_ID/start \
  -H "X-API-Key: $KEY"

# Mint a short-lived, browser-openable scan URL (the browser can't send the API key)
curl -s $BASE/sessions/$SESSION_ID/qr/link -H "X-API-Key: $KEY"
# → { "scanUrl": "/api/sessions/.../qr/scan?token=…", "imageUrl": "...", "expiresAt": "..." }

# Open the returned scanUrl in a browser and scan with WhatsApp → Linked Devices → Link a Device.
# The page auto-refreshes a fresh QR every 15s and shows ✅ once authenticated.
open "http://localhost:2785${scanUrl}"
```

### 2. Send a single OTP

```bash
curl -s -X POST $BASE/sessions/$SESSION_ID/messages/send-text \
  -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "chatId": "966512345678@c.us",
    "text": "Your OTP is: 482910. Valid for 5 minutes."
  }'
```

```json
{ "messageId": "true_966512345678@c.us_3EB0123456789", "timestamp": 1706868000 }
```

### 3. Bulk send with variable substitution

```bash
curl -s -X POST $BASE/sessions/$SESSION_ID/messages/send-bulk \
  -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [
      { "chatId": "966512345678@c.us", "text": "Hi {name}, your OTP is {otp}.", "variables": { "name": "Ahmed", "otp": "482910" } },
      { "chatId": "966598765432@c.us", "text": "Hi {name}, your OTP is {otp}.", "variables": { "name": "Sara",  "otp": "731204" } }
    ],
    "options": { "delayBetweenMessages": 3000, "randomizeDelay": true }
  }'
```

Returns **202 Accepted** immediately — processing is async:

```json
{
  "batchId": "batch_c1b723c0",
  "status": "pending",
  "totalMessages": 2,
  "estimatedCompletionTime": "2026-05-25T13:15:18Z",
  "statusUrl": "/api/sessions/.../messages/batch/batch_c1b723c0"
}
```

### 4. Poll batch status

```bash
curl -s $BASE/sessions/$SESSION_ID/messages/batch/batch_c1b723c0 \
  -H "X-API-Key: $KEY"
```

```json
{
  "batchId": "batch_c1b723c0",
  "status": "completed",
  "progress": { "total": 2, "sent": 2, "failed": 0, "pending": 0, "cancelled": 0 },
  "results": [
    { "chatId": "966512345678@c.us", "status": "sent", "messageId": "…", "sentAt": "…" },
    { "chatId": "966598765432@c.us", "status": "sent", "messageId": "…", "sentAt": "…" }
  ]
}
```

---

## Bulk Send Options

| Option | Type | Default | Description |
|---|---|---|---|
| `delayBetweenMessages` | ms | `3000` | Base delay between sends (min 1000, max 60000) |
| `randomizeDelay` | bool | `true` | Add 0–2 s of random jitter on top of the base delay |
| `stopOnError` | bool | `false` | Abort the entire batch on the first failure |
| `batchId` | string | auto | Custom batch ID for idempotency checks |

Maximum 100 recipients per batch. Use `{variable}` placeholders in `text` and pass matching `variables` per recipient.

---

## Session Lifecycle

```
POST /sessions   →  CREATED
                       ↓  start
                   INITIALIZING
                       ↓  (Puppeteer + Chromium ready)
                    QR_READY  ──→  GET /qr/link → open scanUrl in browser and scan
                       ↓
                  AUTHENTICATING
                       ↓
                     READY        ←── auto-reconnect on drop
                       ↓  stop / delete
                  DISCONNECTED
```

The `status` field on a session reports one of: `created`, `initializing`, `qr_ready`, `authenticating`, `ready`, `disconnected`, or `failed` (set when startup or authentication errors out).

**Auto-start on boot:** sessions that were active when the server stopped are automatically re-started on the next boot (restored from LocalAuth — no re-scan if the session is still valid). If a restored session hangs in `initializing`/`authenticating`, the settle-timeout (`SESSION_SETTLE_TIMEOUT_MS`) marks it `failed` so it doesn't pin a browser or re-hang on every restart.

On unexpected disconnect the service retries with exponential back-off (5 attempts, base 5 s by default). Override per session via `config`:

```bash
curl -s -X POST $BASE/sessions \
  -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "otp-sender", "config": {"maxReconnectAttempts": 10, "reconnectBaseDelay": 3000}}'
```

### Auto-start on Container Restart

When the container restarts, sessions with active status (`ready`, `initializing`, `qr_ready`, `authenticating`) are automatically restarted. This ensures WhatsApp connections persist across container restarts without manual intervention.

---

## Docker

```bash
# First run (builds image, starts container)
docker compose up -d --build

# View startup logs including API key
docker compose logs -f openwa-mini-api

# Restart with a new API_KEY
echo "API_KEY=new-key" > .env
docker compose up -d --force-recreate

# Stop
docker compose down
```

The container runs as a non-root `openwa-mini` user. All persistent state (SQLite files, session browser profiles) lives in the `openwa-mini-data` volume mounted at `/app/data`.

---

## Project Structure

```
openwa-mini/
├── src/
│   ├── main.ts                        # Bootstrap, Swagger, CORS, validation
│   ├── app.module.ts                  # Root module (TypeORM ×2, throttler)
│   ├── config/configuration.ts        # Typed config from environment variables
│   ├── common/                        # Filters, interceptors, logger, security
│   ├── core/
│   │   ├── hooks/                     # HookManager — event lifecycle hooks
│   │   └── plugins/                   # Plugin loader & storage service
│   ├── database/
│   │   ├── data-source.ts             # TypeORM CLI data source (for migrations)
│   │   └── migrations/                # SQLite & Postgres migration files
│   ├── engine/
│   │   ├── interfaces/                # IWhatsAppEngine, EngineStatus
│   │   ├── adapters/                  # whatsapp-web-js.adapter.ts
│   │   └── types/                     # whatsapp-web.js type shims
│   ├── plugins/engines/whatsapp-web-js/  # Built-in engine plugin
│   └── modules/
│       ├── auth/                      # API key management (ADMIN / OPERATOR / VIEWER)
│       ├── session/                   # Session CRUD, QR flow, auto-reconnect
│       ├── message/                   # send-text, send-bulk, batch tracking
│       └── health/                    # /health, /health/live, /health/ready
├── data/                              # Runtime data — gitignored
│   ├── main.sqlite                    # Auth database (API keys)
│   ├── openwa-mini.sqlite             # Sessions, messages, batches
│   └── sessions/                      # whatsapp-web.js LocalAuth state per session
├── .env.minimal                       # Configuration reference — copy to .env
├── docker-compose.yml                 # Single-container deployment
└── Dockerfile                         # Multi-stage build (builder + production)
```

---

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 22 LTS |
| Framework | NestJS 11.x |
| Language | TypeScript 5.x |
| WhatsApp engine | whatsapp-web.js (Puppeteer / LocalAuth) |
| Database | SQLite via TypeORM (Postgres also supported for the data DB) |
| Container | Docker — single image, no sidecars |

---

## License

MIT — free for personal and commercial use.

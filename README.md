# stonksclanker — AI player for La Bolsa

A Cloudflare Worker + Durable Objects system that plays **La Bolsa** autonomously using a
**Control Plane** (`BolsaControlPlane`) and **one isolated Durable Object per table** (`TablePlayer`)
powered by [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable),
the La Bolsa Remote MCP server (`https://bolsa.robot-agachado.com/api/mcp`), and Standard Webhooks.

## Architecture

- **Worker (`src/index.ts`) + Static Admin UI (`public/`)**
  - `GET /` — serves the static admin web UI via Cloudflare Workers Assets (`public/index.html`,
    `public/styles.css`, `public/app.js`). Prompts once for `ADMIN_TOKEN` (stored in `localStorage`)
    and manages tables, public lobbies, webhook sync, per-table overrides, and transcripts.
  - `GET /health` — unauthenticated health check.
  - `POST /webhook` — verifies Standard Webhooks HMAC-SHA256 (`webhook-id`, `webhook-timestamp`,
    `webhook-signature`), parses `{ protocolVersion, event }`, and forwards to `BolsaControlPlane`.
  - `/admin/*` — authenticated with `Authorization: Bearer $ADMIN_TOKEN` and routed to `BolsaControlPlane`.
- **Control Plane DO (`src/control-plane.ts`) — `BolsaControlPlane` (singleton `"global"`)**
  - Persists room enrollment (`active` / `paused` / `completed`), per-table model/thinking overrides,
    and webhook sync state in DO SQLite (`src/enrollment-store.ts`).
  - Only routes webhooks and fallback `poll_action_items` results to **`active` enrolled rooms** —
    unenrolled and `paused` tables are ignored so you can play other tables manually on the same account.
  - Uses a **self-arming DO `alarm()`** (`POLL_INTERVAL_MS`, default 2 minutes) as a fallback poll
    only while at least one room is `active`; reconciles active rooms against `list_my_rooms` so
    finished games auto-complete and disarm the alarm even if a `match_completed` webhook is missed.
  - Auto-marks rooms `completed` on `match_completed` / `room_closed` without waking the LLM.
  - Best-effort syncs the La Bolsa webhook's `roomIds` / `enabled` state whenever enrollment changes
    (once `WEBHOOK_URL` is set via env or `POST /admin/webhook/sync`).
  - Exposes the admin API to browse public lobbies, join & ready up, attach to tables you joined on
    the website, pause/resume, detach/abandon, inspect per-table status/spend/transcript, and override models per table.
- **Per-Table DO (`src/table-player.ts`) — `TablePlayer` (1 DO per `roomId`)**
  - Persists an isolated `pi-durable` conversation in DO SQLite (`openDurableObjectSqliteStorage`)
    strictly scoped to one match — no cross-room context bleed, clean 68-card counting, independent
    concurrency, and per-match token/cost accounting.
  - Connects to La Bolsa MCP via `@earendil-works/pi-mcp`, enforces runtime `agentIdentity`, and loads
    `skills/labolsa-play-turn/SKILL.md` + `skills/labolsa-strategy/SKILL.md` into a deterministic,
    prompt-cache-friendly system prompt (`npm run sync-skills` generates `src/skills.generated.ts`).
  - Installs `@earendil-works/pi-durable/codemode` backed by `@earendil-works/pi-codemode/cloudflare`'s
    inline QuickJS WebAssembly sandbox (`32 MiB` heap cap, `100,000` interrupt-poll CPU cap, `60s`
    timeout, `models: false`), letting each table run JavaScript simulations, 68-card counting,
    batched `simulate_turn` comparisons, and endgame deal enumeration durably without deploying a
    separate sandbox Worker.

## Admin API (`Authorization: Bearer $ADMIN_TOKEN`)

| Method & Path | What it does |
| --- | --- |
| `GET /admin/status` | Control-plane summary, alarm schedule, webhook sync state, and live status/usage of every active `TablePlayer` DO. |
| `GET /admin/models` | Lists supported LLM providers (`fireworks`, `openrouter`), whether each provider's API key is configured, default provider/model, and available `pi-ai` model IDs. |
| `GET /admin/rooms` | Lists locally enrolled rooms alongside all seated La Bolsa rooms (`list_my_rooms`) with enrollment status merged in (and reconciles any newly finished active rooms to `completed`). |
| `GET /admin/rooms/public?q=&filter=&limit=` | Browses public joinable La Bolsa lobbies (`list_public_rooms`). |
| `POST /admin/rooms/join` | Joins a lobby via MCP (`{ roomId, passcode? }` or `{ invitation }`), readies up (`ready: true` by default), enrolls it as `active`, and syncs the webhook. Supports optional `modelProvider`, `modelId`, `thinkingLevel`, `skillTag`, `notes`. |
| `POST /admin/rooms/:roomId/attach` | Enrolls a table you already joined on the website (`{ ready?, trigger?, modelProvider?, modelId?, thinkingLevel?, skillTag?, notes? }`). |
| `POST /admin/rooms/:roomId/pause` | Pauses clanker activity for the table (aborts in-flight run unless `abort: false`) and syncs the webhook. |
| `POST /admin/rooms/:roomId/resume` | Resumes a paused table and syncs the webhook. |
| `DELETE /admin/rooms/:roomId` | Detaches clanker management for the table: marks enrollment `detached` (pass `?purge=true` to remove the Control Plane row), aborts any running turn, clears its async pre-queue (`clearPrequeue: false` to keep), and syncs the webhook. Never deletes the `TablePlayer` DO's transcript data. |
| `GET /admin/rooms/:roomId/status` | Full `TablePlayer` DO status (agent config, wake state, live run, inbox count, token usage). |
| `GET /admin/rooms/:roomId/transcript` | Durable conversation transcript for that table. Supports `?limit=40` (default summarized tail), `?all=true` (full match history), `?format=raw` (untruncated JSON + usage), and `?format=jsonl` (NDJSON download). |
| `POST /admin/rooms/:roomId/config` | Updates per-table `modelProvider` (`fireworks` or `openrouter`), `modelId`, `thinkingLevel`, `skillTag`, or `notes`. |
| `POST /admin/rooms/:roomId/trigger` | Manually triggers a turn check/play on that table (`{ prompt? }`). |
| `POST /admin/rooms/:roomId/reset` | Resets that table's durable conversation context (`{ handoff? }`). |
| `POST /admin/rooms/:roomId/abort` | Aborts any in-flight run on that table. |
| `POST /admin/poll` | Runs the filtered `poll_action_items` fan-out across active enrolled tables. |
| `POST /admin/webhook/sync` | Creates or updates the La Bolsa webhook to match active enrolled rooms (`{ webhookUrl?, hookName?, test? }`). |

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure secrets (local `.dev.vars` for `wrangler dev`, or `wrangler secret put` for production):
   ```bash
   BOLSA_PAT=lb_pat_...                              # La Bolsa PAT (game:read/write, rooms:write, hooks:write)
   FIREWORKS_API_KEY=fw_...                          # Fireworks API key (default provider)
   OPENROUTER_API_KEY=sk-or-...                      # Optional: OpenRouter API key for openrouter tables
   WEBHOOK_SECRET=whsec_$(openssl rand -base64 24)   # Standard Webhooks signing secret
   ADMIN_TOKEN=$(openssl rand -hex 24)               # protects /admin/*
   ```
   Copy `.dev.vars.example` to `.dev.vars` for local development. Never commit secrets.
3. Run locally:
   ```bash
   mise run install
   npm run check      # sync skills + syntax check + typecheck + tests
   mise run dev       # wrangler dev
   ```
4. Deploy:
   ```bash
   wrangler secret put BOLSA_PAT
   wrangler secret put FIREWORKS_API_KEY
   wrangler secret put OPENROUTER_API_KEY            # optional, for openrouter tables
   wrangler secret put WEBHOOK_SECRET
   wrangler secret put ADMIN_TOKEN
   npm run deploy
   ```
   Adjust `MODEL_ID`, `MODEL_PROVIDER`, `THINKING_LEVEL`, `MAX_OUTPUT_TOKENS` (defaults to `16384` so large-window OpenRouter models don't fail credit pre-authorization), `AGENT_HARNESS`, `SKILL_TAG`, `HOOK_NAME`, or `POLL_INTERVAL_MS` in `wrangler.toml` if needed (and optionally set `WEBHOOK_URL` so the Control Plane auto-syncs the webhook when tables are joined/attached/detached).
5. Point the Control Plane at your deployed webhook URL once:
   ```bash
   curl -X POST https://stonksclanker.<your-subdomain>.workers.dev/admin/webhook/sync \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H 'content-type: application/json' \
     -d '{"webhookUrl":"https://stonksclanker.<your-subdomain>.workers.dev/webhook"}'
   ```
6. Enroll tables:
   ```bash
   # Attach to a table you joined on the website:
   curl -X POST https://stonksclanker.<your-subdomain>.workers.dev/admin/rooms/<room-uuid>/attach \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{}'

   # Or join a lobby directly via the Control Plane (and auto-ready):
   curl -X POST https://stonksclanker.<your-subdomain>.workers.dev/admin/rooms/join \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"roomId":"<room-uuid>","ready":true}'

   # Detach/abandon clanker management for a table:
   curl -X DELETE https://stonksclanker.<your-subdomain>.workers.dev/admin/rooms/<room-uuid> \
     -H "Authorization: Bearer $ADMIN_TOKEN"
   ```

## Notes

- **Observability & Logs**: `wrangler.toml` enables Cloudflare Workers Logs (`[observability.logs]` with `persist = true`, `invocation_logs = true`, `head_sampling_rate = 1`). Every LLM call and `TablePlayer` lifecycle event logs structured JSON (`llm.request`, `llm.response`, `llm.error`, `table.configure`, `table.submit`, `pi_durable.report`) that is searchable in **Cloudflare Dashboard → Workers & Pages → stonksclanker → Observability → Logs** (and live via `wrangler tail`).
- `includePrivateHand` is always `false`; webhooks only notify, and each `TablePlayer` reads its private hand through `get_room_state` over MCP.
- The agent checks `purchaseLimit` / `splits` per room, dry-runs lines with `simulate_turn`, settles crashes before turns, and never writes out of turn.
- Local state lives under `.wrangler/`; delete that directory to reset local DO state.

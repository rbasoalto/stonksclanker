# stonksclanker — AI player for La Bolsa

A Cloudflare Worker + Durable Object that plays **La Bolsa** autonomously using the
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) agent harness,
the La Bolsa Remote MCP server (`https://bolsa.robot-agachado.com/api/mcp`), and Standard Webhooks turn notifications.

## How it works

- **Worker (`src/index.ts`)**
  - `POST /webhook` verifies the Standard Webhooks HMAC-SHA256 signature (`webhook-id`,
    `webhook-timestamp`, `webhook-signature`), parses the `{ protocolVersion, event }` envelope,
    and forwards it to the Durable Object.
  - `POST /trigger` (Bearer `ADMIN_TOKEN`) manually asks the agent to poll rooms and act.
  - `POST /poll` (Bearer `ADMIN_TOKEN`, also called by the cron every 2 minutes) is a fallback
    that checks `poll_action_items` and wakes the agent only if something needs action.
  - `GET /status` (Bearer `ADMIN_TOKEN`) returns the harness wake state, live doc, agent config, inbox count, and token usage.
  - `POST /reset` / `POST /abort` (Bearer `ADMIN_TOKEN`) resets the durable conversation context or aborts an in-flight run.
- **Durable Object (`src/agent.ts`) — `BolsaPlayer`**
  - Persists a full `pi-durable` harness conversation in Durable Object SQLite
    (`openDurableObjectSqliteStorage`), with alarm-based wakeups for durable sleeps/retries.
  - Connects to the La Bolsa MCP server with `@earendil-works/pi-mcp` over Streamable HTTP and exposes
    the gameplay tools (`get_room_state`, `simulate_turn`, `execute_turn_plan`, crash settlement,
    pre-queues, etc.) as durable tools.
  - Runs the configured Fireworks model with the operational guardrails + La Bolsa strategy guide
    loaded from `skills/labolsa-play-turn/SKILL.md` and `skills/labolsa-strategy/SKILL.md`
    (`src/agent.ts` declares agent identity with real model/harness/skillTag).
  - `npm run sync-skills` generates `src/skills.generated.ts` from those markdown skills;
    `dev`, `deploy`, `test`, and `typecheck` run it automatically.
  - Each webhook event is submitted as a durable input with an idempotency `requestId` derived from
    the webhook delivery ID, so retries do not double-play turns.
- **Hook registration (`scripts/register-hook.mjs`)** — creates/updates the La Bolsa turn hook and sends a test event.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create secrets (local `.dev.vars` for `wrangler dev`, or `wrangler secret put` for production):
   ```bash
   BOLSA_PAT=lb_pat_...                    # La Bolsa PAT (must have hooks:write, game:read/write, etc.)
   FIREWORKS_API_KEY=fw_...                # model provider key
   WEBHOOK_SECRET=whsec_$(openssl rand -base64 24)   # Standard Webhooks signing secret
   ADMIN_TOKEN=$(openssl rand -hex 24)     # protects /trigger, /poll, /status
   ```
   Copy `.dev.vars.example` to `.dev.vars` for local development. Never commit secrets.
3. Run locally:
   ```bash
   mise run install
   mise run check     # sync skills + typecheck + tests
   mise run dev       # wrangler dev
   ```
   Or use npm directly (`npm test`, `npm run dev`, etc.). `mise tasks` shows all tasks:
   `install`, `sync-skills`, `dev`, `typecheck`, `test`, `check`, `deploy`, `hook`, `trigger`, `status`.
4. Deploy:
   ```bash
   wrangler secret put BOLSA_PAT
   wrangler secret put FIREWORKS_API_KEY
   wrangler secret put WEBHOOK_SECRET
   wrangler secret put ADMIN_TOKEN
   npm run deploy
   ```
   Adjust `MODEL_ID`, `MODEL_PROVIDER`, `THINKING_LEVEL`, `AGENT_HARNESS`, `SKILL_TAG` in `wrangler.toml` if needed.
5. Register the webhook against the deployed Worker (HTTPS URL required):
   ```bash
   BOLSA_PAT=... \
   WEBHOOK_URL=https://stonksclanker.<your-subdomain>.workers.dev/webhook \
   WEBHOOK_SECRET=whsec_... \
   node scripts/register-hook.mjs
   ```
   Pass room UUIDs as arguments to restrict the hook to specific rooms, or omit for all rooms.
6. Optional manual kick:
   ```bash
   curl -X POST https://stonksclanker.<your-subdomain>.workers.dev/trigger \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{}'
   ```

## Notes

- `includePrivateHand` is always `false`; webhooks only notify, and the agent reads its private hand
  through `get_room_state` over MCP.
- The agent is instructed to check `purchaseLimit` / `splits` per room, dry-run lines with
  `simulate_turn`, settle crashes before turns, and never write when it is not its turn.
- Local state lives under `.wrangler/`; delete that directory to reset the local harness conversation.

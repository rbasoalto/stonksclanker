import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import {
  createRegistry,
  defineExtension,
  Harness,
  LiveDoc,
  section,
  type Conversation,
  type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { BolsaMcp } from "./mcp-tools.js";
import { POLICY_SECTION, runtimeSection, STRATEGY_EXTRA, STRATEGY_SECTION } from "./prompt.js";
import { parseWebhookEvent, type LaBolsaWebhookEvent } from "./webhook.js";

export interface Env {
  BOLSA_PLAYER: DurableObjectNamespace;
  BOLSA_PAT: string;
  FIREWORKS_API_KEY: string;
  BOLSA_MCP_URL: string;
  MODEL_PROVIDER: string;
  MODEL_ID: string;
  AGENT_HARNESS: string;
  SKILL_TAG: string;
  WEBHOOK_SECRET: string;
  ADMIN_TOKEN: string;
}

const ACTION_EVENTS = new Set([
  "your_turn",
  "settlement_required",
  "deadline_warning",
  "clock_resumed_your_turn",
  "turn_autoplayed",
  "player_kicked",
]);

function eventPrompt(event: LaBolsaWebhookEvent): string {
  const kind = event.event.kind;
  const summary = event.event.summary;
  const header = `[La Bolsa webhook] kind=${kind} roomId=${event.event.roomId} seq=${event.event.seq} eventId=${event.event.eventId} summary=${JSON.stringify(summary)}`;
  const detail = `event=${JSON.stringify(event.event)} clock=${JSON.stringify(event.clock ?? null)} offHours=${String(event.offHours ?? false)}`;

  if (ACTION_EVENTS.has(kind)) {
    return `${header}\n${detail}\nThis event requires action. Call get_room_state for the room, follow the TURN WORKFLOW, simulate your chosen line, execute it, and then report a one-line summary. Do not write if state shows it is no longer your turn and no crash settlement is pending.`;
  }
  if (kind === "match_started") {
    return `${header}\n${detail}\nA match started. Call get_room_state to confirm variants and turn order. Do not act out of turn. If you can safely prepare a valid timeout_only pre-queue (simulate it first), you may set one as a fallback; then report a one-line summary.`;
  }
  if (kind === "match_completed") {
    return `${header}\n${detail}\nThe match ended. No write is needed; acknowledge briefly.`;
  }
  if (kind === "lobby_all_ready") {
    return `${header}\n${detail}\nThe lobby is ready. No gameplay write is needed; acknowledge briefly or prepare if appropriate.`;
  }
  return `${header}\n${detail}\nInspect the room with get_room_state only if needed, then report briefly. Do not write unless it is genuinely your turn or a crash settlement is required.`;
}

export class BolsaPlayer implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  #harness!: Harness;
  #root!: Conversation;
  #mcp!: BolsaMcp;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    void ctx.blockConcurrencyWhile(async () => {
      const fallback = Date.now() + 60_000;
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);

      const storage = await openDurableObjectSqliteStorage(ctx.storage);
      const harnessContext = BACKGROUND_CONTEXT;

      const agentModel = env.MODEL_ID || "accounts/fireworks/models/deepseek-v4p1-flash-1214";
      const agentHarness = env.AGENT_HARNESS || "pi-durable";
      const skillTag = env.SKILL_TAG || "stonksclanker-v1";

      const mcp = new BolsaMcp({
        url: env.BOLSA_MCP_URL || "https://bolsa.robot-agachado.com/api/mcp",
        pat: env.BOLSA_PAT,
        agentModel,
        agentHarness,
        skillTag,
      });
      await mcp.connect();
      try {
        await mcp.declareIdentity();
      } catch (error) {
        console.error("declare_agent_identity failed during init", error);
      }
      const mcpExtension = await mcp.buildExtension();

      const promptExtension = defineExtension({
        name: "bolsa-prompt",
        sections: [
          section("bolsa_policy", () => POLICY_SECTION),
          section("bolsa_strategy", () => STRATEGY_SECTION),
          section("bolsa_runtime", () =>
            runtimeSection({
              model: agentModel,
              harness: agentHarness,
              skillTag,
              nowIso: new Date().toISOString(),
            }),
          ),
        ],
      });

      const registry = createRegistry();
      registry.install(mcpExtension);
      registry.install(promptExtension);

      const models = createModels({
        authContext: {
          env: async (name) => (this.env as unknown as Record<string, string | undefined>)[name],
          fileExists: async () => false,
        },
      });
      models.setProvider(fireworksProvider());

      const onWake = (wake: Wake) => {
        void this.#arm(wake).catch(() => this.ctx.abort("Alarm write failed"));
      };

      const harness = await Harness.open(
        storage,
        {
          models,
          registry,
          onWake,
          settings: {
            toolExecution: "sequential",
            afterFailedRun: "continue",
            retry: { enabled: true, maxRetries: 4, baseDelayMs: 2_000, maxAgentDelayMs: 30_000 },
            stream: { timeoutMs: 180_000 },
            compaction: {
              enabled: true,
              reserveTokens: 16_384,
              keepRecentTokens: 20_000,
              backgroundTokens: 32_768,
            },
          },
          onReport: (report) => {
            console.error("pi-durable report", JSON.stringify(report));
          },
        },
        harnessContext,
      );

      this.#mcp = mcp;
      this.#harness = harness;
      const provider = env.MODEL_PROVIDER || "fireworks";
      this.#root = await harness.root(harnessContext, {
        agent: {
          model: { provider, modelId: agentModel },
          maxTurns: 35,
        },
      });

      await this.#arm(this.#harness.wake());
      this.#harness.resume();
    });
  }

  async #arm(wake: Wake): Promise<void> {
    const heartbeat = wake.active ? Date.now() + 60_000 : undefined;
    const at = heartbeat === undefined || wake.at === undefined ? (heartbeat ?? wake.at) : Math.min(heartbeat, wake.at);
    if (at === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    await this.#arm({ ...this.#harness.wake(), active: true });
    this.#harness.resume();
  }

  private async submit(idempotencyKey: string, content: string): Promise<{ accepted: boolean; id?: string }> {
    await this.#arm({ ...this.#harness.wake(), active: true });
    const submission = await this.#root.submit(
      { type: "input", content, requestId: idempotencyKey },
      BACKGROUND_CONTEXT,
    );
    return { accepted: true, id: String(submission.id) };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/webhook" && request.method === "POST") {
      const body = await request.json().catch(() => undefined);
      const parsed = parseWebhookEvent(body);
      if (!parsed) return Response.json({ error: "invalid webhook payload" }, { status: 400 });
      const deliveryId = request.headers.get("x-webhook-delivery-id") ?? undefined;
      const event = parsed.event;
      const requestId =
        deliveryId ??
        `webhook:${event.roomId}:${event.kind}:${event.seq}:${event.eventId}`;
      try {
        const result = await this.submit(requestId, eventPrompt(parsed));
        return Response.json({ ok: true, ...result }, { status: 202 });
      } catch (error) {
        console.error("webhook submit failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/trigger" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { prompt?: string; roomId?: string };
      const content =
        body.prompt ??
        `[Manual trigger]${body.roomId ? ` Focus on room ${body.roomId}.` : ""} Call poll_action_items (and list_my_rooms if needed), then for every room needing action follow the TURN WORKFLOW: get_room_state, simulate, execute. If nothing needs action, report that in one line.`;
      const key = `trigger:${body.roomId ?? "all"}:${crypto.randomUUID()}`;
      const result = await this.submit(key, content);
      return Response.json({ ok: true, ...result }, { status: 202 });
    }

    if (url.pathname === "/poll" && request.method === "POST") {
      try {
        const result = await this.#mcp.call("poll_action_items", {});
        const text = result.content
          ?.filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join("\n") ?? "";
        let items: unknown[] = [];
        try {
          const parsed = JSON.parse(text) as { items?: unknown[] };
          items = parsed.items ?? [];
        } catch {
          items = [];
        }
        if (items.length === 0) return Response.json({ ok: true, items: 0, action: "none" });
        const prompt = `[Action poll fallback] poll_action_items returned action items: ${JSON.stringify(items)}\nHandle each urgent item now: crash settlements first, then active turns. Follow the TURN WORKFLOW (get_room_state, simulate, execute).`;
        const resultSubmit = await this.submit(
          `poll:${Date.now()}:${crypto.randomUUID()}`,
          prompt,
        );
        return Response.json({ ok: true, items: items.length, action: "submitted", ...resultSubmit });
      } catch (error) {
        console.error("poll failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/status") {
      try {
        const live = await this.#harness.snapshot(LiveDoc, this.#root.id, BACKGROUND_CONTEXT);
        const wake = this.#harness.wake();
        const usage = await this.#harness.usage(BACKGROUND_CONTEXT);
        return Response.json({
          ok: true,
          conversation: this.#root.id,
          wake,
          live: live ?? null,
          usage,
        });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    return new Response("Not found", { status: 404 });
  }
}

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import {
  createRegistry,
  defineExtension,
  Harness,
  InboxDoc,
  LiveDoc,
  section,
  type Conversation,
  type Registry,
  type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { BolsaMcp } from "./mcp-tools.js";
import { POLICY_SECTION, runtimeSection, STRATEGY_SECTION } from "./prompt.js";
import { parseWebhookEvent, type LaBolsaWebhookEvent } from "./webhook.js";

export interface Env {
  BOLSA_PLAYER: DurableObjectNamespace;
  BOLSA_PAT: string;
  FIREWORKS_API_KEY: string;
  BOLSA_MCP_URL: string;
  MODEL_PROVIDER: string;
  MODEL_ID: string;
  THINKING_LEVEL?: string;
  AGENT_HARNESS: string;
  SKILL_TAG: string;
  WEBHOOK_SECRET: string;
  ADMIN_TOKEN: string;
}

const VALID_THINKING_LEVELS = new Set<ModelThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export function parseThinkingLevel(value: string | undefined): ModelThinkingLevel {
  if (value && VALID_THINKING_LEVELS.has(value as ModelThinkingLevel)) {
    return value as ModelThinkingLevel;
  }
  return "low";
}

const ACTION_EVENTS = new Set([
  "your_turn",
  "settlement_required",
  "deadline_warning",
  "clock_resumed_your_turn",
]);

const IGNORED_EVENTS = new Set([
  "match_completed",
  "lobby_all_ready",
  "room_closed",
  "chat_message",
]);

export function shouldWakeForWebhook(event: LaBolsaWebhookEvent): boolean {
  return !IGNORED_EVENTS.has(event.event.kind);
}

export function pollFingerprint(items: unknown[]): string {
  const parts = items.map((item) => {
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const roomId = typeof record.roomId === "string" ? record.roomId : "";
      const kind =
        typeof record.kind === "string"
          ? record.kind
          : typeof record.action === "string"
            ? record.action
            : typeof record.type === "string"
              ? record.type
              : "";
      const revision =
        typeof record.revision === "number" || typeof record.revision === "string"
          ? String(record.revision)
          : "";
      if (roomId || kind || revision) {
        return `${roomId}:${kind}:${revision}`;
      }
    }
    return JSON.stringify(item);
  });
  return parts.sort().join("|");
}

export function eventPrompt(event: LaBolsaWebhookEvent, nowIso = new Date().toISOString()): string {
  const kind = event.event.kind;
  const summary = event.event.summary;
  const header = `[La Bolsa webhook] kind=${kind} roomId=${event.event.roomId} seq=${event.event.seq} eventId=${event.event.eventId} receivedAt=${nowIso} summary=${JSON.stringify(summary)}`;
  const detail = `event=${JSON.stringify(event.event)} clock=${JSON.stringify(event.clock ?? null)} offHours=${String(event.offHours ?? false)}`;

  if (kind === "settlement_required") {
    return `${header}\n${detail}\nA crash settlement is required. Call get_room_state for the room, inspect mustSettleCrashes, settle crashes first with execute_command ({ type: "settle-crashes", order: [...] }), then check whether it is also your turn to play. Do not write if no settlement is pending and it is not your turn.`;
  }
  if (ACTION_EVENTS.has(kind)) {
    return `${header}\n${detail}\nThis event requires action. Call get_room_state for the room, follow the TURN WORKFLOW, simulate your chosen line, execute it, and then report a one-line summary. Do not write if state shows it is no longer your turn and no crash settlement is pending.`;
  }
  if (kind === "match_started") {
    return `${header}\n${detail}\nA match started. Call get_room_state to confirm variants and turn order. Do not act out of turn. If you can safely prepare a valid timeout_only pre-queue (simulate it first), you may set one as a fallback; then report a one-line summary.`;
  }
  return `${header}\n${detail}\nInspect the room with get_room_state only if needed, then report briefly. Do not write unless it is genuinely your turn or a crash settlement is required.`;
}

const DEFAULT_MAX_TURNS = 35;
const POLL_DEDUPE_WINDOW_MS = 300_000;

export class BolsaPlayer implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  #harness!: Harness;
  #root!: Conversation;
  #mcp!: BolsaMcp;
  #registry!: Registry;
  #mcpInstalled = false;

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
      const thinkingLevel = parseThinkingLevel(env.THINKING_LEVEL);

      const mcp = new BolsaMcp({
        url: env.BOLSA_MCP_URL || "https://bolsa.robot-agachado.com/api/mcp",
        pat: env.BOLSA_PAT,
        agentModel,
        agentHarness,
        skillTag,
      });
      this.#mcp = mcp;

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
            }),
          ),
        ],
      });

      const registry = createRegistry();
      this.#registry = registry;
      registry.install(promptExtension);

      // Connect MCP eagerly, but do not fail DO initialization if La Bolsa is momentarily down.
      try {
        await this.#ensureMcpInstalled();
      } catch (error) {
        console.error("MCP initialization failed during DO startup; will retry on next request/alarm", error);
      }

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

      this.#harness = harness;
      const provider = env.MODEL_PROVIDER || "fireworks";
      const desiredModel = { provider, modelId: agentModel };
      this.#root = await harness.root(harnessContext, {
        agent: {
          model: desiredModel,
          thinkingLevel,
          maxTurns: DEFAULT_MAX_TURNS,
        },
      });

      // Sync persisted agent configuration when wrangler.toml vars change across deploys.
      const currentAgent = await this.#root.agent(harnessContext);
      if (
        currentAgent.model?.provider !== desiredModel.provider ||
        currentAgent.model?.modelId !== desiredModel.modelId ||
        currentAgent.thinkingLevel !== thinkingLevel ||
        currentAgent.maxTurns !== DEFAULT_MAX_TURNS
      ) {
        await this.#root.configure(
          {
            model: desiredModel,
            thinkingLevel,
            maxTurns: DEFAULT_MAX_TURNS,
          },
          harnessContext,
        );
      }

      await this.#arm(this.#harness.wake());
      this.#harness.resume();
    });
  }

  async #ensureMcpInstalled(): Promise<void> {
    if (this.#mcpInstalled) return;
    await this.#mcp.connect();
    try {
      await this.#mcp.declareIdentity();
    } catch (error) {
      console.error("declare_agent_identity failed during MCP init", error);
    }
    const mcpExtension = await this.#mcp.buildExtension();
    this.#registry.install(mcpExtension);
    this.#mcpInstalled = true;
  }

  async #arm(wake: Wake): Promise<void> {
    const heartbeat = wake.active ? Date.now() + 60_000 : undefined;
    const at = heartbeat === undefined || wake.at === undefined ? (heartbeat ?? wake.at) : Math.min(heartbeat, wake.at);
    if (at === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    try {
      await this.#ensureMcpInstalled();
    } catch (error) {
      console.error("MCP lazy init failed during alarm", error);
    }
    await this.#arm({ ...this.#harness.wake(), active: true });
    this.#harness.resume();
  }

  private async submit(idempotencyKey: string, content: string): Promise<{ accepted: boolean; id?: string }> {
    await this.#ensureMcpInstalled();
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
      if (!shouldWakeForWebhook(parsed)) {
        return Response.json({ ok: true, action: "ignored", kind: parsed.event.kind }, { status: 200 });
      }
      const deliveryId =
        request.headers.get("x-webhook-delivery-id") ??
        request.headers.get("webhook-id") ??
        undefined;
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
      try {
        const result = await this.submit(key, content);
        return Response.json({ ok: true, ...result }, { status: 202 });
      } catch (error) {
        console.error("trigger submit failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/poll" && request.method === "POST") {
      try {
        const live = await this.#harness.snapshot(LiveDoc, this.#root.id, BACKGROUND_CONTEXT);
        const inbox = await this.#harness.snapshot(InboxDoc, this.#root.id, BACKGROUND_CONTEXT);
        if (live?.run !== undefined || (inbox?.items.length ?? 0) > 0) {
          return Response.json({
            ok: true,
            action: "busy",
            queued: inbox?.items.length ?? 0,
          });
        }
        await this.#ensureMcpInstalled();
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
        const prompt = `[Action poll fallback] receivedAt=${new Date().toISOString()} poll_action_items returned action items: ${JSON.stringify(items)}\nHandle each urgent item now: crash settlements first, then active turns. Follow the TURN WORKFLOW (get_room_state, simulate, execute).`;
        const bucket = Math.floor(Date.now() / POLL_DEDUPE_WINDOW_MS);
        const requestId = `poll:${bucket}:${pollFingerprint(items)}`;
        const resultSubmit = await this.submit(requestId, prompt);
        return Response.json({ ok: true, items: items.length, action: "submitted", ...resultSubmit });
      } catch (error) {
        console.error("poll failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/reset" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => ({}))) as { handoff?: string };
        await this.#root.reset(body.handoff, BACKGROUND_CONTEXT);
        await this.#arm(this.#harness.wake());
        return Response.json({ ok: true, action: "reset" });
      } catch (error) {
        console.error("reset failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/abort" && request.method === "POST") {
      try {
        const result = await this.#root.abort(BACKGROUND_CONTEXT);
        await this.#arm(this.#harness.wake());
        return Response.json({ ok: true, action: "aborted", result });
      } catch (error) {
        console.error("abort failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/status" && request.method === "GET") {
      try {
        const live = await this.#harness.snapshot(LiveDoc, this.#root.id, BACKGROUND_CONTEXT);
        const inbox = await this.#harness.snapshot(InboxDoc, this.#root.id, BACKGROUND_CONTEXT);
        const agent = await this.#root.agent(BACKGROUND_CONTEXT);
        const wake = this.#harness.wake();
        const usage = await this.#harness.usage(BACKGROUND_CONTEXT);
        return Response.json({
          ok: true,
          conversation: this.#root.id,
          mcpConnected: this.#mcpInstalled,
          agent: {
            model: agent.model ?? null,
            thinkingLevel: agent.thinkingLevel,
            maxTurns: agent.maxTurns ?? null,
          },
          inboxCount: inbox?.items.length ?? 0,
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

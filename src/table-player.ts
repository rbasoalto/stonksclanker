import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
import {
  resolveTableConfig,
  type Env,
  type ResolvedTableConfig,
  type TableConfigOverrides,
} from "./env.js";
import { BolsaMcp } from "./mcp-tools.js";
import { POLICY_SECTION, runtimeSection, STRATEGY_SECTION } from "./prompt.js";
import { parseWebhookEvent, type LaBolsaWebhookEvent } from "./webhook.js";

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

interface StoredTableMeta {
  roomId?: string;
  overrides?: TableConfigOverrides;
}

const DEFAULT_MAX_TURNS = 35;
const POLL_DEDUPE_WINDOW_MS = 300_000;

export class TablePlayer implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  #harness!: Harness;
  #root!: Conversation;
  #mcp!: BolsaMcp;
  #registry!: Registry;
  #mcpInstalled = false;
  #meta: StoredTableMeta = {};
  #resolvedConfig!: ResolvedTableConfig;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    void ctx.blockConcurrencyWhile(async () => {
      const fallback = Date.now() + 60_000;
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);

      this.#initMetaTable();
      this.#meta = this.#readMeta();
      this.#resolvedConfig = resolveTableConfig(env, this.#meta.overrides, this.#meta.roomId);

      const storage = await openDurableObjectSqliteStorage(ctx.storage);
      const harnessContext = BACKGROUND_CONTEXT;

      this.#mcp = this.#createMcp(this.#resolvedConfig);

      const promptExtension = defineExtension({
        name: "bolsa-prompt",
        sections: [
          section("bolsa_policy", () => POLICY_SECTION),
          section("bolsa_strategy", () => STRATEGY_SECTION),
          section("bolsa_runtime", () =>
            runtimeSection({
              model: this.#resolvedConfig.modelId,
              harness: this.#resolvedConfig.agentHarness,
              skillTag: this.#resolvedConfig.skillTag,
              roomId: this.#resolvedConfig.roomId,
            }),
          ),
        ],
      });

      const registry = createRegistry();
      this.#registry = registry;
      registry.install(promptExtension);

      // Connect MCP eagerly, but allow the DO to boot even if La Bolsa is briefly unreachable.
      try {
        await this.#ensureMcpInstalled();
      } catch (error) {
        console.error("MCP initialization failed during TablePlayer startup; will retry lazily", error);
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
      this.#root = await harness.root(harnessContext, {
        agent: {
          model: { provider: this.#resolvedConfig.modelProvider, modelId: this.#resolvedConfig.modelId },
          thinkingLevel: this.#resolvedConfig.thinkingLevel,
          maxTurns: DEFAULT_MAX_TURNS,
        },
      });

      await this.#syncAgentConfig();
      await this.#arm(this.#harness.wake());
      this.#harness.resume();
    });
  }

  #initMetaTable(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS stonksclanker_table_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        room_id TEXT,
        overrides_json TEXT
      )
    `);
  }

  #readMeta(): StoredTableMeta {
    const rows = this.ctx.storage.sql
      .exec<{ room_id: string | null; overrides_json: string | null }>(
        "SELECT room_id, overrides_json FROM stonksclanker_table_meta WHERE id = 1",
      )
      .toArray();
    const row = rows[0];
    if (!row) return {};
    let overrides: TableConfigOverrides | undefined;
    if (row.overrides_json) {
      try {
        overrides = JSON.parse(row.overrides_json) as TableConfigOverrides;
      } catch {
        overrides = undefined;
      }
    }
    return {
      roomId: row.room_id ?? undefined,
      overrides,
    };
  }

  #writeMeta(meta: StoredTableMeta): void {
    this.#meta = meta;
    this.ctx.storage.sql.exec(
      `INSERT INTO stonksclanker_table_meta (id, room_id, overrides_json)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET room_id = excluded.room_id, overrides_json = excluded.overrides_json`,
      meta.roomId ?? null,
      meta.overrides ? JSON.stringify(meta.overrides) : null,
    );
  }

  #createMcp(config: ResolvedTableConfig): BolsaMcp {
    return new BolsaMcp({
      url: this.env.BOLSA_MCP_URL || "https://bolsa.robot-agachado.com/api/mcp",
      pat: this.env.BOLSA_PAT,
      agentModel: config.modelId,
      agentHarness: config.agentHarness,
      skillTag: config.skillTag,
    });
  }

  async #applyMetaUpdate(roomId?: string, overrides?: TableConfigOverrides): Promise<void> {
    const nextRoomId = roomId ?? this.#meta.roomId;
    const nextOverrides = overrides !== undefined ? overrides : this.#meta.overrides;
    const prevKey = JSON.stringify(this.#meta);
    const nextMeta: StoredTableMeta = { roomId: nextRoomId, overrides: nextOverrides };
    if (JSON.stringify(nextMeta) === prevKey) return;

    this.#writeMeta(nextMeta);
    const prevConfig = this.#resolvedConfig;
    const nextConfig = resolveTableConfig(this.env, nextOverrides, nextRoomId);
    this.#resolvedConfig = nextConfig;

    const identityChanged =
      prevConfig.modelId !== nextConfig.modelId ||
      prevConfig.agentHarness !== nextConfig.agentHarness ||
      prevConfig.skillTag !== nextConfig.skillTag;

    if (identityChanged) {
      this.#mcp = this.#createMcp(nextConfig);
      this.#mcpInstalled = false;
    }

    await this.#syncAgentConfig();
  }

  async #syncAgentConfig(): Promise<void> {
    const desiredModel = {
      provider: this.#resolvedConfig.modelProvider,
      modelId: this.#resolvedConfig.modelId,
    };
    const desiredThinkingLevel = this.#resolvedConfig.thinkingLevel;
    const currentAgent = await this.#root.agent(BACKGROUND_CONTEXT);
    if (
      currentAgent.model?.provider !== desiredModel.provider ||
      currentAgent.model?.modelId !== desiredModel.modelId ||
      currentAgent.thinkingLevel !== desiredThinkingLevel ||
      currentAgent.maxTurns !== DEFAULT_MAX_TURNS
    ) {
      await this.#root.configure(
        {
          model: desiredModel,
          thinkingLevel: desiredThinkingLevel,
          maxTurns: DEFAULT_MAX_TURNS,
        },
        BACKGROUND_CONTEXT,
      );
    }
  }

  async #ensureMcpInstalled(): Promise<void> {
    if (this.#mcpInstalled) return;
    await this.#mcp.connect();
    try {
      await this.#mcp.declareIdentity();
    } catch (error) {
      console.error("declare_agent_identity failed during TablePlayer MCP init", error);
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
      console.error("MCP lazy init failed during TablePlayer alarm", error);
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
      const envelope = (await request.json().catch(() => undefined)) as
        | { payload?: unknown; deliveryId?: string; config?: TableConfigOverrides }
        | undefined;
      const parsed = parseWebhookEvent(envelope?.payload);
      if (!parsed) return Response.json({ error: "invalid webhook payload" }, { status: 400 });

      await this.#applyMetaUpdate(parsed.event.roomId, envelope?.config);

      if (!shouldWakeForWebhook(parsed)) {
        return Response.json({ ok: true, action: "ignored", kind: parsed.event.kind }, { status: 200 });
      }
      const deliveryId =
        envelope?.deliveryId ??
        request.headers.get("x-webhook-delivery-id") ??
        undefined;
      const event = parsed.event;
      const requestId =
        deliveryId ??
        `webhook:${event.roomId}:${event.kind}:${event.seq}:${event.eventId}`;
      try {
        const result = await this.submit(requestId, eventPrompt(parsed));
        return Response.json({ ok: true, roomId: event.roomId, ...result }, { status: 202 });
      } catch (error) {
        console.error("webhook submit failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/poll-item" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => ({}))) as {
          roomId?: string;
          item?: unknown;
          config?: TableConfigOverrides;
        };
        if (!body.item) return Response.json({ error: "missing item" }, { status: 400 });
        await this.#applyMetaUpdate(body.roomId, body.config);

        const live = await this.#harness.snapshot(LiveDoc, this.#root.id, BACKGROUND_CONTEXT);
        const inbox = await this.#harness.snapshot(InboxDoc, this.#root.id, BACKGROUND_CONTEXT);
        if (live?.run !== undefined || (inbox?.items.length ?? 0) > 0) {
          return Response.json({
            ok: true,
            roomId: this.#resolvedConfig.roomId ?? body.roomId ?? null,
            action: "busy",
            queued: inbox?.items.length ?? 0,
          });
        }

        const prompt = `[Action poll fallback] receivedAt=${new Date().toISOString()} roomId=${this.#resolvedConfig.roomId ?? body.roomId ?? "unknown"} actionItem=${JSON.stringify(body.item)}\nHandle this urgent item for your assigned table now: crash settlements first, then active turns. Follow the TURN WORKFLOW (get_room_state, simulate, execute).`;
        const bucket = Math.floor(Date.now() / POLL_DEDUPE_WINDOW_MS);
        const requestId = `poll:${bucket}:${pollFingerprint([body.item])}`;
        const resultSubmit = await this.submit(requestId, prompt);
        return Response.json({
          ok: true,
          roomId: this.#resolvedConfig.roomId ?? body.roomId ?? null,
          action: "submitted",
          ...resultSubmit,
        });
      } catch (error) {
        console.error("table poll-item failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/trigger" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        prompt?: string;
        roomId?: string;
        config?: TableConfigOverrides;
      };
      await this.#applyMetaUpdate(body.roomId, body.config);
      const roomId = this.#resolvedConfig.roomId ?? body.roomId;
      const content =
        body.prompt ??
        `[Manual trigger]${roomId ? ` Focus strictly on room ${roomId}.` : ""} Call get_room_state${roomId ? `({ roomId: "${roomId}" })` : ""}, check if crash settlement or your turn is pending, and if so follow the TURN WORKFLOW (simulate, execute). If nothing needs action, report that in one line.`;
      const key = `trigger:${roomId ?? "table"}:${crypto.randomUUID()}`;
      try {
        const result = await this.submit(key, content);
        return Response.json({ ok: true, roomId: roomId ?? null, ...result }, { status: 202 });
      } catch (error) {
        console.error("trigger submit failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/configure" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => ({}))) as {
          roomId?: string;
          config?: TableConfigOverrides;
        };
        await this.#applyMetaUpdate(body.roomId, body.config);
        return Response.json({
          ok: true,
          roomId: this.#resolvedConfig.roomId ?? null,
          config: this.#resolvedConfig,
        });
      } catch (error) {
        console.error("configure failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/reset" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => ({}))) as { handoff?: string };
        await this.#root.reset(body.handoff, BACKGROUND_CONTEXT);
        await this.#arm(this.#harness.wake());
        return Response.json({ ok: true, roomId: this.#resolvedConfig.roomId ?? null, action: "reset" });
      } catch (error) {
        console.error("reset failed", error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    if (url.pathname === "/abort" && request.method === "POST") {
      try {
        const result = await this.#root.abort(BACKGROUND_CONTEXT);
        await this.#arm(this.#harness.wake());
        return Response.json({ ok: true, roomId: this.#resolvedConfig.roomId ?? null, action: "aborted", result });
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
          roomId: this.#resolvedConfig.roomId ?? null,
          conversation: this.#root.id,
          mcpConnected: this.#mcpInstalled,
          agent: {
            model: agent.model ?? null,
            thinkingLevel: agent.thinkingLevel,
            skillTag: this.#resolvedConfig.skillTag,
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

    if (url.pathname === "/transcript" && request.method === "GET") {
      try {
        const all = url.searchParams.get("all") === "true" || url.searchParams.get("all") === "1";
        const formatParam = (url.searchParams.get("format") ?? "").toLowerCase();
        const format: "summary" | "raw" | "jsonl" =
          formatParam === "jsonl"
            ? "jsonl"
            : formatParam === "raw" || url.searchParams.get("raw") === "true"
              ? "raw"
              : "summary";

        const rawItems: Array<{
          readonly id: unknown;
          readonly kind: string;
          readonly model?: readonly unknown[];
          readonly data?: unknown;
          readonly head?: unknown;
          readonly byTaskId?: unknown;
        }> = [];
        let hasMore = false;

        if (all) {
          const maxTotal = 5_000;
          let cursor: Parameters<Conversation["entries"]>[2] = undefined;
          while (rawItems.length < maxTotal) {
            const page = await this.#root.entries(
              { order: "ascending" },
              Math.min(100, maxTotal - rawItems.length),
              cursor,
              BACKGROUND_CONTEXT,
            );
            rawItems.push(...page.items);
            if (!page.next || page.items.length === 0) {
              break;
            }
            cursor = page.next;
            if (rawItems.length >= maxTotal) {
              hasMore = true;
            }
          }
        } else {
          const limitParam = Number(url.searchParams.get("limit") ?? "40");
          const limit = Number.isInteger(limitParam) && limitParam >= 1 ? Math.min(limitParam, 200) : 40;
          const page = await this.#root.entries({ order: "descending" }, limit, undefined, BACKGROUND_CONTEXT);
          hasMore = Boolean(page.next);
          rawItems.push(...page.items.slice().reverse());
        }

        const roomId = this.#resolvedConfig.roomId ?? null;
        if (format === "jsonl") {
          const lines = rawItems.map((entry) => JSON.stringify(entry)).join("\n");
          const filename = `stonksclanker-${roomId ?? "table"}-transcript.jsonl`;
          return new Response(lines ? `${lines}\n` : "", {
            status: 200,
            headers: {
              "content-type": "application/x-ndjson; charset=utf-8",
              "content-disposition": `attachment; filename="${filename}"`,
            },
          });
        }

        if (format === "raw") {
          const agent = await this.#root.agent(BACKGROUND_CONTEXT);
          const usage = await this.#harness.usage(BACKGROUND_CONTEXT);
          return Response.json({
            ok: true,
            roomId,
            conversation: this.#root.id,
            exportedAt: new Date().toISOString(),
            agent: {
              model: agent.model ?? null,
              thinkingLevel: agent.thinkingLevel,
              skillTag: this.#resolvedConfig.skillTag,
            },
            usage,
            count: rawItems.length,
            hasMore,
            entries: rawItems,
          });
        }

        const entries = rawItems.map((entry) => summarizeEntry(entry));
        return Response.json({
          ok: true,
          roomId,
          conversation: this.#root.id,
          count: entries.length,
          hasMore,
          entries,
        });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    return new Response("Not found", { status: 404 });
  }
}

function truncateText(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function summarizeEntry(entry: {
  id: unknown;
  kind: string;
  model?: readonly unknown[];
}): Record<string, unknown> {
  const messages = (entry.model ?? []) as Array<Record<string, unknown>>;
  const first = messages[0];
  if (!first) {
    return { id: String(entry.id), kind: entry.kind };
  }

  const role = typeof first.role === "string" ? first.role : entry.kind;
  const timestamp = typeof first.timestamp === "number" ? first.timestamp : null;
  const content = first.content;

  let text = "";
  let thinking = "";
  const toolCalls: Array<{ name: string; arguments: unknown }> = [];

  if (typeof content === "string") {
    text = truncateText(content);
  } else if (Array.isArray(content)) {
    const textParts: string[] = [];
    const thinkParts: string[] = [];
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkParts.push(block.thinking);
      } else if (block.type === "toolCall") {
        toolCalls.push({
          name: typeof block.name === "string" ? block.name : "tool",
          arguments: block.arguments ?? null,
        });
      }
    }
    text = truncateText(textParts.join("\n"));
    thinking = truncateText(thinkParts.join("\n"), 1200);
  }

  return {
    id: String(entry.id),
    kind: entry.kind,
    role,
    timestamp,
    ...(typeof first.toolName === "string" ? { toolName: first.toolName } : {}),
    ...(typeof first.isError === "boolean" ? { isError: first.isError } : {}),
    ...(text ? { text } : {}),
    ...(thinking ? { thinking } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

import type { CallToolResult } from "@earendil-works/pi-mcp";
import { EnrollmentStore, type EnrolledRoom, type SqlExecLike } from "./enrollment-store.js";
import {
  isSupportedModelProvider,
  isValidThinkingLevel,
  parsePollIntervalMs,
  SUPPORTED_MODEL_PROVIDERS,
  type Env,
  type TableConfigOverrides,
} from "./env.js";
import { BolsaMcp } from "./mcp-tools.js";
import { getModelsCatalog } from "./models.js";
import { isTestWebhookPayload, parseWebhookEvent, summarizeWebhookPayload } from "./webhook.js";

export const DEFAULT_HOOK_EVENTS = [
  "your_turn",
  "settlement_required",
  "deadline_warning",
  "clock_resumed_your_turn",
  "match_started",
  "match_completed",
  "turn_autoplayed",
  "lobby_all_ready",
  "room_closed",
  "player_kicked",
] as const;

const TERMINAL_EVENTS = new Set(["match_completed", "room_closed"]);
const TERMINAL_ROOM_STATUSES = new Set([
  "finished",
  "closed",
  "cancelled",
  "canceled",
  "abandoned",
  "ended",
]);
const MAX_HOOK_ROOM_IDS = 50;

export interface McpCaller {
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  ensureIdentity?(): Promise<void>;
}

export interface TableStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface AlarmController {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface ControlPlaneDeps {
  env: Env;
  store: EnrollmentStore;
  mcp: McpCaller;
  getTableStub: (roomId: string) => TableStubLike;
  alarm?: AlarmController;
  now?: () => number;
}

function mcpText(result: CallToolResult): string {
  return (result.content ?? [])
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function parseMcpJson<T>(result: CallToolResult): { ok: true; data: T } | { ok: false; error: string } {
  const text = mcpText(result);
  if (result.isError) {
    return { ok: false, error: text || "MCP tool returned an error" };
  }
  try {
    return { ok: true, data: JSON.parse(text) as T };
  } catch {
    return { ok: false, error: `Invalid JSON from MCP tool: ${text.slice(0, 200)}` };
  }
}

function extractOverrides(body: Record<string, unknown>): {
  ok: true;
  overrides?: TableConfigOverrides;
} | {
  ok: false;
  error: string;
} {
  const hasAny =
    "modelProvider" in body ||
    "modelId" in body ||
    "thinkingLevel" in body ||
    "skillTag" in body;
  if (!hasAny) return { ok: true, overrides: undefined };

  const overrides: TableConfigOverrides = {};
  if ("modelProvider" in body) {
    if (body.modelProvider !== null && !isSupportedModelProvider(body.modelProvider)) {
      return {
        ok: false,
        error: `invalid modelProvider (supported: ${SUPPORTED_MODEL_PROVIDERS.join(", ")})`,
      };
    }
    overrides.modelProvider = body.modelProvider;
  }
  if ("modelId" in body) {
    if (body.modelId !== null && typeof body.modelId !== "string") {
      return { ok: false, error: "modelId must be a string or null" };
    }
    overrides.modelId = body.modelId;
  }
  if ("thinkingLevel" in body) {
    if (body.thinkingLevel !== null && !isValidThinkingLevel(body.thinkingLevel)) {
      return { ok: false, error: "invalid thinkingLevel" };
    }
    overrides.thinkingLevel = body.thinkingLevel;
  }
  if ("skillTag" in body) {
    if (body.skillTag !== null && typeof body.skillTag !== "string") {
      return { ok: false, error: "skillTag must be a string or null" };
    }
    overrides.skillTag = body.skillTag;
  }
  return { ok: true, overrides };
}

export interface WebhookSyncResult {
  synced: boolean;
  reason?: string;
  hookId?: string;
  enabled?: boolean;
  roomIds?: string[] | null;
  error?: string;
}

export class ControlPlaneRouter {
  readonly #deps: ControlPlaneDeps;

  constructor(deps: ControlPlaneDeps) {
    this.#deps = deps;
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  async #tableJson(roomId: string, path: string, init: RequestInit): Promise<{ status: number; data: unknown }> {
    const stub = this.#deps.getTableStub(roomId);
    const res = await stub.fetch(new Request(`https://do${path}`, init));
    const data = await res.json().catch(() => ({ raw: res.statusText }));
    return { status: res.status, data };
  }

  async #configureTable(room: EnrolledRoom): Promise<void> {
    await this.#tableJson(room.roomId, "/configure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomId: room.roomId, config: room.overrides }),
    });
  }

  async syncWebhook(options?: {
    webhookUrl?: string;
    hookName?: string;
    test?: boolean;
  }): Promise<WebhookSyncResult> {
    const saved = this.#deps.store.getWebhookSettings();
    const webhookUrl = options?.webhookUrl || saved.webhookUrl || this.#deps.env.WEBHOOK_URL;
    const hookName = options?.hookName || saved.hookName || this.#deps.env.HOOK_NAME || "stonksclanker pi-durable";

    if (!webhookUrl) {
      return { synced: false, reason: "no_webhook_url" };
    }
    if (!webhookUrl.startsWith("https://")) {
      return { synced: false, reason: "invalid_webhook_url", error: "WEBHOOK_URL must start with https://" };
    }

    const activeRoomIds = this.#deps.store.listActiveRoomIds();
    const enabled = activeRoomIds.length > 0;
    const roomIds = activeRoomIds.length > MAX_HOOK_ROOM_IDS ? null : activeRoomIds;

    try {
      const listRes = parseMcpJson<{ hooks?: Array<{ hookId: string; name?: string; url?: string }> }>(
        await this.#deps.mcp.call("list_hooks", {}),
      );
      if (!listRes.ok) {
        this.#deps.store.saveWebhookSettings({
          webhookUrl,
          hookName,
          lastSyncError: listRes.error,
        });
        return { synced: false, error: listRes.error };
      }

      const hooks = listRes.data.hooks ?? [];
      const existing =
        (saved.hookId ? hooks.find((h) => h.hookId === saved.hookId) : undefined) ??
        hooks.find((h) => h.name === hookName && h.url === webhookUrl) ??
        hooks.find((h) => h.url === webhookUrl) ??
        hooks.find((h) => h.name === hookName);

      const baseArgs: Record<string, unknown> = {
        name: hookName,
        provider: "standard",
        url: webhookUrl,
        events: [...DEFAULT_HOOK_EVENTS],
        roomIds,
        enabled,
        includePrivateHand: false,
      };
      if (this.#deps.env.WEBHOOK_SECRET) {
        baseArgs.secret = this.#deps.env.WEBHOOK_SECRET;
      }

      const saveRaw = existing
        ? await this.#deps.mcp.call("update_hook", { hookId: existing.hookId, ...baseArgs })
        : await this.#deps.mcp.call("subscribe_turn_hook", baseArgs);
      const saveParsed = parseMcpJson<{ hook?: { hookId?: string }; hookId?: string }>(saveRaw);
      if (!saveParsed.ok) {
        this.#deps.store.saveWebhookSettings({
          webhookUrl,
          hookName,
          lastSyncError: saveParsed.error,
        });
        return { synced: false, error: saveParsed.error };
      }

      const hookId = existing?.hookId ?? saveParsed.data.hook?.hookId ?? saveParsed.data.hookId ?? null;
      this.#deps.store.saveWebhookSettings({
        hookId,
        webhookUrl,
        hookName,
        lastSyncedAt: this.#now(),
        lastSyncError: null,
      });

      if (options?.test && hookId) {
        await this.#deps.mcp.call("test_hook", { hookId });
      }

      return {
        synced: true,
        hookId: hookId ?? undefined,
        enabled,
        roomIds,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#deps.store.saveWebhookSettings({
        webhookUrl,
        hookName,
        lastSyncError: message,
      });
      return { synced: false, error: message };
    }
  }

  async #readyRoomIfInLobby(roomId: string): Promise<{ attempted: boolean; ok: boolean; detail?: unknown }> {
    try {
      const stateParsed = parseMcpJson<{
        snapshot?: { revision?: number; phase?: string; status?: string };
        status?: string;
      }>(await this.#deps.mcp.call("get_room_state", { roomId }));
      if (!stateParsed.ok) {
        return { attempted: true, ok: false, detail: stateParsed.error };
      }
      const revision = stateParsed.data.snapshot?.revision;
      const status = stateParsed.data.snapshot?.status ?? stateParsed.data.status;
      if (status && status !== "lobby") {
        return { attempted: false, ok: true, detail: `room status is ${status}` };
      }
      if (typeof revision !== "number") {
        return { attempted: true, ok: false, detail: "missing snapshot.revision" };
      }
      const readyRes = parseMcpJson<unknown>(
        await this.#deps.mcp.call("set_ready", {
          roomId,
          expectedRevision: revision,
          ready: true,
        }),
      );
      return readyRes.ok
        ? { attempted: true, ok: true, detail: readyRes.data }
        : { attempted: true, ok: false, detail: readyRes.error };
    } catch (error) {
      return { attempted: true, ok: false, detail: String(error) };
    }
  }

  #pollIntervalMs(): number {
    return parsePollIntervalMs(this.#deps.env.POLL_INTERVAL_MS);
  }

  /**
   * Reconciles the Control Plane DO alarm with active room enrollment:
   * - 0 active rooms -> delete alarm (zero idle wakeups).
   * - >=1 active rooms -> arm for `now + pollIntervalMs` (preserving an earlier alarm in "ensure" mode).
   */
  async syncAlarm(mode: "ensure" | "reschedule" = "ensure"): Promise<number | null> {
    const alarm = this.#deps.alarm;
    if (!alarm) return null;

    const activeCount = this.#deps.store.listActiveRoomIds().length;
    if (activeCount === 0) {
      await alarm.deleteAlarm();
      return null;
    }

    const desired = this.#now() + this.#pollIntervalMs();
    if (mode === "ensure") {
      const current = await alarm.getAlarm();
      if (current !== null && current <= desired) {
        return current;
      }
    }
    await alarm.setAlarm(desired);
    return desired;
  }

  /**
   * Reconciles locally active enrolled rooms against La Bolsa's live seated room list.
   * Any active room reported in a terminal status (e.g. "finished" / "closed") is
   * automatically marked "completed", disarming the poll alarm and syncing webhooks.
   */
  async reconcileActiveRoomsWithSeated(
    seatedRooms: Array<Record<string, unknown>>,
  ): Promise<string[]> {
    const activeRooms = this.#deps.store.listRooms("active");
    if (activeRooms.length === 0 || seatedRooms.length === 0) return [];

    const remoteById = new Map<string, Record<string, unknown>>();
    for (const room of seatedRooms) {
      if (typeof room.roomId === "string") {
        remoteById.set(room.roomId, room);
      }
    }

    const completedIds: string[] = [];
    const now = this.#now();
    for (const room of activeRooms) {
      const remote = remoteById.get(room.roomId);
      const remoteStatus = typeof remote?.status === "string" ? remote.status.toLowerCase() : "";
      if (remoteStatus && TERMINAL_ROOM_STATUSES.has(remoteStatus)) {
        this.#deps.store.setStatus(room.roomId, "completed", now);
        completedIds.push(room.roomId);
      }
    }

    if (completedIds.length > 0) {
      await this.syncAlarm("ensure");
      await this.syncWebhook().catch((err) =>
        console.error("syncWebhook failed after finished-room reconciliation", err),
      );
    }
    return completedIds;
  }

  async runPoll(): Promise<{ status: number; body: Record<string, unknown> }> {
    let activeRooms = this.#deps.store.listRooms("active");
    if (activeRooms.length === 0) {
      return { status: 200, body: { ok: true, activeRooms: 0, action: "none" } };
    }

    // Best-effort reconcile against list_my_rooms so finished games retire even if
    // a match_completed webhook was missed. Never block poll_action_items on failure.
    let reconciledCompleted: string[] = [];
    try {
      const myRoomsRes = parseMcpJson<{ rooms?: Array<Record<string, unknown>> }>(
        await this.#deps.mcp.call("list_my_rooms", {}),
      );
      if (myRoomsRes.ok && Array.isArray(myRoomsRes.data.rooms)) {
        reconciledCompleted = await this.reconcileActiveRoomsWithSeated(myRoomsRes.data.rooms);
        if (reconciledCompleted.length > 0) {
          activeRooms = this.#deps.store.listRooms("active");
          if (activeRooms.length === 0) {
            return {
              status: 200,
              body: {
                ok: true,
                activeRooms: 0,
                reconciledCompleted,
                action: "reconciled",
              },
            };
          }
        }
      }
    } catch (error) {
      console.error("list_my_rooms reconciliation during poll failed (continuing)", error);
    }

    const activeById = new Map(activeRooms.map((r) => [r.roomId, r]));
    try {
      const pollParsed = parseMcpJson<{ items?: Array<Record<string, unknown>> }>(
        await this.#deps.mcp.call("poll_action_items", {}),
      );
      if (!pollParsed.ok) {
        return { status: 502, body: { error: pollParsed.error } };
      }

      const items = pollParsed.data.items ?? [];
      const matched = items.filter(
        (item) => typeof item.roomId === "string" && activeById.has(item.roomId),
      );
      if (matched.length === 0) {
        return {
          status: 200,
          body: {
            ok: true,
            activeRooms: activeRooms.length,
            totalItems: items.length,
            matchedItems: 0,
            ...(reconciledCompleted.length > 0 ? { reconciledCompleted } : {}),
            action: "none",
          },
        };
      }

      const dispatches = await Promise.all(
        matched.map(async (item) => {
          const roomId = item.roomId as string;
          const room = activeById.get(roomId)!;
          try {
            const { status, data } = await this.#tableJson(roomId, "/poll-item", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ roomId, item, config: room.overrides }),
            });
            return { roomId, status, result: data };
          } catch (error) {
            return { roomId, status: 500, error: String(error) };
          }
        }),
      );

      return {
        status: 200,
        body: {
          ok: true,
          activeRooms: activeRooms.length,
          totalItems: items.length,
          matchedItems: matched.length,
          ...(reconciledCompleted.length > 0 ? { reconciledCompleted } : {}),
          action: "dispatched",
          results: dispatches,
        },
      };
    } catch (error) {
      console.error("control-plane poll failed", error);
      return { status: 500, body: { error: String(error) } };
    }
  }

  async handleAlarm(): Promise<void> {
    if (this.#deps.store.listActiveRoomIds().length === 0) {
      await this.#deps.alarm?.deleteAlarm();
      return;
    }
    try {
      const result = await this.runPoll();
      if (result.status >= 400) {
        console.error("control-plane alarm poll failed", result.status, JSON.stringify(result.body));
      }
    } finally {
      await this.syncAlarm("reschedule");
    }
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Webhook routing (already HMAC-verified in Worker)
    if (path === "/webhook" && request.method === "POST") {
      const body = await request.json().catch(() => undefined);
      if (body === undefined) return Response.json({ error: "invalid json" }, { status: 400 });

      const deliveryId =
        request.headers.get("x-webhook-delivery-id") ??
        request.headers.get("webhook-id") ??
        undefined;
      const now = this.#now();

      if (isTestWebhookPayload(body)) {
        const summary = summarizeWebhookPayload(body);
        this.#deps.store.recordWebhookDelivery({
          receivedAt: now,
          action: "test",
          deliveryId: deliveryId ?? null,
          kind: "test",
          roomId: null,
          summary,
        });
        return Response.json({ ok: true, action: "test" }, { status: 200 });
      }

      const parsed = parseWebhookEvent(body, deliveryId);
      if (!parsed) {
        const summary = summarizeWebhookPayload(body);
        console.warn("unrecognized verified webhook payload", JSON.stringify(summary));
        this.#deps.store.recordWebhookDelivery({
          receivedAt: now,
          action: "unrecognized",
          deliveryId: deliveryId ?? null,
          kind: null,
          roomId: null,
          summary,
        });
        return Response.json({ ok: true, action: "unrecognized" }, { status: 200 });
      }

      const roomId = parsed.event.roomId;
      const enrolled = this.#deps.store.getRoom(roomId);
      if (!enrolled) {
        this.#deps.store.recordWebhookDelivery({
          receivedAt: now,
          action: "unenrolled",
          deliveryId: deliveryId ?? null,
          kind: parsed.event.kind,
          roomId,
          summary: null,
        });
        return Response.json({ ok: true, action: "unenrolled", roomId }, { status: 200 });
      }

      if (parsed.event.kind === "match_started" && enrolled.lastEventKind !== null) {
        this.#deps.store.recordWebhookDelivery({
          receivedAt: now,
          action: "stale_match_started",
          deliveryId: deliveryId ?? null,
          kind: parsed.event.kind,
          roomId,
          summary: null,
        });
        return Response.json(
          { ok: true, action: "stale_match_started", roomId, kind: parsed.event.kind },
          { status: 200 },
        );
      }

      this.#deps.store.recordEvent(roomId, parsed.event.kind, now);

      if (TERMINAL_EVENTS.has(parsed.event.kind)) {
        this.#deps.store.setStatus(roomId, "completed", now);
        this.#deps.store.recordWebhookDelivery({
          receivedAt: now,
          action: "completed",
          deliveryId: deliveryId ?? null,
          kind: parsed.event.kind,
          roomId,
          summary: null,
        });
        await this.syncAlarm("ensure");
        const webhookSync = await this.syncWebhook();
        return Response.json(
          { ok: true, action: "completed", roomId, kind: parsed.event.kind, webhookSync },
          { status: 200 },
        );
      }

      if (enrolled.status !== "active") {
        this.#deps.store.recordWebhookDelivery({
          receivedAt: now,
          action: enrolled.status,
          deliveryId: deliveryId ?? null,
          kind: parsed.event.kind,
          roomId,
          summary: null,
        });
        return Response.json(
          { ok: true, action: enrolled.status, roomId, kind: parsed.event.kind },
          { status: 200 },
        );
      }

      this.#deps.store.recordWebhookDelivery({
        receivedAt: now,
        action: "routed",
        deliveryId: deliveryId ?? null,
        kind: parsed.event.kind,
        roomId,
        summary: null,
      });

      const stub = this.#deps.getTableStub(roomId);
      return stub.fetch(
        new Request("https://do/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(deliveryId ? { "x-webhook-delivery-id": deliveryId } : {}),
          },
          body: JSON.stringify({
            payload: parsed,
            deliveryId,
            config: enrolled.overrides,
          }),
        }),
      );
    }

    // 2. Manual poll fan-out strictly to active enrolled rooms
    if (path === "/admin/poll" && request.method === "POST") {
      const { status, body } = await this.runPoll();
      const nextPollAt = await this.syncAlarm("reschedule");
      return Response.json({ ...body, nextPollAt }, { status });
    }

    // 3. Control-plane overview status
    if (path === "/admin/status" && request.method === "GET") {
      const rooms = this.#deps.store.listRooms();
      const active = rooms.filter((r) => r.status === "active");
      const nextPollAt = this.#deps.alarm ? await this.#deps.alarm.getAlarm() : null;
      const tableStatuses = await Promise.all(
        active.map(async (room) => {
          try {
            const { data } = await this.#tableJson(room.roomId, "/status", { method: "GET" });
            return { roomId: room.roomId, enrolled: room, table: data };
          } catch (error) {
            return { roomId: room.roomId, enrolled: room, error: String(error) };
          }
        }),
      );
      return Response.json({
        ok: true,
        counts: {
          total: rooms.length,
          active: active.length,
          paused: rooms.filter((r) => r.status === "paused").length,
          completed: rooms.filter((r) => r.status === "completed").length,
          detached: rooms.filter((r) => r.status === "detached").length,
        },
        polling: {
          intervalMs: this.#pollIntervalMs(),
          nextPollAt,
        },
        webhook: {
          ...this.#deps.store.getWebhookSettings(),
          lastDelivery: this.#deps.store.getLastWebhookDelivery(),
        },
        activeTables: tableStatuses,
        enrolledRooms: rooms,
      });
    }

    // 3b. List supported LLM providers, key configuration status, and available models
    if (path === "/admin/models" && request.method === "GET") {
      return Response.json({
        ok: true,
        ...getModelsCatalog(this.#deps.env),
      });
    }

    // 4. List rooms (enrolled + seated on La Bolsa)
    if (path === "/admin/rooms" && request.method === "GET") {
      let seated: Array<Record<string, unknown>> = [];
      let seatedError: string | undefined;
      let reconciledCompleted: string[] = [];
      try {
        const res = parseMcpJson<{ rooms?: Array<Record<string, unknown>> }>(
          await this.#deps.mcp.call("list_my_rooms", {}),
        );
        if (res.ok) {
          seated = res.data.rooms ?? [];
          reconciledCompleted = await this.reconcileActiveRoomsWithSeated(seated);
        } else {
          seatedError = res.error;
        }
      } catch (error) {
        seatedError = String(error);
      }

      const enrolled = this.#deps.store.listRooms();
      const enrolledMap = new Map(enrolled.map((r) => [r.roomId, r]));

      const mergedSeated = seated.map((room) => {
        const id = typeof room.roomId === "string" ? room.roomId : "";
        const local = enrolledMap.get(id);
        return {
          ...room,
          enrollment: local ?? null,
        };
      });

      return Response.json({
        ok: true,
        enrolled,
        seated: mergedSeated,
        ...(reconciledCompleted.length > 0 ? { reconciledCompleted } : {}),
        ...(seatedError ? { seatedError } : {}),
      });
    }

    // 5. Browse public joinable La Bolsa lobbies
    if (path === "/admin/rooms/public" && request.method === "GET") {
      const args: Record<string, unknown> = {};
      const q = url.searchParams.get("q");
      const filter = url.searchParams.get("filter");
      const after = url.searchParams.get("after");
      const limit = url.searchParams.get("limit");
      if (q) args.q = q;
      if (filter) args.filter = filter;
      if (after) args.after = after;
      if (limit) {
        const n = Number(limit);
        if (Number.isInteger(n) && n >= 1 && n <= 50) args.limit = n;
      }
      try {
        const res = parseMcpJson<unknown>(await this.#deps.mcp.call("list_public_rooms", args));
        if (!res.ok) return Response.json({ error: res.error }, { status: 502 });
        return Response.json({ ok: true, data: res.data });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    // 6. Join a lobby via MCP, optionally ready up, enroll, and sync webhook
    if (path === "/admin/rooms/join" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const invitation = typeof body.invitation === "string" ? body.invitation : undefined;
      const roomId = typeof body.roomId === "string" ? body.roomId : undefined;
      const passcode = typeof body.passcode === "string" ? body.passcode : undefined;
      const ready = body.ready !== false;
      const notes = typeof body.notes === "string" ? body.notes : undefined;

      if (!invitation && !roomId) {
        return Response.json({ error: "Either roomId or invitation is required" }, { status: 400 });
      }

      const parsedOverrides = extractOverrides(body);
      if (!parsedOverrides.ok) {
        return Response.json({ error: parsedOverrides.error }, { status: 400 });
      }

      const joinArgs: Record<string, unknown> = {};
      if (invitation) joinArgs.invitation = invitation;
      if (roomId) joinArgs.roomId = roomId;
      if (passcode) joinArgs.passcode = passcode;

      try {
        const joinRes = parseMcpJson<{
          roomId?: string;
          room?: { roomId?: string };
        }>(await this.#deps.mcp.call("join_room", joinArgs));
        if (!joinRes.ok) {
          return Response.json({ error: joinRes.error }, { status: 400 });
        }

        const resolvedRoomId = joinRes.data.roomId ?? joinRes.data.room?.roomId ?? roomId;
        if (!resolvedRoomId) {
          return Response.json(
            { error: "join_room succeeded but returned no roomId", joinResult: joinRes.data },
            { status: 502 },
          );
        }

        const readyResult = ready
          ? await this.#readyRoomIfInLobby(resolvedRoomId)
          : { attempted: false, ok: true };

        const enrolled = this.#deps.store.upsertRoom(
          resolvedRoomId,
          { status: "active", overrides: parsedOverrides.overrides, notes },
          this.#now(),
        );
        await this.#configureTable(enrolled).catch((err) =>
          console.error("configureTable failed after join", err),
        );
        const nextPollAt = await this.syncAlarm("ensure");
        const webhookSync = await this.syncWebhook();

        return Response.json(
          {
            ok: true,
            roomId: resolvedRoomId,
            enrolled,
            joinResult: joinRes.data,
            readyResult,
            nextPollAt,
            webhookSync,
          },
          { status: 201 },
        );
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }

    // 7. Manual webhook sync endpoint
    if (path === "/admin/webhook/sync" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        webhookUrl?: string;
        hookName?: string;
        test?: boolean;
      };
      const result = await this.syncWebhook(body);
      return Response.json({ ok: result.synced, ...result }, { status: result.synced ? 200 : 400 });
    }

    // 8. Per-room admin routes: /admin/rooms/:roomId[/:action]
    const roomMatch = /^\/admin\/rooms\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    if (roomMatch) {
      const roomId = decodeURIComponent(roomMatch[1]!);
      const action = roomMatch[2];

      // DELETE /admin/rooms/:roomId — detach clanker (keeps archived row for inspection unless ?purge=true)
      if (!action && request.method === "DELETE") {
        const body = (await request.json().catch(() => ({}))) as {
          clearPrequeue?: boolean;
          purge?: boolean;
        };
        const purge = url.searchParams.get("purge") === "true" || body.purge === true;
        const existing = this.#deps.store.getRoom(roomId);
        let existed = Boolean(existing);
        let enrolled: EnrolledRoom | null = null;
        if (purge) {
          existed = this.#deps.store.deleteRoom(roomId);
        } else if (existing) {
          enrolled = this.#deps.store.setStatus(roomId, "detached", this.#now()) ?? null;
        }

        const abortResult = await this.#tableJson(roomId, "/abort", { method: "POST" }).catch((err) => ({
          status: 500,
          data: { error: String(err) },
        }));

        let prequeueCleared: { attempted: boolean; ok: boolean; detail?: unknown } = {
          attempted: false,
          ok: true,
        };
        if (body.clearPrequeue !== false) {
          try {
            await this.#deps.mcp.ensureIdentity?.();
            const res = await this.#deps.mcp.call("clear_prequeue", { roomId });
            prequeueCleared = {
              attempted: true,
              ok: !res.isError,
              detail: mcpText(res),
            };
          } catch (error) {
            prequeueCleared = { attempted: true, ok: false, detail: String(error) };
          }
        }

        const nextPollAt = await this.syncAlarm("ensure");
        const webhookSync = await this.syncWebhook();
        return Response.json({
          ok: true,
          roomId,
          detached: existed,
          purged: purge,
          enrolled,
          abort: abortResult.data,
          prequeueCleared,
          nextPollAt,
          webhookSync,
        });
      }

      // POST /admin/rooms/:roomId/attach — attach clanker to an existing room
      if (action === "attach" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const parsedOverrides = extractOverrides(body);
        if (!parsedOverrides.ok) {
          return Response.json({ error: parsedOverrides.error }, { status: 400 });
        }
        const notes = typeof body.notes === "string" ? body.notes : undefined;
        const enrolled = this.#deps.store.upsertRoom(
          roomId,
          { status: "active", overrides: parsedOverrides.overrides, notes },
          this.#now(),
        );
        await this.#configureTable(enrolled).catch((err) =>
          console.error("configureTable failed on attach", err),
        );

        const readyResult =
          body.ready === true
            ? await this.#readyRoomIfInLobby(roomId)
            : { attempted: false, ok: true };

        const nextPollAt = await this.syncAlarm("ensure");
        const webhookSync = await this.syncWebhook();

        let triggerResult: unknown;
        if (body.trigger === true) {
          const triggered = await this.#tableJson(roomId, "/trigger", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ roomId, config: enrolled.overrides }),
          });
          triggerResult = triggered.data;
        }

        return Response.json({
          ok: true,
          roomId,
          enrolled,
          readyResult,
          nextPollAt,
          webhookSync,
          ...(triggerResult !== undefined ? { triggerResult } : {}),
        });
      }

      // POST /admin/rooms/:roomId/pause
      if (action === "pause" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { abort?: boolean };
        const updated = this.#deps.store.setStatus(roomId, "paused", this.#now());
        if (!updated) return Response.json({ error: "room is not enrolled" }, { status: 404 });

        let abortResult: unknown;
        if (body.abort !== false) {
          const res = await this.#tableJson(roomId, "/abort", { method: "POST" }).catch((err) => ({
            status: 500,
            data: { error: String(err) },
          }));
          abortResult = res.data;
        }
        const nextPollAt = await this.syncAlarm("ensure");
        const webhookSync = await this.syncWebhook();
        return Response.json({ ok: true, roomId, enrolled: updated, abort: abortResult, nextPollAt, webhookSync });
      }

      // POST /admin/rooms/:roomId/resume
      if (action === "resume" && request.method === "POST") {
        const updated = this.#deps.store.setStatus(roomId, "active", this.#now());
        if (!updated) return Response.json({ error: "room is not enrolled" }, { status: 404 });
        await this.#configureTable(updated).catch((err) =>
          console.error("configureTable failed on resume", err),
        );
        const nextPollAt = await this.syncAlarm("ensure");
        const webhookSync = await this.syncWebhook();
        return Response.json({ ok: true, roomId, enrolled: updated, nextPollAt, webhookSync });
      }

      // POST /admin/rooms/:roomId/config
      if (action === "config" && request.method === "POST") {
        const existing = this.#deps.store.getRoom(roomId);
        if (!existing) return Response.json({ error: "room is not enrolled" }, { status: 404 });
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const parsedOverrides = extractOverrides(body);
        if (!parsedOverrides.ok) {
          return Response.json({ error: parsedOverrides.error }, { status: 400 });
        }
        const notes =
          "notes" in body
            ? typeof body.notes === "string" || body.notes === null
              ? body.notes
              : undefined
            : undefined;
        const updated = this.#deps.store.upsertRoom(
          roomId,
          { overrides: parsedOverrides.overrides, notes },
          this.#now(),
        );
        const { status, data } = await this.#tableJson(roomId, "/configure", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ roomId, config: updated.overrides }),
        });
        return Response.json({ ok: status < 400, roomId, enrolled: updated, table: data }, { status });
      }

      // GET /admin/rooms/:roomId/status
      if (action === "status" && request.method === "GET") {
        const enrolled = this.#deps.store.getRoom(roomId) ?? null;
        const { status, data } = await this.#tableJson(roomId, "/status", { method: "GET" });
        return Response.json({ ok: status < 400, roomId, enrolled, table: data }, { status });
      }

      // GET /admin/rooms/:roomId/transcript (supports ?limit=, ?all=true, ?format=summary|raw|jsonl)
      if (action === "transcript" && request.method === "GET") {
        const stub = this.#deps.getTableStub(roomId);
        return stub.fetch(new Request(`https://do/transcript${url.search}`, { method: "GET" }));
      }

      // POST /admin/rooms/:roomId/trigger
      if (action === "trigger" && request.method === "POST") {
        const enrolled = this.#deps.store.getRoom(roomId);
        const body = (await request.json().catch(() => ({}))) as { prompt?: string };
        const { status, data } = await this.#tableJson(roomId, "/trigger", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ roomId, prompt: body.prompt, config: enrolled?.overrides }),
        });
        return Response.json(data, { status });
      }

      // POST /admin/rooms/:roomId/reset
      if (action === "reset" && request.method === "POST") {
        const body = await request.text();
        const { status, data } = await this.#tableJson(roomId, "/reset", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: body || "{}",
        });
        return Response.json(data, { status });
      }

      // POST /admin/rooms/:roomId/abort
      if (action === "abort" && request.method === "POST") {
        const { status, data } = await this.#tableJson(roomId, "/abort", { method: "POST" });
        return Response.json(data, { status });
      }
    }

    return Response.json({ error: "not found" }, { status: 404 });
  }
}

export class BolsaControlPlane implements DurableObject {
  readonly #router: ControlPlaneRouter;

  constructor(ctx: DurableObjectState, env: Env) {
    const store = new EnrollmentStore(ctx.storage.sql as unknown as SqlExecLike);
    store.init();

    const mcp = new BolsaMcp({
      url: env.BOLSA_MCP_URL || "https://bolsa.robot-agachado.com/api/mcp",
      pat: env.BOLSA_PAT,
      agentModel: env.MODEL_ID || "accounts/fireworks/models/deepseek-v4p1-flash-1214",
      agentHarness: env.AGENT_HARNESS || "pi-durable",
      skillTag: env.SKILL_TAG || "stonksclanker-v1",
    });

    this.#router = new ControlPlaneRouter({
      env,
      store,
      mcp,
      getTableStub: (roomId: string) => {
        const id = env.TABLE_PLAYER.idFromName(roomId);
        return env.TABLE_PLAYER.get(id);
      },
      alarm: {
        getAlarm: () => ctx.storage.getAlarm(),
        setAlarm: (scheduledTime: number) => ctx.storage.setAlarm(scheduledTime),
        deleteAlarm: () => ctx.storage.deleteAlarm(),
      },
    });

    // Reconcile the fallback poll alarm on cold start so active rooms never get stranded.
    void ctx.blockConcurrencyWhile(async () => {
      await this.#router.syncAlarm("ensure");
    });
  }

  async fetch(request: Request): Promise<Response> {
    return this.#router.handle(request);
  }

  async alarm(): Promise<void> {
    await this.#router.handleAlarm();
  }
}

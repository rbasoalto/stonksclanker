import { DatabaseSync } from "node:sqlite";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import { describe, expect, it, vi } from "vitest";
import { ControlPlaneRouter, type McpCaller, type TableStubLike } from "../src/control-plane.js";
import { EnrollmentStore, type SqlExecLike } from "../src/enrollment-store.js";
import type { Env } from "../src/env.js";

function createSqliteAdapter(): SqlExecLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec<T extends Record<string, unknown> = Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const stmt = db.prepare(query);
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith("SELECT")) {
        const rows = stmt.all(...(bindings as never[])) as T[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
}

function mcpOk(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    CONTROL_PLANE: {} as DurableObjectNamespace,
    TABLE_PLAYER: {} as DurableObjectNamespace,
    BOLSA_PAT: "lb_pat_test",
    FIREWORKS_API_KEY: "fw_test",
    BOLSA_MCP_URL: "https://bolsa.robot-agachado.com/api/mcp",
    MODEL_PROVIDER: "fireworks",
    MODEL_ID: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
    THINKING_LEVEL: "low",
    AGENT_HARNESS: "pi-durable",
    SKILL_TAG: "stonksclanker-v1",
    WEBHOOK_SECRET: "whsec_dGVzdA==",
    ADMIN_TOKEN: "admin-secret",
    WEBHOOK_URL: "https://stonks.example/webhook",
    HOOK_NAME: "stonksclanker pi-durable",
    ...overrides,
  };
}

function createHarness(envOverrides: Partial<Env> = {}) {
  const store = new EnrollmentStore(createSqliteAdapter());
  store.init();

  const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tableRequests: Array<{ roomId: string; method: string; path: string; body: unknown }> = [];
  let hooks: Array<{ hookId: string; name: string; url: string; roomIds: string[] | null; enabled: boolean }> = [];
  let pollItems: Array<Record<string, unknown>> = [];
  let seatedRooms: Array<Record<string, unknown>> = [];

  const ensureIdentity = vi.fn(async () => {});
  const mcp: McpCaller = {
    ensureIdentity,
    async call(name, args) {
      mcpCalls.push({ name, args });
      if (name === "list_hooks") return mcpOk({ hooks });
      if (name === "subscribe_turn_hook") {
        const hook = {
          hookId: "hook_1",
          name: String(args.name),
          url: String(args.url),
          roomIds: (args.roomIds as string[] | null) ?? null,
          enabled: Boolean(args.enabled),
        };
        hooks = [hook];
        return mcpOk({ hook });
      }
      if (name === "update_hook") {
        const hook = {
          hookId: String(args.hookId),
          name: String(args.name),
          url: String(args.url),
          roomIds: (args.roomIds as string[] | null) ?? null,
          enabled: Boolean(args.enabled),
        };
        hooks = [hook];
        return mcpOk({ hook });
      }
      if (name === "join_room") {
        return mcpOk({ roomId: args.roomId ?? "room-from-invite", joined: true });
      }
      if (name === "get_room_state") {
        return mcpOk({ snapshot: { revision: 4, status: "lobby" } });
      }
      if (name === "set_ready") {
        return mcpOk({ ready: true, revision: 5 });
      }
      if (name === "clear_prequeue") {
        return mcpOk({ cleared: true });
      }
      if (name === "poll_action_items") {
        return mcpOk({ items: pollItems });
      }
      if (name === "list_my_rooms") {
        return mcpOk({ rooms: seatedRooms });
      }
      return mcpOk({ ok: true });
    },
  };

  const getTableStub = (roomId: string): TableStubLike => ({
    async fetch(request: Request) {
      const url = new URL(request.url);
      const raw = request.method !== "GET" ? await request.text() : "";
      const body = raw ? JSON.parse(raw) : undefined;
      tableRequests.push({ roomId, method: request.method, path: url.pathname, body });
      if (url.pathname === "/status") {
        return Response.json({ ok: true, roomId, inboxCount: 0, mcpConnected: true });
      }
      if (url.pathname === "/transcript") {
        if (url.searchParams.get("format") === "jsonl") {
          return new Response('{"id":"1","kind":"pi.assistant"}\n', {
            status: 200,
            headers: {
              "content-type": "application/x-ndjson; charset=utf-8",
              "content-disposition": `attachment; filename="stonksclanker-${roomId}-transcript.jsonl"`,
            },
          });
        }
        return Response.json({
          ok: true,
          roomId,
          entries: [{ id: "1", kind: "pi.assistant", role: "assistant", text: "Simulated turn" }],
        });
      }
      if (url.pathname === "/abort") {
        return Response.json({ ok: true, roomId, action: "aborted" });
      }
      return Response.json({ ok: true, roomId, path: url.pathname }, { status: 202 });
    },
  });

  let now = 1_700_000_000_000;
  let scheduledAlarm: number | null = null;
  let deleteAlarmCalls = 0;
  let setAlarmCalls = 0;
  const router = new ControlPlaneRouter({
    env: makeEnv(envOverrides),
    store,
    mcp,
    getTableStub,
    alarm: {
      async getAlarm() {
        return scheduledAlarm;
      },
      async setAlarm(at: number) {
        setAlarmCalls += 1;
        scheduledAlarm = at;
      },
      async deleteAlarm() {
        deleteAlarmCalls += 1;
        scheduledAlarm = null;
      },
    },
    now: () => now,
  });

  return {
    store,
    router,
    mcpCalls,
    ensureIdentity,
    tableRequests,
    setPollItems: (items: Array<Record<string, unknown>>) => {
      pollItems = items;
    },
    setSeatedRooms: (rooms: Array<Record<string, unknown>>) => {
      seatedRooms = rooms;
    },
    getHooks: () => hooks,
    getAlarm: () => scheduledAlarm,
    getAlarmStats: () => ({ setAlarmCalls, deleteAlarmCalls }),
    now: () => now,
    advanceTime: (ms: number) => {
      now += ms;
    },
  };
}

describe("BolsaControlPlane routing, enrollment, and webhook/poll filtering", () => {
  it("joins a lobby, readies up, enrolls room, configures TablePlayer, and syncs webhook roomIds", async () => {
    const h = createHarness();
    const res = await h.router.handle(
      new Request("https://do/admin/rooms/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          roomId: "room-a",
          thinkingLevel: "high",
          notes: "async tournament",
        }),
      }),
    );

    expect(res.status).toBe(201);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.roomId).toBe("room-a");

    const enrolled = h.store.getRoom("room-a");
    expect(enrolled?.status).toBe("active");
    expect(enrolled?.overrides.thinkingLevel).toBe("high");
    expect(enrolled?.notes).toBe("async tournament");

    expect(h.mcpCalls.map((c) => c.name)).toEqual([
      "join_room",
      "get_room_state",
      "set_ready",
      "list_hooks",
      "subscribe_turn_hook",
    ]);
    expect(h.getHooks()[0]?.roomIds).toEqual(["room-a"]);
    expect(h.getHooks()[0]?.enabled).toBe(true);
    expect(h.tableRequests).toContainEqual(
      expect.objectContaining({ roomId: "room-a", path: "/configure" }),
    );
  });

  it("ignores webhooks for unenrolled or paused rooms and routes active rooms to their TablePlayer DO", async () => {
    const h = createHarness();
    const webhookPayload = (roomId: string, kind = "your_turn") => ({
      protocolVersion: 1,
      event: {
        seq: 1,
        eventId: `evt_${roomId}_${kind}`,
        roomId,
        atMs: 1_700_000_000_000,
        kind,
        actorPlayerId: null,
        actorName: null,
        automated: false,
        summary: "Your turn",
        payload: {},
      },
    });

    // Unenrolled room is ignored without touching any TablePlayer
    const rUnenrolled = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-delivery-id": "msg_1" },
        body: JSON.stringify(webhookPayload("room-other")),
      }),
    );
    expect(rUnenrolled.status).toBe(200);
    expect(await rUnenrolled.json()).toMatchObject({ ok: true, action: "unenrolled" });
    expect(h.tableRequests).toHaveLength(0);

    // Attach room-a
    await h.router.handle(
      new Request("https://do/admin/rooms/room-a/attach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: "custom/model" }),
      }),
    );
    h.tableRequests.length = 0;

    // Active room forwards to room-a's TablePlayer with overrides & deliveryId
    const rActive = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-delivery-id": "msg_2" },
        body: JSON.stringify(webhookPayload("room-a")),
      }),
    );
    expect(rActive.status).toBe(202);
    expect(h.tableRequests).toHaveLength(1);
    expect(h.tableRequests[0]).toMatchObject({
      roomId: "room-a",
      path: "/webhook",
      body: { deliveryId: "msg_2", config: { modelId: "custom/model" } },
    });

    // Pause room-a -> aborts TablePlayer and stops routing webhooks
    await h.router.handle(new Request("https://do/admin/rooms/room-a/pause", { method: "POST" }));
    h.tableRequests.length = 0;

    const rPaused = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(webhookPayload("room-a")),
      }),
    );
    expect(rPaused.status).toBe(200);
    expect(await rPaused.json()).toMatchObject({ ok: true, action: "paused" });
    expect(h.tableRequests).toHaveLength(0);

    // Resume and send match_completed -> marks completed, disables webhook, does not wake LLM
    await h.router.handle(new Request("https://do/admin/rooms/room-a/resume", { method: "POST" }));
    h.tableRequests.length = 0;

    const rDone = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(webhookPayload("room-a", "match_completed")),
      }),
    );
    expect(rDone.status).toBe(200);
    expect(await rDone.json()).toMatchObject({ ok: true, action: "completed" });
    expect(h.store.getRoom("room-a")?.status).toBe("completed");
    expect(h.getHooks()[0]?.enabled).toBe(false);
    expect(h.getHooks()[0]?.roomIds).toEqual([]);
    expect(h.tableRequests).toHaveLength(0);
  });

  it("filters /admin/poll items strictly to active enrolled rooms and skips MCP when none active", async () => {
    const h = createHarness();
    h.setPollItems([
      { roomId: "room-a", kind: "your_turn", revision: 10 },
      { roomId: "room-human", kind: "your_turn", revision: 4 },
      { roomId: "room-paused", kind: "your_turn", revision: 7 },
    ]);

    // No active rooms -> skips poll_action_items completely
    const rEmpty = await h.router.handle(new Request("https://do/admin/poll", { method: "POST" }));
    expect(await rEmpty.json()).toMatchObject({ ok: true, activeRooms: 0, action: "none" });
    expect(h.mcpCalls).toHaveLength(0);

    // Enroll room-a (active) and room-paused (paused)
    h.store.upsertRoom("room-a", { status: "active" });
    h.store.upsertRoom("room-paused", { status: "paused" });

    const rPoll = await h.router.handle(new Request("https://do/admin/poll", { method: "POST" }));
    const data = (await rPoll.json()) as Record<string, unknown>;
    expect(data).toMatchObject({
      ok: true,
      activeRooms: 1,
      totalItems: 3,
      matchedItems: 1,
      action: "dispatched",
    });
    expect(h.tableRequests).toHaveLength(1);
    expect(h.tableRequests[0]).toMatchObject({
      roomId: "room-a",
      path: "/poll-item",
    });
  });

  it("detaches a room into archived detached status (and purges row only when purge=true)", async () => {
    const h = createHarness();
    await h.router.handle(
      new Request("https://do/admin/rooms/room-a/attach", { method: "POST" }),
    );
    h.mcpCalls.length = 0;
    h.tableRequests.length = 0;

    const rDel = await h.router.handle(
      new Request("https://do/admin/rooms/room-a", { method: "DELETE" }),
    );
    expect(rDel.status).toBe(200);
    expect(await rDel.json()).toMatchObject({
      ok: true,
      roomId: "room-a",
      detached: true,
      purged: false,
      prequeueCleared: { attempted: true, ok: true },
    });
    // Row stays archived as "detached" so transcripts remain inspectable in UI
    expect(h.store.getRoom("room-a")?.status).toBe("detached");
    expect(h.ensureIdentity).toHaveBeenCalledTimes(1);
    expect(h.mcpCalls.map((c) => c.name)).toContain("clear_prequeue");
    expect(h.tableRequests).toContainEqual(
      expect.objectContaining({ roomId: "room-a", path: "/abort" }),
    );
    expect(h.getHooks()[0]?.enabled).toBe(false);
    expect(h.getHooks()[0]?.roomIds).toEqual([]);

    // Explicit ?purge=true deletes the Control Plane row
    const rPurge = await h.router.handle(
      new Request("https://do/admin/rooms/room-a?purge=true", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clearPrequeue: false }),
      }),
    );
    expect(rPurge.status).toBe(200);
    expect(await rPurge.json()).toMatchObject({ ok: true, purged: true });
    expect(h.store.getRoom("room-a")).toBeUndefined();
  });

  it("merges local enrollment status with list_my_rooms and reconciles finished rooms in GET /admin/rooms", async () => {
    const h = createHarness();
    await h.router.handle(new Request("https://do/admin/rooms/room-a/attach", { method: "POST" }));
    await h.router.handle(new Request("https://do/admin/rooms/room-done/attach", { method: "POST" }));
    h.setSeatedRooms([
      { roomId: "room-a", name: "Clanker Table", status: "playing" },
      { roomId: "room-done", name: "Finished Table", status: "finished" },
      { roomId: "room-b", name: "Manual Table", status: "playing" },
    ]);

    const res = await h.router.handle(new Request("https://do/admin/rooms", { method: "GET" }));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      seated: Array<{ roomId: string; enrollment: { status: string } | null }>;
      reconciledCompleted?: string[];
    };
    expect(data.reconciledCompleted).toEqual(["room-done"]);
    expect(data.seated.find((r) => r.roomId === "room-a")?.enrollment?.status).toBe("active");
    expect(data.seated.find((r) => r.roomId === "room-done")?.enrollment?.status).toBe("completed");
    expect(data.seated.find((r) => r.roomId === "room-b")?.enrollment).toBeNull();
    expect(h.getHooks()[0]?.roomIds).toEqual(["room-a"]);
  });

  it("auto-completes finished rooms during handleAlarm() and disarms the 2-min poll alarm", async () => {
    const h = createHarness({ POLL_INTERVAL_MS: "120000" });
    await h.router.handle(new Request("https://do/admin/rooms/room-a/attach", { method: "POST" }));
    expect(h.getAlarm()).toBe(h.now() + 120_000);
    expect(h.getHooks()[0]?.enabled).toBe(true);

    // Match finishes on La Bolsa without delivering a match_completed webhook
    h.setSeatedRooms([{ roomId: "room-a", name: "Done Match", status: "finished" }]);
    h.mcpCalls.length = 0;

    h.advanceTime(120_000);
    await h.router.handleAlarm();

    expect(h.store.getRoom("room-a")?.status).toBe("completed");
    expect(h.getAlarm()).toBeNull();
    expect(h.getHooks()[0]?.enabled).toBe(false);
    expect(h.getHooks()[0]?.roomIds).toEqual([]);
    // Skipped poll_action_items since 0 active rooms remained after reconciliation
    expect(h.mcpCalls.map((c) => c.name)).not.toContain("poll_action_items");
  });

  it("arms the DO alarm only while active rooms exist and deletes it when idle", async () => {
    const h = createHarness({ POLL_INTERVAL_MS: "60000" });

    // Idle start: syncAlarm keeps alarm deleted
    expect(await h.router.syncAlarm("ensure")).toBeNull();
    expect(h.getAlarm()).toBeNull();

    // Attaching first room arms alarm at now + 60s
    const t0 = h.now();
    await h.router.handle(new Request("https://do/admin/rooms/room-a/attach", { method: "POST" }));
    expect(h.getAlarm()).toBe(t0 + 60_000);

    // Status exposes polling schedule
    const statusRes = await h.router.handle(new Request("https://do/admin/status", { method: "GET" }));
    expect(await statusRes.json()).toMatchObject({
      ok: true,
      polling: { intervalMs: 60_000, nextPollAt: t0 + 60_000 },
    });

    // Attaching second room 20s later preserves the earlier alarm
    h.advanceTime(20_000);
    await h.router.handle(new Request("https://do/admin/rooms/room-b/attach", { method: "POST" }));
    expect(h.getAlarm()).toBe(t0 + 60_000);

    // Firing alarm polls active rooms and reschedules for now + 60s
    h.advanceTime(40_000); // now = t0 + 60_000
    h.setPollItems([{ roomId: "room-a", kind: "your_turn", revision: 2 }]);
    h.tableRequests.length = 0;
    await h.router.handleAlarm();
    expect(h.tableRequests).toContainEqual(expect.objectContaining({ roomId: "room-a", path: "/poll-item" }));
    expect(h.getAlarm()).toBe(h.now() + 60_000);

    // Pausing one room keeps alarm armed because room-b is still active
    await h.router.handle(new Request("https://do/admin/rooms/room-a/pause", { method: "POST" }));
    expect(h.getAlarm()).toBe(h.now() + 60_000);

    // Detaching last active room deletes the alarm -> zero idle wakeups
    await h.router.handle(new Request("https://do/admin/rooms/room-b", { method: "DELETE" }));
    expect(h.getAlarm()).toBeNull();

    // Resuming room-a re-arms the alarm
    h.advanceTime(5_000);
    await h.router.handle(new Request("https://do/admin/rooms/room-a/resume", { method: "POST" }));
    expect(h.getAlarm()).toBe(h.now() + 60_000);

    // match_completed on last active room deletes the alarm again
    await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocolVersion: 1,
          event: {
            seq: 99,
            eventId: "evt_done",
            roomId: "room-a",
            atMs: h.now(),
            kind: "match_completed",
            actorPlayerId: null,
            actorName: null,
            automated: false,
            summary: "Done",
            payload: {},
          },
        }),
      }),
    );
    expect(h.getAlarm()).toBeNull();

    // Calling handleAlarm while idle makes zero MCP calls
    h.mcpCalls.length = 0;
    await h.router.handleAlarm();
    expect(h.mcpCalls).toHaveLength(0);
    expect(h.getAlarm()).toBeNull();
  });

  it("forwards GET /admin/rooms/:roomId/transcript including JSONL downloads to the TablePlayer DO", async () => {
    const h = createHarness();
    const res = await h.router.handle(
      new Request("https://do/admin/rooms/room-a/transcript?limit=15", { method: "GET" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      roomId: "room-a",
      entries: [{ id: "1", role: "assistant", text: "Simulated turn" }],
    });

    const jsonlRes = await h.router.handle(
      new Request("https://do/admin/rooms/room-a/transcript?all=true&format=jsonl", { method: "GET" }),
    );
    expect(jsonlRes.status).toBe(200);
    expect(jsonlRes.headers.get("content-type")).toContain("application/x-ndjson");
    expect(jsonlRes.headers.get("content-disposition")).toContain("stonksclanker-room-a-transcript.jsonl");
    expect(await jsonlRes.text()).toBe('{"id":"1","kind":"pi.assistant"}\n');
  });

  it("serves GET /admin/models and validates per-table modelProvider overrides", async () => {
    const h = createHarness({ OPENROUTER_API_KEY: "sk-or-test" });
    const res = await h.router.handle(new Request("https://do/admin/models", { method: "GET" }));
    expect(res.status).toBe(200);
    const catalog = (await res.json()) as {
      ok: boolean;
      defaultProvider: string;
      providers: Array<{ id: string; configured: boolean; models: Array<{ id: string }> }>;
    };
    expect(catalog.ok).toBe(true);
    expect(catalog.defaultProvider).toBe("fireworks");
    expect(catalog.providers.find((p) => p.id === "openrouter")?.configured).toBe(true);

    // Attaching with an unsupported provider is rejected cleanly
    const badAttach = await h.router.handle(
      new Request("https://do/admin/rooms/room-bad/attach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelProvider: "unknown-provider", modelId: "foo/bar" }),
      }),
    );
    expect(badAttach.status).toBe(400);

    // Attaching a table with OpenRouter persists and configures the TablePlayer DO
    const okAttach = await h.router.handle(
      new Request("https://do/admin/rooms/room-or/attach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelProvider: "openrouter", modelId: "openai/gpt-4.1" }),
      }),
    );
    expect(okAttach.status).toBe(200);
    expect(h.store.getRoom("room-or")?.overrides).toMatchObject({
      modelProvider: "openrouter",
      modelId: "openai/gpt-4.1",
    });
    expect(h.tableRequests).toContainEqual(
      expect.objectContaining({
        roomId: "room-or",
        path: "/configure",
        body: {
          roomId: "room-or",
          config: { modelProvider: "openrouter", modelId: "openai/gpt-4.1" },
        },
      }),
    );
  });

  it("acknowledges test_hook pings and unrecognized verified webhooks with 200 and records lastDelivery", async () => {
    const h = createHarness();

    const testRes = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-delivery-id": "msg_test_1",
        },
        body: JSON.stringify({ type: "hook.test", timestamp: "2026-12-28T21:23:44Z", data: { hookId: "h1" } }),
      }),
    );
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({ ok: true, action: "test" });
    expect(h.tableRequests).toHaveLength(0);

    const statusAfterTest = (await (
      await h.router.handle(new Request("https://do/admin/status", { method: "GET" }))
    ).json()) as { webhook: { lastDelivery: { action: string; deliveryId: string; kind: string } } };
    expect(statusAfterTest.webhook.lastDelivery).toMatchObject({
      action: "test",
      deliveryId: "msg_test_1",
      kind: "test",
    });

    const unknownRes = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-delivery-id": "msg_unknown_2",
        },
        body: JSON.stringify({ unexpected: "shape" }),
      }),
    );
    expect(unknownRes.status).toBe(200);
    expect(await unknownRes.json()).toEqual({ ok: true, action: "unrecognized" });

    const statusAfterUnknown = (await (
      await h.router.handle(new Request("https://do/admin/status", { method: "GET" }))
    ).json()) as { webhook: { lastDelivery: { action: string; deliveryId: string; summary: { keys: string[] } } } };
    expect(statusAfterUnknown.webhook.lastDelivery).toMatchObject({
      action: "unrecognized",
      deliveryId: "msg_unknown_2",
      summary: { keys: ["unexpected"] },
    });

    // Live La Bolsa schemaVersion 1 envelope routes cleanly to the enrolled room
    await h.router.handle(new Request("https://do/admin/rooms/room-live/attach", { method: "POST" }));
    h.tableRequests.length = 0;

    const liveRes = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-delivery-id": "msg_live_3",
        },
        body: JSON.stringify({
          schemaVersion: 1,
          eventId: "evt_live_3",
          event: "your_turn",
          timestamp: 1798496532754,
          test: false,
          includePrivateHand: false,
          room: { roomId: "room-live", roomName: "Live Room" },
          actionRequired: true,
          offHours: false,
          clock: null,
          payload: {},
        }),
      }),
    );
    expect(liveRes.status).toBe(202);
    expect(h.tableRequests).toHaveLength(1);
    expect(h.tableRequests[0]).toMatchObject({
      roomId: "room-live",
      path: "/webhook",
    });

    // Late out-of-order match_started after your_turn is acknowledged without waking TablePlayer
    h.tableRequests.length = 0;
    const staleStart = await h.router.handle(
      new Request("https://do/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-delivery-id": "msg_late_start" },
        body: JSON.stringify({
          schemaVersion: 1,
          eventId: "evt_late_start",
          event: "match_started",
          timestamp: 1798496533000,
          room: { roomId: "room-live", roomName: "Live Room" },
          payload: {},
        }),
      }),
    );
    expect(staleStart.status).toBe(200);
    expect(await staleStart.json()).toMatchObject({ ok: true, action: "stale_match_started", roomId: "room-live" });
    expect(h.tableRequests).toHaveLength(0);
  });
});



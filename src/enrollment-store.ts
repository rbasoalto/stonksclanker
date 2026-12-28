import { isValidThinkingLevel, type TableConfigOverrides } from "./env.js";

export type RoomStatus = "active" | "paused" | "completed" | "detached";

export interface EnrolledRoom {
  roomId: string;
  status: RoomStatus;
  overrides: TableConfigOverrides;
  notes: string | null;
  enrolledAt: number;
  updatedAt: number;
  lastEventAt: number | null;
  lastEventKind: string | null;
}

export interface WebhookSettings {
  hookId: string | null;
  webhookUrl: string | null;
  hookName: string | null;
  lastSyncedAt: number | null;
  lastSyncError: string | null;
}

export interface LastWebhookDelivery {
  receivedAt: number;
  action: string;
  deliveryId: string | null;
  kind: string | null;
  roomId: string | null;
  summary: Record<string, unknown> | null;
}

export interface SqlExecLike {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] };
}

interface EnrolledRoomRow extends Record<string, unknown> {
  room_id: string;
  status: string;
  model_provider: string | null;
  model_id: string | null;
  thinking_level: string | null;
  skill_tag: string | null;
  notes: string | null;
  enrolled_at: number;
  updated_at: number;
  last_event_at: number | null;
  last_event_kind: string | null;
}

interface WebhookSettingsRow extends Record<string, unknown> {
  hook_id: string | null;
  webhook_url: string | null;
  hook_name: string | null;
  last_synced_at: number | null;
  last_sync_error: string | null;
}

function rowToRoom(row: EnrolledRoomRow): EnrolledRoom {
  const overrides: TableConfigOverrides = {};
  if (row.model_provider) overrides.modelProvider = row.model_provider;
  if (row.model_id) overrides.modelId = row.model_id;
  if (row.thinking_level && isValidThinkingLevel(row.thinking_level)) {
    overrides.thinkingLevel = row.thinking_level;
  }
  if (row.skill_tag) overrides.skillTag = row.skill_tag;

  const status: RoomStatus =
    row.status === "paused" || row.status === "completed" || row.status === "detached"
      ? row.status
      : "active";

  return {
    roomId: row.room_id,
    status,
    overrides,
    notes: row.notes,
    enrolledAt: row.enrolled_at,
    updatedAt: row.updated_at,
    lastEventAt: row.last_event_at,
    lastEventKind: row.last_event_kind,
  };
}

export class EnrollmentStore {
  readonly #sql: SqlExecLike;

  constructor(sql: SqlExecLike) {
    this.#sql = sql;
  }

  init(): void {
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS enrolled_rooms (
        room_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        model_provider TEXT,
        model_id TEXT,
        thinking_level TEXT,
        skill_tag TEXT,
        notes TEXT,
        enrolled_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_event_at INTEGER,
        last_event_kind TEXT
      )
    `);
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS control_plane_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        hook_id TEXT,
        webhook_url TEXT,
        hook_name TEXT,
        last_synced_at INTEGER,
        last_sync_error TEXT
      )
    `);
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS control_plane_last_webhook (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        received_at INTEGER NOT NULL,
        action TEXT NOT NULL,
        delivery_id TEXT,
        kind TEXT,
        room_id TEXT,
        summary_json TEXT
      )
    `);
  }

  getRoom(roomId: string): EnrolledRoom | undefined {
    const rows = this.#sql
      .exec<EnrolledRoomRow>("SELECT * FROM enrolled_rooms WHERE room_id = ?", roomId)
      .toArray();
    return rows[0] ? rowToRoom(rows[0]) : undefined;
  }

  listRooms(status?: RoomStatus): EnrolledRoom[] {
    const rows = status
      ? this.#sql
          .exec<EnrolledRoomRow>(
            "SELECT * FROM enrolled_rooms WHERE status = ? ORDER BY updated_at DESC",
            status,
          )
          .toArray()
      : this.#sql
          .exec<EnrolledRoomRow>("SELECT * FROM enrolled_rooms ORDER BY updated_at DESC")
          .toArray();
    return rows.map(rowToRoom);
  }

  listActiveRoomIds(): string[] {
    const rows = this.#sql
      .exec<{ room_id: string }>(
        "SELECT room_id FROM enrolled_rooms WHERE status = 'active' ORDER BY enrolled_at ASC",
      )
      .toArray();
    return rows.map((row) => row.room_id);
  }

  upsertRoom(
    roomId: string,
    input: {
      status?: RoomStatus;
      overrides?: TableConfigOverrides;
      notes?: string | null;
    } = {},
    nowMs = Date.now(),
  ): EnrolledRoom {
    const existing = this.getRoom(roomId);
    const status: RoomStatus = input.status ?? existing?.status ?? "active";
    const overrides: TableConfigOverrides = {
      modelProvider:
        input.overrides?.modelProvider === undefined
          ? existing?.overrides.modelProvider ?? null
          : input.overrides.modelProvider,
      modelId:
        input.overrides?.modelId === undefined
          ? existing?.overrides.modelId ?? null
          : input.overrides.modelId,
      thinkingLevel:
        input.overrides?.thinkingLevel === undefined
          ? existing?.overrides.thinkingLevel ?? null
          : input.overrides.thinkingLevel,
      skillTag:
        input.overrides?.skillTag === undefined
          ? existing?.overrides.skillTag ?? null
          : input.overrides.skillTag,
    };
    const notes = input.notes === undefined ? existing?.notes ?? null : input.notes;
    const enrolledAt = existing?.enrolledAt ?? nowMs;

    this.#sql.exec(
      `INSERT INTO enrolled_rooms (
        room_id, status, model_provider, model_id, thinking_level, skill_tag,
        notes, enrolled_at, updated_at, last_event_at, last_event_kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_id) DO UPDATE SET
        status = excluded.status,
        model_provider = excluded.model_provider,
        model_id = excluded.model_id,
        thinking_level = excluded.thinking_level,
        skill_tag = excluded.skill_tag,
        notes = excluded.notes,
        updated_at = excluded.updated_at`,
      roomId,
      status,
      overrides.modelProvider ?? null,
      overrides.modelId ?? null,
      overrides.thinkingLevel ?? null,
      overrides.skillTag ?? null,
      notes,
      enrolledAt,
      nowMs,
      existing?.lastEventAt ?? null,
      existing?.lastEventKind ?? null,
    );
    return this.getRoom(roomId)!;
  }

  setStatus(roomId: string, status: RoomStatus, nowMs = Date.now()): EnrolledRoom | undefined {
    const existing = this.getRoom(roomId);
    if (!existing) return undefined;
    this.#sql.exec(
      "UPDATE enrolled_rooms SET status = ?, updated_at = ? WHERE room_id = ?",
      status,
      nowMs,
      roomId,
    );
    return this.getRoom(roomId);
  }

  recordEvent(roomId: string, kind: string, nowMs = Date.now()): void {
    this.#sql.exec(
      "UPDATE enrolled_rooms SET last_event_at = ?, last_event_kind = ?, updated_at = ? WHERE room_id = ?",
      nowMs,
      kind,
      nowMs,
      roomId,
    );
  }

  deleteRoom(roomId: string): boolean {
    const existing = this.getRoom(roomId);
    if (!existing) return false;
    this.#sql.exec("DELETE FROM enrolled_rooms WHERE room_id = ?", roomId);
    return true;
  }

  getWebhookSettings(): WebhookSettings {
    const rows = this.#sql
      .exec<WebhookSettingsRow>(
        "SELECT hook_id, webhook_url, hook_name, last_synced_at, last_sync_error FROM control_plane_settings WHERE id = 1",
      )
      .toArray();
    const row = rows[0];
    if (!row) {
      return {
        hookId: null,
        webhookUrl: null,
        hookName: null,
        lastSyncedAt: null,
        lastSyncError: null,
      };
    }
    return {
      hookId: row.hook_id,
      webhookUrl: row.webhook_url,
      hookName: row.hook_name,
      lastSyncedAt: row.last_synced_at,
      lastSyncError: row.last_sync_error,
    };
  }

  saveWebhookSettings(patch: Partial<WebhookSettings>): WebhookSettings {
    const current = this.getWebhookSettings();
    const next: WebhookSettings = {
      hookId: patch.hookId === undefined ? current.hookId : patch.hookId,
      webhookUrl: patch.webhookUrl === undefined ? current.webhookUrl : patch.webhookUrl,
      hookName: patch.hookName === undefined ? current.hookName : patch.hookName,
      lastSyncedAt: patch.lastSyncedAt === undefined ? current.lastSyncedAt : patch.lastSyncedAt,
      lastSyncError: patch.lastSyncError === undefined ? current.lastSyncError : patch.lastSyncError,
    };
    this.#sql.exec(
      `INSERT INTO control_plane_settings (id, hook_id, webhook_url, hook_name, last_synced_at, last_sync_error)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         hook_id = excluded.hook_id,
         webhook_url = excluded.webhook_url,
         hook_name = excluded.hook_name,
         last_synced_at = excluded.last_synced_at,
         last_sync_error = excluded.last_sync_error`,
      next.hookId,
      next.webhookUrl,
      next.hookName,
      next.lastSyncedAt,
      next.lastSyncError,
    );
    return next;
  }

  recordWebhookDelivery(delivery: LastWebhookDelivery): void {
    this.#sql.exec(
      `INSERT INTO control_plane_last_webhook (id, received_at, action, delivery_id, kind, room_id, summary_json)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         received_at = excluded.received_at,
         action = excluded.action,
         delivery_id = excluded.delivery_id,
         kind = excluded.kind,
         room_id = excluded.room_id,
         summary_json = excluded.summary_json`,
      delivery.receivedAt,
      delivery.action,
      delivery.deliveryId,
      delivery.kind,
      delivery.roomId,
      delivery.summary ? JSON.stringify(delivery.summary) : null,
    );
  }

  getLastWebhookDelivery(): LastWebhookDelivery | null {
    const rows = this.#sql
      .exec<{
        received_at: number;
        action: string;
        delivery_id: string | null;
        kind: string | null;
        room_id: string | null;
        summary_json: string | null;
      }>(
        "SELECT received_at, action, delivery_id, kind, room_id, summary_json FROM control_plane_last_webhook WHERE id = 1",
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    let summary: Record<string, unknown> | null = null;
    if (row.summary_json) {
      try {
        summary = JSON.parse(row.summary_json) as Record<string, unknown>;
      } catch {
        summary = null;
      }
    }
    return {
      receivedAt: row.received_at,
      action: row.action,
      deliveryId: row.delivery_id,
      kind: row.kind,
      roomId: row.room_id,
      summary,
    };
  }
}


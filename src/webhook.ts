// Standard Webhooks HMAC-SHA256 verification, compatible with La Bolsa turn hooks.
// Signature is v1,base64(HMAC-SHA256(base64decode(secret without whsec_ prefix), `${id}.${timestamp}.${body}`)).

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function verifyStandardWebhook(
  rawBody: string,
  headers: Headers,
  signingSecret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): Promise<boolean> {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatureHeader = headers.get("webhook-signature") ?? "";
  if (!id || !timestamp || !signatureHeader) return false;

  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) return false;

  let secretBytes: Uint8Array;
  try {
    secretBytes = base64ToBytes(signingSecret.replace(/^whsec_/, ""));
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, signedPayload));

  return signatureHeader
    .split(" ")
    .map((part) => part.trim())
    .filter(Boolean)
    .some((part) => {
      if (!part.startsWith("v1,")) return false;
      const candidate = part.slice(3);
      try {
        return timingSafeEqual(expected, base64ToBytes(candidate));
      } catch {
        return false;
      }
    });
}

export interface LaBolsaWebhookEvent {
  protocolVersion?: number;
  event: {
    seq: number;
    eventId: string;
    roomId: string;
    atMs: number;
    kind: string;
    actorPlayerId: string | null;
    actorName: string | null;
    automated: boolean;
    summary: string;
    payload: Record<string, unknown>;
  };
  offHours?: boolean;
  clock?: Record<string, unknown>;
}

const TEST_EVENT_KINDS = new Set([
  "test",
  "ping",
  "hook_test",
  "hook.test",
  "webhook_test",
  "webhook.test",
  "test_event",
  "test.event",
  "hook_ping",
  "hook.ping",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function normalizeEventKind(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^(?:la)?bolsa\./i, "");
}

function pickString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function pickNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

export function isTestWebhookPayload(body: unknown): boolean {
  const root = asRecord(body);
  if (!root) return false;
  const data = asRecord(root.data);
  const event = asRecord(root.event) ?? asRecord(data?.event);

  if (root.test === true || data?.test === true || event?.test === true) {
    return true;
  }

  const candidates = [
    root.kind,
    root.type,
    root.eventType,
    data?.kind,
    data?.type,
    event?.kind,
    event?.type,
  ];
  return candidates.some((candidate) => {
    const normalized = normalizeEventKind(candidate)?.toLowerCase();
    return normalized !== undefined && TEST_EVENT_KINDS.has(normalized);
  });
}

export function parseWebhookEvent(
  body: unknown,
  fallbackEventId?: string,
): LaBolsaWebhookEvent | undefined {
  const root = asRecord(body);
  if (!root) return undefined;

  const data = asRecord(root.data);
  // Support:
  // 1) { protocolVersion, event: { roomId, kind, ... }, offHours, clock }
  // 2) Standard Webhooks { type, timestamp, data: { event: {...} } | { roomId, ... } }
  // 3) Flat { roomId, kind, ... }
  const envelope = data && asRecord(data.event) ? data : root;
  const rawEvent =
    asRecord(envelope.event) ??
    (data && !asRecord(data.event) ? data : undefined) ??
    root;

  const roomId = pickString(rawEvent.roomId, data?.roomId, root.roomId);
  const kind =
    normalizeEventKind(rawEvent.kind) ??
    normalizeEventKind(rawEvent.type) ??
    normalizeEventKind(data?.kind) ??
    normalizeEventKind(data?.type) ??
    normalizeEventKind(root.kind) ??
    normalizeEventKind(root.type);

  if (!roomId || !kind) return undefined;

  const eventId =
    pickString(rawEvent.eventId, rawEvent.id, data?.eventId, root.eventId, root.id, fallbackEventId) ??
    `${roomId}:${kind}:${pickNumber(rawEvent.seq, rawEvent.revision, 0) ?? 0}`;
  const seq = pickNumber(rawEvent.seq, rawEvent.revision, data?.seq, root.seq) ?? 0;
  const atMs = pickNumber(rawEvent.atMs, data?.atMs, root.atMs) ?? Date.now();
  const summary = pickString(rawEvent.summary, data?.summary, root.summary) ?? "";
  const actorPlayerId = typeof rawEvent.actorPlayerId === "string" ? rawEvent.actorPlayerId : null;
  const actorName = typeof rawEvent.actorName === "string" ? rawEvent.actorName : null;
  const automated = rawEvent.automated === true;
  const payload = asRecord(rawEvent.payload) ?? {};
  const protocolVersion = pickNumber(envelope.protocolVersion, root.protocolVersion);
  const offHours =
    typeof envelope.offHours === "boolean"
      ? envelope.offHours
      : typeof root.offHours === "boolean"
        ? root.offHours
        : undefined;
  const clock = asRecord(envelope.clock) ?? asRecord(root.clock);

  return {
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    event: {
      seq,
      eventId,
      roomId,
      atMs,
      kind,
      actorPlayerId,
      actorName,
      automated,
      summary,
      payload,
    },
    ...(offHours !== undefined ? { offHours } : {}),
    ...(clock ? { clock } : {}),
  };
}

export function summarizeWebhookPayload(body: unknown): Record<string, unknown> {
  const root = asRecord(body);
  if (!root) {
    return { type: typeof body };
  }
  const data = asRecord(root.data);
  const event = asRecord(root.event) ?? asRecord(data?.event);
  let preview = "";
  try {
    const raw = JSON.stringify(body);
    preview = raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
  } catch {
    preview = "[unserializable]";
  }
  return {
    keys: Object.keys(root).slice(0, 20),
    ...(data ? { dataKeys: Object.keys(data).slice(0, 20) } : {}),
    ...(event ? { eventKeys: Object.keys(event).slice(0, 20) } : {}),
    preview,
  };
}


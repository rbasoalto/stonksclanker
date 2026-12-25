// Standard Webhooks HMAC-SHA256 verification, compatible with La Bolsa turn hooks.
// Signature is v1,base64(HMAC-SHA256(base64decode(secret without whsec_ prefix), `${id}.${timestamp}.${body}`)).

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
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

  const secretBytes = base64ToBytes(signingSecret.replace(/^whsec_/, ""));
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signedPayload));
  const expected = base64ToBytes(bytesToBase64(mac));

  return signatureHeader
    .split(" ")
    .map((part) => part.trim())
    .filter(Boolean)
    .some((part) => {
      const candidate = part.replace(/^v1,/, "");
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

export function parseWebhookEvent(body: unknown): LaBolsaWebhookEvent | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const event = (record.event ?? body) as Record<string, unknown>;
  if (
    typeof event.roomId !== "string" ||
    typeof event.kind !== "string" ||
    typeof event.eventId !== "string" ||
    typeof event.seq !== "number"
  ) {
    return undefined;
  }
  return record as unknown as LaBolsaWebhookEvent;
}

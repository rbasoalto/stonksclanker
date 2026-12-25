import { describe, expect, it } from "vitest";
import { parseWebhookEvent, verifyStandardWebhook } from "../src/webhook.js";

async function sign(secret: string, id: string, ts: string, body: string): Promise<string> {
  const keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

describe("Standard Webhooks verification", () => {
  const secret = `whsec_${btoa("super-secret-signing-key-bytes")}`;

  it("accepts a valid signature", async () => {
    const body = JSON.stringify({ protocolVersion: 1, event: { roomId: "r", kind: "your_turn", eventId: "e", seq: 1 } });
    const ts = "1700000000";
    const headers = new Headers({
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": await sign(secret, "msg_1", ts, body),
    });
    await expect(verifyStandardWebhook(body, headers, secret, 1700000010)).resolves.toBe(true);
  });

  it("rejects tampered bodies and stale timestamps", async () => {
    const body = '{"event":{"roomId":"r","kind":"your_turn","eventId":"e","seq":1}}';
    const ts = "1700000000";
    const sig = await sign(secret, "msg_1", ts, body);
    const headers = new Headers({
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": sig,
    });
    await expect(verifyStandardWebhook(body + " ", headers, secret, 1700000010)).resolves.toBe(false);
    await expect(verifyStandardWebhook(body, headers, secret, 1700010000)).resolves.toBe(false);
    await expect(verifyStandardWebhook(body, headers, "whsec_" + btoa("wrong"), 1700000010)).resolves.toBe(false);
  });

  it("parses the La Bolsa envelope", () => {
    const parsed = parseWebhookEvent({
      protocolVersion: 1,
      event: {
        seq: 4,
        eventId: "evt",
        roomId: "room",
        atMs: 1,
        kind: "your_turn",
        actorPlayerId: null,
        actorName: null,
        automated: false,
        summary: "Your turn",
        payload: {},
      },
    });
    expect(parsed?.event.roomId).toBe("room");
    expect(parseWebhookEvent({ nope: true })).toBeUndefined();
  });
});

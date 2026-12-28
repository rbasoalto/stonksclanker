import { describe, expect, it } from "vitest";
import { isTestWebhookPayload, parseWebhookEvent, verifyStandardWebhook } from "../src/webhook.js";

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

  it("rejects signatures missing the v1, prefix and malformed signing secrets", async () => {
    const body = '{"event":{"roomId":"r","kind":"your_turn","eventId":"e","seq":1}}';
    const ts = "1700000000";
    const sig = await sign(secret, "msg_1", ts, body);
    const bareSig = sig.slice(3);
    const missingPrefixHeaders = new Headers({
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": bareSig,
    });
    await expect(verifyStandardWebhook(body, missingPrefixHeaders, secret, 1700000010)).resolves.toBe(false);

    const multiSigHeaders = new Headers({
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": `v2,invalid ${sig}`,
    });
    await expect(verifyStandardWebhook(body, multiSigHeaders, secret, 1700000010)).resolves.toBe(true);

    const validHeaders = new Headers({
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": sig,
    });
    await expect(verifyStandardWebhook(body, validHeaders, "whsec_***not-base64***", 1700000010)).resolves.toBe(false);
  });

  it("parses the La Bolsa envelope and normalizes flat payloads", () => {
    const event = {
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
    };
    const parsed = parseWebhookEvent({ protocolVersion: 1, event });
    expect(parsed?.event.roomId).toBe("room");

    const flatParsed = parseWebhookEvent(event);
    expect(flatParsed?.event.roomId).toBe("room");
    expect(flatParsed?.event.eventId).toBe("evt");

    expect(parseWebhookEvent({ event: { nope: true } })).toBeUndefined();
    expect(parseWebhookEvent({ nope: true })).toBeUndefined();
  });

  it("parses Standard Webhooks { type, timestamp, data } envelopes and falls back to webhook-id", () => {
    const wrapped = parseWebhookEvent(
      {
        type: "labolsa.your_turn",
        timestamp: "2026-12-28T21:00:00.000Z",
        data: {
          roomId: "room-std",
          revision: 9,
          summary: "It is your turn",
        },
      },
      "msg_abc123",
    );
    expect(wrapped?.event).toMatchObject({
      roomId: "room-std",
      kind: "your_turn",
      seq: 9,
      eventId: "msg_abc123",
      summary: "It is your turn",
    });

    const nested = parseWebhookEvent({
      type: "your_turn",
      data: {
        protocolVersion: 1,
        offHours: true,
        event: {
          roomId: "room-nested",
          kind: "settlement_required",
          eventId: "evt_99",
          seq: 12,
        },
      },
    });
    expect(nested?.offHours).toBe(true);
    expect(nested?.event).toMatchObject({
      roomId: "room-nested",
      kind: "settlement_required",
      eventId: "evt_99",
      seq: 12,
    });
  });

  it("parses La Bolsa schemaVersion 1 envelopes with string event and nested room.roomId", () => {
    const livePayload = {
      schemaVersion: 1,
      eventId: "evt_live_42",
      event: "your_turn",
      timestamp: 1798496532754,
      test: false,
      includePrivateHand: false,
      room: {
        roomId: "85c0b36f-62d8-478e-a1c2-df548b71f5a3",
        roomName: "Clearing Livermore META",
        url: "https://bolsa.robot-agachado.com/rooms",
        agentPolicy: "open",
      },
      actionRequired: true,
      offHours: false,
      clock: null,
      payload: { revision: 17 },
    };

    expect(isTestWebhookPayload(livePayload)).toBe(false);
    const parsed = parseWebhookEvent(livePayload);
    expect(parsed).toMatchObject({
      protocolVersion: 1,
      offHours: false,
      event: {
        roomId: "85c0b36f-62d8-478e-a1c2-df548b71f5a3",
        kind: "your_turn",
        eventId: "evt_live_42",
        seq: 17,
        atMs: 1798496532754,
        summary: "your_turn in Clearing Livermore META",
        payload: { revision: 17 },
      },
    });
  });

  it("identifies synthetic test_hook ping payloads", () => {
    expect(isTestWebhookPayload({ type: "hook.test", timestamp: "2026-12-28T00:00:00Z", data: {} })).toBe(true);
    expect(isTestWebhookPayload({ protocolVersion: 1, event: { kind: "hook_test" } })).toBe(true);
    expect(isTestWebhookPayload({ test: true, hookId: "h1" })).toBe(true);
    expect(isTestWebhookPayload({ schemaVersion: 1, event: "your_turn", test: true, room: { roomId: "00000000-0000-4000-8000-000000000000" } })).toBe(true);
    expect(isTestWebhookPayload({ type: "labolsa.test", data: { ping: true } })).toBe(true);
    expect(isTestWebhookPayload({ protocolVersion: 1, event: { kind: "your_turn", roomId: "r1" } })).toBe(false);
  });
});


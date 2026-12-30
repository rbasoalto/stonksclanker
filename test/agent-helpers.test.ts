import { describe, expect, it } from "vitest";
import { parseMaxOutputTokens, parsePollIntervalMs, parseThinkingLevel } from "../src/env.js";
import { runtimeSection } from "../src/prompt.js";
import { eventPrompt, pollFingerprint, shouldWakeForWebhook, summarizeEntry } from "../src/table-helpers.js";
import type { LaBolsaWebhookEvent } from "../src/webhook.js";

function makeEvent(kind: string): LaBolsaWebhookEvent {
  return {
    protocolVersion: 1,
    event: {
      seq: 12,
      eventId: "evt_12",
      roomId: "room_1",
      atMs: 1_700_000_000_000,
      kind,
      actorPlayerId: null,
      actorName: null,
      automated: false,
      summary: `Event ${kind}`,
      payload: {},
    },
  };
}

describe("prompt and agent helpers", () => {
  it("keeps runtimeSection deterministic across calls and scopes to roomId when set", () => {
    const a = runtimeSection({ model: "m", harness: "pi-durable", skillTag: "v1", roomId: "room_42" });
    const b = runtimeSection({ model: "m", harness: "pi-durable", skillTag: "v1", roomId: "room_42" });
    expect(a).toBe(b);
    expect(a).not.toContain("Current time:");
    expect(a).toContain("Assigned table roomId: room_42");
  });

  it("parses thinking levels, poll intervals, and max output tokens with safe defaults", () => {
    expect(parseThinkingLevel(undefined)).toBe("low");
    expect(parseThinkingLevel("invalid")).toBe("low");
    expect(parseThinkingLevel("high")).toBe("high");
    expect(parseThinkingLevel("off")).toBe("off");

    expect(parsePollIntervalMs(undefined)).toBe(120_000);
    expect(parsePollIntervalMs("5000")).toBe(120_000); // below 15s floor
    expect(parsePollIntervalMs("not-a-number")).toBe(120_000);
    expect(parsePollIntervalMs("60000")).toBe(60_000);

    expect(parseMaxOutputTokens(undefined)).toBe(16_384);
    expect(parseMaxOutputTokens("bad")).toBe(16_384);
    expect(parseMaxOutputTokens("500")).toBe(16_384); // below 1024 floor -> default
    expect(parseMaxOutputTokens("999999")).toBe(128_000);
    expect(parseMaxOutputTokens("32768")).toBe(32_768);
  });

  it("filters non-actionable informational webhooks", () => {
    expect(shouldWakeForWebhook(makeEvent("your_turn"))).toBe(true);
    expect(shouldWakeForWebhook(makeEvent("settlement_required"))).toBe(true);
    expect(shouldWakeForWebhook(makeEvent("match_started"))).toBe(true);
    expect(shouldWakeForWebhook(makeEvent("match_completed"))).toBe(false);
    expect(shouldWakeForWebhook(makeEvent("lobby_all_ready"))).toBe(false);
    expect(shouldWakeForWebhook(makeEvent("room_closed"))).toBe(false);
    expect(shouldWakeForWebhook(makeEvent("chat_message"))).toBe(false);
  });

  it("computes order-independent poll fingerprints", () => {
    const a = pollFingerprint([
      { roomId: "r2", kind: "your_turn", revision: 7 },
      { roomId: "r1", kind: "settlement_required", revision: 3 },
    ]);
    const b = pollFingerprint([
      { roomId: "r1", kind: "settlement_required", revision: 3 },
      { roomId: "r2", kind: "your_turn", revision: 7 },
    ]);
    const c = pollFingerprint([
      { roomId: "r1", kind: "settlement_required", revision: 4 },
      { roomId: "r2", kind: "your_turn", revision: 7 },
    ]);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("includes receivedAt in user eventPrompt and guides crash settlement specifically", () => {
    const prompt = eventPrompt(makeEvent("settlement_required"), "2026-12-26T11:00:00.000Z");
    expect(prompt).toContain("receivedAt=2026-12-26T11:00:00.000Z");
    expect(prompt).toContain("settle-crashes");
  });

  it("extracts nestedCalls from codemode tool result details in summarizeEntry", () => {
    const summary = summarizeEntry({
      id: "entry_9",
      kind: "toolResult",
      model: [
        {
          role: "toolResult",
          toolName: "codemode",
          timestamp: 1_700_000_000_000,
          isError: false,
          content: [{ type: "text", text: "best=c_b:22600" }],
          details: {
            calls: [
              { id: 1, name: "simulate_turn", args: "{\"cardId\":\"c_a\"}", status: "ok", durationMs: 42 },
              { id: 2, name: "simulate_turn", args: "{\"cardId\":\"c_b\"}", status: "error", error: "bad trade" },
            ],
          },
        },
      ],
    });
    expect(summary).toMatchObject({
      id: "entry_9",
      toolName: "codemode",
      text: "best=c_b:22600",
      nestedCalls: [
        { name: "simulate_turn", args: "{\"cardId\":\"c_a\"}", status: "ok", durationMs: 42 },
        { name: "simulate_turn", args: "{\"cardId\":\"c_b\"}", status: "error", error: "bad trade" },
      ],
    });
  });

  it("surfaces assistant errorMessage, stopReason, and provider/model in summarizeEntry", () => {
    const summary = summarizeEntry({
      id: "entry_11",
      kind: "message",
      model: [
        {
          role: "assistant",
          provider: "openrouter",
          model: "google/gemini-4-neon",
          stopReason: "error",
          errorMessage: "402: This request requires more credits, or fewer max_tokens.",
          timestamp: 1_700_000_000_500,
          content: [],
        },
      ],
    });
    expect(summary).toMatchObject({
      id: "entry_11",
      role: "assistant",
      isError: true,
      stopReason: "error",
      provider: "openrouter",
      model: "google/gemini-4-neon",
      errorMessage: "402: This request requires more credits, or fewer max_tokens.",
    });
  });
});


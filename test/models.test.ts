import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import type { ModelsSimpleStreamOptions, MutableModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { createBolsaModels, getModelsCatalog, instrumentBolsaModels } from "../src/models.js";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    CONTROL_PLANE: {} as DurableObjectNamespace,
    TABLE_PLAYER: {} as DurableObjectNamespace,
    BOLSA_PAT: "pat",
    FIREWORKS_API_KEY: "fw_key",
    BOLSA_MCP_URL: "https://bolsa.example/mcp",
    MODEL_PROVIDER: "fireworks",
    MODEL_ID: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
    AGENT_HARNESS: "pi-durable",
    SKILL_TAG: "v1",
    WEBHOOK_SECRET: "whsec_x",
    ADMIN_TOKEN: "tok",
    ...overrides,
  };
}

function makeFakeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "google/gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 943_718,
    ...overrides,
  };
}

function makeFakeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "openrouter",
    model: "google/gemini-4-neon",
    usage: {
      input: 1200,
      output: 150,
      cacheRead: 400,
      cacheWrite: 0,
      totalTokens: 1750,
      cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

describe("multi-provider model registry (Fireworks + OpenRouter)", () => {
  it("registers both fireworks and openrouter providers and resolves env API keys", async () => {
    const models = createBolsaModels(
      makeEnv({
        FIREWORKS_API_KEY: "fw_secret",
        OPENROUTER_API_KEY: "sk-or-secret",
      }),
    );

    expect(models.getProvider("fireworks")).toBeDefined();
    expect(models.getProvider("openrouter")).toBeDefined();
    expect(models.getModel("fireworks", "accounts/fireworks/models/deepseek-v4p1-flash-1214")).toBeDefined();
    expect(models.getModel("openrouter", "openai/gpt-4.1")).toBeDefined();

    const fwAuth = await models.getAuth("fireworks");
    const orAuth = await models.getAuth("openrouter");
    expect(fwAuth?.auth).toMatchObject({ apiKey: "fw_secret" });
    expect(orAuth?.auth).toMatchObject({ apiKey: "sk-or-secret" });
    expect(orAuth?.source).toBe("OPENROUTER_API_KEY");
  });

  it("reports provider configuration status and non-alias models in getModelsCatalog", () => {
    const catalog = getModelsCatalog(makeEnv({ OPENROUTER_API_KEY: undefined }));
    expect(catalog.defaultProvider).toBe("fireworks");
    expect(catalog.defaultModelId).toBe("accounts/fireworks/models/deepseek-v4p1-flash-1214");

    const fw = catalog.providers.find((p) => p.id === "fireworks");
    const or = catalog.providers.find((p) => p.id === "openrouter");
    expect(fw?.configured).toBe(true);
    expect(fw?.envVar).toBe("FIREWORKS_API_KEY");
    expect((fw?.models.length ?? 0) > 0).toBe(true);

    expect(or?.configured).toBe(false);
    expect(or?.envVar).toBe("OPENROUTER_API_KEY");
    expect((or?.models.length ?? 0) > 100).toBe(true);
    expect(or?.models.every((m) => !m.id.startsWith("~"))).toBe(true);
  });

  it("caps huge model maxTokens and logs llm.request + llm.response on success", async () => {
    const infoLogs: Array<Record<string, unknown>> = [];
    const errorLogs: Array<Record<string, unknown>> = [];
    const seenOptions: Array<ModelsSimpleStreamOptions | undefined> = [];

    const reply = makeFakeAssistantMessage({
      content: [
        { type: "toolCall", id: "tc_1", name: "get_room_state", arguments: {} },
      ],
      stopReason: "toolUse",
    });

    const fakeBase = {
      streamSimple: vi.fn((_m: Model<Api>, _c: Context, opts?: ModelsSimpleStreamOptions) => {
        seenOptions.push(opts);
        return {
          result: () => Promise.resolve(reply),
        } as unknown as AssistantMessageEventStream;
      }),
    } as unknown as MutableModels;

    const wrapped = instrumentBolsaModels(fakeBase, {
      getRoomId: () => "room_abc",
      maxOutputTokens: 16_384,
      logger: {
        info: (p) => infoLogs.push(p),
        error: (p) => errorLogs.push(p),
      },
    });

    const model = makeFakeModel({ maxTokens: 943_718 });
    const stream = wrapped.streamSimple(
      model,
      { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
      { reasoning: "high" },
    );
    await stream.result();
    await new Promise((r) => setTimeout(r, 0));

    expect(seenOptions[0]?.maxTokens).toBe(16_384);
    expect(errorLogs).toHaveLength(0);
    expect(infoLogs[0]).toMatchObject({
      event: "llm.request",
      roomId: "room_abc",
      provider: "openrouter",
      modelId: "google/gemini-4-neon",
      reasoning: "high",
      maxTokens: 16_384,
      messageCount: 1,
    });
    expect(infoLogs[1]).toMatchObject({
      event: "llm.response",
      roomId: "room_abc",
      provider: "openrouter",
      modelId: "google/gemini-4-neon",
      stopReason: "toolUse",
      toolCalls: ["get_room_state"],
      inputTokens: 1200,
      outputTokens: 150,
      costUsd: 0.0031,
    });
  });

  it("logs llm.error when assistant message ends with stopReason=error or stream rejects", async () => {
    const infoLogs: Array<Record<string, unknown>> = [];
    const errorLogs: Array<Record<string, unknown>> = [];

    const errMsg = makeFakeAssistantMessage({
      content: [],
      stopReason: "error",
      errorMessage: "402: This request requires more credits, or fewer max_tokens.",
    });

    const fakeBase = {
      streamSimple: vi
        .fn()
        .mockReturnValueOnce({
          result: () => Promise.resolve(errMsg),
        } as unknown as AssistantMessageEventStream)
        .mockReturnValueOnce({
          result: () => Promise.reject(new Error("socket closed")),
        } as unknown as AssistantMessageEventStream),
    } as unknown as MutableModels;

    const wrapped = instrumentBolsaModels(fakeBase, {
      getRoomId: () => "room_err",
      maxOutputTokens: 16_384,
      logger: {
        info: (p) => infoLogs.push(p),
        error: (p) => errorLogs.push(p),
      },
    });

    const model = makeFakeModel();
    const s1 = wrapped.streamSimple(model, { messages: [] });
    await s1.result();

    const s2 = wrapped.streamSimple(model, { messages: [] });
    await expect(s2.result()).rejects.toThrow("socket closed");
    await new Promise((r) => setTimeout(r, 0));

    expect(errorLogs).toHaveLength(2);
    expect(errorLogs[0]).toMatchObject({
      event: "llm.error",
      roomId: "room_err",
      provider: "openrouter",
      modelId: "google/gemini-4-neon",
      stopReason: "error",
      errorMessage: "402: This request requires more credits, or fewer max_tokens.",
    });
    expect(errorLogs[1]).toMatchObject({
      event: "llm.error",
      roomId: "room_err",
      stopReason: "exception",
      errorMessage: "socket closed",
    });
  });
});

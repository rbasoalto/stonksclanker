import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { createBolsaModels, getModelsCatalog } from "../src/models.js";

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
});

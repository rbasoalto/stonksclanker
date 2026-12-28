import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import { createRegistry } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { CallToolResult, Tool as McpTool } from "@earendil-works/pi-mcp";
import { describe, expect, it, vi } from "vitest";
import { BolsaMcp, type McpClientLike } from "../src/mcp-tools.js";

const MOCK_MCP_TOOLS: McpTool[] = [
  {
    name: "get_room_state",
    description: "Get room state",
    inputSchema: {
      type: "object",
      properties: { roomId: { type: "string" } },
      required: ["roomId"],
    },
  },
  {
    name: "simulate_turn",
    description: "Simulate a candidate turn",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        cardId: { type: "string" },
      },
      required: ["roomId", "cardId"],
    },
  },
];

describe("inline QuickJS codemode sandbox", () => {
  it("batches mock La Bolsa simulate_turn calls concurrently and persists store() state", async () => {
    const simulate = vi.fn(async (args: unknown) => {
      const { cardId } = args as { cardId: string };
      const wealthByCard: Record<string, number> = { c_a: 18_400, c_b: 22_600, c_d: 15_200 };
      return JSON.stringify({ cardId, finalWealth: wealthByCard[cardId] ?? 0 });
    });

    const sandbox = new InlineCodemodeSandbox({
      wasm: loadQuickJSWasm(),
      memoryLimitBytes: 32 * 1024 * 1024,
      interruptBudget: 100_000,
      timeoutMs: 30_000,
      tools: [
        { name: "simulate_turn", execute: simulate },
      ],
    });

    const savedStore: Record<string, unknown> = {};
    const first = await sandbox.execute(
      `
        const candidates = ["c_a", "c_b", "c_d"];
        const sims = await Promise.all(
          candidates.map(async (cardId) => JSON.parse(await tools.simulate_turn({ roomId: "r1", cardId })))
        );
        sims.sort((a, b) => b.finalWealth - a.finalWealth);
        store("lastBest", sims[0]);
        text("best=" + sims[0].cardId + ":" + sims[0].finalWealth);
        return sims[0];
      `,
      { store: savedStore as never },
    );

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value).toEqual({ cardId: "c_b", finalWealth: 22_600 });
    expect(first.output.some((item) => item.type === "text" && item.text.includes("best=c_b:22600"))).toBe(true);
    expect(first.calls).toHaveLength(3);
    expect(simulate).toHaveBeenCalledTimes(3);

    Object.assign(savedStore, first.storeWrites.set);

    const second = await sandbox.execute(`return load("lastBest");`, { store: savedStore as never });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value).toEqual({ cardId: "c_b", finalWealth: 22_600 });
  });

  it("stops runaway loops via interruptBudget without hanging the isolate", async () => {
    const sandbox = new InlineCodemodeSandbox({
      wasm: loadQuickJSWasm(),
      memoryLimitBytes: 16 * 1024 * 1024,
      interruptBudget: 2_000,
      timeoutMs: 10_000,
    });

    const result = await sandbox.execute(`while (true) {}`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("timeout");
  });

  it("installs createCodemodeExtension alongside BolsaMcp on a pi-durable Registry", async () => {
    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "model-x",
      agentHarness: "pi-durable",
      skillTag: "tag-1",
      createClient: async (): Promise<McpClientLike> => ({
        connectionState: "connected",
        close: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue(MOCK_MCP_TOOLS),
        callTool: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "{}" }] } satisfies CallToolResult),
      }),
    });

    const sandbox = new InlineCodemodeSandbox({
      wasm: loadQuickJSWasm(),
      memoryLimitBytes: 32 * 1024 * 1024,
      interruptBudget: 100_000,
      timeoutMs: 60_000,
    });

    const registry = createRegistry();
    registry.install(
      createCodemodeExtension({
        sandbox,
        models: false,
        inlineBudget: 2_500,
      }),
    );
    registry.install(await mcp.buildExtension());

    const snapshot = registry.snapshot();
    const toolNames = snapshot.tools().map(({ tool }) => tool.name);
    const sectionKeys = snapshot.sections().map(({ section }) => section.key);

    expect(toolNames).toContain("codemode");
    expect(toolNames).toContain("get_room_state");
    expect(toolNames).toContain("simulate_turn");
    expect(sectionKeys).toContain("codemode");
  });
});

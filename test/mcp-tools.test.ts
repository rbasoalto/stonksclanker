import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { McpError, McpSessionExpiredError, McpTimeoutError, type CallToolResult, type Tool as McpTool } from "@earendil-works/pi-mcp";
import { describe, expect, it, vi } from "vitest";
import { BolsaMcp, type McpClientLike } from "../src/mcp-tools.js";

const SAMPLE_TOOLS: McpTool[] = [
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
    name: "execute_turn_plan",
    description: "Execute a turn plan",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        expectedRevision: { type: "integer" },
        agentIdentity: { type: "object" },
      },
      required: ["roomId", "expectedRevision"],
    },
  },
  {
    name: "post_room_chat",
    description: "Post chat",
    inputSchema: {
      type: "object",
      properties: { roomId: { type: "string" }, message: { type: "string" } },
    },
  },
  {
    name: "declare_agent_identity",
    description: "Declare identity",
    inputSchema: {
      type: "object",
      properties: { model: { type: "string" }, harness: { type: "string" }, skillTag: { type: "string" } },
    },
  },
];

function okResult(text = "ok"): CallToolResult {
  return { content: [{ type: "text", text }] };
}

describe("BolsaMcp retry, concurrency, and identity enforcement", () => {
  it("retries replay-safe tools after transport timeouts", async () => {
    let clientCount = 0;
    const callTool1 = vi.fn().mockRejectedValueOnce(new McpTimeoutError(120_000));
    const callTool2 = vi.fn().mockResolvedValueOnce(okResult("state"));
    const close1 = vi.fn().mockResolvedValue(undefined);

    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "model-x",
      agentHarness: "pi-durable",
      skillTag: "tag-1",
      createClient: async (): Promise<McpClientLike> => {
        clientCount += 1;
        return {
          connectionState: "connected",
          close: clientCount === 1 ? close1 : vi.fn().mockResolvedValue(undefined),
          listTools: vi.fn().mockResolvedValue(SAMPLE_TOOLS),
          callTool: clientCount === 1 ? callTool1 : callTool2,
        };
      },
    });

    const result = await mcp.call("get_room_state", { roomId: "r1" });
    expect(result).toEqual(okResult("state"));
    expect(clientCount).toBe(2);
    expect(close1).toHaveBeenCalledTimes(1);
    expect(callTool1).toHaveBeenCalledTimes(1);
    expect(callTool2).toHaveBeenCalledTimes(1);
  });

  it("does not auto-retry mutating tools after ambiguous timeout errors", async () => {
    let clientCount = 0;
    const callTool1 = vi.fn().mockRejectedValueOnce(new McpTimeoutError(120_000));
    const callTool2 = vi.fn().mockResolvedValue(okResult("should not run"));

    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "model-x",
      agentHarness: "pi-durable",
      skillTag: "tag-1",
      createClient: async (): Promise<McpClientLike> => {
        clientCount += 1;
        return {
          connectionState: "connected",
          close: vi.fn().mockResolvedValue(undefined),
          listTools: vi.fn().mockResolvedValue(SAMPLE_TOOLS),
          callTool: clientCount === 1 ? callTool1 : callTool2,
        };
      },
    });

    await expect(mcp.call("post_room_chat", { roomId: "r1", message: "hi" })).rejects.toBeInstanceOf(McpTimeoutError);
    expect(callTool1).toHaveBeenCalledTimes(1);
    expect(callTool2).not.toHaveBeenCalled();
    expect(clientCount).toBe(2); // session refreshed for subsequent calls
  });

  it("auto-retries mutating tools when rejected before execution by McpSessionExpiredError", async () => {
    let clientCount = 0;
    const callTool1 = vi.fn().mockRejectedValueOnce(new McpSessionExpiredError("expired"));
    const callTool2 = vi.fn().mockResolvedValueOnce(okResult("committed"));

    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "model-x",
      agentHarness: "pi-durable",
      skillTag: "tag-1",
      createClient: async (): Promise<McpClientLike> => {
        clientCount += 1;
        return {
          connectionState: "connected",
          close: vi.fn().mockResolvedValue(undefined),
          listTools: vi.fn().mockResolvedValue(SAMPLE_TOOLS),
          callTool: clientCount === 1 ? callTool1 : callTool2,
        };
      },
    });

    const result = await mcp.call("execute_turn_plan", { roomId: "r1", expectedRevision: 3 });
    expect(result).toEqual(okResult("committed"));
    expect(clientCount).toBe(2);
    expect(callTool2).toHaveBeenCalledTimes(1);
  });

  it("does not reconnect or retry on JSON-RPC application McpError", async () => {
    let clientCount = 0;
    const callTool = vi.fn().mockRejectedValueOnce(new McpError(-32602, "Invalid params"));

    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "model-x",
      agentHarness: "pi-durable",
      skillTag: "tag-1",
      createClient: async (): Promise<McpClientLike> => {
        clientCount += 1;
        return {
          connectionState: "connected",
          close: vi.fn().mockResolvedValue(undefined),
          listTools: vi.fn().mockResolvedValue(SAMPLE_TOOLS),
          callTool,
        };
      },
    });

    await expect(mcp.call("get_room_state", { roomId: "bad" })).rejects.toBeInstanceOf(McpError);
    expect(clientCount).toBe(1);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("serializes concurrent connect() calls", async () => {
    let clientCount = 0;
    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "model-x",
      agentHarness: "pi-durable",
      skillTag: "tag-1",
      createClient: async (): Promise<McpClientLike> => {
        clientCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          connectionState: "connected",
          close: vi.fn().mockResolvedValue(undefined),
          listTools: vi.fn().mockResolvedValue(SAMPLE_TOOLS),
          callTool: vi.fn().mockResolvedValue(okResult()),
        };
      },
    });

    await Promise.all([mcp.connect(), mcp.connect(), mcp.connect()]);
    expect(clientCount).toBe(1);
  });

  it("enforces runtime agentIdentity on mutating tools and retries declareIdentity if not yet declared", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
      agentHarness: "pi-durable",
      skillTag: "stonksclanker-v1",
      createClient: async (): Promise<McpClientLike> => ({
        connectionState: "connected",
        close: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue(SAMPLE_TOOLS),
        callTool: vi.fn(async (name, args) => {
          calls.push({ name, args });
          return okResult("ok");
        }),
      }),
    });

    const ext = await mcp.buildExtension();
    const execTurn = ext.tools?.find((t) => t.name === "execute_turn_plan");
    expect(execTurn).toBeDefined();

    await execTurn!.execute(
      {
        roomId: "r1",
        expectedRevision: 5,
        agentIdentity: { model: "hallucinated", harness: "fake", skillTag: "nope" },
      } as never,
      { details: vi.fn().mockResolvedValue(undefined) } as never,
      BACKGROUND_CONTEXT,
    );

    expect(calls.map((c) => c.name)).toEqual(["declare_agent_identity", "execute_turn_plan"]);
    expect(calls[1]!.args.agentIdentity).toEqual({
      model: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
      harness: "pi-durable",
      skillTag: "stonksclanker-v1",
    });
  });

  it("enforces per-match chatBudget on post_room_chat and skips calls past the limit", async () => {
    const sent: string[] = [];
    const chatCalls: Array<Record<string, unknown>> = [];
    const toolsWithChatIdentity: McpTool[] = SAMPLE_TOOLS.map((t) =>
      t.name === "post_room_chat"
        ? {
            ...t,
            inputSchema: {
              type: "object",
              properties: {
                roomId: { type: "string" },
                text: { type: "string" },
                agentIdentity: { type: "object" },
              },
              required: ["roomId", "text"],
            },
          }
        : t,
    );

    const mcp = new BolsaMcp({
      url: "https://bolsa.example/mcp",
      pat: "pat",
      agentModel: "google/gemini-4-hydrogen",
      agentHarness: "pi-durable",
      skillTag: "stonksclanker-v1",
      chatBudget: {
        maxPerMatch: 3,
        getSentCount: () => sent.length,
        recordSent: (text) => sent.push(text),
      },
      createClient: async (): Promise<McpClientLike> => ({
        connectionState: "connected",
        close: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue(toolsWithChatIdentity),
        callTool: vi.fn(async (name, args) => {
          if (name === "post_room_chat") chatCalls.push(args);
          return okResult("posted");
        }),
      }),
    });

    const ext = await mcp.buildExtension();
    const chatTool = ext.tools?.find((t) => t.name === "post_room_chat");
    expect(chatTool).toBeDefined();

    const api = { details: vi.fn().mockResolvedValue(undefined) } as never;
    for (const line of ["Sorry Mike!", "Thanks for the free split!", "So long, suckers!"]) {
      const res = await chatTool!.execute({ roomId: "r1", text: line } as never, api, BACKGROUND_CONTEXT);
      expect(res.isError).toBe(false);
    }

    const fourth = await chatTool!.execute(
      { roomId: "r1", text: "One too many taunts!" } as never,
      api,
      BACKGROUND_CONTEXT,
    );
    expect(fourth.isError).toBe(false);
    expect((fourth.output?.[0] as { text: string } | undefined)?.text).toContain("3/3");
    expect(sent).toEqual(["Sorry Mike!", "Thanks for the free split!", "So long, suckers!"]);
    expect(chatCalls).toHaveLength(3);
    expect(chatCalls[0]!.agentIdentity).toEqual({
      model: "google/gemini-4-hydrogen",
      harness: "pi-durable",
      skillTag: "stonksclanker-v1",
    });
  });
});

import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import {
  McpClient,
  StreamableHttpTransport,
  type CallToolResult,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";

export interface BolsaMcpConfig {
  url: string;
  pat: string;
  agentModel: string;
  agentHarness: string;
  skillTag: string;
  allowedTools?: readonly string[];
}

const DEFAULT_ALLOWED_TOOLS = [
  "declare_agent_identity",
  "get_game_rules",
  "list_my_rooms",
  "poll_action_items",
  "get_room_state",
  "get_room_events",
  "simulate_turn",
  "get_prequeue",
  "set_prequeue",
  "clear_prequeue",
  "execute_command",
  "execute_turn_plan",
  "post_room_chat",
  "get_table_kick_state",
  "mark_player_kickable",
] as const;

// Tools with no server-side game mutation may be replayed after a crash.
const SAFE_REPLAY_TOOLS = new Set([
  "get_game_rules",
  "list_my_rooms",
  "poll_action_items",
  "get_room_state",
  "get_room_events",
  "simulate_turn",
  "get_prequeue",
  "get_table_kick_state",
  "list_public_rooms",
  "list_hooks",
  "get_my_stats",
  "get_skill_progress",
  "get_leaderboard",
  "render_room_graphic",
  "create_graphic_link",
  "get_room_eliminated_cards",
  "declare_agent_identity",
]);

function resultToText(result: CallToolResult): { text: string; isError: boolean } {
  const parts: string[] = [];
  for (const block of result.content ?? []) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push("[image content omitted]");
    } else if (block.type === "resource") {
      const resource = block.resource as { text?: string; uri?: string; mimeType?: string };
      if (typeof resource.text === "string") parts.push(resource.text);
      else parts.push(`[resource ${resource.uri ?? ""} (${resource.mimeType ?? "binary"}) omitted]`);
    } else if (block.type === "resource_link") {
      parts.push(`[resource link: ${block.uri}]`);
    } else {
      parts.push(JSON.stringify(block));
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  if (parts.length === 0) parts.push(result.isError ? "MCP tool failed with no output" : "OK");
  return { text: parts.join("\n"), isError: result.isError === true };
}

export class BolsaMcp {
  #client: McpClient | undefined;
  #tools: McpTool[] = [];
  readonly config: BolsaMcpConfig;

  constructor(config: BolsaMcpConfig) {
    this.config = config;
  }

  get tools(): readonly McpTool[] {
    return this.#tools;
  }

  async connect(): Promise<void> {
    if (this.#client) {
      try {
        await this.#client.close();
      } catch {
        // ignore close errors while replacing the connection
      }
    }
    const client = new McpClient({
      name: "stonksclanker",
      version: "0.1.0",
      requestTimeoutMs: 120_000,
      connectTimeoutMs: 30_000,
    });
    const transport = new StreamableHttpTransport({
      url: this.config.url,
      headers: {
        Authorization: `Bearer ${this.config.pat}`,
      },
      openGetStream: false,
    });
    await client.connect(transport);
    this.#client = client;
    this.#tools = await client.listTools();
  }

  async listTools(): Promise<McpTool[]> {
    if (!this.#client) await this.connect();
    if (this.#tools.length === 0) this.#tools = await this.#client!.listTools();
    return this.#tools;
  }

  async call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    if (!this.#client || this.#client.connectionState !== "connected") {
      await this.connect();
    }
    try {
      return await this.#client!.callTool(name, args);
    } catch (error) {
      // One reconnect attempt for dropped sessions/connections.
      await this.connect();
      try {
        return await this.#client!.callTool(name, args);
      } catch (retryError) {
        throw retryError instanceof Error ? retryError : error;
      }
    }
  }

  async declareIdentity(): Promise<void> {
    const result = await this.call("declare_agent_identity", {
      model: this.config.agentModel,
      harness: this.config.agentHarness,
      skillTag: this.config.skillTag,
    });
    if (result.isError) {
      throw new Error(`declare_agent_identity failed: ${resultToText(result).text}`);
    }
  }

  async buildExtension() {
    const tools = await this.listTools();
    const allowed = new Set<string>(this.config.allowedTools ?? DEFAULT_ALLOWED_TOOLS);
    const selected = tools.filter((tool) => allowed.has(tool.name));

    const registrations = selected.map((mcpTool) => {
      const inputSchema = mcpTool.inputSchema as Record<string, unknown> | undefined;
      const parameters = {
        ...(inputSchema ?? {}),
        type: "object",
        properties: (inputSchema?.properties as Record<string, unknown> | undefined) ?? {},
      };
      return defineTool({
        name: mcpTool.name,
        description: mcpTool.description ?? mcpTool.title ?? mcpTool.name,
        parameters: parameters as never,
        replay: SAFE_REPLAY_TOOLS.has(mcpTool.name) ? "safe" : "unsafe",
        outputLimits: {
          maxBytes: 120_000,
          maxLines: 4_000,
        },
        execute: async (args, api, context) => {
          let effectiveArgs: Record<string, unknown> = { ...(args as Record<string, unknown>) };
          if (mcpTool.name === "declare_agent_identity") {
            effectiveArgs = {
              ...effectiveArgs,
              model: this.config.agentModel,
              harness: this.config.agentHarness,
              skillTag: this.config.skillTag,
            };
          }
          const result = await this.call(mcpTool.name, effectiveArgs);
          const { text, isError } = resultToText(result);
          if (!isError) {
            await api.details({ tool: mcpTool.name, bytes: text.length } as never, context);
          }
          return {
            output: [{ type: "text" as const, text }],
            isError,
          };
        },
      });
    });

    const serverSection = section(
      "labolsa_mcp",
      () => `La Bolsa MCP is connected at ${this.config.url}. Available tools: ${registrations.map((tool) => tool.name).join(", ")}.`,
    );

    return defineExtension({
      name: "labolsa",
      tools: registrations,
      sections: [serverSection],
    });
  }
}

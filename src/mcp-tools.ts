import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import {
  McpClient,
  McpConnectionClosedError,
  McpHttpError,
  McpSessionExpiredError,
  McpTimeoutError,
  StreamableHttpTransport,
  type CallToolResult,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";

export interface McpClientLike {
  readonly connectionState: string;
  close(): Promise<void>;
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

export interface ChatBudget {
  maxPerMatch: number;
  getSentCount(): number;
  recordSent(text: string): void;
}

export interface BolsaMcpConfig {
  url: string;
  pat: string;
  agentModel: string;
  agentHarness: string;
  skillTag: string;
  allowedTools?: readonly string[];
  /** Optional per-match rate limit for post_room_chat to prevent spam. */
  chatBudget?: ChatBudget;
  /** Optional factory for tests. */
  createClient?: () => Promise<McpClientLike>;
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

// Tools with no server-side game mutation may be replayed after a crash or transport drop.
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

export function isSafeReplayTool(name: string): boolean {
  return SAFE_REPLAY_TOOLS.has(name);
}

export function isTransportOrSessionError(error: unknown): boolean {
  if (
    error instanceof McpSessionExpiredError ||
    error instanceof McpConnectionClosedError ||
    error instanceof McpTimeoutError ||
    error instanceof TypeError
  ) {
    return true;
  }
  if (error instanceof McpHttpError) {
    return error.status >= 500 || error.status === 404;
  }
  return false;
}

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
  #client: McpClientLike | undefined;
  #connectPromise: Promise<void> | undefined;
  #identityDeclared = false;
  #tools: McpTool[] = [];
  readonly config: BolsaMcpConfig;

  constructor(config: BolsaMcpConfig) {
    this.config = config;
  }

  get tools(): readonly McpTool[] {
    return this.#tools;
  }

  get identityDeclared(): boolean {
    return this.#identityDeclared;
  }

  get runtimeIdentity(): { model: string; harness: string; skillTag: string } {
    return {
      model: this.config.agentModel,
      harness: this.config.agentHarness,
      skillTag: this.config.skillTag,
    };
  }

  async #openClient(): Promise<McpClientLike> {
    if (this.config.createClient) {
      return this.config.createClient();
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
    return client;
  }

  async connect(staleClient?: McpClientLike): Promise<void> {
    if (this.#connectPromise) {
      return this.#connectPromise;
    }
    // If another caller already replaced the stale client with a healthy one, reuse it.
    if (staleClient && this.#client && this.#client !== staleClient && this.#client.connectionState === "connected") {
      return;
    }
    const previous = this.#client;
    const connecting = (async () => {
      if (previous) {
        try {
          await previous.close();
        } catch {
          // ignore close errors while replacing the connection
        }
      }
      const client = await this.#openClient();
      this.#client = client;
      this.#tools = await client.listTools();
    })();
    this.#connectPromise = connecting;
    try {
      await connecting;
    } finally {
      if (this.#connectPromise === connecting) {
        this.#connectPromise = undefined;
      }
    }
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
    const client = this.#client!;
    try {
      return await client.callTool(name, args);
    } catch (error) {
      if (!isTransportOrSessionError(error)) {
        throw error;
      }
      // Always refresh the dropped/expired session, but only auto-retry calls that are
      // either replay-safe or rejected before execution due to an expired MCP session.
      const canAutoRetry = isSafeReplayTool(name) || error instanceof McpSessionExpiredError;
      if (!canAutoRetry) {
        await this.connect(client).catch(() => {});
        throw error;
      }
      await this.connect(client);
      try {
        return await this.#client!.callTool(name, args);
      } catch (retryError) {
        throw retryError instanceof Error ? retryError : error;
      }
    }
  }

  async declareIdentity(): Promise<void> {
    const result = await this.call("declare_agent_identity", this.runtimeIdentity);
    if (result.isError) {
      throw new Error(`declare_agent_identity failed: ${resultToText(result).text}`);
    }
    this.#identityDeclared = true;
  }

  async ensureIdentity(): Promise<void> {
    if (this.#identityDeclared) return;
    await this.declareIdentity();
  }

  async buildExtension() {
    const tools = await this.listTools();
    const allowed = new Set<string>(this.config.allowedTools ?? DEFAULT_ALLOWED_TOOLS);
    const selected = tools.filter((tool) => allowed.has(tool.name));

    const registrations = selected.map((mcpTool) => {
      const inputSchema = mcpTool.inputSchema as Record<string, unknown> | undefined;
      const properties = (inputSchema?.properties as Record<string, unknown> | undefined) ?? {};
      const acceptsAgentIdentity = Object.hasOwn(properties, "agentIdentity");
      const parameters = {
        ...(inputSchema ?? {}),
        type: "object",
        properties,
      };
      return defineTool({
        name: mcpTool.name,
        description: mcpTool.description ?? mcpTool.title ?? mcpTool.name,
        parameters: parameters as never,
        replay: isSafeReplayTool(mcpTool.name) ? "safe" : "unsafe",
        outputLimits: {
          maxBytes: 120_000,
          maxLines: 4_000,
        },
        execute: async (args, api, context) => {
          if (mcpTool.name === "post_room_chat" && this.config.chatBudget) {
            const sent = this.config.chatBudget.getSentCount();
            const max = this.config.chatBudget.maxPerMatch;
            if (sent >= max) {
              return {
                output: [
                  {
                    type: "text" as const,
                    text: `Chat taunt budget reached (${sent}/${max} messages sent this match); skipping message.`,
                  },
                ],
                isError: false,
              };
            }
          }
          if (!isSafeReplayTool(mcpTool.name) && !this.#identityDeclared) {
            try {
              await this.declareIdentity();
            } catch (error) {
              console.error("declare_agent_identity retry before write failed", error);
            }
          }
          let effectiveArgs: Record<string, unknown> = { ...(args as Record<string, unknown>) };
          if (mcpTool.name === "declare_agent_identity") {
            effectiveArgs = {
              ...effectiveArgs,
              ...this.runtimeIdentity,
            };
          } else if (acceptsAgentIdentity) {
            effectiveArgs = {
              ...effectiveArgs,
              agentIdentity: this.runtimeIdentity,
            };
          }
          const result = await this.call(mcpTool.name, effectiveArgs);
          const { text, isError } = resultToText(result);
          if (!isError) {
            if (mcpTool.name === "post_room_chat" && this.config.chatBudget) {
              const sentText =
                typeof effectiveArgs.text === "string"
                  ? effectiveArgs.text
                  : typeof effectiveArgs.message === "string"
                    ? effectiveArgs.message
                    : "";
              this.config.chatBudget.recordSent(sentText);
            }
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

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export interface Env {
  CONTROL_PLANE: DurableObjectNamespace;
  TABLE_PLAYER: DurableObjectNamespace;
  BOLSA_PAT: string;
  FIREWORKS_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  BOLSA_MCP_URL: string;
  MODEL_PROVIDER: string;
  MODEL_ID: string;
  THINKING_LEVEL?: string;
  AGENT_HARNESS: string;
  SKILL_TAG: string;
  WEBHOOK_SECRET: string;
  ADMIN_TOKEN: string;
  /** Optional deployed webhook URL (https://<worker>/webhook) for automatic hook roomIds syncing. */
  WEBHOOK_URL?: string;
  /** Optional La Bolsa webhook name used by the control plane when syncing hooks. */
  HOOK_NAME?: string;
  /** Optional control-plane fallback poll interval in milliseconds (default 120000, min 15000). */
  POLL_INTERVAL_MS?: string;
}

export const SUPPORTED_MODEL_PROVIDERS = ["fireworks", "openrouter"] as const;
export type SupportedModelProvider = (typeof SUPPORTED_MODEL_PROVIDERS)[number];

const SUPPORTED_MODEL_PROVIDER_SET = new Set<string>(SUPPORTED_MODEL_PROVIDERS);

export function isSupportedModelProvider(value: unknown): value is SupportedModelProvider {
  return typeof value === "string" && SUPPORTED_MODEL_PROVIDER_SET.has(value);
}

export interface TableConfigOverrides {
  modelProvider?: string | null;
  modelId?: string | null;
  thinkingLevel?: ModelThinkingLevel | null;
  skillTag?: string | null;
}

export interface ResolvedTableConfig {
  roomId?: string;
  modelProvider: string;
  modelId: string;
  thinkingLevel: ModelThinkingLevel;
  agentHarness: string;
  skillTag: string;
}

const VALID_THINKING_LEVELS = new Set<ModelThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const DEFAULT_POLL_INTERVAL_MS = 120_000;
const MIN_POLL_INTERVAL_MS = 15_000;

export function parsePollIntervalMs(value: string | undefined | null): number {
  if (!value) return DEFAULT_POLL_INTERVAL_MS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < MIN_POLL_INTERVAL_MS) {
    return DEFAULT_POLL_INTERVAL_MS;
  }
  return Math.floor(parsed);
}

export function parseThinkingLevel(value: string | undefined | null): ModelThinkingLevel {
  if (value && VALID_THINKING_LEVELS.has(value as ModelThinkingLevel)) {
    return value as ModelThinkingLevel;
  }
  return "low";
}

export function isValidThinkingLevel(value: unknown): value is ModelThinkingLevel {
  return typeof value === "string" && VALID_THINKING_LEVELS.has(value as ModelThinkingLevel);
}

export function resolveTableConfig(env: Env, overrides?: TableConfigOverrides, roomId?: string): ResolvedTableConfig {
  return {
    roomId,
    modelProvider: overrides?.modelProvider || env.MODEL_PROVIDER || "fireworks",
    modelId: overrides?.modelId || env.MODEL_ID || "accounts/fireworks/models/deepseek-v4p1-flash-1214",
    thinkingLevel: parseThinkingLevel(overrides?.thinkingLevel ?? env.THINKING_LEVEL),
    agentHarness: env.AGENT_HARNESS || "pi-durable",
    skillTag: overrides?.skillTag || env.SKILL_TAG || "stonksclanker-v1",
  };
}

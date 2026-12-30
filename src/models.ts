import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import {
  createModels,
  type ModelsApiStreamOptions,
  type ModelsSimpleStreamOptions,
  type MutableModels,
} from "@earendil-works/pi-ai/models";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { parseMaxOutputTokens, resolveTableConfig, type Env } from "./env.js";

export interface ModelCatalogEntry {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
}

export interface ProviderCatalogSummary {
  id: string;
  name: string;
  envVar: string;
  configured: boolean;
  models: ModelCatalogEntry[];
}

export interface ModelsCatalogResponse {
  defaultProvider: string;
  defaultModelId: string;
  providers: ProviderCatalogSummary[];
}

export interface StructuredLogger {
  info(payload: Record<string, unknown>): void;
  error(payload: Record<string, unknown>): void;
}

export interface BolsaModelsOptions {
  getRoomId?: () => string | undefined;
  maxOutputTokens?: number;
  logger?: StructuredLogger;
}

const DEFAULT_LOGGER: StructuredLogger = {
  info: (payload) => console.log(payload),
  error: (payload) => console.error(payload),
};

const PROVIDER_ENV_VARS: Record<string, string> = {
  fireworks: "FIREWORKS_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

function capMaxTokens(
  model: Model<Api>,
  requested: number | undefined,
  cap: number,
): number {
  const baseline = requested ?? (model.maxTokens > 0 ? model.maxTokens : cap);
  return Math.max(1, Math.min(baseline, cap));
}

function summarizeAssistantMessage(
  roomId: string | undefined,
  model: Model<Api>,
  msg: AssistantMessage,
  durationMs: number,
): Record<string, unknown> {
  const toolCalls = Array.isArray(msg.content)
    ? msg.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []))
    : [];
  return {
    event: msg.stopReason === "error" ? "llm.error" : "llm.response",
    roomId: roomId ?? null,
    provider: msg.provider || model.provider,
    modelId: msg.model || model.id,
    stopReason: msg.stopReason,
    durationMs,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    inputTokens: msg.usage?.input ?? 0,
    outputTokens: msg.usage?.output ?? 0,
    cacheReadTokens: msg.usage?.cacheRead ?? 0,
    costUsd: msg.usage?.cost?.total ?? 0,
    ...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
  };
}

function observeStream(
  stream: AssistantMessageEventStream,
  roomId: string | undefined,
  model: Model<Api>,
  startedAt: number,
  logger: StructuredLogger,
): AssistantMessageEventStream {
  void stream
    .result()
    .then((msg) => {
      const summary = summarizeAssistantMessage(roomId, model, msg, Date.now() - startedAt);
      if (msg.stopReason === "error") {
        logger.error(summary);
      } else {
        logger.info(summary);
      }
    })
    .catch((err) => {
      logger.error({
        event: "llm.error",
        roomId: roomId ?? null,
        provider: model.provider,
        modelId: model.id,
        stopReason: "exception",
        durationMs: Date.now() - startedAt,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    });
  return stream;
}

export function instrumentBolsaModels(
  base: MutableModels,
  options: BolsaModelsOptions = {},
): MutableModels {
  const logger = options.logger ?? DEFAULT_LOGGER;
  const maxOutputTokens = options.maxOutputTokens;

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") {
        return (
          model: Model<Api>,
          context: Context,
          callOptions?: ModelsSimpleStreamOptions,
        ): AssistantMessageEventStream => {
          const roomId = options.getRoomId?.();
          const effectiveMaxTokens =
            maxOutputTokens !== undefined
              ? capMaxTokens(model, callOptions?.maxTokens, maxOutputTokens)
              : callOptions?.maxTokens;
          const nextOptions: ModelsSimpleStreamOptions = {
            ...callOptions,
            ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
          };
          const startedAt = Date.now();
          logger.info({
            event: "llm.request",
            roomId: roomId ?? null,
            provider: model.provider,
            modelId: model.id,
            api: model.api,
            reasoning: callOptions?.reasoning ?? "off",
            maxTokens: effectiveMaxTokens ?? model.maxTokens,
            messageCount: context.messages.length,
            toolCount: context.tools?.length ?? 0,
          });
          try {
            const stream = target.streamSimple(model, context, nextOptions);
            return observeStream(stream, roomId, model, startedAt, logger);
          } catch (err) {
            logger.error({
              event: "llm.error",
              roomId: roomId ?? null,
              provider: model.provider,
              modelId: model.id,
              stopReason: "exception",
              durationMs: Date.now() - startedAt,
              errorMessage: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        };
      }

      if (prop === "stream") {
        return <TApi extends Api>(
          model: Model<TApi>,
          context: Context,
          callOptions?: ModelsApiStreamOptions<TApi>,
        ): AssistantMessageEventStream => {
          const roomId = options.getRoomId?.();
          const effectiveMaxTokens =
            maxOutputTokens !== undefined
              ? capMaxTokens(model, callOptions?.maxTokens, maxOutputTokens)
              : callOptions?.maxTokens;
          const nextOptions = {
            ...callOptions,
            ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
          } as ModelsApiStreamOptions<TApi>;
          const startedAt = Date.now();
          logger.info({
            event: "llm.request",
            roomId: roomId ?? null,
            provider: model.provider,
            modelId: model.id,
            api: model.api,
            maxTokens: effectiveMaxTokens ?? model.maxTokens,
            messageCount: context.messages.length,
            toolCount: context.tools?.length ?? 0,
          });
          try {
            const stream = target.stream(model, context, nextOptions);
            return observeStream(stream, roomId, model, startedAt, logger);
          } catch (err) {
            logger.error({
              event: "llm.error",
              roomId: roomId ?? null,
              provider: model.provider,
              modelId: model.id,
              stopReason: "exception",
              durationMs: Date.now() - startedAt,
              errorMessage: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        };
      }

      if (prop === "completeSimple") {
        return async (
          model: Model<Api>,
          context: Context,
          callOptions?: ModelsSimpleStreamOptions,
        ): Promise<AssistantMessage> => {
          const roomId = options.getRoomId?.();
          const effectiveMaxTokens =
            maxOutputTokens !== undefined
              ? capMaxTokens(model, callOptions?.maxTokens, maxOutputTokens)
              : callOptions?.maxTokens;
          const nextOptions: ModelsSimpleStreamOptions = {
            ...callOptions,
            ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
          };
          const startedAt = Date.now();
          logger.info({
            event: "llm.request",
            roomId: roomId ?? null,
            provider: model.provider,
            modelId: model.id,
            api: model.api,
            reasoning: callOptions?.reasoning ?? "off",
            maxTokens: effectiveMaxTokens ?? model.maxTokens,
            messageCount: context.messages.length,
            toolCount: context.tools?.length ?? 0,
          });
          try {
            const msg = await target.completeSimple(model, context, nextOptions);
            const summary = summarizeAssistantMessage(roomId, model, msg, Date.now() - startedAt);
            if (msg.stopReason === "error") logger.error(summary);
            else logger.info(summary);
            return msg;
          } catch (err) {
            logger.error({
              event: "llm.error",
              roomId: roomId ?? null,
              provider: model.provider,
              modelId: model.id,
              stopReason: "exception",
              durationMs: Date.now() - startedAt,
              errorMessage: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        };
      }

      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createBolsaModels(
  env: Partial<Env>,
  options: BolsaModelsOptions = {},
): MutableModels {
  const envMap = env as unknown as Record<string, string | undefined>;
  const models = createModels({
    authContext: {
      env: async (name) => envMap[name],
      fileExists: async () => false,
    },
  });
  models.setProvider(fireworksProvider());
  models.setProvider(openrouterProvider());
  const maxOutputTokens = options.maxOutputTokens ?? parseMaxOutputTokens(env.MAX_OUTPUT_TOKENS);
  return instrumentBolsaModels(models, {
    ...options,
    maxOutputTokens,
  });
}

export function getModelsCatalog(env: Env): ModelsCatalogResponse {
  const models = createBolsaModels(env);
  const envMap = env as unknown as Record<string, string | undefined>;
  const defaults = resolveTableConfig(env);

  const providers: ProviderCatalogSummary[] = models.getProviders().map((provider) => {
    const envVar = PROVIDER_ENV_VARS[provider.id] ?? `${provider.id.toUpperCase()}_API_KEY`;
    const list = models
      .getModels(provider.id)
      .filter((m) => !m.id.startsWith("~"))
      .map((m) => ({
        id: m.id,
        name: m.name,
        reasoning: Boolean(m.reasoning),
        contextWindow: m.contextWindow,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));

    return {
      id: provider.id,
      name: provider.name,
      envVar,
      configured: Boolean(envMap[envVar]),
      models: list,
    };
  });

  return {
    defaultProvider: defaults.modelProvider,
    defaultModelId: defaults.modelId,
    providers,
  };
}

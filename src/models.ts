import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { resolveTableConfig, type Env } from "./env.js";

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

const PROVIDER_ENV_VARS: Record<string, string> = {
  fireworks: "FIREWORKS_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

export function createBolsaModels(env: Partial<Env>): MutableModels {
  const envMap = env as unknown as Record<string, string | undefined>;
  const models = createModels({
    authContext: {
      env: async (name) => envMap[name],
      fileExists: async () => false,
    },
  });
  models.setProvider(fireworksProvider());
  models.setProvider(openrouterProvider());
  return models;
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

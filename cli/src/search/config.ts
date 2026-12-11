// Semantic runtime configuration: resolves opt-in OpenAI-compatible embedding API settings and
// the embedded SQLite vector store (.knowns/.search/index.db). Disabled by default so Knowns runs
// zero-dependency BM25 lexical + reference graph search until a user explicitly enables RAG.
import {
  isLegacySemanticSearchConfig,
  resolveSemanticVectorStore,
  type SemanticSearchSettings,
  type SemanticVectorStoreResolution,
  semanticSearchSettingsSchema,
} from "../models/config.ts";
import type { Storage } from "../storage/adapters.ts";
import type { APIEmbedderConfig } from "./embedder.ts";
import type { ReferenceExtractor } from "./engine.ts";
import { SemanticNotConfiguredError, SemanticRuntimeDisabledError } from "./errors.ts";
import { goTrimSpace } from "./text.ts";

/** The slice of the machine-level embedding registry (~/.knowns/settings.json) search needs. */
export interface EmbeddingRegistry {
  providers: Record<
    string,
    {
      name?: string;
      apiBase: string;
      apiKey?: string;
      timeout?: number;
      batchSize?: number;
      retry?: { maxRetries: number; initialDelay: number; maxDelay: number };
    }
  >;
  models: Record<
    string,
    {
      provider: string;
      model: string;
      dimensions: number;
      maxTokens?: number;
      queryPrefix?: string;
      docPrefix?: string;
    }
  >;
  projectDefaults?: { settings: Record<string, unknown> };
}

/** Everything the semantic layer needs from outside the project storage. */
export interface SearchEnvironment {
  /** Loads the machine-level registry (EmbeddingSettingsStore.load in the storage layer). */
  embeddingRegistry(): EmbeddingRegistry;
  /** The machine-level store whose memories are searched as the "global" layer, when wired. */
  globalStorage?: () => Storage | undefined;
  /** Reference extractor needed by expandReferences. */
  references?: ReferenceExtractor;
  /** Process environment; defaults to process.env. */
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function environmentOf(env: SearchEnvironment): Record<string, string | undefined> {
  return env.env ?? process.env;
}

export interface SemanticRuntimeConfig {
  provider: string;
  providerIdentity: string;
  /** The model id as written in project settings. */
  modelId: string;
  /** The model name the embedding API receives. */
  modelName: string;
  dimensions: number;
  apiConfig: APIEmbedderConfig;
}

/** Normalize semantic search settings without mutating input (drops legacy huggingFaceId). */
export function resolveSemanticSearchSettings(
  settings: SemanticSearchSettings | undefined,
): SemanticSearchSettings | undefined {
  if (!settings) return undefined;
  const resolved: SemanticSearchSettings = { ...settings };
  if (resolved.provider === "local") {
    resolved.provider = "api";
  }
  delete resolved.huggingFaceId;
  return resolved;
}

/** KNOWNS_SEMANTIC_RUNTIME_DISABLED / KNOWNS_SEMANTIC_RUNTIME switch the whole layer off. */
export function semanticRuntimeDisabledReason(env: Record<string, string | undefined>): {
  disabled: boolean;
  reason: string;
} {
  const v = goTrimSpace(env.KNOWNS_SEMANTIC_RUNTIME_DISABLED ?? "");
  if (v !== "" && ["1", "true", "yes", "on", "enabled"].includes(v.toLowerCase())) {
    return { disabled: true, reason: "KNOWNS_SEMANTIC_RUNTIME_DISABLED" };
  }
  const r = goTrimSpace(env.KNOWNS_SEMANTIC_RUNTIME ?? "");
  if (r !== "" && ["0", "false", "off", "disabled", "disable"].includes(r.toLowerCase())) {
    return { disabled: true, reason: "KNOWNS_SEMANTIC_RUNTIME" };
  }
  return { disabled: false, reason: "" };
}

export function semanticRuntimeEnabled(env: Record<string, string | undefined>): boolean {
  return !semanticRuntimeDisabledReason(env).disabled;
}

export function assertRuntimeEnabled(env: Record<string, string | undefined>): void {
  const { disabled, reason } = semanticRuntimeDisabledReason(env);
  if (disabled) throw new SemanticRuntimeDisabledError(reason);
}

/** Resolve an API key that may be a literal token, a `$ENV_VAR` reference, or empty (env fallback). */
export function resolveApiKey(
  rawKey: string | undefined,
  envVars: Record<string, string | undefined>,
): string {
  const trimmed = goTrimSpace(rawKey ?? "");
  if (trimmed.startsWith("$") && trimmed.length > 1) {
    return goTrimSpace(envVars[trimmed.slice(1)] ?? "");
  }
  if (trimmed !== "") return trimmed;
  return goTrimSpace(envVars.KNOWNS_EMBEDDING_API_KEY ?? envVars.OPENAI_API_KEY ?? "");
}

function providerWithDefaults(p: EmbeddingRegistry["providers"][string] | undefined) {
  const retry = { ...(p?.retry ?? { maxRetries: 0, initialDelay: 0, maxDelay: 0 }) };
  if (retry.maxRetries <= 0) retry.maxRetries = 3;
  if (retry.initialDelay <= 0) retry.initialDelay = 1000;
  if (retry.maxDelay <= 0) retry.maxDelay = 30000;
  return {
    apiBase: goTrimSpace(p?.apiBase ?? ""),
    apiKey: p?.apiKey ?? "",
    timeout: p?.timeout && p.timeout > 0 ? p.timeout : 30,
    batchSize: p?.batchSize && p.batchSize > 0 ? p.batchSize : 64,
    retry,
  };
}

/**
 * loadSemanticRuntimeConfig: resolves an opt-in OpenAI-compatible embedding API configuration.
 * Throws SemanticNotConfiguredError when semantic search is off or unconfigured.
 */
export function loadSemanticRuntimeConfig(
  storage: Storage,
  env: SearchEnvironment,
): SemanticRuntimeConfig {
  let settings: SemanticSearchSettings | undefined;
  try {
    settings = storage.config.load().settings.semanticSearch;
  } catch (err) {
    throw new Error(`load config: ${(err as Error).message}`, { cause: err });
  }
  if (!settings?.enabled || !settings.model) throw new SemanticNotConfiguredError();
  const envVars = environmentOf(env);
  if (
    isLegacySemanticSearchConfig(settings) &&
    !(envVars.KNOWNS_SEMANTIC_VECTOR_ENABLED ?? "").trim()
  ) {
    throw new SemanticNotConfiguredError();
  }
  const ss = resolveSemanticSearchSettings(settings) as SemanticSearchSettings;

  let registry: EmbeddingRegistry = { providers: {}, models: {} };
  try {
    registry = env.embeddingRegistry();
  } catch (err) {
    // Allow inline project config to work even if ~/.knowns/settings.json is unreadable,
    // otherwise surface the settings load error.
    if (!goTrimSpace(ss.apiBase ?? "")) {
      throw new Error(`load embedding settings: ${(err as Error).message}`, { cause: err });
    }
  }

  const regModel = registry.models[ss.model];
  const regProviderId =
    regModel?.provider || (ss.provider && ss.provider !== "" ? ss.provider : "api");
  const regProvider = registry.providers[regProviderId] ?? registry.providers.api;
  const provider = providerWithDefaults(regProvider);

  const inlineBase = goTrimSpace(ss.apiBase ?? "");
  const envBase = goTrimSpace(envVars.KNOWNS_EMBEDDING_API_BASE ?? "");
  const apiBase = inlineBase || provider.apiBase || envBase;
  if (apiBase === "") {
    if (!regModel) {
      throw new Error(`resolve embedding model: embedding model "${ss.model}" not found`);
    }
    throw new Error(
      `resolve embedding provider: embedding provider "${regProviderId}" has no apiBase configured`,
    );
  }

  const modelName = regModel?.model || ss.model;
  const dimensions =
    ss.dimensions && ss.dimensions > 0 ? ss.dimensions : (regModel?.dimensions ?? 0);
  if (dimensions <= 0) {
    throw new Error(`resolve embedding model: dimensions must be positive for model "${ss.model}"`);
  }

  const apiKey = resolveApiKey(
    goTrimSpace(ss.apiKey ?? "") !== "" ? ss.apiKey : provider.apiKey,
    envVars,
  );
  // Project settings win over the machine-wide registry so one project can chunk differently.
  const maxTokens = ss.maxTokens && ss.maxTokens > 0 ? ss.maxTokens : (regModel?.maxTokens ?? 0);
  const providerType = ss.provider || "api";

  return {
    provider: providerType,
    providerIdentity: `${regProviderId}@${apiBase}`,
    modelId: ss.model,
    modelName,
    dimensions,
    apiConfig: {
      apiBase,
      apiKey,
      model: modelName,
      dimensions,
      maxTokens,
      timeout: provider.timeout,
      batchSize: provider.batchSize,
      retry: provider.retry,
      queryPrefix: regModel?.queryPrefix ?? "",
      docPrefix: regModel?.docPrefix ?? "",
    },
  };
}

/** env override > project config > global settings > defaults (embedded sqlite). */
export function resolveEffectiveVectorStore(
  storage: Storage | undefined,
  env: SearchEnvironment,
): SemanticVectorStoreResolution {
  const envVars = environmentOf(env);
  const lookup = (k: string) => envVars[k];
  if (!storage) return resolveSemanticVectorStore(undefined, undefined, lookup);
  let project: SemanticSearchSettings | undefined;
  try {
    project = storage.config.load().settings.semanticSearch;
  } catch {
    project = undefined;
  }
  let global: SemanticSearchSettings | undefined;
  try {
    const raw = env.embeddingRegistry().projectDefaults?.settings.semanticSearch;
    const parsed = semanticSearchSettingsSchema.safeParse(raw);
    if (parsed.success) global = parsed.data;
  } catch {
    global = undefined;
  }
  return resolveSemanticVectorStore(project, global, lookup);
}

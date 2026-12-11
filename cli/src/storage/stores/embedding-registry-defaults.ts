// Opt-in semantic search guidance and settings helpers.
// Semantic search is disabled by default (BM25 lexical + @doc/@task graph traversal).
// Users who opt in configure an OpenAI-compatible /v1/embeddings API provider and embedded SQLite
// vector index (.knowns/.search/index.db).
import type { SemanticSearchSettings } from "../../models/config.ts";
import type { EmbeddingSettings } from "./embedding-settings-store.ts";

export const SEMANTIC_GUIDANCE_DOCS_URL = "https://knowns.sh/docs";

export interface SemanticGuidance {
  description: string;
  command: string;
}

export function semanticGuidance(): SemanticGuidance {
  return {
    description:
      "Keyword search (BM25 + reference graph) is active with zero external dependencies. Semantic search is opt-in via an OpenAI-compatible embedding API and local SQLite index.",
    command: "knowns provider add --id api --api-base <url>",
  };
}

/** No built-in providers or models are seeded by default; users explicitly configure API providers. */
export function seedDefaults(_settings: EmbeddingSettings | undefined): boolean {
  return false;
}

/**
 * ResolveSemanticSearch: returns a shallow copy of settings, dropping legacy `huggingFaceId`
 * and normalizing omitted/legacy `"local"` provider to `"api"` only when explicitly configured.
 */
export function resolveSemanticSearch(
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

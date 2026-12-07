import type { SemanticSearchSettings } from "../../models/index.ts";

/** Legacy local provider identifier removed in favor of opt-in OpenAI-compatible API embeddings. */
export const LEGACY_SEMANTIC_PROVIDER = "local";

/**
 * Returns a normalized copy of semantic search settings without mutating the input.
 * Drops legacy `huggingFaceId` and normalizes legacy `provider: "local"` to `"api"`.
 */
export function resolveSemanticSearch(
  settings: SemanticSearchSettings | undefined | null,
): SemanticSearchSettings | undefined {
  if (!settings) return undefined;
  const resolved: SemanticSearchSettings = { ...settings };
  if (resolved.provider === LEGACY_SEMANTIC_PROVIDER) {
    resolved.provider = "api";
  }
  delete resolved.huggingFaceId;
  return resolved;
}

import { describe, expect, test } from "bun:test";
import type { SemanticSearchSettings } from "../../src/models/index.ts";
import { resolveSemanticSearch } from "../../src/storage/history/semantic-resolve.ts";

const legacy = (): SemanticSearchSettings => ({
  enabled: true,
  provider: "local",
  model: "multilingual-e5-small",
  huggingFaceId: "Xenova/multilingual-e5-small",
  dimensions: 384,
  maxTokens: 512,
});

describe("resolveSemanticSearch", () => {
  test("undefined in, undefined out", () => {
    expect(resolveSemanticSearch(undefined)).toBeUndefined();
  });

  test("legacy local normalizes to api and drops huggingFaceId without mutating input", () => {
    const input = legacy();
    const r = resolveSemanticSearch(input);
    expect(r).toMatchObject({
      enabled: true,
      provider: "api",
      model: "multilingual-e5-small",
      dimensions: 384,
      maxTokens: 512,
    });
    expect(r?.huggingFaceId).toBeUndefined();
    expect(input).toEqual(legacy());
  });

  test("omitted provider stays unset without injecting ollama", () => {
    const r = resolveSemanticSearch({ model: "", dimensions: 384 });
    expect(r?.provider).toBeUndefined();
    expect(r?.dimensions).toBe(384);
  });

  test("other providers are returned unchanged as a copy", () => {
    const input: SemanticSearchSettings = { provider: "api", model: "x", dimensions: 8 };
    const r = resolveSemanticSearch(input);
    expect(r).toEqual(input);
    expect(r).not.toBe(input);
  });
});

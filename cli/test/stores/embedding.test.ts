// EmbeddingSettingsStore and opt-in semantic search settings helpers.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveSemanticSearch,
  seedDefaults,
  semanticGuidance,
} from "../../src/storage/stores/embedding-registry-defaults.ts";
import {
  addModel,
  addProvider,
  type EmbeddingSettings,
  EmbeddingSettingsStore,
  globalSkillsScopeDefault,
  providerWithDefaults,
  removeModel,
  removeProvider,
} from "../../src/storage/stores/embedding-settings-store.ts";

const tmp = mkdtempSync(join(tmpdir(), "knowns-emb-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const file = (): string => join(tmp, `s${n++}`, "settings.json");

const WITH_EXTRAS = `{
  "futureTopLevel": {"b": 1.50, "a": [1, 2]},
  "defaultEmbeddingModel": "mine",
  "embeddingProviders": {
    "api": {"name": "My API", "apiBase": "https://x/v1", "apiKey": "k<ey>", "region": "eu", "timeout": 10},
    "plain": {"name": "Plain", "apiBase": "http://p/v1"}
  },
  "embeddingModels": {
    "mine": {"provider": "api", "model": "m", "dimensions": 8, "maxTokens": 4, "pooling": "mean"},
    "zero": {"provider": "plain", "model": "z", "dimensions": 0}
  },
  "projectDefaults": {
    "projectName": "dflt",
    "settings": {"defaultTaskIdPrefix": " ab ", "skillsScope": "global", "editor": "vim", "unknownSetting": 3}
  }
}`;

describe("opt-in semantic settings defaults", () => {
  test("guidance describes zero-dependency keyword default and opt-in API provider", () => {
    const g = semanticGuidance();
    expect(g.description).toContain("Keyword search");
    expect(g.command).toContain("knowns provider add");
    expect(g.description).not.toMatch(/ollama|qdrant/i);
  });

  test("seedDefaults does not inject Ollama or any external providers", () => {
    const s: EmbeddingSettings = { providers: {}, models: {} };
    expect(seedDefaults(s)).toBe(false);
    expect(Object.keys(s.providers)).toEqual([]);
    expect(Object.keys(s.models)).toEqual([]);
  });

  test("resolveSemanticSearch normalizes legacy local provider and drops huggingFaceId without mutating", () => {
    const input = { enabled: true, model: "m", provider: "local", huggingFaceId: "h" };
    const out = resolveSemanticSearch(input);
    expect(out).toMatchObject({ provider: "api", model: "m" });
    expect(out?.huggingFaceId).toBeUndefined();
    expect(input.provider).toBe("local");
    expect(resolveSemanticSearch({ model: "m", provider: "api" })?.provider).toBe("api");
    expect(resolveSemanticSearch(undefined)).toBeUndefined();
  });
});

describe("store", () => {
  test("missing file loads an empty registry without writing", () => {
    const f = file();
    const s = new EmbeddingSettingsStore(f).load();
    expect(Object.keys(s.providers)).toEqual([]);
    expect(Object.keys(s.models)).toEqual([]);
    expect(() => readFileSync(f)).toThrow();
  });

  test("a file with unknown keys round-trips cleanly (extras, projectDefaults)", () => {
    const tsFile = file();
    mkdirSync(join(tsFile, ".."), { recursive: true });
    writeFileSync(tsFile, WITH_EXTRAS);
    const store = new EmbeddingSettingsStore(tsFile);
    const loaded = store.load();
    store.save(loaded);
    const again = store.load();
    expect(again.extra).toBeDefined();
    expect(again.providers.api?.apiKey).toBe("k<ey>");
    expect(again.projectDefaults?.settings.defaultTaskIdPrefix).toBe("AB");
  });

  test("a UTF-8 BOM settings.json is read", () => {
    const f = file();
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, `﻿${WITH_EXTRAS}`);
    const s = new EmbeddingSettingsStore(f).load();
    expect(s.providers.api?.apiKey).toBe("k<ey>");
    expect(globalSkillsScopeDefault(new EmbeddingSettingsStore(f))).toBe("global");
  });

  test("invalid project defaults are rejected", () => {
    const f = file();
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, '{"projectDefaults":{"settings":{"defaultTaskIdPrefix":"1!!"}}}');
    expect(() => new EmbeddingSettingsStore(f).load()).toThrow(/normalize project defaults/);
  });
});

describe("settings helpers", () => {
  test("provider/model registration rules", () => {
    const s = new EmbeddingSettingsStore(file()).load();
    addProvider(s, "openai", { name: "OpenAI", apiBase: "https://api.openai.com/v1" });
    expect(() => addProvider(s, "openai", { name: "x", apiBase: "y" })).toThrow(/already exists/);
    expect(() => addModel(s, "m", { provider: "nope", model: "m", dimensions: 1 })).toThrow(
      /not found; register it first/,
    );
    addModel(s, "embed-small", {
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
    });
    expect(() => removeProvider(s, "openai")).toThrow(/still references it/);
    s.defaultEmbeddingModel = "embed-small";
    expect(() => removeModel(s, "embed-small")).toThrow(/default embedding model/);
    expect(providerWithDefaults({ name: "a", apiBase: "b" })).toMatchObject({
      timeout: 30,
      batchSize: 64,
      retry: { maxRetries: 3, initialDelay: 1000, maxDelay: 30000 },
    });
  });
});

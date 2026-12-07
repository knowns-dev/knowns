// Embedded SQLite semantic index readiness (.knowns/.search/index.db).

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHUNK_VERSION,
  resolveSemanticIndexReadiness,
  SQLiteVectorStore,
} from "../../src/search/index.ts";
import { cleanup, openFixture } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => cleanup(...dirs));

function project() {
  const f = openFixture("full", { KNOWNS_SEMANTIC_RUNTIME_DISABLED: "" });
  dirs.push(f.dir.replace(/\/project$/, ""));
  const root = f.storage.store.root;
  const configPath = join(root, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    settings: Record<string, unknown>;
  };
  config.settings.semanticSearch = {
    enabled: true,
    provider: "api",
    apiBase: "https://api.example.com/v1",
    model: "text-embedding-3-small",
    dimensions: 4,
    vectorStore: { backend: "sqlite" },
  };
  writeFileSync(configPath, JSON.stringify(config));
  return { ...f, root };
}

function seedIndex(root: string, model = "text-embedding-3-small", dims = 4) {
  const store = new SQLiteVectorStore(join(root, ".search"), model, dims);
  store.load();
  store.addChunks([
    {
      id: "doc:architecture:chunk:0",
      type: "doc",
      content: "architecture overview",
      tokenCount: 4,
      docPath: "architecture",
      embedding: Float32Array.from({ length: dims }, () => 0.5),
    },
  ]);
  store.save();
  store.close();
}

describe("SQLite semantic index readiness", () => {
  test("missing index.db reports degraded without network calls", () => {
    const p = project();
    const r = resolveSemanticIndexReadiness(p.storage, p.env);
    expect(r).toMatchObject({
      enabled: true,
      backend: "sqlite",
      mode: "embedded",
      ready: false,
      degraded: true,
      reason: "sqlite semantic index not built yet",
    });
  });

  test("populated index.db matching model, dimensions, and chunkVersion is ready", () => {
    const p = project();
    seedIndex(p.root);
    const r = resolveSemanticIndexReadiness(p.storage, p.env);
    expect(r).toMatchObject({
      enabled: true,
      backend: "sqlite",
      ready: true,
      model: "text-embedding-3-small",
      dimensions: 4,
      chunkVersion: CHUNK_VERSION,
      chunkCount: 1,
    });
  });

  test("mismatched model, dimensions, or chunkVersion marks the index stale", () => {
    const p1 = project();
    seedIndex(p1.root, "other-model", 4);
    expect(resolveSemanticIndexReadiness(p1.storage, p1.env)).toMatchObject({
      ready: false,
      stale: true,
      reason: expect.stringMatching(
        /model "other-model" != configured model "text-embedding-3-small"/,
      ),
    });

    const p2 = project();
    seedIndex(p2.root, "text-embedding-3-small", 8);
    expect(resolveSemanticIndexReadiness(p2.storage, p2.env)).toMatchObject({
      ready: false,
      stale: true,
      reason: expect.stringMatching(/dimensions 8 != configured dimensions 4/),
    });

    const p3 = project();
    seedIndex(p3.root);
    const db = new Database(join(p3.root, ".search", "index.db"));
    db.query("UPDATE metadata SET value = ? WHERE key = 'chunkVersion'").run(
      String(CHUNK_VERSION - 1),
    );
    db.close();
    expect(resolveSemanticIndexReadiness(p3.storage, p3.env)).toMatchObject({
      ready: false,
      stale: true,
      reason: expect.stringMatching(/chunk version/),
    });
  });

  test("opt-out and the none backend are not an error", () => {
    const p = project();
    const none = { ...p.env, env: { KNOWNS_SEMANTIC_VECTOR_BACKEND: "none" } };
    expect(resolveSemanticIndexReadiness(p.storage, none)).toMatchObject({
      enabled: false,
      ready: false,
      reason: "semantic vector search disabled (backend none)",
    });
    const off = { ...p.env, env: { KNOWNS_SEMANTIC_VECTOR_ENABLED: "0" } };
    expect(resolveSemanticIndexReadiness(p.storage, off).optedOut).toBe(true);
  });
});

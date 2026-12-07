// Opt-in APIEmbedder + embedded SQLiteVectorStore RAG tests, plus zero-dependency BM25 default.
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IndexService } from "../../src/runtime/index/index-service.ts";
import { initSemanticSqlite } from "../../src/runtime/index/init-semantic.ts";
import {
  retrieveWithRuntime,
  type SearchEnvironment,
  searchWithRuntime,
} from "../../src/search/index.ts";
import { cleanup, openFixture } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => cleanup(...dirs));

/** Deterministic 4-dim unit vector that maps semantic concepts onto distinct axes. */
function fakeEmbedding(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = [
    lower.includes("auth") || lower.includes("token") || lower.includes("security") ? 1 : 0.05,
    lower.includes("arch") || lower.includes("design") || lower.includes("system") ? 1 : 0.05,
    lower.includes("deploy") || lower.includes("release") ? 1 : 0.05,
    0.1,
  ];
  const mag = Math.hypot(...vec);
  return vec.map((v) => v / mag);
}

function makeMockFetch(failStatus?: number) {
  const calls: { url: string; auth: string | null; inputs: string[] }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; model?: string };
    const inputs = body.input ?? [];
    calls.push({ url, auth: headers.get("authorization"), inputs });
    if (failStatus) {
      return new Response("upstream failure", { status: failStatus });
    }
    return Response.json({
      data: inputs.map((text, index) => ({ index, embedding: fakeEmbedding(text) })),
    });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe("opt-in APIEmbedder + SQLiteVectorStore RAG", () => {
  test("default config runs BM25 lexical cleanly with zero network calls and no degraded warning", async () => {
    const f = openFixture("full");
    dirs.push(f.dir.replace(/\/project$/, ""));
    const mock = makeMockFetch();
    const env: SearchEnvironment = {
      embeddingRegistry: () => ({ providers: {}, models: {} }),
      fetch: mock.fetchFn,
      sleep: async () => {},
    };
    const out = await searchWithRuntime(f.storage, env, { query: "architecture", limit: 10 });
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.runtime).toBeUndefined();
    expect(out.mode).toBe("keyword");
    expect(mock.calls).toHaveLength(0);

    const ret = await retrieveWithRuntime(f.storage, env, { query: "architecture", limit: 10 });
    expect(ret.runtime).toBeUndefined();
    expect(ret.response.mode).toBe("keyword");
    expect(ret.response.candidates?.length).toBeGreaterThan(0);
    expect(mock.calls).toHaveLength(0);
  });

  test("explicitly enabled API + SQLite indexes locally and serves hybrid search via mocked fetch", async () => {
    const f = openFixture("full", { KNOWNS_SEMANTIC_RUNTIME_DISABLED: "" });
    dirs.push(f.dir.replace(/\/project$/, ""));
    const configPath = join(f.storage.store.root, "config.json");
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      settings: Record<string, unknown>;
    };
    cfg.settings.semanticSearch = {
      enabled: true,
      provider: "api",
      apiBase: "https://embeddings.example.test/v1",
      apiKey: "$TEST_EMBED_KEY",
      model: "test-embed-4d",
      dimensions: 4,
      vectorStore: { backend: "sqlite" },
    };
    writeFileSync(configPath, JSON.stringify(cfg));

    const mock = makeMockFetch();
    const env: SearchEnvironment = {
      embeddingRegistry: () => ({ providers: {}, models: {} }),
      env: { TEST_EMBED_KEY: "sk-secret-123" },
      fetch: mock.fetchFn,
      sleep: async () => {},
    };

    // Before indexing: falls back cleanly and silently to BM25 lexical without calling API
    const before = await searchWithRuntime(f.storage, env, { query: "architecture", limit: 10 });
    expect(before.runtime).toBeUndefined();
    expect(before.mode).toBe("keyword");
    expect(mock.calls).toHaveLength(0);

    // Index into embedded SQLite (.knowns/.search/index.db) via APIEmbedder
    const sem = initSemanticSqlite(f.storage, env);
    try {
      await new IndexService(f.storage, sem.embedder, sem.store).reindex();
      expect(sem.store.count()).toBeGreaterThan(0);
    } finally {
      sem.embedder.close();
      sem.store.close();
    }
    expect(mock.calls.length).toBeGreaterThan(0);
    expect(mock.calls[0]?.url).toBe("https://embeddings.example.test/v1/embeddings");
    expect(mock.calls[0]?.auth).toBe("Bearer sk-secret-123");

    // Hybrid search now runs BM25 + SQLite cosine vector with no degraded warning
    const callCountAfterIndex = mock.calls.length;
    const hybrid = await searchWithRuntime(f.storage, env, { query: "system design", limit: 10 });
    expect(hybrid.runtime).toBeUndefined();
    expect(hybrid.mode).toBe("hybrid");
    expect(hybrid.results.length).toBeGreaterThan(0);
    expect(mock.calls.length).toBeGreaterThan(callCountAfterIndex);

    // Retrieval also reports hybrid mode
    const ret = await retrieveWithRuntime(f.storage, env, { query: "system design", limit: 10 });
    expect(ret.runtime).toBeUndefined();
    expect(ret.response.mode).toBe("hybrid");
    expect(ret.response.candidates?.length).toBeGreaterThan(0);

    // If the API later fails on an indexed store, search degrades cleanly to keyword with no bootstrap queue
    const failingMock = makeMockFetch(500);
    const failingEnv: SearchEnvironment = { ...env, fetch: failingMock.fetchFn };
    const degraded = await searchWithRuntime(f.storage, failingEnv, {
      query: "architecture",
      limit: 10,
    });
    expect(degraded.results.length).toBeGreaterThan(0);
    expect(degraded.runtime?.degraded).toBe(true);
    expect(degraded.runtime?.bootstrapQueued).toBeUndefined();
  });
});

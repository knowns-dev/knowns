// The shared SearchEnvironment builder (MCP and the server reuse it): the machine embedding
// registry, the global semantic store, and the references adapter.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { referenceExtractor } from "../../../src/domain/references/index.ts";
import { buildSearchEnvironment } from "../../../src/domain/searchenv/index.ts";
import { searchWithRuntime } from "../../../src/search/index.ts";
import { createStorage } from "../../../src/storage/adapters.ts";
import { Store } from "../../../src/storage/core/store.ts";
import { setProcessHome } from "../../helpers/process-env.ts";
import { dispose, makeFixtureProject } from "./search-harness.ts";

const made: ReturnType<typeof makeFixtureProject>[] = [];
afterEach(() => {
  for (const p of made.splice(0)) dispose(p);
});

function open() {
  const p = makeFixtureProject("full", (dir) => {
    const path = join(dir, ".knowns", "config.json");
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    cfg.settings.semanticSearch = { enabled: false, model: "" };
    writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`);
  });
  made.push(p);
  const storage = createStorage(Store.open(join(p.dir, ".knowns")), {
    globalRoot: join(p.home, ".knowns"),
  });
  return { p, storage };
}

describe("buildSearchEnvironment", () => {
  test("reads the embedding registry from the given settings file, lazily (no seeded defaults)", () => {
    const { p } = open();
    const settingsPath = join(p.home, ".knowns", "settings.json");
    mkdirSync(join(p.home, ".knowns"), { recursive: true });
    const env = buildSearchEnvironment({ settingsPath });
    expect(Object.keys(env.embeddingRegistry().models)).toEqual([]);
    expect(Object.keys(env.embeddingRegistry().providers)).toEqual([]);
    writeFileSync(
      settingsPath,
      JSON.stringify({
        embeddingProviders: { api: { apiBase: "https://api.example.com/v1" } },
        embeddingModels: {},
      }),
    );
    expect(env.embeddingRegistry().providers.api?.apiBase).toBe("https://api.example.com/v1");
  });

  test("wires the references adapter from domain/references", () => {
    expect(buildSearchEnvironment().references).toBe(referenceExtractor);
  });

  test("opens the global semantic store once, under the machine root", () => {
    const { p } = open();
    const restoreHome = setProcessHome(p.home);
    try {
      const env = buildSearchEnvironment();
      const a = env.globalStorage?.();
      expect(a?.store.root).toBe(join(p.home, ".knowns", "global"));
      expect(env.globalStorage?.()).toBe(a);
    } finally {
      restoreHome();
    }
  });

  test("carries the caller's environment, fetch, sleep and clock through", () => {
    const fetchFn = (() => Promise.reject(new Error("x"))) as unknown as typeof fetch;
    const sleep = async () => {};
    const now = () => 5;
    const env = buildSearchEnvironment({ env: { A: "1" }, fetch: fetchFn, sleep, now });
    expect(env.env).toEqual({ A: "1" });
    expect(env.fetch).toBe(fetchFn);
    expect(env.sleep).toBe(sleep);
    expect(env.now?.()).toBe(5);
  });

  test("default search runs BM25 keyword cleanly with no degraded warnings or external calls", async () => {
    const { p, storage } = open();
    const fetchCalls: string[] = [];
    const env = buildSearchEnvironment({
      settingsPath: join(p.home, ".knowns", "settings.json"),
      globalStorage: () => undefined,
      fetch: ((url: string) => {
        fetchCalls.push(String(url));
        return Promise.reject(new Error("must not call network"));
      }) as unknown as typeof fetch,
    });
    const out = await searchWithRuntime(storage, env, { query: "auth", limit: 5 });
    expect(out.runtime).toBeUndefined();
    expect(out.mode).toBe("keyword");
    expect(fetchCalls).toEqual([]);
  });
});

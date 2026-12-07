// Keyword search and retrieval over the `full` fixture match the BM25 ranking/scores of the
// reference capture cleanly with zero degraded `_runtime` warnings when semantic search is off.
import { afterAll, describe, expect, test } from "bun:test";
import { retrieveWithRuntime, searchWithRuntime } from "../../src/search/index.ts";
import { cleanup, openFixture, readApi } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => cleanup(...dirs));

function open() {
  const f = openFixture("full");
  dirs.push(f.dir.replace(/\/project$/, ""));
  return f;
}

function stripRuntime<T extends Record<string, unknown>>(obj: T): Omit<T, "_runtime"> {
  const { _runtime: _ignored, ...rest } = obj;
  return rest;
}

describe("keyword search over the full fixture", () => {
  test("search login matches BM25 results cleanly with no degraded warning", async () => {
    const f = open();
    const out = await searchWithRuntime(f.storage, f.env, {
      query: "login",
      type: "",
      mode: "hybrid",
      limit: 20,
    });
    expect(out.runtime).toBeUndefined();
    expect(out.mode).toBe("keyword");
    const expected = (readApi("full", "search.login") as Record<string, unknown>[]).map(
      stripRuntime,
    );
    expect(JSON.stringify(out.results, null, 2)).toBe(JSON.stringify(expected, null, 2));
  });

  test("retrieve bun matches BM25 retrieval cleanly with no degraded warning", async () => {
    const f = open();
    const { response, runtime } = await retrieveWithRuntime(f.storage, f.env, {
      query: "bun",
      mode: "hybrid",
      limit: 20,
    });
    expect(runtime).toBeUndefined();
    const expected = stripRuntime(readApi("full", "retrieve.bun") as Record<string, unknown>);
    expect(JSON.stringify(response, null, 2)).toBe(JSON.stringify(expected, null, 2));
  });
});

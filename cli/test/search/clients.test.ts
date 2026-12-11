// APIEmbedder HTTP client tests against local fakes: request shapes, retry policy, error texts,
// batching, and validation.
import { afterAll, describe, expect, test } from "bun:test";
import { APIEmbedder } from "../../src/search/index.ts";

interface Seen {
  method: string;
  path: string;
  query: string;
  body: string;
  headers: Headers;
}

function serve(handler: (req: Request, url: URL, body: string) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      seen.push({
        method: req.method,
        path: url.pathname,
        query: url.search.slice(1),
        body,
        headers: req.headers,
      });
      return handler(req, url, body);
    },
  });
  return { seen, base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

const servers: { stop: () => void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});
function fake(handler: Parameters<typeof serve>[0]) {
  const s = serve(handler);
  servers.push(s);
  return s;
}

describe("APIEmbedder", () => {
  const cfg = (base: string, extra = {}) => ({
    apiBase: `${base}/v1`,
    model: "m",
    dimensions: 3,
    retry: { maxRetries: 2, initialDelay: 10, maxDelay: 25 },
    ...extra,
  });

  test("posts model and input to /v1/embeddings, prefixes by side, sorts by index", async () => {
    const s = fake(() =>
      Response.json({
        data: [
          { index: 1, embedding: [4, 5, 6] },
          { index: 0, embedding: [1, 2, 3] },
        ],
      }),
    );
    const e = new APIEmbedder(cfg(s.base, { apiKey: "k", queryPrefix: "q: ", docPrefix: "d: " }));
    const q = await e.embedQuery("hi");
    expect([...q]).toEqual([1, 2, 3]); // data sorted by index
    expect(s.seen[0]?.path).toBe("/v1/embeddings");
    expect(s.seen[0]?.body).toBe('{"model":"m","input":["q: hi"]}');
    expect(s.seen[0]?.headers.get("authorization")).toBe("Bearer k");
    await e.embedDocument("doc");
    expect(s.seen[1]?.body).toBe('{"model":"m","input":["d: doc"]}');
  });

  test("an apiBase already ending in /embeddings is used as is", async () => {
    const s = fake(() => Response.json({ data: [{ index: 0, embedding: [1, 2, 3] }] }));
    await new APIEmbedder(cfg(s.base, { apiBase: `${s.base}/custom/embeddings` })).embed("x");
    expect(s.seen[0]?.path).toBe("/custom/embeddings");
  });

  test("batches by size and returns vectors in the original order", async () => {
    const s = fake((_r, _u, body) => {
      const input = (JSON.parse(body) as { input: string[] }).input;
      return Response.json({
        data: input.map((t, i) => ({ index: i, embedding: [t.length, 0, 0] })),
      });
    });
    const e = new APIEmbedder(cfg(s.base, { batchSize: 2 }));
    const out = await e.embedDocumentBatch(["ccc", "a", "bb", "dddd", "e"]);
    expect(out.map((v) => v[0])).toEqual([3, 1, 2, 4, 1]);
    expect(s.seen).toHaveLength(3);
  });

  test("429 and 5xx are retried with exponential backoff", async () => {
    const sleeps: number[] = [];
    const s = fake(() => new Response("overloaded", { status: 503 }));
    const e = new APIEmbedder(cfg(s.base), { sleep: async (ms) => void sleeps.push(ms) });
    await expect(e.embedQuery("x")).rejects.toThrow(
      "embedding API failed after 2 retries: server error (HTTP 503): overloaded",
    );
    expect(s.seen).toHaveLength(3);
    expect(sleeps).toEqual([10, 20]);

    const limited = fake(() => new Response("", { status: 429 }));
    await expect(
      new APIEmbedder(cfg(limited.base), { sleep: async () => {} }).embedQuery("x"),
    ).rejects.toThrow("embedding API failed after 2 retries: rate limited (HTTP 429)");
  });

  test("other 4xx are not retried and a recovery on retry succeeds", async () => {
    const bad = fake(() => new Response("nope", { status: 404 }));
    await expect(new APIEmbedder(cfg(bad.base)).embedQuery("x")).rejects.toThrow(
      "API error (HTTP 404): nope",
    );
    expect(bad.seen).toHaveLength(1);

    let n = 0;
    const flaky = fake(() =>
      ++n < 2
        ? new Response("", { status: 500 })
        : Response.json({ data: [{ index: 0, embedding: [1, 2, 3] }] }),
    );
    const v = await new APIEmbedder(cfg(flaky.base), { sleep: async () => {} }).embedQuery("x");
    expect([...v]).toEqual([1, 2, 3]);
  });

  test("error bodies are truncated at 200 bytes and a malformed body is a parse error", async () => {
    const long = fake(() => new Response("x".repeat(500), { status: 400 }));
    await expect(new APIEmbedder(cfg(long.base)).embedQuery("x")).rejects.toThrow(
      `API error (HTTP 400): ${"x".repeat(200)}...`,
    );
    const junk = fake(() => new Response("{not json", { status: 200 }));
    await expect(new APIEmbedder(cfg(junk.base)).embedQuery("x")).rejects.toThrow(
      /^parse response:/,
    );
  });

  test("validation and model config", () => {
    expect(() => new APIEmbedder({ apiBase: "", model: "m", dimensions: 1 })).toThrow(
      "apiBase is required",
    );
    expect(() => new APIEmbedder({ apiBase: "http://x", model: "", dimensions: 1 })).toThrow(
      "model is required",
    );
    expect(() => new APIEmbedder({ apiBase: "http://x", model: "m", dimensions: 0 })).toThrow(
      "dimensions must be positive",
    );
    const e = new APIEmbedder({ apiBase: "http://x", model: "m", dimensions: 3 });
    expect(e.modelConfig().maxTokens).toBe(512);
    expect(
      new APIEmbedder({
        apiBase: "http://x",
        model: "m",
        dimensions: 3,
        maxTokens: 8192,
      }).modelConfig().maxTokens,
    ).toBe(8192);
  });
});

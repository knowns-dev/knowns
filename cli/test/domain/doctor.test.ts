// The doctor library: runner semantics, network checks against a local server, local search checks
// (no Qdrant or Ollama checks/warnings), and the import-removal notice.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importsRemovedChecker } from "../../src/domain/doctor/imports.ts";
import { type LocalDeps, localCheckers } from "../../src/domain/doctor/local.ts";
import { type Checker, inactiveProject, run } from "../../src/domain/doctor/model.ts";
import {
  type OnlineDeps,
  onlineCheckers,
  type ProviderTarget,
} from "../../src/domain/doctor/online.ts";
import { createStorage } from "../../src/storage/adapters.ts";
import { Store } from "../../src/storage/core/index.ts";

const opts = { project: inactiveProject() };
const check = (id: string, fn: Checker["check"], timeoutMs?: number): Checker => ({
  id,
  scope: "project",
  check: fn,
  ...(timeoutMs ? { timeoutMs } : {}),
});

describe("runner", () => {
  test("orders by scope then id, derives the verdict and the exit code", async () => {
    const r = await run(opts, [
      { id: "z.b", scope: "ai", check: () => ({ status: "warn", summary: "w" }) },
      { id: "a.a", scope: "ai", check: () => ({ status: "pass", summary: "p" }) },
      { id: "p.p", scope: "project", check: () => ({ status: "skip", summary: "s" }) },
    ]);
    expect(r.checks.map((c) => c.id)).toEqual(["p.p", "a.a", "z.b"]);
    expect(r.summary).toEqual({ pass: 1, warn: 1, fail: 0, skip: 1 });
    expect(r.verdict).toBe("degraded");
    expect(r.checks[2]?.remediation?.description).toContain("rerun knowns doctor");
    expect(r.checks[0]?.skipReason).toBe("not_applicable");
  });

  test("a throwing, slow or lying checker becomes a normalized failure", async () => {
    const r = await run(opts, [
      check("a.throws", () => {
        throw new Error("secret detail");
      }),
      check("b.slow", () => new Promise(() => {}), 20),
      check("c.badstatus", () => ({ status: "meh" as never, summary: "x" })),
      check("d.unsafe", () => ({ status: "pass", summary: "x", evidence: { Bad_Key: 1 } })),
    ]);
    expect(r.checks.map((c) => [c.summary, c.evidence])).toEqual([
      ["Check could not complete", { errorCode: "checker_error" }],
      ["Check timed out", { errorCode: "checker_timeout" }],
      ["Check returned an invalid status", { errorCode: "invalid_status" }],
      ["Check produced unsafe evidence", { errorCode: "unsafe_evidence" }],
    ]);
    expect(r.verdict).toBe("unhealthy");
  });

  test("duplicate ids and unknown scopes are engine errors", async () => {
    await expect(
      run(opts, [
        check("x", () => ({ status: "pass", summary: "" })),
        check("x", () => ({ status: "pass", summary: "" })),
      ]),
    ).rejects.toThrow("duplicate doctor checker ID");
    await expect(run({ ...opts, scopes: ["nope" as never] }, [])).rejects.toThrow(
      "unknown doctor scope",
    );
  });
});

describe("network checks", () => {
  let server: ReturnType<typeof Bun.serve>;
  let versionBody: unknown = { version: "99.0.0" };
  let status = 200;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/version")
          return typeof versionBody === "string"
            ? new Response(versionBody)
            : Response.json(versionBody, { status });
        if (path.endsWith("/embeddings")) return new Response(null, { status });
        return new Response("?", { status: 500 });
      },
    });
  });
  afterAll(() => server.stop(true));
  const url = () => `http://127.0.0.1:${server.port}`;

  const deps = (
    target: ProviderTarget | undefined,
    over: Partial<OnlineDeps> = {},
  ): OnlineDeps => ({
    fetch,
    versionUrl: `${url()}/version`,
    loadProvider: () => target,
    lookPath: () => undefined,
    ...over,
  });
  const result = async (d: OnlineDeps, id: string) => {
    const r = await run(
      opts,
      onlineCheckers(d).filter((c) => c.id === id),
    );
    return r.checks[0];
  };
  const target = (over: Partial<ProviderTarget> = {}): ProviderTarget => ({
    id: "prov",
    kind: "api",
    model: "text-embedding-3-small",
    apiBase: `${url()}/v1`,
    apiKey: "sk-secret",
    ...over,
  });

  test("online.version: newer, current, bad responses", async () => {
    status = 200;
    versionBody = { version: "99.0.0" };
    expect(await result(deps(undefined), "online.version")).toMatchObject({
      status: "warn",
      summary: "A newer Knowns version is available",
      evidence: { latestVersion: "99.0.0" },
    });
    versionBody = { version: "0.0.1" };
    expect(await result(deps(undefined), "online.version")).toMatchObject({
      status: "pass",
      summary: "Knowns is up to date",
    });
    for (const bad of [{ version: "" }, { version: "not a version" }, "nope"]) {
      versionBody = bad;
      expect(await result(deps(undefined), "online.version")).toMatchObject({
        status: "warn",
        evidence: { errorCode: "version_invalid_response" },
      });
    }
    versionBody = { version: "1.0.0" };
    status = 503;
    expect(await result(deps(undefined), "online.version")).toMatchObject({
      evidence: { errorCode: "version_unexpected_status", statusCode: 503 },
    });
    status = 200;
    expect(
      await result(deps(undefined, { versionUrl: "http://127.0.0.1:1/x" }), "online.version"),
    ).toMatchObject({
      summary: "Version service is unreachable",
      evidence: { errorCode: "network_request_failed" },
    });
  });

  test("search.provider-endpoint: not configured, incomplete, bad url", async () => {
    expect(await result(deps(undefined), "search.provider-endpoint")).toMatchObject({
      status: "skip",
      skipReason: "not_configured",
    });
    const incomplete = deps(undefined, {
      loadProvider: () => {
        throw new Error("x");
      },
    });
    expect(await result(incomplete, "search.provider-endpoint")).toMatchObject({
      status: "warn",
      evidence: { errorCode: "provider_settings_incomplete" },
    });
    expect(
      await result(deps(target({ apiBase: "ftp://x" })), "search.provider-endpoint"),
    ).toMatchObject({ evidence: { errorCode: "provider_url_invalid" } });
    expect(
      await result(deps(target({ apiBase: "http://user:pw@host/v1" })), "search.provider-endpoint"),
    ).toMatchObject({ evidence: { errorCode: "provider_url_invalid" } });
  });

  test("search.provider-endpoint: HTTP statuses map to the documented verdicts", async () => {
    const expected: Array<[number, string, string]> = [
      [200, "pass", ""],
      [401, "fail", "provider_auth_rejected"],
      [403, "fail", "provider_auth_rejected"],
      [404, "fail", "provider_endpoint_missing"],
      [408, "warn", "provider_timeout"],
      [429, "warn", "provider_rate_limited"],
      [500, "fail", "provider_server_error"],
    ];
    for (const [code, st, errorCode] of expected) {
      status = code;
      const r = await result(deps(target()), "search.provider-endpoint");
      expect(r?.status).toBe(st as never);
      if (errorCode) expect(r?.evidence).toMatchObject({ errorCode, statusCode: code });
      // The API key never reaches the output.
      expect(JSON.stringify(r)).not.toContain("sk-secret");
    }
    status = 200;
    const unreachable = await result(
      deps(target({ apiBase: "http://127.0.0.1:1/v1" })),
      "search.provider-endpoint",
    );
    expect(unreachable).toMatchObject({
      status: "warn",
      evidence: { errorCode: "network_request_failed", reachable: false },
    });
  });

  test("search.provider-endpoint: a sensitive-looking provider id gets no command", async () => {
    status = 401;
    const r = await result(deps(target({ id: "my-api-key" })), "search.provider-endpoint");
    expect(r?.remediation?.command).toBeUndefined();
    const ok = await result(deps(target({ id: "prov" })), "search.provider-endpoint");
    expect(ok?.remediation?.command).toBe("knowns provider test prov");
    status = 200;
  });
});

describe("local checks over fake dependencies", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "knowns-doctor-")));
  const store = Store.open(join(root, ".knowns"));
  store.init("proj");
  const storage = createStorage(store);
  const project = { store, storage };

  const deps = (): LocalDeps => ({
    project,
    env: {},
    readiness: () => ({ active: true }) as never,
    embedding: () => [],
    lspStatuses: async () => [],
    lspIds: () => [],
    runtimeHooks: () => [],
    runtimeNames: () => [],
    skillsOutOfSync: () => false,
    globalSkills: () => [],
    globalScope: () => "",
    exists: () => false,
    lookPath: () => undefined,
    readFile: () => "",
  });

  test("never registers Qdrant checks and skips search checks cleanly when semantic search is off", async () => {
    const checks = localCheckers(deps());
    expect(checks.some((c) => c.id.includes("qdrant"))).toBe(false);
    const searchChecks = checks.filter((c) => c.scope === "search");
    const r = await run(opts, searchChecks);
    expect(r.checks.every((c) => c.status === "skip" && c.skipReason === "config_disabled")).toBe(
      true,
    );
    expect(JSON.stringify(r)).not.toMatch(/qdrant|ollama/i);
  });
});

describe("import removal notice (D8)", () => {
  const mk = (populate: boolean) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "knowns-doctor-imp-")));
    const store = Store.open(join(root, ".knowns"));
    store.init("proj");
    if (populate) {
      mkdirSync(join(store.root, "imports", "pkg"), { recursive: true });
      writeFileSync(join(store.root, "imports", "pkg", "a.md"), "# a\n");
    }
    return { store, storage: createStorage(store) };
  };
  test("no check for a missing or empty imports directory", () => {
    expect(importsRemovedChecker(mk(false))).toBeUndefined();
    expect(importsRemovedChecker(undefined)).toBeUndefined();
  });
  test("a populated imports directory is a warning that says imports stay readable", async () => {
    const checker = importsRemovedChecker(mk(true)) as Checker;
    const r = await run(opts, [checker]);
    expect(r.checks[0]).toMatchObject({
      id: "project.imports",
      status: "warn",
      summary: "Import management was removed; imported content stays readable",
    });
    expect(r.checks[0]?.remediation?.description).toContain("remains readable and searchable");
  });
});

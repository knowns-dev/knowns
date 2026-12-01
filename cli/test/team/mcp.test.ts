// The MCP `team` tool and the assigned-issue signal in the Knowns Guidance hook, against the stub
// Team server. MCP runs in process (newMcpApp), the hook through the CLI (runtime-memory hook).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { teamIO } from "../../src/cli/commands/team.ts";
import { newMcpApp } from "../../src/mcp/index.ts";
import type { McpLogger } from "../../src/mcp/log.ts";
import { runTs } from "../cli/oracle.ts";
import { withProcessEnv } from "../helpers/process-env.ts";
import { makeIssue, STUB_TOKEN, type StubTeam, startStubTeam } from "./stub-team.ts";

const FIXTURE_CONFIG = join(import.meta.dir, "..", "fixtures", "full", ".knowns", "config.json");
const silent = { printf() {} } as unknown as McpLogger;
const T0 = "2026-11-30T09:00:00.000Z";

let stub: StubTeam;
let project: string;
let home: string;
let env: Record<string, string>;

beforeEach(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "knowns-team-mcp-")));
  project = join(root, "project");
  home = join(root, "home");
  mkdirSync(join(project, ".knowns"), { recursive: true });
  mkdirSync(home);
  copyFileSync(FIXTURE_CONFIG, join(project, ".knowns", "config.json"));
  env = { HOME: home, USERPROFILE: home, USER: "tester", KNOWNS_RUNTIME_INLINE: "1" };
  stub = startStubTeam();
  stub.issues.set("TEAM-1", makeIssue("TEAM-1"));
});

afterEach(() => {
  stub.stop();
  teamIO.readStdin = async () => "";
});

const run = (args: string[], extra: Record<string, string> = {}) =>
  runTs(args, { env: { ...env, ...extra }, cwd: project });

async function link() {
  teamIO.readStdin = async () => STUB_TOKEN;
  const r = await run(["team", "link", stub.url, "--project", "TEAM", "--token-stdin"]);
  expect(r.code).toBe(0);
}

interface Mcp {
  list(): Promise<string[]>;
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

/** An in-process MCP session in the project, with the sandbox env on process.env. */
async function withMcp<T>(fn: (mcp: Mcp) => Promise<T>): Promise<T> {
  return withProcessEnv(env, async () => {
    const app = newMcpApp(project, silent, { cwd: project });
    let id = 1;
    const rpc = async (method: string, params?: unknown) =>
      app.server.handle({ jsonrpc: "2.0", id: id++, method, ...(params ? { params } : {}) });
    try {
      await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-agent", version: "1" },
      });
      await app.begin();
      return await fn({
        list: async () => {
          const r = (await rpc("tools/list")) as { result: { tools: { name: string }[] } };
          return r.result.tools.map((t) => t.name);
        },
        call: async (name, args) => {
          const r = (await rpc("tools/call", { name, arguments: args })) as {
            result: { content: { text: string }[]; isError?: boolean };
          };
          return { text: r.result.content[0]?.text ?? "", isError: r.result.isError === true };
        },
      });
    } finally {
      app.cleanup("test");
    }
  });
}

describe("MCP tool list", () => {
  test("no team tool without a link, one with a link", async () => {
    const before = await withMcp((m) => m.list());
    expect(before).not.toContain("team");
    await link();
    const after = await withMcp((m) => m.list());
    expect(after.filter((n) => n !== "team")).toEqual(before);
    expect(after).toContain("team");
  });
});

describe("MCP team actions", () => {
  test("pull, then status in-progress and in-review push to Team", async () => {
    await link();
    await withMcp(async (m) => {
      const pulled = await m.call("team", { action: "pull", issueKey: "TEAM-1" });
      expect(pulled.isError).toBe(false);
      const p = JSON.parse(pulled.text);
      expect(p).toMatchObject({ issueKey: "TEAM-1", action: "created", anchored: true });
      const again = JSON.parse((await m.call("team", { action: "pull", issueKey: "TEAM-1" })).text);
      expect(again).toMatchObject({ taskId: p.taskId, action: "unchanged" });

      const s1 = await m.call("team", {
        action: "status",
        taskId: p.taskId,
        status: "in-progress",
      });
      expect(s1.isError).toBe(false);
      expect(JSON.parse(s1.text)).toMatchObject({ status: "in-progress", delivered: true });
      const s2 = await m.call("team", {
        action: "status",
        issueKey: "TEAM-1",
        status: "in-review",
      });
      expect(JSON.parse(s2.text)).toMatchObject({ status: "in-review", delivered: true });
    });
    expect(stub.issues.get("TEAM-1")?.status).toBe("in-review");
    expect(stub.delivered.map((d) => [d.type, d.sequence])).toEqual([
      ["status", 1],
      ["status", 2],
    ]);
  });

  test("a done attempt returns the rule, changes nothing and queues nothing", async () => {
    await link();
    await withMcp(async (m) => {
      const p = JSON.parse((await m.call("team", { action: "pull", issueKey: "TEAM-1" })).text);
      await m.call("team", { action: "status", taskId: p.taskId, status: "in-progress" });
      const before = stub.requests.length;
      const done = await m.call("team", { action: "status", taskId: p.taskId, status: "done" });
      expect(done.isError).toBe(true);
      expect(done.text).toContain("Only a human may complete or reopen an issue.");
      expect(done.text).toContain("human-only-completion");
      expect(stub.requests.length).toBe(before);
      const task = JSON.parse((await m.call("tasks", { action: "get", taskId: p.taskId })).text);
      expect(task.status).toBe("in-progress");
      // Skipping review is refused too.
      const back = await m.call("team", {
        action: "status",
        taskId: p.taskId,
        status: "in-review",
      });
      expect(back.isError).toBe(false);
    });
    expect(stub.delivered.map((d) => d.sequence)).toEqual([1, 2]);
  });

  test("tasks.update on a bound task reports the rule and the guard", async () => {
    await link();
    await withMcp(async (m) => {
      const p = JSON.parse((await m.call("team", { action: "pull", issueKey: "TEAM-1" })).text);
      const done = await m.call("tasks", { action: "update", taskId: p.taskId, status: "done" });
      expect(done.isError).toBe(false);
      expect(done.text).toContain("Knowns Team: TEAM-1 todo -> done");
      const title = await m.call("tasks", { action: "update", taskId: p.taskId, title: "x" });
      expect(title.isError).toBe(true);
      expect(title.text).toContain("Knowns Team issue TEAM-1");
    });
    expect(stub.delivered).toEqual([]);
  });

  test("propose is idempotent on proposalKey", async () => {
    await link();
    await withMcp(async (m) => {
      const args = {
        action: "propose",
        kind: "decision",
        issueKey: "TEAM-1",
        title: "Standardise on pgvector",
        context: "Two vector stores today.",
        decision: "Use pgvector everywhere.",
        tags: ["storage"],
      };
      const first = JSON.parse((await m.call("team", args)).text);
      expect(first).toMatchObject({ kind: "decision", state: "proposed", created: true });
      const retry = JSON.parse((await m.call("team", args)).text);
      expect(retry).toMatchObject({ proposalId: first.proposalId, created: false });
      const keyed = JSON.parse((await m.call("team", { ...args, proposalKey: "other-key" })).text);
      expect(keyed.proposalId).not.toBe(first.proposalId);
      const doc = JSON.parse(
        (await m.call("team", { action: "propose", kind: "doc", title: "Notes", content: "# Hi" }))
          .text,
      );
      expect(doc).toMatchObject({ kind: "doc", state: "draft" });
      const bad = await m.call("team", { action: "propose", kind: "decision", title: "No body" });
      expect(bad.isError).toBe(true);
    });
    expect(stub.proposals.size).toBe(3);
  });

  test("context and onboarding proxy Team", async () => {
    await link();
    await withMcp(async (m) => {
      const ctx = JSON.parse(
        (await m.call("team", { action: "context", issueKey: "team-1" })).text,
      );
      expect(ctx.issue.key).toBe("TEAM-1");
      expect(ctx.decisions[0].title).toBe("Use pgvector");
      const ob = JSON.parse((await m.call("team", { action: "onboarding" })).text);
      expect(ob).toEqual({ doc: null, scope: null });
      const missing = await m.call("team", { action: "context", issueKey: "TEAM-99" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain("404");
    });
    expect(stub.requests.some((r) => r.path === "/api/agent/context?issue=TEAM-1")).toBe(true);
  });

  test("unreachable Team: status still changes locally and queues", async () => {
    await link();
    await withMcp(async (m) => {
      const p = JSON.parse((await m.call("team", { action: "pull", issueKey: "TEAM-1" })).text);
      stub.stop();
      const s = JSON.parse(
        (await m.call("team", { action: "status", taskId: p.taskId, status: "in-progress" })).text,
      );
      expect(s).toMatchObject({ status: "in-progress", delivered: false, queued: 1 });
      const ctx = await m.call("team", { action: "context", issueKey: "TEAM-1" });
      expect(ctx.isError).toBe(true);
      expect(ctx.text).toContain("unreachable");
    });
  });
});

describe("assigned-issue signal in the Knowns Guidance hook", () => {
  const signal = (key: string) => ({
    type: "issue-assigned" as const,
    issueKey: key,
    projectKey: "TEAM",
    title: `Work on ${key}`,
    version: 1,
    assignedAt: T0,
  });
  const hook = () =>
    run(["runtime-memory", "hook", "--runtime", "claude-code", "--event", "UserPromptSubmit"], {
      KNOWNS_RUNTIME_PROMPT: "what should I do next?",
    });
  const signalRequests = () => stub.requests.filter((r) => r.path.startsWith("/api/link/signals"));
  const cacheFile = () => {
    const dir = join(home, ".knowns", "team", "signals");
    return join(dir, readdirSync(dir)[0] as string);
  };
  const ageCache = () => {
    const c = JSON.parse(readFileSync(cacheFile(), "utf8"));
    c.fetchedAt = "2026-01-01T00:00:00.000Z";
    writeFileSync(cacheFile(), JSON.stringify(c));
  };

  test("unlinked: the hook says nothing about Team and touches no Team file", async () => {
    const r = await hook();
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("Knowns Team");
    expect(existsSync(join(home, ".knowns", "team"))).toBe(false);
  });

  test("shows a cached signal, revalidates with If-None-Match, drops it once pulled", async () => {
    await link();
    stub.issues.set("TEAM-5", makeIssue("TEAM-5"));
    stub.signals = [signal("TEAM-5")];
    const first = await hook();
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('TEAM-5 "Work on TEAM-5" is assigned to you (v1)');
    expect(signalRequests()).toHaveLength(1);

    // Fresh cache: no request at all.
    expect((await hook()).stdout).toContain("TEAM-5");
    expect(signalRequests()).toHaveLength(1);

    // Stale cache: revalidated, 304, still shown.
    ageCache();
    expect((await hook()).stdout).toContain("TEAM-5");
    expect(signalRequests()).toHaveLength(2);
    expect(stub.requests.at(-1)?.path).toBe("/api/link/signals?project=TEAM");

    expect((await run(["team", "pull", "TEAM-5"])).code).toBe(0);
    expect((await hook()).stdout).not.toContain("TEAM-5");
  });

  test("an unreachable or slow Team adds nothing and costs at most the cap", async () => {
    await link();
    stub.signals = [signal("TEAM-7")];
    stub.delayMs = 3000;
    let started = Date.now();
    const slow = await hook();
    expect(slow.code).toBe(0);
    expect(slow.stdout).not.toContain("Knowns Team");
    expect(Date.now() - started).toBeLessThan(2500);

    stub.delayMs = undefined;
    ageCache();
    expect((await hook()).stdout).toContain("TEAM-7");
    stub.stop();
    ageCache();
    started = Date.now();
    const down = await hook();
    expect(down.code).toBe(0);
    // The cached list is kept.
    expect(down.stdout).toContain("TEAM-7");
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

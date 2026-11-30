// The Team section of resolve (TEAM-Y4F2BX), CLI and MCP, against the stub Team server. Without a
// link, and for an unbound task, the output must be byte-identical to what resolve printed before.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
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

let stub: StubTeam;
let project: string;
let env: Record<string, string>;

beforeEach(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "knowns-team-resolve-")));
  project = join(root, "project");
  const home = join(root, "home");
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

const run = (args: string[]) => runTs(args, { env, cwd: project });

async function link() {
  teamIO.readStdin = async () => STUB_TOKEN;
  expect((await run(["team", "link", stub.url, "--project", "TEAM", "--token-stdin"])).code).toBe(
    0,
  );
}

async function createTask(title: string): Promise<string> {
  const r = await run(["task", "create", title, "-d", "See @doc/missing for context"]);
  const id = /Created task (\S+):/.exec(r.stdout)?.[1];
  if (!id) throw new Error(r.stdout + r.stderr);
  return id;
}

async function pull(): Promise<string> {
  const r = await run(["team", "pull", "TEAM-1"]);
  const id = /task (\S+) from/.exec(r.stdout)?.[1];
  if (!id) throw new Error(r.stdout + r.stderr);
  return id;
}

const VARIANTS = (id: string): string[][] => [
  ["resolve", `@task-${id}`],
  ["resolve", `@task-${id}`, "--plain"],
  ["resolve", `@task-${id}`, "--json"],
  ["resolve", `@task-${id}`, "--depth", "2"],
  ["resolve", `@task-${id}`, "--depth", "2", "--plain"],
  ["resolve", `@task-${id}`, "--depth", "2", "--json"],
];

async function mcpResolve(args: Record<string, unknown>): Promise<string> {
  return withProcessEnv(env, async () => {
    const app = newMcpApp(project, silent, { cwd: project });
    try {
      await app.begin();
      const r = (await app.server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search", arguments: { action: "resolve", ...args } },
      })) as { result: { content: { text: string }[] } };
      return r.result.content[0]?.text ?? "";
    } finally {
      app.cleanup("test");
    }
  });
}

describe("resolve without a Team section", () => {
  test("no link, and an unbound task after linking, print exactly the same", async () => {
    const id = await createTask("Local work");
    const before: string[] = [];
    for (const args of VARIANTS(id)) {
      const r = await run(args);
      expect(r.code).toBe(0);
      before.push(r.stdout + r.stderr);
    }
    const mcpBefore = [
      await mcpResolve({ ref: `@task-${id}` }),
      await mcpResolve({ ref: `@task-${id}`, depth: 2 }),
    ];
    expect(before.join("")).not.toContain("Team");

    await link();
    await pull();
    const after: string[] = [];
    for (const args of VARIANTS(id)) after.push((await run(args)).stdout);
    expect(after).toEqual(before);
    expect([
      await mcpResolve({ ref: `@task-${id}` }),
      await mcpResolve({ ref: `@task-${id}`, depth: 2 }),
    ]).toEqual(mcpBefore);
    // Unbound: Team was never asked.
    expect(stub.requests.some((r) => r.path.startsWith("/api/graph"))).toBe(false);
  });
});

describe("resolve of a bound task", () => {
  test("adds the issue, then decisions, docs and issues; drops what does not parse", async () => {
    await link();
    const id = await pull();
    const r = await run(["resolve", `@task-${id}`, "--json"]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.entity.id).toBe(id);
    expect(out.team).toMatchObject({
      issueKey: "TEAM-1",
      issue: { type: "issue", id: "TEAM-1", title: "Issue TEAM-1" },
      decisions: [{ id: "dec-1", title: "Use pgvector" }],
      docs: [{ id: "doc-1", title: "Storage design" }],
      issues: [{ id: "TEAM-3", title: "Blocking work" }],
      edges: 2,
      truncated: false,
      // The unknown node type and the broken edge.
      dropped: 2,
    });
    const keys = Object.keys(out);
    expect(keys.at(-1)).toBe("team");

    const plain = (await run(["resolve", `@task-${id}`, "--plain"])).stdout;
    expect(plain).toContain("\nTeam Issue: TEAM-1 Issue TEAM-1\n");
    expect(plain).toContain("Team Decisions: 1\n  - dec-1 Use pgvector\n");
    expect(plain).toContain("Team Docs: 1\n  - doc-1 Storage design\n");
    expect(plain).not.toContain("whiteboard");

    const deep = await run(["resolve", `@task-${id}`, "--depth", "3", "--json"]);
    expect(JSON.parse(deep.stdout).team.issueKey).toBe("TEAM-1");
    expect(stub.requests.at(-1)?.path).toBe("/api/graph?type=issue&id=TEAM-1&depth=3");

    const mcp = JSON.parse(await mcpResolve({ ref: `@task-${id}` }));
    expect(mcp.team.decisions[0].id).toBe("dec-1");
  });

  test("Team down: the local result is intact and the section is one line", async () => {
    await link();
    const id = await pull();
    const upJson = JSON.parse((await run(["resolve", `@task-${id}`, "--json"])).stdout);
    const upPlain = (await run(["resolve", `@task-${id}`, "--plain"])).stdout;
    stub.stop();
    const downJson = JSON.parse((await run(["resolve", `@task-${id}`, "--json"])).stdout);
    const downPlain = (await run(["resolve", `@task-${id}`, "--plain"])).stdout;

    const { team: upTeam, ...upLocal } = upJson;
    const { team: downTeam, ...downLocal } = downJson;
    expect(downLocal).toEqual(upLocal);
    expect(upTeam.issue).toBeDefined();
    expect(Object.keys(downTeam).sort()).toEqual(["error", "issueKey"]);
    expect(downTeam.error).toContain("unreachable");

    const local = upPlain.slice(0, upPlain.indexOf("\nTeam Issue:"));
    expect(downPlain.startsWith(local)).toBe(true);
    const tail = downPlain.slice(local.length);
    expect(tail).toMatch(/^\nTeam: TEAM-1 not available \(.*unreachable.*\)\n$/);
  });
});

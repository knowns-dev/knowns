// Team work on the runtime daemon's idle tick: drain and signal refresh when linked, nothing at all
// (not even a file check) until something marked the daemon as linked.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newMcpApp } from "../../src/mcp/index.ts";
import type { McpLogger } from "../../src/mcp/log.ts";
import {
  markTeamLinked,
  resetTeamTick,
  TEAM_TICK_INTERVAL_MS,
  teamTick,
  teamTickMarked,
} from "../../src/team/daemon-tick.ts";
import { enqueue, loadQueue } from "../../src/team/queue.ts";
import { signalsPath } from "../../src/team/signals.ts";
import { removeLink, saveLink } from "../../src/team/store.ts";
import { withProcessEnv } from "../helpers/process-env.ts";
import { makeIssue, STUB_TOKEN, type StubTeam, startStubTeam } from "./stub-team.ts";

const silent = { printf() {} } as unknown as McpLogger;
let stub: StubTeam;
let env: Record<string, string>;
let root: string;
let home: string;

beforeEach(() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "knowns-team-tick-")));
  root = join(dir, "project", ".knowns");
  home = join(dir, "home");
  mkdirSync(root, { recursive: true });
  mkdirSync(home);
  writeFileSync(join(root, "config.json"), "{}");
  env = { HOME: home, USERPROFILE: home, KNOWNS_RUNTIME_INLINE: "1" };
  stub = startStubTeam();
  stub.issues.set("TEAM-1", makeIssue("TEAM-1"));
  resetTeamTick();
});

afterEach(() => {
  stub.stop();
  resetTeamTick();
});

const note = (n: string) => ({
  type: "notes" as const,
  issueKey: "TEAM-1",
  sentAt: new Date().toISOString(),
  notes: n,
});

describe("daemon team tick", () => {
  test("unmarked: does nothing, even with a link on disk", async () => {
    await withProcessEnv(env, async () => {
      const link = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      await enqueue(link, [note("a")]);
      expect(teamTick(Date.now())).toBeUndefined();
      expect(stub.requests).toEqual([]);
      expect(loadQueue(link.projectId).pending).toHaveLength(1);
    });
  });

  test("unlinked machine: an MCP session does not mark, and no Team folder appears", async () => {
    await withProcessEnv(env, async () => {
      const app = newMcpApp(join(root, ".."), silent, { cwd: join(root, "..") });
      app.cleanup("test");
      expect(teamTickMarked()).toBe(false);
      expect(existsSync(join(home, ".knowns", "team"))).toBe(false);
    });
  });

  test("an MCP session on a linked machine marks it", async () => {
    await withProcessEnv(env, async () => {
      saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      const app = newMcpApp(join(root, ".."), silent, { cwd: join(root, "..") });
      app.cleanup("test");
      expect(teamTickMarked()).toBe(true);
    });
  });

  test("marked: drains queued pushes and refreshes signals, once per interval", async () => {
    await withProcessEnv(env, async () => {
      const link = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      await enqueue(link, [note("a"), note("b")]);
      markTeamLinked();
      const now = Date.now();
      const run = teamTick(now);
      expect(run).toBeDefined();
      // No overlap while it runs.
      expect(teamTick(now + TEAM_TICK_INTERVAL_MS + 1)).toBeUndefined();
      await run;
      expect(stub.delivered.map((p) => p.sequence)).toEqual([1, 2]);
      expect(loadQueue(link.projectId).pending).toEqual([]);
      expect(existsSync(signalsPath(link.projectId))).toBe(true);
      // Within the interval: nothing.
      expect(teamTick(now + 1000)).toBeUndefined();
      await enqueue(link, [note("c")]);
      await teamTick(now + TEAM_TICK_INTERVAL_MS + 1);
      expect(stub.delivered.map((p) => p.sequence)).toEqual([1, 2, 3]);
    });
  });

  test("Team down: the tick never throws and keeps the pushes", async () => {
    await withProcessEnv(env, async () => {
      const link = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      await enqueue(link, [note("a")]);
      stub.stop();
      markTeamLinked();
      await teamTick(Date.now());
      expect(loadQueue(link.projectId).pending).toHaveLength(1);
    });
  });

  test("after the last unlink the mark clears", async () => {
    await withProcessEnv(env, async () => {
      const link = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      removeLink(link.projectId, 0);
      markTeamLinked();
      await teamTick(Date.now());
      expect(teamTickMarked()).toBe(false);
    });
  });
});

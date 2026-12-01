// Push builder and queue units: the projection the builder reads, the status mapping, and the
// queue's recovery from `sequence_out_of_order` and a torn last line.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPushes, evidenceKind, pushView } from "../../src/team/push.ts";
import { drain, enqueue, loadQueue } from "../../src/team/queue.ts";
import { queuePath, saveLink } from "../../src/team/store.ts";
import { withProcessEnv } from "../helpers/process-env.ts";
import { makeIssue, STUB_TOKEN, type StubTeam, startStubTeam } from "./stub-team.ts";

const NOW = new Date("2026-11-30T10:00:00.000Z");
const view = (status: string, criteria: boolean[] = [], notes = "") => ({
  status,
  criteria,
  notes,
});

describe("buildPushes", () => {
  test("the projection holds only status, criteria flags and notes", () => {
    const v = pushView({
      status: "todo",
      acceptanceCriteria: [{ completed: true }],
      implementationNotes: "n",
      // Extra fields of a real task are simply not read.
      ...({ implementationPlan: "plan", subtasks: ["x"], timeEntries: [] } as object),
    });
    expect(v).toEqual({ status: "todo", criteria: [true], notes: "n" });
  });

  test("status maps through mapCliStatus; CLI-only statuses push nothing", () => {
    expect(buildPushes("TEAM-1", view("todo"), view("in-review"), NOW)).toEqual([
      { type: "status", issueKey: "TEAM-1", sentAt: NOW.toISOString(), status: "in-review" },
    ]);
    expect(buildPushes("TEAM-1", view("todo"), view("on-hold"), NOW)).toEqual([]);
    expect(buildPushes("TEAM-1", view("todo"), view("urgent"), NOW)).toEqual([]);
    expect(buildPushes("TEAM-1", view("blocked"), view("on-hold"), NOW)).toEqual([
      {
        type: "status",
        issueKey: "TEAM-1",
        sentAt: NOW.toISOString(),
        blocked: { blocked: false, reason: null },
      },
    ]);
    expect(buildPushes("TEAM-1", view("todo"), view("blocked"), NOW)[0]).toMatchObject({
      blocked: { blocked: true, reason: "Blocked in Knowns CLI" },
    });
  });

  test("progress on a completion or count change, notes when non-empty", () => {
    expect(buildPushes("TEAM-1", view("todo", [false]), view("todo", [true]), NOW)).toEqual([
      {
        type: "progress",
        issueKey: "TEAM-1",
        sentAt: NOW.toISOString(),
        progress: { completed: 1, total: 1 },
      },
    ]);
    expect(buildPushes("TEAM-1", view("todo", [], "a"), view("todo", [], ""), NOW)).toEqual([]);
    expect(buildPushes("TEAM-1", view("todo"), view("todo"), NOW)).toEqual([]);
  });

  test("evidence kind from the URL", () => {
    expect(evidenceKind("https://github.com/a/b/pull/3")).toBe("pull-request");
    expect(evidenceKind("https://gitlab.com/a/b/-/merge_requests/3")).toBe("pull-request");
    expect(evidenceKind("https://ci.example.com/run/9")).toBe("evidence");
  });
});

describe("queue recovery", () => {
  let stub: StubTeam;
  let env: Record<string, string>;
  let root: string;

  beforeEach(() => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "knowns-team-queue-")));
    root = join(dir, "project", ".knowns");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "config.json"), "{}");
    env = { HOME: join(dir, "home"), USERPROFILE: join(dir, "home") };
    stub = startStubTeam();
    stub.issues.set("TEAM-1", makeIssue("TEAM-1"));
  });
  afterEach(() => stub.stop());

  const note = (n: string) => ({
    type: "notes" as const,
    issueKey: "TEAM-1",
    sentAt: NOW.toISOString(),
    notes: n,
  });

  test("sequence_out_of_order renumbers from expectedSequence and resends", async () => {
    await withProcessEnv(env, async () => {
      const link = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      await enqueue(link, [note("a"), note("b"), note("c")]);
      // Lose the first queued push, as a damaged queue file would.
      const path = queuePath(link.projectId);
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      writeFileSync(path, `${lines.slice(1).join("\n")}\n`);
      const result = await drain(link);
      expect(result).toMatchObject({ applied: 2, pending: 0, rejected: [] });
      expect(stub.delivered.map((p) => [p.sequence, (p as { notes: string }).notes])).toEqual([
        [1, "b"],
        [2, "c"],
      ]);
      // The counter continues after the renumbered ones.
      const [next] = await enqueue(link, [note("d")]);
      expect(next?.sequence).toBe(3);
    });
  });

  test("a torn last line is ignored and the counter survives compaction", async () => {
    await withProcessEnv(env, async () => {
      const link = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      await enqueue(link, [note("a")]);
      expect((await drain(link)).pending).toBe(0);
      appendFileSync(queuePath(link.projectId), '{"op":"push","push":{"issu');
      expect(loadQueue(link.projectId).pending).toEqual([]);
      const [next] = await enqueue(link, [note("b")]);
      expect(next?.sequence).toBe(2);
      expect((await drain(link)).applied).toBe(1);
    });
  });

  test("a push the contract rejects is never queued", async () => {
    await withProcessEnv(env, async () => {
      const link = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      await expect(enqueue(link, [note("")])).rejects.toThrow();
      expect(loadQueue(link.projectId).pending).toEqual([]);
    });
  });

  test("a relink to another Team project starts a fresh client id", async () => {
    await withProcessEnv(env, async () => {
      const a = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, STUB_TOKEN);
      const same = saveLink(root, { serverUrl: stub.url, projectKey: "TEAM" }, "rotated");
      const other = saveLink(root, { serverUrl: stub.url, projectKey: "OTHER" }, STUB_TOKEN);
      expect(same.clientId).toBe(a.clientId);
      expect(other.clientId).not.toBe(a.clientId);
    });
  });
});

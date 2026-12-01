// `knowns team` end to end against a stub Team server (test/team/stub-team.ts): link, pull twice,
// the read-only guard, pushes from task edits, an outage and the ordered drain after it, a rejected
// push consuming its sequence, a 401 pausing the queue, evidence, and unlink.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { teamIO } from "../../src/cli/commands/team.ts";
import { Service } from "../../src/domain/tasklifecycle/index.ts";
import { createStorage } from "../../src/storage/adapters.ts";
import { Store } from "../../src/storage/core/store.ts";
import { linkPushSchema } from "../../src/team/contract/link.ts";
import { drain, enqueue, loadQueue } from "../../src/team/queue.ts";
import { findLink } from "../../src/team/store.ts";
import { runTs } from "../cli/oracle.ts";
import { withProcessEnv } from "../helpers/process-env.ts";
import { makeIssue, STUB_TOKEN, type StubTeam, startStubTeam } from "./stub-team.ts";

const FIXTURE_CONFIG = join(import.meta.dir, "..", "fixtures", "full", ".knowns", "config.json");

interface Env {
  root: string;
  project: string;
  home: string;
  env: Record<string, string>;
}

const made: string[] = [];

function makeEnv(): Env {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "knowns-team-")));
  made.push(root);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(project, ".knowns"), { recursive: true });
  mkdirSync(home);
  copyFileSync(FIXTURE_CONFIG, join(project, ".knowns", "config.json"));
  return { root, project, home, env: { HOME: home, USERPROFILE: home, USER: "tester" } };
}

function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

let e: Env;
let stub: StubTeam;

const run = (args: string[]) => runTs(args, { env: e.env, cwd: e.project });

async function link(token = STUB_TOKEN) {
  teamIO.readStdin = async () => `${token}\n`;
  return run(["team", "link", stub.url, "--project", "TEAM", "--token-stdin"]);
}

function taskIdFrom(stdout: string): string {
  const m = /task (\S+) from/.exec(stdout);
  if (!m?.[1]) throw new Error(`no task id in ${JSON.stringify(stdout)}`);
  return m[1];
}

function taskFiles(): string[] {
  const dir = join(e.project, ".knowns", "tasks");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")) : [];
}

async function pulledTask(key = "TEAM-1"): Promise<string> {
  const r = await run(["team", "pull", key]);
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  return taskIdFrom(r.stdout);
}

function pushBodies(): unknown[] {
  return stub.requests.filter((r) => r.path === "/api/link/pushes").map((r) => r.body);
}

/** Pending pushes as the queue file holds them. */
function pending() {
  return withProcessEnv(e.env, async () => {
    const l = findLink(join(e.project, ".knowns"));
    return l ? loadQueue(l.projectId).pending : [];
  });
}

beforeEach(() => {
  e = makeEnv();
  stub = startStubTeam();
  stub.issues.set("TEAM-1", makeIssue("TEAM-1"));
});

afterEach(() => {
  stub.stop();
  teamIO.readStdin = async () => "";
});

afterAll(() => {
  // Temp dirs are left to the OS temp cleaner: recursive deletes stall background sessions here.
  made.length = 0;
});

describe("team link", () => {
  test("a bad token is refused and nothing is written", async () => {
    const r = await link("wrong");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("401");
    expect(existsSync(join(e.home, ".knowns", "team", "links.json"))).toBe(false);
  });

  test("an unknown project is refused", async () => {
    teamIO.readStdin = async () => STUB_TOKEN;
    const r = await run(["team", "link", stub.url, "--project", "NOPE", "--token-stdin"]);
    expect(r.code).toBe(1);
    expect(existsSync(join(e.home, ".knowns", "team", "links.json"))).toBe(false);
  });

  test("writes machine-level config only, the token at 0600", async () => {
    const before = listTree(e.project);
    const r = await link();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Linked to TEAM (Team project)");
    expect(listTree(e.project)).toEqual(before);
    const team = join(e.home, ".knowns", "team");
    const links = JSON.parse(readFileSync(join(team, "links.json"), "utf8"));
    const entry = Object.values(links.links)[0] as Record<string, string>;
    expect(entry.serverUrl).toBe(stub.url);
    expect(entry.projectKey).toBe("TEAM");
    expect(entry.owner).toBe("Duy");
    expect(JSON.stringify(links)).not.toContain(STUB_TOKEN);
    if (process.platform !== "win32") {
      expect(statSync(join(team, "credentials.json")).mode & 0o777).toBe(0o600);
    }
    const status = await run(["team", "status", "--json"]);
    const s = JSON.parse(status.stdout);
    expect(s).toMatchObject({ linked: true, projectKey: "TEAM", token: true, bound: [] });
    expect(status.stdout).not.toContain(STUB_TOKEN);
  });

  test("--token-stdin is required", async () => {
    const r = await run(["team", "link", stub.url, "--project", "TEAM"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--token-stdin");
  });
});

describe("team pull", () => {
  test("pull twice: one task, changed:false does not rewrite it", async () => {
    await link();
    const first = await run(["team", "pull", "TEAM-1"]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("Created task");
    const id = taskIdFrom(first.stdout);
    expect(taskFiles()).toHaveLength(1);
    const file = join(e.project, ".knowns", "tasks", taskFiles()[0] as string);
    const text = readFileSync(file, "utf8");
    const mtime = statSync(file).mtimeMs;
    expect(text).toContain("Issue TEAM-1");
    expect(text).toContain("First outcome");
    expect(stub.binds).toHaveLength(1);

    const second = await run(["team", "pull", "TEAM-1"]);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain(`Task ${id} is up to date with TEAM-1`);
    expect(taskFiles()).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(statSync(file).mtimeMs).toBe(mtime);
    const pulls = stub.requests.filter((r) => r.path === "/api/link/pull");
    expect(pulls[1]?.body).toEqual({ issueKey: "TEAM-1", knownVersion: 1 });
    // Already anchored at this version: no second bind.
    expect(stub.binds).toHaveLength(1);
  });

  test("a re-pull after a Team change updates in place and keeps local work", async () => {
    await link();
    const id = await pulledTask();
    expect((await run(["task", "edit", id, "--check-ac", "1", "--plan", "local plan"])).code).toBe(
      0,
    );
    const issue = stub.issues.get("TEAM-1");
    if (!issue) throw new Error("no issue");
    issue.title = "Renamed on Team";
    issue.acceptanceCriteria.push({ text: "Fourth outcome", completed: false });
    issue.version += 1;
    const r = await run(["team", "pull", "TEAM-1"]);
    expect(r.stdout).toContain(`Updated task ${id} from TEAM-1`);
    expect(taskFiles()).toHaveLength(1);
    const task = JSON.parse((await run(["task", id, "--json"])).stdout);
    expect(task.title).toBe("Renamed on Team");
    expect(task.implementationPlan).toBe("local plan");
    expect(task.acceptanceCriteria.map((c: { completed: boolean }) => c.completed)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  test("a backlog issue starts as todo", async () => {
    await link();
    stub.issues.set("TEAM-2", makeIssue("TEAM-2", { status: "backlog" }));
    const id = await pulledTask("TEAM-2");
    expect(JSON.parse((await run(["task", id, "--json"])).stdout).status).toBe("todo");
  });

  test("an issue outside the linked project is refused", async () => {
    await link();
    const r = await run(["team", "pull", "OTHER-1"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not in the linked project TEAM");
  });
});

describe("read-only guard", () => {
  test("Team-owned fields are refused with the issue key, local fields are not", async () => {
    await link();
    const id = await pulledTask();
    for (const args of [
      ["-t", "x"],
      ["-d", "x"],
      ["--priority", "low"],
      ["-a", "@someone"],
      ["--ac", "extra"],
      ["--remove-ac", "1"],
    ]) {
      const r = await run(["task", "edit", id, ...args]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("TEAM-1");
      expect(r.stderr).toContain("read-only");
    }
    expect((await run(["task", "edit", id, "--plan", "mine", "--labels", "x"])).code).toBe(0);
  });

  test("the shared service path refuses too (MCP and the web UI use it)", async () => {
    await link();
    const id = await pulledTask();
    await withProcessEnv(e.env, async () => {
      const storage = createStorage(new Store(join(e.project, ".knowns"), e.project));
      const service = new Service(storage);
      await expect(
        service.updateTask(id, {
          mutate: (t) => {
            t.title = "changed";
          },
        }),
      ).rejects.toThrow(/Knowns Team issue TEAM-1/);
    });
  });
});

describe("pushes", () => {
  test("status, progress and notes go up; plans and subtasks never do", async () => {
    await link();
    const id = await pulledTask();
    expect((await run(["task", "edit", id, "-s", "in-progress"])).code).toBe(0);
    expect((await run(["task", "edit", id, "--check-ac", "1", "--check-ac", "2"])).code).toBe(0);
    expect((await run(["task", "edit", id, "--append-notes", "Implemented the parser"])).code).toBe(
      0,
    );
    expect((await run(["task", "edit", id, "--plan", "SECRET PLAN TEXT"])).code).toBe(0);
    const sub = await run(["task", "create", "SECRET SUBTASK", "--parent", id]);
    expect(sub.code).toBe(0);
    expect((await run(["time", "add", id, "1h", "-n", "SECRET TIME NOTE"])).code).toBe(0);

    expect(stub.delivered.map((p) => p.type)).toEqual(["status", "progress", "notes"]);
    expect(stub.delivered.map((p) => p.sequence)).toEqual([1, 2, 3]);
    expect(stub.delivered[0]).toMatchObject({ status: "in-progress" });
    expect(stub.delivered[1]).toMatchObject({ progress: { completed: 2, total: 3 } });
    expect(stub.delivered[2]).toMatchObject({ notes: "Implemented the parser" });
    for (const p of stub.delivered) expect(linkPushSchema.safeParse(p).success).toBe(true);
    const sent = JSON.stringify(stub.requests);
    expect(sent).not.toContain("SECRET");
    expect(stub.issues.get("TEAM-1")?.status).toBe("in-progress");
    expect(await pending()).toEqual([]);
  });

  test("blocked pushes the flag with the last note line, unblocking clears it", async () => {
    await link();
    const id = await pulledTask();
    await run(["task", "edit", id, "--append-notes", "Waiting on the API key"]);
    await run(["task", "edit", id, "-s", "blocked"]);
    await run(["task", "edit", id, "-s", "in-progress"]);
    const statuses = stub.delivered.filter((p) => p.type === "status");
    expect(statuses[0]).toMatchObject({
      blocked: { blocked: true, reason: "Waiting on the API key" },
    });
    expect(statuses[0]).not.toHaveProperty("status");
    expect(statuses[1]).toMatchObject({
      status: "in-progress",
      blocked: { blocked: false, reason: null },
    });
  });

  test("an unbound task pushes nothing", async () => {
    await link();
    await pulledTask();
    const r = await run(["task", "create", "Local only"]);
    const id = /Created task (\S+):/.exec(r.stdout)?.[1] as string;
    await run(["task", "edit", id, "-s", "in-progress", "-t", "renamed"]);
    expect(pushBodies()).toEqual([]);
  });

  test("evidence links are pushed with their kind", async () => {
    await link();
    const id = await pulledTask();
    const r = await run(["team", "evidence", id, "https://github.com/acme/app/pull/42"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Pushed pull-request link to TEAM-1");
    expect(stub.delivered[0]).toMatchObject({
      type: "evidence",
      links: [{ kind: "pull-request", url: "https://github.com/acme/app/pull/42" }],
    });
    const bad = await run(["team", "evidence", id, "not a url"]);
    expect(bad.code).toBe(1);
  });
});

describe("outage and ordered drain (NFR-2)", () => {
  test("edits succeed while Team is down and drain in order once it is back", async () => {
    await link();
    const id = await pulledTask();
    stub.stop();
    const started = Date.now();
    const r1 = await run(["task", "edit", id, "-s", "in-progress"]);
    expect(r1.code).toBe(0);
    expect(r1.stdout).toContain(`Updated task ${id}`);
    expect(r1.stderr).toContain("queued");
    const r2 = await run(["task", "edit", id, "--check-ac", "1"]);
    const r3 = await run(["task", "edit", id, "-s", "in-review"]);
    expect([r2.code, r3.code]).toEqual([0, 0]);
    // One timed-out drain at most; the backoff skips the rest.
    expect(Date.now() - started).toBeLessThan(6000);
    expect((await pending()).map((p) => [p.type, p.sequence])).toEqual([
      ["status", 1],
      ["progress", 2],
      ["status", 3],
    ]);
    const status = JSON.parse((await run(["team", "status", "--json"])).stdout);
    expect(status.queue.pending).toBe(3);
    expect(status.queue.lastError.message).toContain("unreachable");

    // On Windows a stopped Bun server can still record a request that races the shutdown, so
    // count only what arrives after the outage ends.
    const before = pushBodies().length;
    stub.restart();
    expect((await run(["team", "pull", "TEAM-1"])).code).toBe(0);
    expect(stub.delivered.map((p) => p.sequence)).toEqual([1, 2, 3]);
    expect(stub.issues.get("TEAM-1")?.status).toBe("in-review");
    expect(await pending()).toEqual([]);
    // Delivered as one batch.
    const after = pushBodies().slice(before);
    expect(after).toHaveLength(1);
    expect((after[0] as unknown[]).length).toBe(3);
  });

  test("more than 50 queued pushes drain in batches of 50", async () => {
    await link();
    await pulledTask();
    await withProcessEnv(e.env, async () => {
      const l = findLink(join(e.project, ".knowns"));
      if (!l) throw new Error("not linked");
      const drafts = Array.from({ length: 60 }, (_, i) => ({
        type: "notes" as const,
        issueKey: "TEAM-1",
        sentAt: new Date().toISOString(),
        notes: `note ${i + 1}`,
      }));
      await enqueue(l, drafts);
      const result = await drain(l);
      expect(result).toMatchObject({ applied: 60, pending: 0 });
    });
    expect(pushBodies().map((b) => (b as unknown[]).length)).toEqual([50, 10]);
    expect(stub.delivered.map((p) => p.sequence)).toEqual(
      Array.from({ length: 60 }, (_, i) => i + 1),
    );
  });
});

describe("rejections and pauses", () => {
  test("done on a bound task stays local: refused with the rule, nothing queued", async () => {
    await link();
    const id = await pulledTask();
    const r = await run(["task", "edit", id, "-s", "done"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      "TEAM-1 todo -> done: Only a human may complete or reopen an issue.",
    );
    expect(r.stderr).toContain("human-only-completion");
    expect(JSON.parse((await run(["task", id, "--json"])).stdout).status).toBe("done");
    expect(pushBodies()).toEqual([]);
    expect(await pending()).toEqual([]);
    // Skipping a step is refused the same way.
    const id2 = id;
    await run(["task", "edit", id2, "-s", "todo"]);
    const skip = await run(["task", "edit", id2, "-s", "in-review"]);
    expect(skip.stderr).toContain("agent-forward-only");
    expect(pushBodies()).toEqual([]);
    // The next allowed push takes sequence 1: nothing was consumed.
    await run(["task", "edit", id, "-s", "in-progress"]);
    expect(stub.delivered.map((p) => [p.type, p.sequence])).toEqual([["status", 1]]);
  });

  test("a push Team rejects consumes its sequence and the next one continues", async () => {
    await link();
    const id = await pulledTask();
    // A human moved the issue on Team since the pull: the local check passes, Team refuses.
    const issue = stub.issues.get("TEAM-1");
    if (issue) issue.status = "in-review";
    const r = await run(["task", "edit", id, "-s", "in-progress"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Team rejected TEAM-1 status push #1");
    await run(["task", "edit", id, "--append-notes", "after the rejection"]);
    expect(stub.delivered.map((p) => [p.type, p.sequence])).toEqual([
      ["status", 1],
      ["notes", 2],
    ]);
    expect(stub.issues.get("TEAM-1")?.notes?.text).toBe("after the rejection");
    expect(await pending()).toEqual([]);
    const s = await run(["team", "status"]);
    expect(s.stdout).toContain("Last rejected push: TEAM-1 status #1: status_authority_violation");
  });

  test("any 4xx item rejection consumes; a replayed duplicate acknowledges", async () => {
    await link();
    const id = await pulledTask();
    stub.rejectPush = (p) =>
      p.type === "progress" ? { code: "validation_failed", message: "no", status: 422 } : undefined;
    await run(["task", "edit", id, "--check-ac", "1"]);
    stub.rejectPush = undefined;
    await run(["task", "edit", id, "-s", "in-progress"]);
    expect(stub.delivered.map((p) => p.sequence)).toEqual([1, 2]);
    expect(await pending()).toEqual([]);
  });

  test("a 401 pauses the queue until the project is linked again", async () => {
    await link();
    const id = await pulledTask();
    stub.failWith = 401;
    const r = await run(["task", "edit", id, "-s", "in-progress"]);
    expect(r.code).toBe(0);
    const s = await run(["team", "status"]);
    expect(s.stdout).toContain("Paused:");
    expect(s.stdout).toContain("401");
    stub.failWith = undefined;
    const before = pushBodies().length;
    await run(["task", "edit", id, "--check-ac", "1"]);
    // Paused: nothing is sent, even though Team would answer now.
    expect(pushBodies().length).toBe(before);
    expect((await pending()).length).toBe(2);

    expect((await link()).code).toBe(0);
    expect((await run(["team", "status", "--json"])).stdout).toContain('"paused": null');
    await run(["team", "pull", "TEAM-1"]);
    expect(stub.delivered.map((p) => [p.type, p.sequence])).toEqual([
      ["status", 1],
      ["progress", 2],
    ]);
  });

  test("a 5xx consumes nothing and is retried", async () => {
    await link();
    const id = await pulledTask();
    stub.failWith = 503;
    await run(["task", "edit", id, "-s", "in-progress"]);
    expect((await pending()).length).toBe(1);
    stub.failWith = undefined;
    await run(["team", "pull", "TEAM-1"]);
    expect(stub.delivered.map((p) => p.sequence)).toEqual([1]);
  });
});

describe("team unlink", () => {
  test("removes the link, bindings and queue; the task becomes ordinary", async () => {
    await link();
    const id = await pulledTask();
    stub.stop();
    await run(["task", "edit", id, "-s", "in-progress"]);
    const r = await run(["team", "unlink"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("1 undelivered push(es) were dropped");
    expect(existsSync(join(e.home, ".knowns", "team", "links.json"))).toBe(false);
    expect(listTree(join(e.home, ".knowns", "team")).filter((f) => !f.endsWith(".lock"))).toEqual(
      [],
    );
    expect((await run(["task", "edit", id, "-t", "now mine"])).code).toBe(0);
    expect((await run(["team", "status"])).stdout).toBe("Not linked to Knowns Team.\n");
  });
});

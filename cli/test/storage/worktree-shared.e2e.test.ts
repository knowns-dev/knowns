// Worktree Shared Knowledge, end to end (AC-1, AC-2): the CLI and the MCP server started in a git
// worktree read and write the main checkout's knowledge, and code stays on the worktree branch.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Project, runTsIn } from "../cli/commands/doc-harness.ts";
import { FIXTURES, McpSession } from "../mcp/harness.ts";

let base: string;
let repo: string;
let wt: string;
let home: string;
const sessions: McpSession[] = [];

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "knowns-wtshare-")));
  repo = join(base, "repo");
  wt = join(base, "wt");
  home = join(base, "home");
  mkdirSync(home);
  cpSync(join(FIXTURES, "full"), repo, { recursive: true });
  for (const extra of ["_api", "_home"])
    rmSync(join(repo, extra), { recursive: true, force: true });
  // Track docs, templates and config the way a git-tracked project does; tasks, time, memory and
  // history stay local to the checkout.
  appendFileSync(
    join(repo, ".knowns", ".gitignore"),
    "tasks/\narchive/\nhistory/\nmemory/\ntime.json\ntime-entries.json\nchats.json\nworkspaces.json\n",
  );
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  writeFileSync(
    join(wt, "only_on_branch.ts"),
    "export function onlyOnFeatBranch(): number {\n  return 1;\n}\n",
  );
  git(wt, "add", "only_on_branch.ts");
  git(wt, "commit", "-q", "-m", "branch only");
});

afterEach(async () => {
  for (const s of sessions.splice(0)) {
    try {
      await s.close();
    } catch {
      s.kill();
    }
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const inDir = (dir: string): Project => ({ dir, home, base });

test("AC-1: the CLI in a worktree lists and writes the main checkout's tasks", async () => {
  expect(existsSync(join(wt, ".knowns", "tasks"))).toBe(false);
  const list = await runTsIn(inDir(wt), ["task", "list", "--plain"]);
  expect(list.code).toBe(0);
  expect(list.stdout).toContain("Prod is down");

  const created = await runTsIn(inDir(wt), ["task", "create", "Made in the worktree", "--plain"]);
  expect(created.code).toBe(0);
  const fromMain = await runTsIn(inDir(repo), ["task", "list", "--plain"]);
  expect(fromMain.stdout).toContain("Made in the worktree");
  // Nothing was written into the worktree's own .knowns.
  expect(existsSync(join(wt, ".knowns", "tasks"))).toBe(false);
  expect(readdirSync(join(repo, ".knowns", "tasks")).length).toBeGreaterThan(3);
});

test("AC-2: MCP in a worktree serves main's knowledge and the worktree's code", async () => {
  const s = new McpSession("ts", { cwd: wt, home });
  sessions.push(s);
  await s.initialize();
  const current = await s.tool("project", { action: "current" });
  expect(current.isError).toBe(false);
  expect(JSON.parse(current.text).projectRoot).toBe(wt);

  const tasks = await s.tool("tasks", { action: "list" });
  expect(tasks.text).toContain("Prod is down");

  // The file exists only on the worktree branch: the code tool resolves it under the worktree.
  const symbols = await s.tool("code", { action: "symbols", path: "only_on_branch.ts" });
  expect(symbols.text).not.toMatch(/no such file|not found|does not exist/i);
  if (!symbols.isError) expect(symbols.text).toContain("onlyOnFeatBranch");
}, 120_000);

test("Scenario 2 (D1): a doc edited from a worktree changes the main checkout only", async () => {
  const { readFileSync } = await import("node:fs");
  const before = readFileSync(join(wt, ".knowns", "docs", "architecture.md"), "utf8");
  const r = await runTsIn(inDir(wt), ["doc", "edit", "architecture", "--append", "edited-from-wt"]);
  expect(r.code).toBe(0);
  expect(readFileSync(join(repo, ".knowns", "docs", "architecture.md"), "utf8")).toContain(
    "edited-from-wt",
  );
  expect(readFileSync(join(wt, ".knowns", "docs", "architecture.md"), "utf8")).toBe(before);
});

test("AC-5: status in a sharing worktree names the main checkout as knowledge source", async () => {
  const json = await runTsIn(inDir(wt), ["status", "--json"]);
  expect(json.code).toBe(0);
  const payload = JSON.parse(json.stdout);
  expect(payload.projectPath).toBe(wt);
  expect(payload.knowledgeSource).toEqual({
    kind: "main-checkout",
    mainCheckout: repo,
    knowledgeRoot: join(repo, ".knowns"),
    worktree: wt,
  });
  const plain = await runTsIn(inDir(wt), ["status", "--plain"]);
  expect(plain.stdout).toContain(
    `Knowledge source: main checkout ${repo} (${join(repo, ".knowns")}); code from worktree ${wt}`,
  );
  const styled = await runTsIn(inDir(wt), ["status"]);
  expect(styled.stdout).toContain(`from main checkout ${repo}`);

  const main = JSON.parse((await runTsIn(inDir(repo), ["status", "--json"])).stdout);
  expect(main.knowledgeSource).toBeUndefined();
});

test("AC-5: MCP project status reports the knowledge source", async () => {
  const s = new McpSession("ts", { cwd: wt, home });
  sessions.push(s);
  await s.initialize();
  const st = await s.tool("project", { action: "status" });
  expect(st.isError).toBe(false);
  expect(JSON.parse(st.text).knowledgeSource?.mainCheckout).toBe(repo);
}, 120_000);

// --- AC-6: orphaned worktree knowledge and `knowns worktree adopt` -----------------------------

/** Records tasks, a time entry and a memory in the worktree's own .knowns, as before sharing. */
async function recordOwnKnowledge(): Promise<string[]> {
  const { readFileSync } = await import("node:fs");
  const cfgPath = join(repo, ".knowns", "config.json");
  const original = readFileSync(cfgPath, "utf8");
  const cfg = JSON.parse(original);
  cfg.settings = { ...(cfg.settings ?? {}), worktree: { shareKnowledge: false } };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const ids: string[] = [];
  try {
    for (const title of ["Local one", "Local two"]) {
      const r = await runTsIn(inDir(wt), ["task", "create", title, "--plain"]);
      expect(r.code).toBe(0);
      const id = /Created task (\S+):/.exec(r.stdout)?.[1];
      expect(id).toBeDefined();
      ids.push(id as string);
    }
    expect((await runTsIn(inDir(wt), ["time", "add", ids[0] as string, "30m"])).code).toBe(0);
    const mem = await runTsIn(inDir(wt), [
      "memory",
      "create",
      "Local failure",
      "-c",
      "Seen only in the worktree. Source: @task-x",
      "--category",
      "failure",
    ]);
    expect(mem.code).toBe(0);
  } finally {
    writeFileSync(cfgPath, original);
  }
  return ids;
}

test("AC-6: own tasks warn, dry run copies nothing, adopt copies them, source is kept", async () => {
  const ids = await recordOwnKnowledge();
  expect(readdirSync(join(wt, ".knowns", "tasks")).length).toBe(2);

  const list = await runTsIn(inDir(wt), ["task", "list", "--plain"]);
  expect(list.code).toBe(0);
  const warnings = list.stderr.split("\n").filter((l) => l.includes("knowns worktree adopt"));
  expect(warnings.length).toBe(1);
  expect(warnings[0]).toContain("2 tasks, 1 time entry, 1 memory");
  expect(list.stdout).not.toContain("Local one");

  const dry = await runTsIn(inDir(wt), ["worktree", "adopt", "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(dry.stdout).toContain("Dry run: nothing was copied.");
  for (const id of ids) expect(dry.stdout).toContain(id);
  expect((await runTsIn(inDir(repo), ["task", "list", "--plain"])).stdout).not.toContain(
    "Local one",
  );

  const run = await runTsIn(inDir(wt), ["worktree", "adopt"]);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("time entries: 1");
  expect(run.stdout).toContain("memories:");
  const fromMain = await runTsIn(inDir(repo), ["task", "list", "--plain"]);
  expect(fromMain.stdout).toContain("Local one");
  expect(fromMain.stdout).toContain("Local two");
  const history = await runTsIn(inDir(repo), ["task", "history", ids[0] as string, "--plain"]);
  expect(history.code).toBe(0);
  const time = await runTsIn(inDir(repo), ["time", "report", "--plain"]);
  expect(time.stdout).toContain(ids[0] as string);
  // The source is never deleted.
  expect(readdirSync(join(wt, ".knowns", "tasks")).length).toBe(2);

  // Adopted copies no longer count as orphaned.
  const after = await runTsIn(inDir(wt), ["task", "list", "--plain"]);
  expect(after.stderr).not.toContain("knowns worktree adopt");
  // A second run is safe: the adopted tasks are recognised as the same tasks.
  const again = await runTsIn(inDir(wt), ["worktree", "adopt"]);
  expect(again.code).toBe(0);
  expect(again.stdout).toContain("Nothing to adopt");

  // Knowledge recorded later (sharing turned off again) is adopted on its own.
  const cfgPath = join(repo, ".knowns", "config.json");
  const { readFileSync } = await import("node:fs");
  const original = readFileSync(cfgPath, "utf8");
  const cfg = JSON.parse(original);
  cfg.settings = { ...(cfg.settings ?? {}), worktree: { shareKnowledge: false } };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  try {
    const mem = await runTsIn(inDir(wt), [
      "memory",
      "create",
      "Later failure",
      "-c",
      "Recorded after adoption. Source: @task-x",
      "--category",
      "failure",
    ]);
    expect(mem.code).toBe(0);
  } finally {
    writeFileSync(cfgPath, original);
  }
  const warn = await runTsIn(inDir(wt), ["task", "list", "--plain"]);
  expect(warn.stderr).toContain("holds 1 memory that");
  const third = await runTsIn(inDir(wt), ["worktree", "adopt"]);
  expect(third.code).toBe(0);
  expect(third.stdout).toContain("memories:");
  expect(third.stdout).not.toContain("tasks:");
  expect((await runTsIn(inDir(wt), ["task", "list", "--plain"])).stderr).not.toContain(
    "knowns worktree adopt",
  );
});

test("AC-6: a colliding task id refuses the whole run and lists the ids", async () => {
  const ids = await recordOwnKnowledge();
  const { readFileSync } = await import("node:fs");
  const name = readdirSync(join(wt, ".knowns", "tasks")).find((n) =>
    n.startsWith(ids[1] as string),
  );
  // A different task that happens to carry the same id: another creation time.
  const text = readFileSync(join(wt, ".knowns", "tasks", name as string), "utf8");
  const other = text.replace(/^createdAt: .*$/m, "createdAt: 2020-01-01T00:00:00Z");
  expect(other).not.toBe(text);
  writeFileSync(join(repo, ".knowns", "tasks", name as string), other);
  const before = readdirSync(join(repo, ".knowns", "tasks")).length;

  const run = await runTsIn(inDir(wt), ["worktree", "adopt"]);
  expect(run.code).toBe(1);
  expect(run.stderr).toContain(`refusing to adopt`);
  expect(run.stderr).toContain(ids[1] as string);
  expect(run.stderr).not.toContain(ids[0] as string);
  expect(readdirSync(join(repo, ".knowns", "tasks")).length).toBe(before);
});

test("AC-6: the tracked checked-out copy of .knowns alone triggers no warning", async () => {
  const list = await runTsIn(inDir(wt), ["task", "list", "--plain"]);
  expect(list.stderr).not.toContain("knowns worktree adopt");
  const dry = await runTsIn(inDir(wt), ["worktree", "adopt", "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(dry.stdout).toContain("Nothing to adopt");
});

test("worktree adopt outside a sharing worktree explains why", async () => {
  const r = await runTsIn(inDir(repo), ["worktree", "adopt"]);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("not a git worktree");
});

test("AC-6: a task committed on the worktree branch only is adopted and stops the warning", async () => {
  const ids = await recordOwnKnowledge();
  const name = readdirSync(join(wt, ".knowns", "tasks")).find((n) =>
    n.startsWith(ids[0] as string),
  );
  git(wt, "add", "-f", join(".knowns", "tasks", name as string));
  git(wt, "commit", "-q", "-m", "track one task on the branch");
  const run = await runTsIn(inDir(wt), ["worktree", "adopt"]);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain(ids[0] as string);
  expect(run.stdout).toContain(ids[1] as string);
  const after = await runTsIn(inDir(wt), ["task", "list", "--plain"]);
  expect(after.stderr).not.toContain("knowns worktree adopt");
});

test("knowns init in a sharing worktree explains where its knowledge lives", async () => {
  const r = await runTsIn(inDir(wt), ["init", "--no-wizard", "--no-open"]);
  expect(r.code).not.toBe(0);
  expect(r.stderr).toContain("already uses the project of its main checkout");
  expect(existsSync(join(wt, ".knowns", "tasks"))).toBe(false);
});

// --- AC-7: concurrent writers in the main checkout and the worktree ---------------------------

const MAIN_TS = join(import.meta.dir, "..", "..", "src", "main.ts");

async function spawnTs(cwd: string, args: string[]): Promise<{ code: number; stderr: string }> {
  const proc = Bun.spawn([process.execPath, MAIN_TS, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      NO_UPDATE_CHECK: "1",
      CI: "1",
      KNOWNS_RUNTIME_INLINE: "1",
      KNOWNS_SEMANTIC_RUNTIME_DISABLED: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    return { code, stderr };
  } finally {
    if (proc.exitCode === null) proc.kill();
  }
}

test("AC-7: writers in both checkouts on different tasks both succeed", async () => {
  const [a, b] = await Promise.all([
    spawnTs(repo, ["task", "edit", "FX-19XJKQ", "--append-notes", "from-main"]),
    spawnTs(wt, ["task", "edit", "FX-3VT2SR", "--append-notes", "from-worktree"]),
  ]);
  expect(a).toEqual({ code: 0, stderr: "" });
  expect(b.code).toBe(0);
  const one = await runTsIn(inDir(repo), ["task", "FX-19XJKQ", "--plain"]);
  const two = await runTsIn(inDir(repo), ["task", "FX-3VT2SR", "--plain"]);
  expect(one.stdout).toContain("from-main");
  expect(two.stdout).toContain("from-worktree");
}, 120_000);

test("AC-7: concurrent edits of one task from both checkouts keep every write", async () => {
  const n = 4;
  const runs = await Promise.all(
    Array.from({ length: n * 2 }, (_, i) =>
      spawnTs(i % 2 === 0 ? repo : wt, [
        "task",
        "edit",
        "FX-19XJKQ",
        "--append-notes",
        `note-${i % 2 === 0 ? "main" : "wt"}-${i}`,
      ]),
    ),
  );
  expect(runs.map((r) => r.code)).toEqual(Array(n * 2).fill(0));
  const view = await runTsIn(inDir(repo), ["task", "FX-19XJKQ", "--json"]);
  expect(view.code).toBe(0);
  const task = JSON.parse(view.stdout);
  for (let i = 0; i < n * 2; i++) {
    expect(task.implementationNotes).toContain(`note-${i % 2 === 0 ? "main" : "wt"}-${i}`);
  }
  // No temp or partial files left beside the task.
  const leftovers = readdirSync(join(repo, ".knowns", "tasks")).filter((f) => !f.endsWith(".md"));
  expect(leftovers).toEqual([]);
}, 180_000);

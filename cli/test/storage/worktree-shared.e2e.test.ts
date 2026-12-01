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

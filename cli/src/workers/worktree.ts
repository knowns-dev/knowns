import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type GitChangedFile, type GitDiffSummary, WorkerError } from "./types.ts";

const DATA_VOLUMES_DIR = "/Volumes/DATA";
const MAX_UNTRACKED_COUNT_BYTES = 256 * 1024;

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: res.status === 0 && !res.error,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  };
}

function isWritableDir(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeSlug(raw: string | undefined, fallback: string, maxLen = 32): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  if (cleaned === "") return fallback;
  return cleaned.slice(0, maxLen).replace(/[-_.]+$/g, "") || fallback;
}

/** Checks whether `dir` is inside a Git working tree without shell interpolation. */
export function isGitRepo(dir: string): boolean {
  if (!dir || !existsSync(dir)) return false;
  const res = runGit(dir, ["rev-parse", "--is-inside-work-tree"]);
  return res.ok && res.stdout.trim() === "true";
}

/** Resolves the top-level Git repository root for `dir`, or null if not a Git repo. */
export function getGitRepoRoot(dir: string): string | null {
  if (!dir || !existsSync(dir)) return null;
  const res = runGit(dir, ["rev-parse", "--show-toplevel"]);
  if (!res.ok) return null;
  const out = res.stdout.trim();
  return out !== "" ? out : null;
}

export function resolveWorktreeBaseDir(opts: {
  repoRoot: string;
  projectId: string;
  worktreeBaseDir?: string;
}): string {
  const projectSlug = sanitizeSlug(opts.projectId, "project", 48);
  const configured = opts.worktreeBaseDir?.trim();
  if (configured && configured !== "") {
    return join(resolve(configured), projectSlug);
  }
  if (isWritableDir(DATA_VOLUMES_DIR)) {
    return join(DATA_VOLUMES_DIR, "worktrees", "knowns-workers", projectSlug);
  }
  const parentDir = dirname(resolve(opts.repoRoot));
  if (isWritableDir(parentDir)) {
    return join(parentDir, ".knowns-worktrees", projectSlug);
  }
  return join(resolve(opts.repoRoot), ".knowns", "worktrees");
}

export interface CreateWorkerWorktreeOptions {
  repoRoot: string;
  projectId: string;
  taskId?: string;
  worktreeBaseDir?: string;
}

export interface CreatedWorkerWorktree {
  cwd: string;
  branch: string;
  repoRoot: string;
  isWorktree: true;
}

export function createWorkerWorktree(opts: CreateWorkerWorktreeOptions): CreatedWorkerWorktree {
  const repoRoot = getGitRepoRoot(opts.repoRoot) ?? resolve(opts.repoRoot);
  if (!isGitRepo(repoRoot)) {
    throw new WorkerError(`not a git repository: ${opts.repoRoot}`, "INVALID_REQUEST", 400);
  }

  const headCheck = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (!headCheck.ok) {
    throw new WorkerError(
      "cannot create worktree: repository has no commits (HEAD does not exist)",
      "INVALID_REQUEST",
      400,
    );
  }

  const shortId = randomBytes(3).toString("hex");
  const taskSlug = opts.taskId
    ? sanitizeSlug(opts.taskId, shortId, 32)
    : randomBytes(3).toString("hex");
  const leaf = `${taskSlug}-${shortId}`;
  const branch = `knowns/worker-${leaf}`;
  const baseDir = resolveWorktreeBaseDir({
    repoRoot,
    projectId: opts.projectId,
    worktreeBaseDir: opts.worktreeBaseDir,
  });
  const worktreePath = join(baseDir, leaf);

  mkdirSync(dirname(worktreePath), { recursive: true });
  const add = runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  if (!add.ok) {
    throw new WorkerError(
      `failed to create git worktree: ${add.stderr.trim() || "git worktree add failed"}`,
      "RUNNER_ERROR",
      500,
    );
  }

  return {
    cwd: worktreePath,
    branch,
    repoRoot,
    isWorktree: true,
  };
}

function classifyPorcelainStatus(xy: string): GitChangedFile["status"] {
  if (xy === "??") return "untracked";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("D")) return "deleted";
  if (xy.includes("A")) return "added";
  return "modified";
}

function parseNumstat(output: string): Map<string, { insertions: number; deletions: number }> {
  const map = new Map<string, { insertions: number; deletions: number }>();
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.trim() === "") continue;
    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const ins = parts[0] === "-" ? 0 : Number.parseInt(parts[0] ?? "0", 10) || 0;
    const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1] ?? "0", 10) || 0;
    let filePath = parts.slice(2).join("\t").trim();
    // Handle rename numstat syntax like "a/{old => new}.ts" or "old => new"
    const arrow = filePath.indexOf(" => ");
    if (arrow >= 0) {
      const brace = /^(.*)\{.* => (.*)\}(.*)$/.exec(filePath);
      if (brace) {
        filePath = `${brace[1]}${brace[2]}${brace[3]}`;
      } else {
        filePath = filePath.slice(arrow + 4);
      }
    }
    const prev = map.get(filePath);
    if (prev) {
      prev.insertions += ins;
      prev.deletions += del;
    } else {
      map.set(filePath, { insertions: ins, deletions: del });
    }
  }
  return map;
}

function countFileLinesBounded(filePath: string): number {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_COUNT_BYTES) return 0;
    const content = readFileSync(filePath, "utf8");
    if (content.includes("\0")) return 0; // binary
    const lines = content.split(/\r?\n/);
    return content.endsWith("\n") ? lines.length - 1 : lines.length;
  } catch {
    return 0;
  }
}

/**
 * Computes a concise Git diff summary for `cwd`. Returns `undefined` when `cwd` is not a Git repo.
 */
export function getGitDiffSummary(cwd: string): GitDiffSummary | undefined {
  if (!isGitRepo(cwd)) return undefined;

  const statusRes = runGit(cwd, ["status", "--porcelain=v1", "-uall"]);
  if (!statusRes.ok) return undefined;

  const hasHead = runGit(cwd, ["rev-parse", "--verify", "HEAD"]).ok;
  let numstat = new Map<string, { insertions: number; deletions: number }>();
  if (hasHead) {
    const diffHead = runGit(cwd, ["diff", "--numstat", "HEAD"]);
    if (diffHead.ok) numstat = parseNumstat(diffHead.stdout);
  } else {
    const unstaged = runGit(cwd, ["diff", "--numstat"]);
    const staged = runGit(cwd, ["diff", "--cached", "--numstat"]);
    numstat = parseNumstat(`${unstaged.stdout}\n${staged.stdout}`);
  }

  const changedFiles: GitChangedFile[] = [];
  let totalInsertions = 0;
  let totalDeletions = 0;

  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    if (filePath.includes(" -> ")) {
      filePath = filePath.slice(filePath.lastIndexOf(" -> ") + 4);
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    const status = classifyPorcelainStatus(xy);
    const stats = numstat.get(filePath);
    let insertions = stats?.insertions ?? 0;
    const deletions = stats?.deletions ?? 0;
    if (status === "untracked" && insertions === 0) {
      insertions = countFileLinesBounded(join(cwd, filePath));
    }
    totalInsertions += insertions;
    totalDeletions += deletions;
    changedFiles.push({ path: filePath, status, insertions, deletions });
  }

  return {
    filesChanged: changedFiles.length,
    insertions: totalInsertions,
    deletions: totalDeletions,
    changedFiles,
  };
}

export function isWorktreeDirty(worktreePath: string): boolean {
  if (!existsSync(worktreePath) || !isGitRepo(worktreePath)) return false;
  const res = runGit(worktreePath, ["status", "--porcelain=v1"]);
  return res.ok && res.stdout.trim() !== "";
}

export interface RemoveWorkerWorktreeOptions {
  repoRoot: string;
  worktreePath: string;
  branch?: string;
  force?: boolean;
}

export function removeWorkerWorktree(opts: RemoveWorkerWorktreeOptions): {
  removed: boolean;
  branchDeleted: boolean;
} {
  const force = opts.force === true;
  if (!force && isWorktreeDirty(opts.worktreePath)) {
    throw new WorkerError(
      "worktree has uncommitted changes; pass force=true to remove it",
      "WORKTREE_DIRTY",
      409,
    );
  }

  let removed = false;
  if (existsSync(opts.worktreePath)) {
    const args = force
      ? ["worktree", "remove", "--force", opts.worktreePath]
      : ["worktree", "remove", opts.worktreePath];
    const res = runGit(opts.repoRoot, args);
    if (!res.ok) {
      throw new WorkerError(
        `failed to remove worktree: ${res.stderr.trim() || "git worktree remove failed"}`,
        "RUNNER_ERROR",
        500,
      );
    }
    removed = true;
  }

  let branchDeleted = false;
  if (opts.branch?.startsWith("knowns/worker-")) {
    const delArgs = force ? ["branch", "-D", opts.branch] : ["branch", "-d", opts.branch];
    const res = runGit(opts.repoRoot, delArgs);
    branchDeleted = res.ok;
  }

  return { removed, branchDeleted };
}

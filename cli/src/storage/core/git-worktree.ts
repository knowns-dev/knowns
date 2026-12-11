// Git worktree detection without spawning git.
//
// A linked worktree's root holds a `.git` FILE ("gitdir: <common-dir>/worktrees/<name>"), and that
// per-worktree git dir holds a `commondir` file naming the repository's shared git dir. The main
// checkout is the working tree whose `.git` directory IS that common dir. Everything here reads
// those files directly so it works without git on PATH and inside the compiled binary.
import { lstatSync } from "node:fs";
import path from "node:path";
import { readFileRetrying } from "./fs-retry.ts";

type PathApi = typeof path.posix;

/** The host path API; tests pass `path.win32` to exercise Windows forms on any OS. */
const hostPath: PathApi = process.platform === "win32" ? path.win32 : path.posix;

/** A linked worktree whose main checkout was found. */
export interface LinkedWorktree {
  kind: "worktree";
  /** The worktree root (the directory holding the `.git` file). */
  root: string;
  /** The per-worktree git dir, `<common-dir>/worktrees/<name>`. */
  gitDir: string;
  /** The repository's shared git dir. */
  commonDir: string;
  /** The main checkout: the working tree whose `.git` directory is the common dir. */
  mainCheckout: string;
}

/** A linked worktree whose main checkout cannot be used; `reason` says why. */
export interface UnresolvedWorktree {
  kind: "unresolved";
  root: string;
  reason: string;
}

export type WorktreeDetection = LinkedWorktree | UnresolvedWorktree;

/**
 * parseGitdirLine: the git dir a `.git` file points at, resolved against the worktree root, or
 * undefined when the content is not a `gitdir:` file. Git for Windows writes forward slashes
 * ("C:/src/repo/.git/worktrees/wt"); hand-written or older files may use backslashes, and
 * `worktree.useRelativePaths` writes a path relative to the worktree root.
 */
export function parseGitdirLine(
  content: string,
  root: string,
  api: PathApi = hostPath,
): string | undefined {
  const text = content.replace(/^\uFEFF/, "");
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "");
  if (!line) return undefined;
  const m = /^gitdir:\s*(.+?)\s*$/.exec(line);
  if (!m?.[1]) return undefined;
  return resolveGitPath(m[1], root, api);
}

/** resolveGitPath: a path from a git admin file, absolute or relative to `base`, normalized. */
export function resolveGitPath(raw: string, base: string, api: PathApi = hostPath): string {
  const p = api === path.win32 ? raw.replace(/\//g, "\\") : raw;
  const abs = api.isAbsolute(p) ? p : api.join(base, p);
  const normalized = api.normalize(abs);
  // Drive letters compare case-insensitively; keep one spelling so later lookups agree.
  return api === path.win32
    ? normalized.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`)
    : normalized;
}

/**
 * mainCheckoutOf: the main checkout for a common dir, or undefined for a bare repository (a common
 * dir that is not a `.git` directory inside a working tree, or one whose config says bare).
 */
export function mainCheckoutOf(
  commonDir: string,
  configText: string | undefined,
  api: PathApi = hostPath,
): string | undefined {
  if (api.basename(commonDir).toLowerCase() !== ".git") return undefined;
  if (configText !== undefined && /^\s*bare\s*=\s*true\s*$/im.test(configText)) return undefined;
  return api.dirname(commonDir);
}

function readText(file: string): string | undefined {
  try {
    return readFileRetrying(file, "utf8");
  } catch {
    return undefined;
  }
}

/** gitEntryKind: what `<dir>/.git` is, from one lstat. */
export function gitEntryKind(dir: string): "file" | "dir" | "none" {
  try {
    const st = lstatSync(path.join(dir, ".git"));
    if (st.isFile()) return "file";
    // A symlinked .git is followed by git; treat it like a directory (a normal checkout).
    return "dir";
  } catch {
    return "none";
  }
}

/**
 * detectWorktree: inspect a directory whose `.git` is a file. Returns undefined when the `.git`
 * file does not describe a linked worktree (a submodule's `.git` file points at a modules dir
 * without a `commondir`), a LinkedWorktree when the main checkout is found, and an
 * UnresolvedWorktree with the reason otherwise.
 */
export function detectWorktree(root: string): WorktreeDetection | undefined {
  const content = readText(path.join(root, ".git"));
  if (content === undefined) return undefined;
  const gitDir = parseGitdirLine(content, root);
  if (!gitDir) return undefined;
  const commonRaw = readText(path.join(gitDir, "commondir"));
  if (commonRaw === undefined) {
    // No commondir: a submodule (not a worktree), or a worktree whose repository is gone.
    if (path.basename(path.dirname(gitDir)) === "worktrees") {
      return {
        kind: "unresolved",
        root,
        reason: `its git dir ${gitDir} is missing, so the main checkout cannot be found`,
      };
    }
    return undefined;
  }
  const commonDir = resolveGitPath(commonRaw.trim(), gitDir);
  const mainCheckout = mainCheckoutOf(commonDir, readText(path.join(commonDir, "config")));
  if (!mainCheckout) {
    return {
      kind: "unresolved",
      root,
      reason: `it belongs to the bare repository ${commonDir}, which has no main checkout`,
    };
  }
  if (gitEntryKind(mainCheckout) !== "dir") {
    return {
      kind: "unresolved",
      root,
      reason: `its main checkout ${mainCheckout} is missing`,
    };
  }
  return { kind: "worktree", root, gitDir, commonDir, mainCheckout };
}

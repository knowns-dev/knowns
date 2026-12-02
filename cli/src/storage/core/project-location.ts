// Port of internal/storage/project_location.go.
import { statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { StoreMapping } from "../../models/registry.ts";
import { canonicalPath } from "./canonical-path.ts";
import { readFileRetrying } from "./fs-retry.ts";
import { detectWorktree, gitEntryKind } from "./git-worktree.ts";
import { globalRootPath } from "./global-root.ts";
import {
  isInitializedKnowledgeRoot,
  loadMachineRegistry,
  type MachineRegistry,
} from "./machine-registry.ts";

/**
 * Where a project's knowledge and code live. The two roots are independent: a store-linked
 * project keeps its knowledge in a store clone.
 */
export interface ProjectLocation {
  knowledgeRoot: string;
  projectRoot: string;
  /** The store mapping the location came from; absent for an in-repo project. */
  store?: StoreMapping;
  /** An in-repo .knowns/ that exists but is shadowed because the project is linked to a store. */
  ignoredKnowns?: string;
  /** A store mapping recorded for the repository whose folder is missing or not initialized. */
  brokenStore?: StoreMapping;
  brokenStoreFolder?: string;
  /**
   * Set when the location was found in a git worktree that shares its main checkout's knowledge:
   * knowledgeRoot is the main checkout's, projectRoot is the worktree root.
   */
  worktree?: SharedWorktree;
  /** Why a worktree could not share its main checkout's knowledge and resolved on its own. */
  worktreeFallback?: string;
}

/** A worktree that uses its main checkout's knowledge root. */
export interface SharedWorktree {
  /** The worktree root (equal to projectRoot). */
  root: string;
  /** The main checkout whose knowledge root is used. */
  mainCheckout: string;
}

/** The environment variable that turns worktree sharing off for one process. */
export const WORKTREE_SHARE_ENV = "KNOWNS_WORKTREE_SHARE";

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function brokenStoreMessage(m: StoreMapping, folder: string): string {
  return `this repository is linked to store "${m.name}" (folder "${m.project}"), but ${folder} is missing or not initialized; run 'knowns store link' again or check the store clone`;
}

/** IgnoredKnownsWarning: the message for an in-repo .knowns/ shadowed by a store, or "". */
export function ignoredKnownsWarning(loc: ProjectLocation): string {
  if (!loc.ignoredKnowns || !loc.store) return "";
  return `${loc.ignoredKnowns} is ignored: this project's knowledge lives in store "${loc.store.name}" (folder "${loc.store.project}"). Remove it once everyone on the project has migrated.`;
}

/** Warnings: messages callers print for a location. */
export function locationWarnings(loc: ProjectLocation): string[] {
  const out: string[] = [];
  const ignored = ignoredKnownsWarning(loc);
  if (ignored) out.push(ignored);
  if (loc.worktreeFallback) {
    out.push(
      `this git worktree uses its own ${loc.knowledgeRoot} because ${loc.worktreeFallback}.`,
    );
  }
  if (loc.brokenStore) {
    out.push(
      `${brokenStoreMessage(loc.brokenStore, loc.brokenStoreFolder ?? "")}; using ${loc.knowledgeRoot} meanwhile.`,
    );
  }
  return out;
}

/** locateAt resolves dir itself. Returns undefined when there is no project at dir; throws for an unusable store mapping with no in-repo fallback. */
function locateAt(reg: MachineRegistry | undefined, dir: string): ProjectLocation | undefined {
  const inRepo = join(dir, ".knowns");
  const inRepoValid = isInitializedKnowledgeRoot(inRepo);

  let broken: NonNullable<ReturnType<MachineRegistry["findStoreLinked"]>> | undefined;
  if (reg) {
    const p = reg.findStoreLinked(dir);
    if (p) {
      if (reg.isValid(p)) {
        const loc: ProjectLocation = {
          knowledgeRoot: reg.knowledgeRoot(p),
          projectRoot: dir,
          ...(p.store ? { store: p.store } : {}),
        };
        if (isDir(inRepo)) loc.ignoredKnowns = inRepo;
        return loc;
      }
      broken = p;
    }
  }
  if (inRepoValid) {
    const loc: ProjectLocation = { knowledgeRoot: inRepo, projectRoot: dir };
    if (broken?.store && reg) {
      loc.brokenStore = broken.store;
      loc.brokenStoreFolder = reg.knowledgeRoot(broken);
    }
    return loc;
  }
  if (broken?.store && reg) {
    throw new Error(brokenStoreMessage(broken.store, reg.knowledgeRoot(broken)));
  }
  return undefined;
}

/** worktreeShareDisabledByEnv: KNOWNS_WORKTREE_SHARE=0 (or false/off/no) turns sharing off. */
export function worktreeShareDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[WORKTREE_SHARE_ENV] ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

/** settings.worktree.shareKnowledge === false in the config.json under knowledgeRoot. */
function worktreeShareDisabledByConfig(knowledgeRoot: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileRetrying(join(knowledgeRoot, "config.json"), "utf8").replace(/^\uFEFF/, ""),
    );
  } catch {
    return false;
  }
  const settings = (parsed as { settings?: { worktree?: { shareKnowledge?: unknown } } } | null)
    ?.settings;
  return settings?.worktree?.shareKnowledge === false;
}

type WorktreeShareResult = { loc: ProjectLocation } | { fallback: string } | undefined;

/**
 * nearestGitEntry: the nearest directory at or above dir holding a .git entry, with its kind.
 * One lstat per directory; no subprocess.
 */
export function nearestGitEntry(dir: string): { root: string; kind: "file" | "dir" } | undefined {
  let cur = dir;
  for (;;) {
    const kind = gitEntryKind(cur);
    if (kind !== "none") return { root: cur, kind };
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/**
 * shareFromMainCheckout: `gitRoot` is a directory whose .git is a file; `dirs` are candidate
 * project directories inside it, nearest first, ending at gitRoot. Each is mapped onto the main
 * checkout (main + its path relative to gitRoot), so a project kept below the repository root
 * (a monorepo package) shares too. Returns the main checkout's knowledge with the worktree
 * directory as code root; a fallback reason when the main checkout cannot be used; undefined when
 * gitRoot is not a linked worktree, sharing is turned off, or a directory below gitRoot is a
 * project that exists only in the worktree.
 */
function shareFromMainCheckout(
  reg: MachineRegistry | undefined,
  gitRoot: string,
  dirs: readonly string[],
): WorktreeShareResult {
  if (worktreeShareDisabledByEnv()) return undefined;
  const det = detectWorktree(gitRoot);
  if (!det) return undefined;
  if (det.kind === "unresolved") return { fallback: det.reason };
  const main = canonicalPath(det.mainCheckout);
  for (const dir of dirs) {
    const mapped = join(main, relative(gitRoot, dir));
    let mainLoc: ProjectLocation | undefined;
    try {
      mainLoc = locateAt(reg, mapped);
    } catch (e) {
      return {
        fallback: `its main checkout ${mapped} cannot be used: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (mainLoc) {
      if (worktreeShareDisabledByConfig(mainLoc.knowledgeRoot)) return undefined;
      return {
        loc: {
          ...mainLoc,
          projectRoot: dir,
          worktree: { root: dir, mainCheckout: mainLoc.projectRoot },
        },
      };
    }
    // A project below the worktree root that the main checkout lacks is the worktree's own.
    if (dir !== gitRoot && locateAt(reg, dir)) return undefined;
  }
  return { fallback: `its main checkout ${main} has no initialized Knowns project` };
}

/** The directories from start up to and including top. */
function dirsUpTo(start: string, top: string): string[] {
  const out: string[] = [];
  let cur = start;
  for (;;) {
    out.push(cur);
    if (cur === top) return out;
    const parent = dirname(cur);
    if (parent === cur) return out;
    cur = parent;
  }
}

function withFallback(loc: ProjectLocation, fallback: string | undefined): ProjectLocation {
  if (fallback) loc.worktreeFallback = fallback;
  return loc;
}

/**
 * LocateProject: walk up from startDir to the nearest directory that is a project, either through
 * a store mapping in the machine registry or an initialized in-repo .knowns/. At the same
 * directory a store mapping wins over an in-repo .knowns/.
 *
 * First the nearest .git entry above startDir is found (one lstat per directory, no
 * subprocess). A .git FILE marks a linked git worktree, which (unless turned off) resolves to its
 * main checkout's knowledge root with the worktree directory as the code root. A non-worktree
 * project resolves exactly as before.
 */
export function locateProject(startDir: string): ProjectLocation {
  const reg = loadMachineRegistry();
  let fallback: string | undefined;
  const git = nearestGitEntry(startDir);
  if (git?.kind === "file") {
    const shared = shareFromMainCheckout(reg, git.root, dirsUpTo(startDir, git.root));
    if (shared && "loc" in shared) return shared.loc;
    if (shared) fallback = shared.fallback;
  }
  let dir = startDir;
  for (;;) {
    const loc = locateAt(reg, dir);
    if (loc) return withFallback(loc, fallback);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const why = fallback
    ? `; this git worktree cannot share its main checkout's knowledge because ${fallback}`
    : "";
  throw new Error(`no .knowns/ directory found (started from ${startDir})${why}`);
}

/**
 * LocateProjectAt: resolve exactly projectRoot without walking up, for callers handed a project
 * directory (--project, set_project). A directory inside a git worktree shares its main
 * checkout's knowledge like it does when found by a walk; KNOWNS_WORKTREE_SHARE=0 or the config
 * setting turns it off.
 */
export function locateProjectAt(projectRoot: string): ProjectLocation {
  const abs = resolve(projectRoot);
  const reg = loadMachineRegistry();
  let fallback: string | undefined;
  const git = nearestGitEntry(abs);
  if (git?.kind === "file") {
    const shared = shareFromMainCheckout(reg, git.root, [abs]);
    if (shared && "loc" in shared) return shared.loc;
    if (shared && abs === git.root) fallback = shared.fallback;
  }
  const loc = locateAt(reg, abs);
  if (loc) return withFallback(loc, fallback);
  const why = fallback
    ? `; this git worktree cannot share its main checkout's knowledge because ${fallback}`
    : "";
  throw new Error(`no initialized .knowns/ directory and no linked store at ${abs}${why}`);
}

/**
 * sharedWorktreeOf: the main checkout a Store's knowledge comes from when its code root is inside
 * a git worktree sharing that checkout's knowledge root; undefined otherwise.
 */
export function sharedWorktreeOf(store: {
  root: string;
  projectRoot: string;
}): SharedWorktree | undefined {
  if (nearestGitEntry(store.projectRoot)?.kind !== "file") return undefined;
  try {
    const loc = locateProjectAt(store.projectRoot);
    if (loc.worktree && resolve(loc.knowledgeRoot) === resolve(store.root)) return loc.worktree;
  } catch {
    // not a project at the code root
  }
  return undefined;
}

/**
 * configCodeRoot: the code root a store-linked project's personal and machine settings are keyed
 * by. For a worktree sharing a store-linked main checkout that is the main checkout, which the
 * registry links to the store; otherwise the Store's own code root.
 */
export function configCodeRoot(store: { root: string; projectRoot: string }): string {
  return sharedWorktreeOf(store)?.mainCheckout ?? store.projectRoot;
}

/** FindProjectRoot: the knowledge root of the nearest project. */
export function findProjectRoot(startDir: string): string {
  return locateProject(startDir).knowledgeRoot;
}

/** inRepoProjectRoot: the code root of an in-repo project is the parent of its .knowns/. */
export function inRepoProjectRoot(knowledgeRoot: string): string {
  return dirname(knowledgeRoot);
}

/** inStoresDir: a cheap textual gate; every store folder sits under <global root>/stores. */
export function inStoresDir(path: string): boolean {
  const marker = `${sep}.knowns${sep}stores${sep}`;
  return `${resolve(path)}${sep}`.includes(marker);
}

interface StoreRootsCache {
  file: string;
  mtimeMs: number;
  size: number;
  roots: Map<string, string>;
}
let storeRootsCache: StoreRootsCache | undefined;

/** Looks up the code root of a store folder, cached until registry.json changes on disk. */
function storeProjectRoot(knowledgeRoot: string): string | undefined {
  const file = join(globalRootPath(), "registry.json");
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch {
    return undefined;
  }
  if (
    !storeRootsCache ||
    storeRootsCache.file !== file ||
    storeRootsCache.mtimeMs !== stat.mtimeMs ||
    storeRootsCache.size !== stat.size
  ) {
    storeRootsCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, roots: new Map() };
  }
  const hit = storeRootsCache.roots.get(knowledgeRoot);
  if (hit !== undefined) return hit === "" ? undefined : hit;
  const reg = loadMachineRegistry();
  const root = reg?.findByKnowledgeRoot(knowledgeRoot)?.path ?? "";
  storeRootsCache.roots.set(knowledgeRoot, root);
  return root === "" ? undefined : root;
}

/**
 * projectRootForKnowledgeRoot: the code root for a Store built from a knowledge root alone. An
 * in-repo .knowns/ sits inside its repository; a folder in a store clone belongs to whichever
 * repository the registry maps to it; other roots keep the parent directory.
 */
export function projectRootForKnowledgeRoot(knowledgeRoot: string): string {
  if (basename(knowledgeRoot) !== ".knowns" && inStoresDir(knowledgeRoot)) {
    const root = storeProjectRoot(knowledgeRoot);
    if (root) return root;
  }
  return inRepoProjectRoot(knowledgeRoot);
}

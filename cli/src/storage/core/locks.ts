// Cross-process advisory locks stored inside `.search/locks` (an ignored runtime directory in every
// git tracking mode, so lock files never leak into tracked knowledge or `.knowns/history/`).
//
//   <root>/.search/locks/tasks.lock                        task lifecycle transactions
//   <root>/.search/locks/decisions.lock                    decision lifecycle transitions
//   <root>/.search/locks/decision-memory-migration.lock    decision/memory migration
//   <root>/.search/locks/history/rename-references.lock    Tier 0a: cross-doc rename refs
//   <root>/.search/locks/history/lifecycle-00..0f.lock     Tier 0b: entity lifecycle (16 shards)
//   <root>/.search/locks/history/doc-mut-00..0f.lock       Tier 1:  doc mutation (16 shards)
//   <root>/.search/locks/history/stream-00..1f.lock        Tier 2:  history stream (32 shards)
//   <globalRoot>/.search/locks/memories/shard-00..1f.lock  global memory mutations (32 shards)
//   <root>/history/state/lifecycle-intents.lock            lifecycle reconciler intents
//
// Fixed tiered sharding keeps total lock files strictly bounded (<= 65 per project history dir,
// <= 32 for global memories), avoids Unix flock unlink races, and prevents nested-lock deadlocks
// because each nesting tier maps to a disjoint lock file namespace.
import { createHash } from "node:crypto";
import { readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type LockOptions, tryAcquireFileLock, withFileLock } from "./file-lock.ts";
import { globalRootPath } from "./global-root.ts";

export type { LockOptions } from "./file-lock.ts";
export { acquireFileLock, LockError, tryAcquireFileLock, withFileLock } from "./file-lock.ts";

export const HISTORY_LIFECYCLE_SHARDS = 16;
export const HISTORY_DOC_MUTATION_SHARDS = 16;
export const HISTORY_STREAM_SHARDS = 32;
export const MEMORY_MUTATION_SHARDS = 32;
export const HISTORY_JUNK_MIN_AGE_MS = 5 * 60 * 1000;

/** `<root>/.search/locks`. */
export function searchLocksDir(root: string): string {
  return join(root, ".search", "locks");
}

/** `<root>/.search/locks/history`. */
export function historyLocksDir(storeRoot: string): string {
  return join(searchLocksDir(storeRoot), "history");
}

function shardHex(key: string, buckets: number): string {
  const digest = createHash("sha256").update(key, "utf8").digest();
  const value = digest.readUInt32BE(0) % buckets;
  return value.toString(16).padStart(2, "0");
}

export const taskLifecycleLockPath = (root: string) => join(searchLocksDir(root), "tasks.lock");
export const decisionLifecycleLockPath = (root: string) =>
  join(searchLocksDir(root), "decisions.lock");
export const decisionMemoryMigrationLockPath = (root: string) =>
  join(searchLocksDir(root), "decision-memory-migration.lock");

/**
 * safeHistoryID: ids made only of [A-Za-z0-9_.-] are used as file names verbatim; anything else
 * becomes the hex SHA-256 of the id, and an empty id becomes "empty".
 */
export function safeHistoryId(id: string): string {
  const trimmed = id.trim();
  if (trimmed === "") return "empty";
  if (/^[A-Za-z0-9_.-]+$/.test(trimmed)) return trimmed;
  return createHash("sha256").update(trimmed, "utf8").digest("hex");
}

/** memoryMutationLock path: sharded under GLOBAL root so global memories serialize across projects. */
export function memoryMutationLockPath(lockRoot: string, id: string): string {
  const shard = shardHex(safeHistoryId(id), MEMORY_MUTATION_SHARDS);
  return join(searchLocksDir(lockRoot), "memories", `shard-${shard}.lock`);
}

/** Entity types that have a history stream. */
export type HistoryLockEntity = "task" | "doc";

/**
 * Deadlock-free tiered sharded lock path for history & doc-mutation operations.
 * Distinct nesting tiers (`rename-references` -> `__lifecycle__:*` -> `mutation:*` -> stream)
 * map to disjoint lock file prefixes so nested acquisitions can never collide on one shard.
 */
export function historyEntityLockPath(
  storeRoot: string,
  entityType: HistoryLockEntity,
  entityId: string,
): string {
  const dir = historyLocksDir(storeRoot);
  const trimmed = entityId.trim();
  if (trimmed === "rename-references") {
    return join(dir, "rename-references.lock");
  }
  if (trimmed.startsWith("__lifecycle__:")) {
    const shard = shardHex(`${entityType}:${trimmed}`, HISTORY_LIFECYCLE_SHARDS);
    return join(dir, `lifecycle-${shard}.lock`);
  }
  if (trimmed.startsWith("mutation:")) {
    const shard = shardHex(`${entityType}:${trimmed}`, HISTORY_DOC_MUTATION_SHARDS);
    return join(dir, `doc-mut-${shard}.lock`);
  }
  const shard = shardHex(`${entityType}:${safeHistoryId(trimmed)}`, HISTORY_STREAM_SHARDS);
  return join(dir, `stream-${shard}.lock`);
}

export const lifecycleIntentsLockPath = (storeRoot: string) =>
  join(storeRoot, "history", "state", "lifecycle-intents.lock");

export function withTaskLifecycleLock<T>(
  root: string,
  fn: () => T | Promise<T>,
  opts?: LockOptions,
) {
  return withFileLock(taskLifecycleLockPath(root), fn, opts);
}

export function withDecisionLifecycleLock<T>(
  root: string,
  fn: () => T | Promise<T>,
  opts?: LockOptions,
) {
  return withFileLock(decisionLifecycleLockPath(root), fn, opts);
}

export function withDecisionMemoryMigrationLock<T>(
  root: string,
  fn: () => T | Promise<T>,
  opts?: LockOptions,
) {
  return withFileLock(decisionMemoryMigrationLockPath(root), fn, opts);
}

/** One memory's mutation lock. `lockRoot` defaults to the machine-level root (~/.knowns). */
export function withMemoryMutationLock<T>(
  id: string,
  fn: () => T | Promise<T>,
  opts?: LockOptions & { lockRoot?: string },
) {
  return withFileLock(memoryMutationLockPath(opts?.lockRoot ?? globalRootPath(), id), fn, opts);
}

/** Acquire multiple lock paths in sorted, de-duplicated path order (no self-deadlock or inversion). */
function withSortedLockPaths<T>(
  paths: readonly string[],
  fn: () => T | Promise<T>,
  opts?: LockOptions,
): Promise<T> {
  const ordered = [...new Set(paths)].sort();
  const acquire = (i: number): Promise<T> =>
    i === ordered.length
      ? Promise.resolve().then(fn)
      : withFileLock(ordered[i] as string, () => acquire(i + 1), opts);
  return acquire(0);
}

/** Several memory locks, taken in sorted, de-duplicated shard-path order (no lock-order inversions). */
export async function withMemoryMutationLocks<T>(
  ids: readonly string[],
  fn: () => T | Promise<T>,
  opts?: LockOptions & { lockRoot?: string },
): Promise<T> {
  const lockRoot = opts?.lockRoot ?? globalRootPath();
  const lockPaths = ids.filter((id) => id !== "").map((id) => memoryMutationLockPath(lockRoot, id));
  return withSortedLockPaths(lockPaths, fn, opts);
}

/** One history stream's lock (task or doc). */
export function withHistoryEntityLock<T>(
  storeRoot: string,
  entityType: HistoryLockEntity,
  entityId: string,
  fn: () => T | Promise<T>,
  opts?: LockOptions,
) {
  return withFileLock(historyEntityLockPath(storeRoot, entityType, entityId), fn, opts);
}

/** normalizeDocPath (version_store.go): trim, drop a leading "/" and ".md", trim "/". */
export function normalizeDocPath(path: string): string {
  return path
    .trim()
    .replace(/^\//, "")
    .replace(/\.md$/, "")
    .replace(/^\/+|\/+$/g, "");
}

/**
 * withDocMutationLocks: the per-doc mutation locks (Tier 1 sharded), taken in sorted,
 * de-duplicated shard-path order so colliding doc hashes never self-deadlock.
 */
export async function withDocMutationLocks<T>(
  storeRoot: string,
  paths: readonly string[],
  fn: () => T | Promise<T>,
  opts?: LockOptions,
): Promise<T> {
  const lockPaths = paths
    .map(normalizeDocPath)
    .filter((p) => p !== "")
    .map((p) => historyEntityLockPath(storeRoot, "doc", `mutation:${p}`));
  return withSortedLockPaths(lockPaths, fn, opts);
}

/**
 * WithSyncLocks: hold every lock a local mutation of the entities behind `relPaths` holds, in the
 * order existing writers use: doc mutation locks (sorted), then the task lifecycle lock, then the
 * decision lifecycle lock. Paths outside tasks, archive, docs and decisions need no entity lock.
 */
export async function withSyncLocks<T>(
  root: string,
  relPaths: readonly string[],
  fn: () => T | Promise<T>,
  opts?: LockOptions,
): Promise<T> {
  const docs: string[] = [];
  let needTasks = false;
  let needDecisions = false;
  for (const raw of relPaths) {
    const rel = raw.trim().replaceAll("\\", "/");
    if (rel.startsWith("docs/")) docs.push(rel.slice("docs/".length));
    else if (rel.startsWith("tasks/") || rel.startsWith("archive/")) needTasks = true;
    else if (rel.startsWith("decisions/")) needDecisions = true;
  }
  const withDecisions = () =>
    needDecisions ? withDecisionLifecycleLock(root, fn, opts) : Promise.resolve().then(fn);
  const withTasks = () =>
    needTasks ? withTaskLifecycleLock(root, withDecisions, opts) : withDecisions();
  return docs.length === 0 ? withTasks() : withDocMutationLocks(root, docs, withTasks, opts);
}

const ORPHAN_STATE_TMP_RE =
  /^\.(?:lifecycle-durable-|manifest-|manifest-lifecycle-|tmp-knowns-).+(?:\.tmp)?$/;
const MEMORY_SHARD_LOCK_RE = /^shard-[0-9a-f]{2}\.lock$/;

export interface HistoryJunkSweepResult {
  removedTmp: number;
  removedLegacyLocks: number;
  removedLocksDir: boolean;
}

/**
 * Safely sweep stale temporary files in `<storeRoot>/history/state` and unlocked legacy per-entity
 * `.lock` files in `<storeRoot>/history/locks`. Never touches active state files or fresh `.tmp` files.
 */
export function sweepHistoryJunk(
  storeRoot: string,
  opts: { minAgeMs?: number; now?: number } = {},
): HistoryJunkSweepResult {
  const now = opts.now ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? HISTORY_JUNK_MIN_AGE_MS;
  let removedTmp = 0;
  let removedLegacyLocks = 0;
  let removedLocksDir = false;

  const stateDir = join(storeRoot, "history", "state");
  try {
    for (const name of readdirSync(stateDir)) {
      if (!ORPHAN_STATE_TMP_RE.test(name)) continue;
      if (!name.endsWith(".tmp") && !name.startsWith(".tmp-knowns-")) continue;
      const full = join(stateDir, name);
      try {
        const st = statSync(full);
        if (!st.isFile() || now - st.mtimeMs < minAgeMs) continue;
        rmSync(full, { force: true });
        removedTmp++;
      } catch {
        // Best-effort: skip files that vanished or are actively held on Windows.
      }
    }
  } catch {
    // Missing state directory is normal for fresh projects.
  }

  const legacyLocksDir = join(storeRoot, "history", "locks");
  try {
    const names = readdirSync(legacyLocksDir);
    for (const name of names) {
      if (!name.endsWith(".lock")) continue;
      const full = join(legacyLocksDir, name);
      try {
        const held = tryAcquireFileLock(full);
        if (!held) continue;
        held.release();
        rmSync(full, { force: true });
        removedLegacyLocks++;
      } catch {
        // Skip locked or concurrently removed files.
      }
    }
    try {
      if (readdirSync(legacyLocksDir).length === 0) {
        rmdirSync(legacyLocksDir);
        removedLocksDir = true;
      }
    } catch {
      // Directory still non-empty or concurrently modified.
    }
  } catch {
    // Missing legacy locks directory is the desired steady state.
  }

  return { removedTmp, removedLegacyLocks, removedLocksDir };
}

/** Sweep legacy per-id memory `.lock` files in `<globalRoot>/.search/locks/memories/`. */
export function sweepGlobalMemoryLocks(lockRoot: string = globalRootPath()): number {
  const dir = join(searchLocksDir(lockRoot), "memories");
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".lock") || MEMORY_SHARD_LOCK_RE.test(name)) continue;
      const full = join(dir, name);
      try {
        const held = tryAcquireFileLock(full);
        if (!held) continue;
        held.release();
        rmSync(full, { force: true });
        removed++;
      } catch {
        // Skip locked or concurrently removed files.
      }
    }
  } catch {
    // Missing directory is normal.
  }
  return removed;
}

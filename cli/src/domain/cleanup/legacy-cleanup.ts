// Cleanup of legacy Qdrant/Ollama artifacts, local embedding model caches, and unbounded
// per-entity lock / orphaned temp files left behind by pre-0.37 Knowns versions.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  inspectRetiredQueueFile,
  isProcessAlive,
  pruneRetiredQueueFile,
} from "../../runtime/queue.ts";
import { globalRootPath } from "../../storage/core/global-root.ts";
import {
  HISTORY_JUNK_MIN_AGE_MS,
  searchLocksDir,
  sweepGlobalMemoryLocks,
  sweepHistoryJunk,
  tryAcquireFileLock,
} from "../../storage/core/locks.ts";
import { loadMachineRegistry } from "../../storage/core/machine-registry.ts";

const ORPHAN_STATE_TMP_RE = /^(?:\.lifecycle-durable-|\.manifest-|\.tmp-knowns-)/;
const MEMORY_SHARD_LOCK_RE = /^shard-[0-9a-f]{2}\.lock$/;

export type CleanupItemKind =
  | "legacy-qdrant"
  | "legacy-models"
  | "legacy-semantic-requests"
  | "legacy-qdrant-queue-jobs"
  | "orphan-runtime-queue-tmp"
  | "orphan-runtime-queue-locks"
  | "legacy-global-memory-locks"
  | "legacy-history-locks"
  | "orphan-state-tmp"
  | "legacy-qdrant-marker";

export interface CleanupItem {
  scope: "global" | "project";
  kind: CleanupItemKind;
  path: string;
  projectRoot?: string;
  label: string;
  files: number;
  bytes: number;
  removed: boolean;
}

export interface LegacyCleanupOptions {
  /** Global `~/.knowns` directory (defaults to `globalRootPath()`). */
  globalRoot?: string;
  /** Project `.knowns` store roots to scan. */
  projectStoreRoots?: readonly string[];
  /** Skip global `~/.knowns/` cleanup targets. */
  projectOnly?: boolean;
  /** When false (default), preview only and delete nothing. */
  apply?: boolean;
  /** Minimum age before an orphaned `.tmp` file in `history/state/` is eligible for removal. */
  minTmpAgeMs?: number;
  /** Clock override for deterministic tests. */
  now?: number;
}

export interface LegacyCleanupReport {
  mode: "preview" | "apply";
  globalRoot: string;
  projectsScanned: number;
  items: CleanupItem[];
  totalFiles: number;
  totalBytes: number;
  freedFiles: number;
  freedBytes: number;
  hints: string[];
}

function measureTree(targetPath: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || st.isFile()) {
      files++;
      bytes += st.size;
      continue;
    }
    if (st.isDirectory()) {
      try {
        for (const name of readdirSync(cur)) {
          stack.push(join(cur, name));
        }
      } catch {
        // Ignore unreadable entries.
      }
    }
  }
  return { files, bytes };
}

function stopManagedQdrantIfRunning(qdrantDir: string): void {
  const pidPath = join(qdrantDir, "qdrant.pid");
  if (!existsSync(pidPath)) return;
  try {
    const raw = readFileSync(pidPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) return;
    process.kill(pid, "SIGTERM");
  } catch {
    // Process already dead, invalid PID, or insufficient permission.
  }
}

function scanRuntimeQueueRetiredJobs(
  globalRoot: string,
  now: number,
  apply: boolean,
): {
  dir: string;
  files: number;
  bytes: number;
  retiredJobs: number;
  retiredRecent: number;
} {
  const dir = join(globalRoot, "runtime", "queues");
  let files = 0;
  let bytes = 0;
  let retiredJobs = 0;
  let retiredRecent = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const full = join(dir, name);
      try {
        if (apply) {
          const pruned = pruneRetiredQueueFile(full, now);
          if (pruned.updated) {
            files++;
            bytes += pruned.bytesReclaimed;
            retiredJobs += pruned.retiredJobs;
            retiredRecent += pruned.retiredRecent;
          }
        } else {
          const scan = inspectRetiredQueueFile(full, now);
          if (scan.retiredJobs > 0 || scan.retiredRecent > 0) {
            files++;
            bytes += scan.bytesReclaimed;
            retiredJobs += scan.retiredJobs;
            retiredRecent += scan.retiredRecent;
          }
        }
      } catch {
        // Skip unreadable, malformed, or actively locked queue files.
      }
    }
  } catch {
    // Missing directory is clean.
  }
  return { dir, files, bytes, retiredJobs, retiredRecent };
}

function scanRuntimeQueueOrphanTmp(
  globalRoot: string,
  now: number,
  minAgeMs: number,
  apply: boolean,
): { dir: string; files: number; bytes: number } {
  const dir = join(globalRoot, "runtime", "queues");
  let files = 0;
  let bytes = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json.tmp")) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (!st.isFile() || now - st.mtimeMs < minAgeMs) continue;
        if (apply) {
          rmSync(full, { force: true });
          if (existsSync(full)) continue;
        }
        files++;
        bytes += st.size;
      } catch {
        // Skip vanished or racing files.
      }
    }
  } catch {
    // Missing directory is clean.
  }
  return { dir, files, bytes };
}

function scanRuntimeQueueStaleLocks(
  globalRoot: string,
  now: number,
  minAgeMs: number,
  apply: boolean,
): { dir: string; files: number; bytes: number } {
  const dir = join(globalRoot, "runtime", "queues");
  let files = 0;
  let bytes = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json.lock")) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (!st.isFile() || now - st.mtimeMs < minAgeMs) continue;
        const pidText = readFileSync(full, "utf8").trim();
        const pid = /^[+-]?\d+$/.test(pidText) ? Number(pidText) : undefined;
        if (pid !== undefined && pid > 0 && isProcessAlive(pid)) continue;
        if (apply) {
          rmSync(full, { force: true });
          if (existsSync(full)) continue;
        }
        files++;
        bytes += st.size;
      } catch {
        // Skip vanished or unreadable files.
      }
    }
  } catch {
    // Missing directory is clean.
  }
  return { dir, files, bytes };
}

function countLegacyGlobalMemoryLocks(globalRoot: string): {
  dir: string;
  files: number;
  bytes: number;
} {
  const dir = join(searchLocksDir(globalRoot), "memories");
  let files = 0;
  let bytes = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".lock") || MEMORY_SHARD_LOCK_RE.test(name)) continue;
      const full = join(dir, name);
      try {
        const held = tryAcquireFileLock(full);
        if (!held) continue;
        held.release();
        const st = statSync(full);
        files++;
        bytes += st.size;
      } catch {
        // Skip locked or vanished files.
      }
    }
  } catch {
    // Missing directory is clean.
  }
  return { dir, files, bytes };
}

function scanProjectLegacyHistoryLocks(storeRoot: string): {
  dir: string;
  files: number;
  bytes: number;
} {
  const dir = join(storeRoot, "history", "locks");
  let files = 0;
  let bytes = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".lock")) continue;
      const full = join(dir, name);
      try {
        const held = tryAcquireFileLock(full);
        if (!held) continue;
        held.release();
        const st = statSync(full);
        files++;
        bytes += st.size;
      } catch {
        // Skip locked or vanished files.
      }
    }
  } catch {
    // Missing directory is clean.
  }
  return { dir, files, bytes };
}

function scanProjectOrphanTmp(
  storeRoot: string,
  now: number,
  minAgeMs: number,
): { dir: string; files: number; bytes: number } {
  const dir = join(storeRoot, "history", "state");
  let files = 0;
  let bytes = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!ORPHAN_STATE_TMP_RE.test(name)) continue;
      if (!name.endsWith(".tmp") && !name.startsWith(".tmp-knowns-")) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (!st.isFile() || now - st.mtimeMs < minAgeMs) continue;
        files++;
        bytes += st.size;
      } catch {
        // Skip vanished files.
      }
    }
  } catch {
    // Missing directory is clean.
  }
  return { dir, files, bytes };
}

function configHasLegacySemanticFields(storeRoot: string): boolean {
  const cfgPath = join(storeRoot, "config.json");
  if (!existsSync(cfgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      settings?: {
        semanticSearch?: {
          provider?: string;
          huggingFaceId?: string;
          vectorStore?: { backend?: string };
        };
      };
    };
    const ss = parsed?.settings?.semanticSearch;
    if (!ss) return false;
    return (
      ss.provider === "local" ||
      (ss.huggingFaceId ?? "") !== "" ||
      ss.vectorStore?.backend === "qdrant"
    );
  } catch {
    return false;
  }
}

/** Collect all unique `.knowns` store roots known to this machine (registry + runtime projects.json). */
export function discoverRegisteredStoreRoots(globalRoot: string = globalRootPath()): string[] {
  const seen = new Set<string>();
  const roots: string[] = [];
  const addStoreRoot = (candidate: string) => {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) return;
    if (!existsSync(resolved)) return;
    seen.add(resolved);
    roots.push(resolved);
  };

  try {
    const reg = loadMachineRegistry();
    for (const p of reg?.projects ?? []) {
      if (!p.path) continue;
      addStoreRoot(join(p.path, ".knowns"));
    }
  } catch {
    // Registry absent or unreadable.
  }

  const runtimeProjectsPath = join(globalRoot, "runtime", "projects.json");
  if (existsSync(runtimeProjectsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(runtimeProjectsPath, "utf8"));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === "string" && entry.trim() !== "") {
            addStoreRoot(entry.trim());
          }
        }
      }
    } catch {
      // Ignore malformed projects.json.
    }
  }

  return roots;
}

/** Preview or apply cleanup of legacy Qdrant/model caches and orphaned lock/temp junk. */
export function runLegacyCleanup(opts: LegacyCleanupOptions = {}): LegacyCleanupReport {
  const globalRoot = resolve(opts.globalRoot ?? globalRootPath());
  const apply = opts.apply === true;
  const now = opts.now ?? Date.now();
  const minTmpAgeMs = opts.minTmpAgeMs ?? HISTORY_JUNK_MIN_AGE_MS;
  const items: CleanupItem[] = [];
  const hints: string[] = [];

  if (!opts.projectOnly) {
    const qdrantDir = join(globalRoot, "runtime", "qdrant");
    if (existsSync(qdrantDir)) {
      const stats = measureTree(qdrantDir);
      let removed = false;
      if (apply) {
        stopManagedQdrantIfRunning(qdrantDir);
        rmSync(qdrantDir, { recursive: true, force: true });
        removed = !existsSync(qdrantDir);
      }
      items.push({
        scope: "global",
        kind: "legacy-qdrant",
        path: qdrantDir,
        label: "Legacy managed Qdrant runtime & vector data",
        files: stats.files,
        bytes: stats.bytes,
        removed,
      });
      hints.push(
        "If you ran Qdrant in Docker, you can also remove the container with: docker rm -f knowns-qdrant",
      );
    }

    const modelsDir = join(globalRoot, "models");
    if (existsSync(modelsDir)) {
      const stats = measureTree(modelsDir);
      if (stats.files > 0 || stats.bytes > 0) {
        let removed = false;
        if (apply) {
          rmSync(modelsDir, { recursive: true, force: true });
          removed = !existsSync(modelsDir);
        }
        items.push({
          scope: "global",
          kind: "legacy-models",
          path: modelsDir,
          label: "Legacy local ONNX/HuggingFace embedding models",
          files: stats.files,
          bytes: stats.bytes,
          removed,
        });
      }
    }

    const semanticReqDir = join(globalRoot, "runtime", "semantic-requests");
    if (existsSync(semanticReqDir)) {
      const stats = measureTree(semanticReqDir);
      if (stats.files > 0) {
        let removed = false;
        if (apply) {
          rmSync(semanticReqDir, { recursive: true, force: true });
          removed = !existsSync(semanticReqDir);
        }
        items.push({
          scope: "global",
          kind: "legacy-semantic-requests",
          path: semanticReqDir,
          label: "Legacy semantic indexing request queue",
          files: stats.files,
          bytes: stats.bytes,
          removed,
        });
      }
    }

    const retiredQueue = scanRuntimeQueueRetiredJobs(globalRoot, now, apply);
    if (retiredQueue.files > 0) {
      const label =
        retiredQueue.retiredJobs > 0 && retiredQueue.retiredRecent > 0
          ? `Legacy reconcile-qdrant queue entries (${retiredQueue.retiredJobs} job(s), ${retiredQueue.retiredRecent} recent)`
          : retiredQueue.retiredJobs > 0
            ? `Legacy reconcile-qdrant queue jobs (${retiredQueue.retiredJobs} job(s))`
            : `Legacy reconcile-qdrant queue history (${retiredQueue.retiredRecent} recent)`;
      items.push({
        scope: "global",
        kind: "legacy-qdrant-queue-jobs",
        path: retiredQueue.dir,
        label,
        files: retiredQueue.files,
        bytes: retiredQueue.bytes,
        removed: apply,
      });
    }

    const queueTmp = scanRuntimeQueueOrphanTmp(globalRoot, now, minTmpAgeMs, apply);
    if (queueTmp.files > 0) {
      items.push({
        scope: "global",
        kind: "orphan-runtime-queue-tmp",
        path: queueTmp.dir,
        label: "Orphaned runtime queue .tmp files",
        files: queueTmp.files,
        bytes: queueTmp.bytes,
        removed: apply,
      });
    }

    const queueLocks = scanRuntimeQueueStaleLocks(globalRoot, now, minTmpAgeMs, apply);
    if (queueLocks.files > 0) {
      items.push({
        scope: "global",
        kind: "orphan-runtime-queue-locks",
        path: queueLocks.dir,
        label: "Stale orphaned runtime queue .lock files",
        files: queueLocks.files,
        bytes: queueLocks.bytes,
        removed: apply,
      });
    }

    const memLocks = countLegacyGlobalMemoryLocks(globalRoot);
    if (memLocks.files > 0) {
      let removedCount = 0;
      if (apply) {
        removedCount = sweepGlobalMemoryLocks(globalRoot);
      }
      items.push({
        scope: "global",
        kind: "legacy-global-memory-locks",
        path: memLocks.dir,
        label: "Legacy per-entity global memory lock files",
        files: apply ? removedCount : memLocks.files,
        bytes: memLocks.bytes,
        removed: apply && removedCount > 0,
      });
    }
  }

  const dedupedRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const r of opts.projectStoreRoots ?? []) {
    const resolved = resolve(r);
    if (seenRoots.has(resolved) || !existsSync(resolved)) continue;
    seenRoots.add(resolved);
    dedupedRoots.push(resolved);
  }

  let projectsNeedingMigrate = 0;
  for (const storeRoot of dedupedRoots) {
    const projectRoot = dirname(storeRoot);
    if (configHasLegacySemanticFields(storeRoot)) {
      projectsNeedingMigrate++;
    }

    const lockScan = scanProjectLegacyHistoryLocks(storeRoot);
    const tmpScan = scanProjectOrphanTmp(storeRoot, now, minTmpAgeMs);

    let swept = { removedTmp: 0, removedLegacyLocks: 0, removedLocksDir: false };
    if (apply && (lockScan.files > 0 || tmpScan.files > 0)) {
      swept = sweepHistoryJunk(storeRoot, { minAgeMs: minTmpAgeMs, now });
    }

    if (lockScan.files > 0) {
      items.push({
        scope: "project",
        kind: "legacy-history-locks",
        path: lockScan.dir,
        projectRoot,
        label: "Legacy per-entity history lock files",
        files: apply ? swept.removedLegacyLocks : lockScan.files,
        bytes: lockScan.bytes,
        removed: apply && swept.removedLegacyLocks > 0,
      });
    }

    if (tmpScan.files > 0) {
      items.push({
        scope: "project",
        kind: "orphan-state-tmp",
        path: tmpScan.dir,
        projectRoot,
        label: "Orphaned history state .tmp files",
        files: apply ? swept.removedTmp : tmpScan.files,
        bytes: tmpScan.bytes,
        removed: apply && swept.removedTmp > 0,
      });
    }

    const qdrantMarker = join(projectRoot, ".qdrant-initialized");
    if (existsSync(qdrantMarker)) {
      let size = 0;
      try {
        size = statSync(qdrantMarker).size;
      } catch {
        // Ignore stat error.
      }
      let removed = false;
      if (apply) {
        try {
          rmSync(qdrantMarker, { force: true });
          removed = !existsSync(qdrantMarker);
        } catch {
          removed = false;
        }
      }
      items.push({
        scope: "project",
        kind: "legacy-qdrant-marker",
        path: qdrantMarker,
        projectRoot,
        label: "Legacy .qdrant-initialized marker file",
        files: 1,
        bytes: size,
        removed,
      });
    }
  }

  if (projectsNeedingMigrate > 0) {
    hints.push(
      `${projectsNeedingMigrate} project(s) still reference legacy local/qdrant semantic settings — run 'knowns migrate --write' inside them to update .knowns/config.json.`,
    );
  }

  if (!opts.projectOnly) {
    const ollamaDir = join(dirname(globalRoot), ".ollama");
    if (existsSync(ollamaDir)) {
      hints.push(
        "Ollama is shared system-wide and is never deleted automatically; if you no longer need Knowns embedding models, remove them with: ollama rm <model>",
      );
    }
  }

  const totalFiles = items.reduce((sum, item) => sum + item.files, 0);
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  const freedFiles = items.filter((i) => i.removed).reduce((sum, item) => sum + item.files, 0);
  const freedBytes = items.filter((i) => i.removed).reduce((sum, item) => sum + item.bytes, 0);

  return {
    mode: apply ? "apply" : "preview",
    globalRoot,
    projectsScanned: dedupedRoots.length,
    items,
    totalFiles,
    totalBytes,
    freedFiles,
    freedBytes,
    hints,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`;
}

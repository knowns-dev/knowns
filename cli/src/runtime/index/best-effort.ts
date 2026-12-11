// Best-effort incremental semantic indexing hooks called after doc, task, memory or decision
// mutations. When semantic search is disabled (the default), these are zero-cost no-ops so writes
// never spawn background daemons. When explicitly enabled, changes update the embedded SQLite
// index (.knowns/.search/index.db) via the runtime queue or inline fallback.

import { resolveEffectiveVectorStore, type SearchEnvironment } from "../../search/config.ts";
import type { Storage } from "../../storage/adapters.ts";
import { createStorage } from "../../storage/adapters.ts";
import { globalSemanticStoreRoot, Store } from "../../storage/core/store.ts";
import { enqueueJob, goLogf, type JobKind, shouldBypassDaemon } from "../queue.ts";

export interface BestEffortDeps {
  env: () => SearchEnvironment;
  /** Where the non-queue fallback runs (scheduleBestEffort). Defaults to nothing. */
  fallback?: (storage: Storage, action: string, target: string) => void;
}

let deps: BestEffortDeps | undefined;

export function configureBestEffort(next: BestEffortDeps | undefined): void {
  deps = next;
}

function isSemanticEnabled(storage: Storage): boolean {
  if (!deps) return false;
  try {
    return resolveEffectiveVectorStore(storage, deps.env()).enabled;
  } catch {
    return false;
  }
}

function enqueueRuntimeJob(storage: Storage, kind: JobKind, target: string, action: string): void {
  if (!isSemanticEnabled(storage)) return;
  if (shouldBypassDaemon()) {
    deps?.fallback?.(storage, action, target);
    return;
  }
  try {
    enqueueJob(storage.store.root, kind, target);
  } catch (err) {
    goLogf(`[search] runtime queue unavailable for ${kind} ${target}: ${(err as Error).message}`);
    deps?.fallback?.(storage, action, target);
  }
}

export function bestEffortIndexTask(storage: Storage, taskId: string): void {
  enqueueRuntimeJob(storage, "index-task", taskId, "index-task");
}

export function bestEffortRemoveTask(storage: Storage, taskId: string): void {
  enqueueRuntimeJob(storage, "remove-task", taskId, "remove-task");
}

export function bestEffortIndexDoc(storage: Storage, docPath: string): void {
  enqueueRuntimeJob(storage, "index-doc", docPath, "index-doc");
}

export function bestEffortRemoveDoc(storage: Storage, docPath: string): void {
  enqueueRuntimeJob(storage, "remove-doc", docPath, "remove-doc");
}

export function bestEffortRemoveDocID(storage: Storage, _docId: string, docPath: string): void {
  bestEffortRemoveDoc(storage, docPath);
}

export function bestEffortRenameDoc(
  storage: Storage,
  _docId: string,
  oldPath: string,
  newPath: string,
): void {
  bestEffortRemoveDoc(storage, oldPath);
  bestEffortIndexDoc(storage, newPath);
}

/** memoryIndexTarget: a global memory is indexed in the machine-level semantic store. */
function memoryIndexTarget(storage: Storage, memoryId: string): Storage {
  let layer: string | undefined;
  try {
    layer = storage.memory.get(memoryId).layer;
  } catch {
    return storage;
  }
  if (layer === "global") return createStorage(Store.open(globalSemanticStoreRoot()));
  return storage;
}

export function bestEffortIndexMemory(storage: Storage, memoryId: string): void {
  const target = memoryIndexTarget(storage, memoryId);
  enqueueRuntimeJob(target, "index-memory", memoryId, "index-memory");
}

export function bestEffortRemoveMemory(storage: Storage, memoryId: string): void {
  const target = memoryIndexTarget(storage, memoryId);
  enqueueRuntimeJob(target, "remove-memory", memoryId, "remove-memory");
}

export function bestEffortIndexDecision(storage: Storage, decisionId: string): void {
  enqueueRuntimeJob(storage, "index-decision", decisionId, "index-decision");
}

export function bestEffortRemoveDecision(storage: Storage, decisionId: string): void {
  enqueueRuntimeJob(storage, "remove-decision", decisionId, "remove-decision");
}

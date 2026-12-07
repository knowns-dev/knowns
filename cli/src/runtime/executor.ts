// Runtime job executor: executes queued SQLite indexing, search, and knowledge reconciliation jobs.
// No Qdrant or Ollama runtime management; semantic indexing writes directly to embedded SQLite
// (.knowns/.search/index.db) via APIEmbedder when semantic search is explicitly enabled.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildSearchEnvironment } from "../domain/searchenv/index.ts";
import {
  resolveEffectiveVectorStore,
  type SearchEnvironment,
  semanticRuntimeDisabledReason,
} from "../search/config.ts";
import {
  errorChainHas,
  SemanticNotConfiguredError,
  SemanticRuntimeDisabledError,
} from "../search/errors.ts";
import { goJson } from "../search/json.ts";
import { openSemanticSession } from "../search/runtime.ts";
import { SQLiteVectorStore } from "../search/sqlite-store.ts";
import { createStorage, type Storage } from "../storage/adapters.ts";
import { Store } from "../storage/core/store.ts";
import { applySqliteIndexAction, openSqliteSemantic } from "./index/entity.ts";
import { IndexService } from "./index/index-service.ts";
import { cancelRequested } from "./job-cancel.ts";
import {
  enqueueJob,
  type Job,
  nowString,
  type ReloadStatus,
  reportProgress,
  runtimeRoot,
  type WatcherFactory,
} from "./queue.ts";
import { executeSemanticSearchJob } from "./semantic-search-job.ts";

export interface RuntimeSeams {
  /** Project knowledge watcher the daemon runs for watch leases. */
  watcherFactory?: WatcherFactory;
  /** Long-lived daemon services (store sync) and their keep-alive probe. */
  services?: ((signal: AbortSignal) => Promise<void>)[];
  keepAlive?: () => boolean;
  /** FilesystemReconciler.ReconcileLifecycle for the reconcile-knowledge job. */
  reconcileKnowledge?: (
    storage: Storage,
    onChanged: (result: ReconcileResult) => void,
  ) => Promise<void>;
  env?: () => SearchEnvironment;
}

export interface ReconcileResult {
  entityType: string;
  entityId: string;
  operation: string;
  path: string;
  currentPath?: string;
  previousPath?: string;
  newHash?: string;
  revision: number;
  batchId?: string;
}

export const runtimeSeams: RuntimeSeams = {};

/** Queues incremental SQLite indexing for one reconciled entity when semantic search is enabled. */
export function runtimeIndexEnqueuer(storeRoot: string): (result: ReconcileResult) => void {
  return (result) => {
    const storage = createStorage(Store.open(storeRoot));
    if (!resolveEffectiveVectorStore(storage, envOf()).enabled) return;
    const removed = result.operation === "delete" || result.operation === "hard_delete";
    let kind: Parameters<typeof enqueueJob>[1] = removed ? "remove-doc" : "index-doc";
    let target = result.path
      .replaceAll("\\", "/")
      .replace(/^docs\//, "")
      .replace(/\.md$/, "");
    if (result.entityType === "task") {
      kind = removed ? "remove-task" : "index-task";
      target = result.entityId;
    }
    enqueueJob(storeRoot, kind, target);
  };
}

function envOf(): SearchEnvironment {
  return runtimeSeams.env ? runtimeSeams.env() : buildSearchEnvironment();
}

const semanticRuntimeStatusPath = () => join(runtimeRoot(), "semantic-status.json");

let reloadMeta: { lastReloadAt?: string; generation?: number; requestId?: string } = {};

export function reloadSemanticRuntime(reload: ReloadStatus): void {
  reloadMeta = {
    ...(reload.processedAt ? { lastReloadAt: reload.processedAt } : {}),
    ...(reload.generation ? { generation: reload.generation } : {}),
    ...(reload.requestId ? { requestId: reload.requestId } : {}),
  };
  persistSemanticRuntimeStatus();
}

export function persistSemanticRuntimeStatus(reload: typeof reloadMeta = reloadMeta): void {
  const path = semanticRuntimeStatusPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const { disabled, reason } = semanticRuntimeDisabledReason(process.env);
  writeFileSync(
    path,
    goJson(
      {
        updatedAt: nowString(),
        status: {
          enabled: !disabled,
          ...(reason ? { disabledBy: reason } : {}),
          idleTimeout: 120_000_000_000,
          lastReloadAt: reload?.lastReloadAt ?? "0001-01-01T00:00:00Z",
          ...(reload?.generation ? { reloadGeneration: reload.generation } : {}),
          ...(reload?.requestId ? { reloadRequestId: reload.requestId } : {}),
        },
      },
      { indent: 2 },
    ),
    { mode: 0o644 },
  );
}

function sessionSkippable(err: unknown): boolean {
  return (
    errorChainHas(err, SemanticNotConfiguredError) ||
    errorChainHas(err, SemanticRuntimeDisabledError)
  );
}

/** The job itself, without republishing the daemon's status (that is the main thread's file). */
export async function executeRuntimeJobCore(storeRoot: string, job: Job): Promise<void> {
  await executeInner(storeRoot, job);
}

export async function executeRuntimeJob(storeRoot: string, job: Job): Promise<void> {
  try {
    await executeInner(storeRoot, job);
  } finally {
    try {
      persistSemanticRuntimeStatus();
    } catch {
      // best effort
    }
  }
}

async function executeInner(storeRoot: string, job: Job): Promise<void> {
  const storage = createStorage(Store.open(storeRoot));
  const env = envOf();
  const target = job.target ?? "";

  switch (job.kind) {
    case "index-task":
    case "index-doc":
    case "remove-task":
    case "remove-doc":
    case "index-memory":
    case "remove-memory":
    case "index-decision":
    case "remove-decision":
      return executeEntity(storage, env, `${job.kind} ${target}`, job.kind, target);
    case "semantic-search":
      return executeSemanticSearchJob(storeRoot, storage, env, job);
    case "reconcile-knowledge": {
      const reconcile = runtimeSeams.reconcileKnowledge;
      if (!reconcile) throw new Error("knowledge reconciliation is not available in this build");
      return reconcile(storage, (result) => {
        if (!resolveEffectiveVectorStore(storage, env).enabled) return;
        const removed = result.operation === "delete" || result.operation === "hard_delete";
        let kind: Parameters<typeof enqueueJob>[1] = removed ? "remove-doc" : "index-doc";
        let t = result.path;
        if (result.entityType === "task") {
          kind = removed ? "remove-task" : "index-task";
          t = result.entityId;
        }
        enqueueJob(storeRoot, kind, t);
      });
    }
    case "reindex-search":
      return executeReindex(storage, env, storeRoot, job);
    case "index-file":
    case "remove-file":
    case "index-all-files":
      return;
    default:
      throw new Error(`unsupported runtime job kind: ${String(job.kind)}`);
  }
}

async function executeEntity(
  storage: Storage,
  env: SearchEnvironment,
  action: string,
  kind: Job["kind"],
  target: string,
): Promise<void> {
  let sem: Awaited<ReturnType<typeof openSqliteSemantic>>;
  try {
    sem = await openSqliteSemantic(storage, env);
  } catch (err) {
    if (sessionSkippable(err)) return;
    throw new Error(`could not ${action}: ${(err as Error).message}`);
  }
  return applySqliteIndexAction(storage, sem, kind, target);
}

async function executeReindex(
  storage: Storage,
  env: SearchEnvironment,
  storeRoot: string,
  job: Job,
): Promise<void> {
  let session: ReturnType<typeof openSemanticSession>;
  try {
    session = openSemanticSession(storage, env);
  } catch (err) {
    if (sessionSkippable(err)) return;
    throw err;
  }
  try {
    const progress = (phase: string, current: number, total: number) => {
      try {
        reportProgress(storeRoot, job.id, phase, current, total);
      } catch {
        // progress is advisory
      }
    };
    const stop = () => cancelRequested(job.id);
    if (!(session.vecStore instanceof SQLiteVectorStore)) {
      throw new Error("reindex: vector store is not writable");
    }
    await new IndexService(storage, session.embedder, session.vecStore).reindex(progress, stop);
  } finally {
    await session.close();
  }
}

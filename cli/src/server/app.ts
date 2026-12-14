// What every route module shares: the SSE broker, the active project and its wired storage.
import { createStorage, type Storage } from "../storage/adapters.ts";
import type { Manager } from "../storage/core/manager.ts";
import type { Store } from "../storage/core/store.ts";
import type { Registry } from "../storage/stores/registry.ts";
import type { WorkerRunner } from "../workers/types.ts";
import type { AuthManager } from "./auth.ts";
import { type Ctx, type Handler, respondError } from "./http.ts";
import type { OperationRegistry } from "./operations.ts";
import type { SSEBroker } from "./sse.ts";

export interface ServerOptions {
  dev?: boolean;
  /** Exact extra origins the web server trusts (KNOWNS_ALLOWED_ORIGINS); see cors.ts. */
  allowedOrigins?: string[];
  tunnel?: boolean;
  password?: string;
  allowTaskHardDelete?: boolean;
  /** Optional worker runner override (e.g. isolated session or mock runner in tests). */
  workerRunner?: WorkerRunner;
}

export interface App {
  sse: SSEBroker;
  /** The Activity Tray's operations (web-started and daemon jobs). */
  operations: OperationRegistry;
  /** Local worker runner (lazy herdr-core session or injected test runner). */
  workerRunner: WorkerRunner;
  auth: AuthManager;
  manager: Manager;
  registry: Registry | undefined;
  opts: ServerOptions;
  projectRoot: string;
  port: number;
  /** The initial store the server was started with (Go: Server.store). */
  initialStore: Store | undefined;
  /** The wired storage of the active project, if any. */
  storage(): Storage | undefined;
  /** Same, but throws if there is none (handlers behind requireStore). */
  need(): Storage;
  /** A request that shows runtime or service status came in: the service monitor keeps running. */
  watchServices(): void;
  /** Debounced background auto-archive sweep for the active project (e.g. after switch/config/0d done). */
  triggerAutoArchiveSweep?(delayMs?: number): void;
}

const cache = new WeakMap<Store, Storage>();

export function storageFor(store: Store): Storage {
  let s = cache.get(store);
  if (!s) {
    s = createStorage(store);
    cache.set(store, s);
  }
  return s;
}

/** requireStore: 503 when no project is active. */
export function requireStore(app: App, h: Handler): Handler {
  return (c: Ctx) => {
    if (app.manager.getStore() === undefined) return respondError(503, "no active project");
    return h(c);
  };
}

/** Extracts an explicit project scope from `?project=<id>` or the `X-Knowns-Project` header. */
export function requestProjectId(c: Ctx): string {
  const fromQuery = c.query("project").trim();
  if (fromQuery !== "") return fromQuery;
  return (c.req.headers.get("x-knowns-project") ?? "").trim();
}

export type ResolvedStore =
  | { ok: true; store: Store; storage: Storage; projectId?: string }
  | { ok: false; response: Response };

/**
 * Resolves the target Store for an HTTP request:
 * - When `?project=<id>` or `X-Knowns-Project` is present: looks up via `Manager.getStoreForProject`,
 *   returning HTTP 404 `{ error: "project not found" }` if missing or deleted on disk.
 * - When omitted: falls back to `app.manager.getStore()`, returning HTTP 503 if no active project.
 */
export function resolveRequestStore(app: App, c: Ctx): ResolvedStore {
  const projectId = requestProjectId(c);
  if (projectId !== "") {
    const store = app.manager.getStoreForProject(projectId);
    if (!store) return { ok: false, response: respondError(404, "project not found") };
    return { ok: true, store, storage: storageFor(store), projectId };
  }
  const active = app.manager.getStore();
  if (!active) return { ok: false, response: respondError(503, "no active project") };
  return { ok: true, store: active, storage: storageFor(active) };
}

export type ScopedHandler = (c: Ctx, storage: Storage) => Response | Promise<Response>;

/** Middleware wrapping `resolveRequestStore` so route handlers receive the scoped `Storage`. */
export function requireProjectStore(app: App, h: ScopedHandler): Handler {
  return (c: Ctx) => {
    const resolved = resolveRequestStore(app, c);
    if (!resolved.ok) return resolved.response;
    return h(c, resolved.storage);
  };
}

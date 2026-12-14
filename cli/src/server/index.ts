// internal/server/server.go: the HTTP server behind `knowns browser`. REST routes live in
// ./routes, SSE in ./sse.ts, the embedded UI in ./static.ts. Nothing here is imported until a
// command that serves HTTP runs, so `--version` startup is unaffected.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRuntimeReadiness } from "../domain/readiness/index.ts";
import { partialOf } from "../domain/tasklifecycle/errors.ts";
import { responseToWire } from "../domain/tasklifecycle/wire.ts";
import type { Manager as LspManager } from "../lsp/manager.ts";
import type { Project } from "../models/config.ts";
import { onRuntimeStatusChange } from "../runtime/status-events.ts";
import { Manager } from "../storage/core/manager.ts";
import type { Store } from "../storage/core/store.ts";
import { Registry } from "../storage/stores/registry.ts";
import { VERSION } from "../version.ts";
import { HerdrCoreRunner, type WorkerPtySession, type WorkerRunner } from "../workers/index.ts";
import { type App, type ServerOptions, storageFor } from "./app.ts";
import { AuthManager, authRoutes } from "./auth.ts";
import { applyCors, corsPreflight, isDesktopMode, trustedOrigin } from "./cors.ts";
import { fileDismissals } from "./dismissed-operations.ts";
import { finishApiResponse } from "./encoding.ts";
import { goEncode } from "./gojson.ts";
import {
  type Ctx,
  errMessage,
  httpError,
  jsonResponse,
  makeCtx,
  notFound,
  Router,
  respondError,
  routingPath,
} from "./http.ts";
import { watchJobQueues } from "./job-watch.ts";
import { closeListIndexesFor } from "./list-index.ts";
import { createLspManager, lspRuntimeStatuses, registerLsp } from "./lsp.ts";
import { OperationRegistry } from "./operations.ts";
import { registerConfig } from "./routes/config.ts";
import { registerDecisions } from "./routes/decisions.ts";
import { registerDocs } from "./routes/docs.ts";
import { registerEmbeddingModels, registerGraph } from "./routes/graph.ts";
import { type HubHandle, registerHub } from "./routes/hub.ts";
import { registerImports } from "./routes/imports.ts";
import { registerIntegrations } from "./routes/integrations.ts";
import { registerMemories } from "./routes/memories.ts";
import {
  registerAudit,
  registerSearch,
  registerSkills,
  registerSmall,
  registerWorkspaces,
} from "./routes/misc.ts";
import { registerOperations } from "./routes/operations.ts";
import { lifecycleService, registerTasks } from "./routes/tasks.ts";
import { registerTemplates, registerValidate } from "./routes/templates.ts";
import { registerTime } from "./routes/time.ts";
import { registerWorkers } from "./routes/workers.ts";
import { ServiceMonitor, type ServiceStatusLike } from "./service-monitor.ts";
import { detectRuntimeServices, goDurationSeconds, registerRuntimeServices } from "./services.ts";
import { SSEBroker } from "./sse.ts";
import { serveUi } from "./static.ts";
import { registerTunnel, ServerTunnelManager } from "./tunnel.ts";

export type { ServerOptions };

interface WorkerPtyWsData {
  workerId: string;
  cols?: number;
  rows?: number;
  history?: number;
  closed: boolean;
  session?: WorkerPtySession;
  pendingMessages: string[];
}

interface BunServerLike {
  requestIP(req: Request): { address: string } | null;
  upgrade?: (req: Request, opts: { data: WorkerPtyWsData }) => boolean;
}

function parseWorkerPtyPath(pathname: string): string | undefined {
  const m = /^\/api\/workers\/([^/]+)\/pty$/.exec(pathname);
  if (!m) return undefined;
  try {
    const id = decodeURIComponent(m[1] as string).trim();
    return id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function wsMessageToString(raw: string | Buffer | Uint8Array): string {
  if (typeof raw === "string") return raw;
  return new TextDecoder().decode(raw);
}

const SERVICE_STATUS_INTERVAL_MS = 7000;
/** The service monitor runs only this long after a request that shows runtime or service status. */
const SERVICE_WATCH_WINDOW_MS = 30_000;
const SERVICE_IDLE_INTERVAL_MS = 30_000;
const TASK_SWEEP_INTERVAL_MS = 3_600_000;
const FIRST_SWEEP_DELAY_MS = 5_000;

export class Server {
  readonly sse = new SSEBroker();
  readonly auth: AuthManager;
  readonly manager: Manager;
  readonly registry: Registry | undefined;
  readonly tunnel: ServerTunnelManager;
  readonly workerRunner: WorkerRunner;
  private lspManager: LspManager | undefined;
  private readonly router = new Router();
  private bun: ReturnType<typeof Bun.serve> | undefined;
  private shutdownResolve: (() => void) | undefined;
  private readonly shutdownPromise = new Promise<void>((r) => {
    this.shutdownResolve = r;
  });
  private serviceMonitor: ServiceMonitor | undefined;
  private unsubStatus: (() => void) | undefined;
  private workersCleanup: (() => void) | undefined;
  private hubHandle: HubHandle | undefined;
  private hubWarmupTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly activePtySockets = new Set<Bun.ServerWebSocket<WorkerPtyWsData>>();
  private readonly operations: OperationRegistry;
  private sweepTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSweepTimer: ReturnType<typeof setTimeout> | undefined;
  private sweepRunning = false;
  private stopped = false;
  private readonly app: App;

  constructor(
    private readonly store: Store | undefined,
    private readonly projectRoot: string,
    private readonly port: number,
    private readonly opts: ServerOptions = {},
  ) {
    this.auth = new AuthManager(opts.password ?? "");
    this.tunnel = new ServerTunnelManager(port);
    this.workerRunner = opts.workerRunner ?? new HerdrCoreRunner();
    let registry: Registry | undefined;
    try {
      registry = new Registry();
      registry.load();
    } catch (e) {
      if (opts.dev) console.error(`warn: could not load project registry: ${errMessage(e)}`);
      registry = registry ?? undefined;
    }
    this.registry = registry;
    this.manager = new Manager(store, registry);

    if (store) {
      const storage = storageFor(store);
      let project: Project | undefined;
      try {
        project = storage.config.load();
      } catch {
        project = undefined;
      }
      if (project) this.lspManager = createLspManager(projectRoot, project, opts.dev === true);
      try {
        storage.workspaces.markAllStopped();
      } catch (e) {
        if (opts.dev) console.error(`warn: could not mark workspaces stopped: ${errMessage(e)}`);
      }
    }

    this.operations = new OperationRegistry({
      emit: (name, data) => this.sse.broadcast({ type: name, data }),
      jobs: async () => import("../runtime/job-operations.ts"),
      watchJobs: (poke) => watchJobQueues(poke),
      dismissals: fileDismissals(),
      // the queues are keyed by the knowledge root, which is what a daemon row's projectRoot holds
      currentProjectRoot: () => this.activeStore()?.root ?? null,
    });
    this.sse.onChange = (n) => this.operations.clientsChanged(n);
    this.app = {
      sse: this.sse,
      operations: this.operations,
      workerRunner: this.workerRunner,
      watchServices: () => this.watchServices(),
      triggerAutoArchiveSweep: (delayMs?: number) => this.triggerAutoArchiveSweep(delayMs),
      auth: this.auth,
      manager: this.manager,
      registry: this.registry,
      opts,
      projectRoot,
      port,
      initialStore: store,
      storage: () => {
        const s = this.manager.getStore() ?? this.store;
        return s ? storageFor(s) : undefined;
      },
      need: () => {
        const s = this.manager.getStore();
        if (!s) throw new Error("no active project");
        return storageFor(s);
      },
    };
    this.buildRouter();
  }

  private activeStore(): Store | undefined {
    return this.manager.getStore() ?? this.store;
  }

  // ---- routing ------------------------------------------------------------------------------------

  private buildRouter(): void {
    const r = this.router;
    const app = this.app;
    authRoutes(r, this.auth, this.sse, () => {
      if (this.opts.tunnel) return false;
      return !this.tunnel.status().running;
    });
    r.get("/api/events", (c) => this.sse.subscribe(c.req.signal));
    r.post("/api/shutdown", () => {
      queueMicrotask(() => this.shutdownResolve?.());
      return jsonResponse(200, { status: "shutting down" });
    });
    // The server's own version: a page that outlived `knowns update` compares it with the one it loaded
    // with (the SSE `connected` payload stays as it is, the Go server defines it).
    r.get("/api/version", () => jsonResponse(200, { version: VERSION }));
    r.get("/api/status", (c) => this.handleStatus(c));
    r.get("/api/runtime/ps", () => {
      this.watchServices();
      return this.handleRuntimePs();
    });
    r.post("/api/runtime/retry", (c) => this.handleRuntimeRetry(c));

    registerOperations(r, app);
    registerTasks(r, app);
    registerDocs(r, app);
    registerConfig(r, app);
    registerRuntimeServices(r, app, () => this.lspManager);
    registerTime(r, app);
    registerSearch(r, app);
    registerTemplates(r, app);
    registerValidate(r, app);
    registerImports(r, app);
    registerGraph(r, app);
    registerEmbeddingModels(r, app);
    registerMemories(r, app);
    registerDecisions(r, app);
    registerSmall(r, app);
    registerSkills(r, app);
    registerAudit(r);
    registerWorkspaces(r, app);
    this.hubHandle = registerHub(r, app);
    registerIntegrations(r, app);
    this.workersCleanup = registerWorkers(r, app).cleanup;
    if (this.lspManager) registerLsp(r, app, () => this.lspManager);
    registerTunnel(r, app, this.tunnel, () => this.auth.hasPassword());

    // The /api mount answers its own 404 for any method; everything else falls to the UI.
    r.fallback("/api/*", () => notFound());
    r.get("/*", (c) => serveUi(c.req, c.url.pathname));
  }

  /** The handler to install on a Bun listener. */
  fetchHandler(): (req: Request, srv: BunServerLike) => Promise<Response> {
    return (req, srv) => this.handleWithServer(req, srv);
  }

  private async handleWithServer(req: Request, srv: BunServerLike): Promise<Response> {
    const remote = srv.requestIP(req)?.address ?? "";
    const upgrade = req.headers.get("upgrade")?.toLowerCase();
    if (upgrade === "websocket") {
      const url = new URL(req.url);
      const workerId = parseWorkerPtyPath(routingPath(url.pathname));
      if (workerId !== undefined) {
        const rejected = trustedOrigin(
          req,
          () => this.auth.hasPassword(),
          this.opts.allowedOrigins ?? [],
        );
        if (rejected) return rejected;
        const ctx0 = makeCtx(req, remote, { id: workerId });
        const denied = this.auth.check(ctx0);
        if (denied) {
          applyCors(req, denied);
          return denied;
        }
        if (typeof srv.upgrade === "function") {
          const data: WorkerPtyWsData = {
            workerId,
            cols: parsePositiveInt(url.searchParams.get("cols")),
            rows: parsePositiveInt(url.searchParams.get("rows")),
            history: parsePositiveInt(url.searchParams.get("history")),
            closed: false,
            pendingMessages: [],
          };
          if (srv.upgrade(req, { data })) {
            return undefined as unknown as Response;
          }
          return httpError(400, "WebSocket upgrade failed");
        }
        return httpError(501, "WebSocket upgrade unsupported");
      }
    }
    return this.handle(req, remote);
  }

  private dispatchPtyMessage(ws: Bun.ServerWebSocket<WorkerPtyWsData>, rawStr: string): void {
    const data = ws.data;
    const session = data.session;
    if (!session || data.closed) return;

    const trimmed = rawStr.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (parsed.type === "input" && typeof parsed.data === "string") {
            session.write(parsed.data);
            return;
          }
          if (
            parsed.type === "resize" &&
            typeof parsed.cols === "number" &&
            typeof parsed.rows === "number" &&
            Number.isFinite(parsed.cols) &&
            Number.isFinite(parsed.rows) &&
            parsed.cols >= 1 &&
            parsed.rows >= 1
          ) {
            session.resize(Math.floor(parsed.cols), Math.floor(parsed.rows));
            return;
          }
          if (
            parsed.type === "keys" &&
            Array.isArray(parsed.keys) &&
            parsed.keys.every((k) => typeof k === "string" && k.trim() !== "")
          ) {
            const keys = parsed.keys as string[];
            const sendPromise = session.sendKeys
              ? session.sendKeys(keys)
              : this.workerRunner.keys(data.workerId, keys).then(() => undefined);
            void sendPromise.catch((e) => {
              if (!data.closed) {
                ws.send(JSON.stringify({ type: "error", message: errMessage(e) }));
              }
            });
            return;
          }
        }
      } catch {
        // Fall through and treat as raw UTF-8 terminal input
      }
    }

    session.write(rawStr);
  }

  /** Native Bun WebSocket handler for `WS /api/workers/:id/pty`. */
  websocketHandler(): Bun.WebSocketHandler<WorkerPtyWsData> {
    const sendJson = (
      ws: Bun.ServerWebSocket<WorkerPtyWsData>,
      payload: Record<string, unknown>,
    ): void => {
      if (ws.data.closed) return;
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // socket already closed
      }
    };

    return {
      open: (ws) => {
        this.activePtySockets.add(ws);
        const data = ws.data;
        void (async () => {
          try {
            const worker = await this.workerRunner.get(data.workerId);
            if (data.closed) return;
            if (!worker) {
              sendJson(ws, { type: "error", message: "worker not found" });
              ws.close(4404, "worker not found");
              return;
            }
            if (worker.rawState !== "live") {
              try {
                const readRes = await this.workerRunner.read(data.workerId, data.history ?? 200);
                if (!data.closed && readRes.text) {
                  sendJson(ws, { type: "output", data: readRes.text.replace(/\r?\n/g, "\r\n") });
                }
              } catch {
                // ignore read errors on finished worker
              }
              if (!data.closed) {
                sendJson(ws, { type: "exit", code: worker.exitCode ?? null });
                ws.close(1000, "worker finished");
              }
              return;
            }

            const session = await this.workerRunner.attach(
              data.workerId,
              {
                cols: data.cols,
                rows: data.rows,
                history: data.history,
              },
              {
                onData: (chunk) => sendJson(ws, { type: "output", data: chunk }),
                onExit: (code) => {
                  sendJson(ws, { type: "exit", code: code ?? null });
                  if (!data.closed) {
                    ws.close(1000, "worker detached");
                  }
                },
                onError: (message) => sendJson(ws, { type: "error", message }),
              },
            );

            if (data.closed) {
              session.close();
              return;
            }

            data.session = session;
            const queued = data.pendingMessages.splice(0, data.pendingMessages.length);
            for (const msg of queued) {
              this.dispatchPtyMessage(ws, msg);
            }
          } catch (e) {
            if (!data.closed) {
              sendJson(ws, { type: "error", message: errMessage(e) });
              ws.close(1011, "attach failed");
            }
          }
        })();
      },
      message: (ws, raw) => {
        if (ws.data.closed) return;
        const text = wsMessageToString(raw);
        if (!ws.data.session) {
          ws.data.pendingMessages.push(text);
          return;
        }
        this.dispatchPtyMessage(ws, text);
      },
      close: (ws) => {
        ws.data.closed = true;
        this.activePtySockets.delete(ws);
        ws.data.pendingMessages.length = 0;
        const session = ws.data.session;
        ws.data.session = undefined;
        session?.close();
      },
    };
  }

  /** Start: bind 127.0.0.1:port and serve (Go: Server.Start). */
  async start(): Promise<void> {
    let bun: ReturnType<typeof Bun.serve>;
    try {
      bun = Bun.serve<WorkerPtyWsData>({
        port: this.port,
        hostname: "127.0.0.1",
        idleTimeout: 0,
        fetch: this.fetchHandler(),
        websocket: this.websocketHandler(),
        error: () => httpError(500, "Internal Server Error"),
      }) as unknown as ReturnType<typeof Bun.serve>;
    } catch (e) {
      const addr = `127.0.0.1:${this.port}`;
      const inUse = (e as { code?: string }).code === "EADDRINUSE";
      throw new Error(
        `failed to listen on ${addr}: listen tcp ${addr}: ${inUse ? "bind: address already in use" : errMessage(e)}`,
      );
    }
    await this.serve(bun);
  }

  /** The fetch handler: Recoverer, trusted origin, CORS, auth, then the router. */
  async handle(req: Request, remote = ""): Promise<Response> {
    try {
      const url = new URL(req.url);
      const rejected = trustedOrigin(
        req,
        () => this.auth.hasPassword(),
        this.opts.allowedOrigins ?? [],
      );
      if (rejected) return rejected;
      const pre = corsPreflight(req);
      if (pre) return pre;
      const finish = (res: Response): Response => {
        applyCors(req, res);
        return res;
      };
      const path = routingPath(url.pathname);
      const ctx0 = makeCtx(req, remote, {});
      const denied = this.auth.check(ctx0);
      if (denied) return finish(denied);
      const hit = this.router.resolve(req.method, path);
      if ("status" in hit) {
        if (hit.status === 405) {
          const res = new Response(null, { status: 405 });
          if (hit.allow.length > 0) res.headers.set("Allow", hit.allow.join(", "));
          return finish(res);
        }
        return finish(notFound());
      }
      const ctx = makeCtx(req, remote, hit.params);
      return finish(await finishApiResponse(req, await hit.handler(ctx)));
    } catch (e) {
      if (this.opts.dev) console.error("panic serving request:", e);
      return httpError(500, "Internal Server Error");
    }
  }

  // ---- handlers owned by the server itself -------------------------------------------------------

  private async handleStatus(_c: Ctx): Promise<Response> {
    const store = this.manager.getStore();
    const { inactivePayload, buildReadiness } = await import("../domain/readiness/index.ts");
    let onboardingCompleted = false;
    try {
      const { UserPrefsStore } = await import("../storage/stores/user-prefs-store.ts");
      onboardingCompleted = new UserPrefsStore().load().workers?.onboardingCompleted === true;
    } catch {
      // Ignore unreadable prefs
    }
    if (!store) return jsonResponse(200, { ...inactivePayload(), onboardingCompleted });
    const storage = storageFor(store);
    const { buildSearchEnvironment } = await import("../domain/searchenv/index.ts");
    const { collectProjectRuntimeStatuses, lspStatusFromRuntime } = await import(
      "../lsp/project.ts"
    );
    const statuses = isDesktopMode()
      ? []
      : ((await lspRuntimeStatuses(
          this.app,
          this.lspManager,
          storage,
          true,
          AbortSignal.timeout(1500),
        )) ?? (await collectProjectRuntimeStatuses(store.projectRoot)));
    const payload = buildReadiness(storage, buildSearchEnvironment(), {
      lsp: statuses.map((s) => lspStatusFromRuntime(s) as never),
      runtime: loadRuntimeReadiness(process.env),
    });
    return jsonResponse(200, { ...payload, onboardingCompleted });
  }

  private async handleRuntimePs(): Promise<Response> {
    const q = await import("../runtime/queue.ts");
    let status: ReturnType<typeof q.loadStatus>;
    try {
      status = q.loadStatus();
    } catch (e) {
      return httpError(500, errMessage(e));
    }
    const projects: Record<string, unknown>[] = [];
    for (const p of status.projects) {
      let queue: ReturnType<typeof q.loadQueue>;
      try {
        queue = q.loadQueue(p.projectRoot);
      } catch {
        continue;
      }
      const visibleJobs = queue.jobs.filter((j) => !q.isRetiredJobKind(j.kind));
      const running = visibleJobs.filter((j) => j.startedAt !== undefined && j.startedAt !== null);
      const queued = visibleJobs.filter((j) => j.startedAt === undefined || j.startedAt === null);
      const recent = (queue.recent ?? []).filter((r) => !q.isRetiredJobKind(r.kind));
      projects.push({
        root: p.projectRoot,
        running: running.length > 0 ? running.map(q.jobJson) : null,
        queued: queued.length > 0 ? queued.map(q.jobJson) : null,
        recent: recent.length > 0 ? recent.map(q.resultJson) : null,
      });
    }
    return jsonResponse(200, { projects, status: q.statusJson(status) });
  }

  private async handleRuntimeRetry(c: Ctx): Promise<Response> {
    let req: { scope?: unknown; projectRoot?: unknown; jobs?: unknown };
    try {
      const v = await c.json();
      if (v !== null && (typeof v !== "object" || Array.isArray(v))) throw new Error("bad type");
      req = (v ?? {}) as typeof req;
    } catch {
      return httpError(400, "invalid request body");
    }
    const q = await import("../runtime/queue.ts");
    interface Result {
      projectRoot: string;
      released: number;
      refused?: { jobId: string; error: string }[];
      error?: string;
    }
    const out = (results: Result[]): Response => jsonResponse(200, { results });
    switch (req.scope) {
      case "all": {
        let status: ReturnType<typeof q.loadStatus>;
        try {
          status = q.loadStatus();
        } catch (e) {
          return httpError(500, errMessage(e));
        }
        return out(
          status.projects.map((p) => {
            const r: Result = { projectRoot: p.projectRoot, released: 0 };
            try {
              r.released = q.retryDeadLetters(p.projectRoot).length;
            } catch (e) {
              r.error = errMessage(e);
            }
            return r;
          }),
        );
      }
      case "project": {
        const root = typeof req.projectRoot === "string" ? req.projectRoot : "";
        if (root.trim() === "")
          return httpError(400, 'projectRoot is required for scope "project"');
        const r: Result = { projectRoot: root, released: 0 };
        try {
          r.released = q.retryDeadLetters(root).length;
        } catch (e) {
          r.error = errMessage(e);
        }
        return out([r]);
      }
      case "jobs": {
        const jobs = Array.isArray(req.jobs)
          ? (req.jobs as { projectRoot?: string; jobId?: string }[])
          : [];
        if (jobs.length === 0) return httpError(400, 'jobs is required for scope "jobs"');
        const order: string[] = [];
        const byProject = new Map<string, string[]>();
        for (const ref of jobs) {
          if (!ref?.projectRoot?.trim() || !ref?.jobId?.trim()) {
            return httpError(400, "each job requires a projectRoot and a jobId");
          }
          if (!byProject.has(ref.projectRoot)) order.push(ref.projectRoot);
          byProject.set(ref.projectRoot, [...(byProject.get(ref.projectRoot) ?? []), ref.jobId]);
        }
        return out(
          order.map((root) => {
            const r: Result = { projectRoot: root, released: 0 };
            for (const jobId of byProject.get(root) ?? []) {
              try {
                q.retryJob(root, jobId);
                r.released++;
              } catch (e) {
                r.refused = [...(r.refused ?? []), { jobId, error: errMessage(e) }];
              }
            }
            return r;
          }),
        );
      }
      default:
        return httpError(400, 'scope must be one of "all", "project", "jobs"');
    }
  }

  // ---- background work -----------------------------------------------------------------------------

  private async snapshotServices(acquire: boolean): Promise<ServiceStatusLike[] | undefined> {
    const s = this.activeStore();
    if (!s) return undefined;
    try {
      return await detectRuntimeServices(this.app, this.lspManager, storageFor(s), acquire);
    } catch {
      return undefined;
    }
  }

  /** Tells open tabs the runtime status changed, so the Runtime page does not have to poll for it. */
  private startRuntimeStatusEvents(): void {
    let pending = false;
    this.unsubStatus = onRuntimeStatusChange(() => {
      if (pending || this.sse.size === 0) return;
      pending = true;
      // Coalesce a burst (a lease and a job change together) into one event.
      setTimeout(() => {
        pending = false;
        this.sse.broadcast({ type: "runtime:status", data: {} });
      }, 250).unref();
    });
  }

  watchServices(): void {
    this.serviceMonitor?.watch();
  }

  private startServiceMonitor(): void {
    this.serviceMonitor = new ServiceMonitor({
      snapshot: () => this.snapshotServices(false),
      emit: (changes) => this.sse.broadcast({ type: "service:status", data: changes }),
      watchWindowMs: SERVICE_WATCH_WINDOW_MS,
      statusIntervalMs: SERVICE_STATUS_INTERVAL_MS,
      idleIntervalMs: SERVICE_IDLE_INTERVAL_MS,
    });
    this.serviceMonitor.start();
  }

  /** Run one bounded auto-archive sweep on the active store, coalescing overlapping calls. */
  private async runAutoArchiveSweep(): Promise<void> {
    if (this.stopped || this.sweepRunning) return;
    const s = this.activeStore();
    if (!s) return;
    this.sweepRunning = true;
    try {
      const storage = storageFor(s);
      let result: unknown;
      let error = "";
      try {
        result = await lifecycleService(this.app, storage).autoArchive("auto-archive");
      } catch (e) {
        error = errMessage(e);
        result = partialOf(e);
      }
      if (result !== undefined && result !== null) {
        this.sse.broadcast({
          type: "tasks:lifecycle-sweep",
          data: { error, result: responseToWire(result as never) },
        });
      }
    } finally {
      this.sweepRunning = false;
    }
  }

  /** Schedule a debounced background auto-archive sweep (after workspace switch, config edit, or 0d done). */
  private triggerAutoArchiveSweep(delayMs = 1500): void {
    if (this.stopped) return;
    if (this.pendingSweepTimer) clearTimeout(this.pendingSweepTimer);
    this.pendingSweepTimer = setTimeout(() => {
      this.pendingSweepTimer = undefined;
      void this.runAutoArchiveSweep();
    }, delayMs);
    this.pendingSweepTimer.unref();
  }

  /** StartTaskAutoArchiveSweeper: one bounded sweep at start, then hourly. */
  private startTaskSweeper(): void {
    // The first sweep waits until the server has answered its first requests: listing thousands of
    // Tasks blocks the event loop for a second or two.
    const first = setTimeout(() => {
      void this.runAutoArchiveSweep().finally(() => {
        if (this.stopped) return;
        this.sweepTimer = setInterval(
          () => void this.runAutoArchiveSweep(),
          TASK_SWEEP_INTERVAL_MS,
        );
        this.sweepTimer.unref();
      });
    }, FIRST_SWEEP_DELAY_MS);
    first.unref();
  }

  private portFile(): string | undefined {
    return this.store ? join(this.store.root, ".server-port") : undefined;
  }

  private async releaseLspLease(): Promise<void> {
    const roots = new Set<string>();
    if (this.projectRoot) roots.add(this.projectRoot);
    const active = this.manager.getStore();
    if (active?.root) roots.add(active.projectRoot);
    const { newClient, disabledByEnv, pathsForProject } = await import("../lspdaemon/index.ts");
    if (disabledByEnv()) return;
    for (const root of roots) {
      try {
        if (isDesktopMode() && !existsSync(pathsForProject(root).tokenPath)) continue;
        const signal = AbortSignal.timeout(2000);
        await newClient(root).tryReleaseLease(signal, "webui");
      } catch {
        // best effort
      }
    }
  }

  /**
   * Serve: install this server's handler on an already-bound Bun listener (the caller probed and
   * bound the port, which avoids the check-then-listen race), run until SIGINT/SIGTERM or
   * POST /api/shutdown, then clean up.
   */
  async serve(bun: ReturnType<typeof Bun.serve>): Promise<void> {
    if (this.opts.tunnel && !this.auth.hasPassword()) {
      throw new Error("tunnel requires password protection");
    }
    this.begin(bun);
    const onSignal = (): void => this.shutdownResolve?.();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    await this.shutdownPromise;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await this.shutdown();
  }

  private begin(bun: ReturnType<typeof Bun.serve>): void {
    this.bun = bun;
    if (typeof bun.reload === "function") {
      try {
        (bun as unknown as Bun.Server<WorkerPtyWsData>).reload({
          fetch: this.fetchHandler(),
          websocket: this.websocketHandler(),
        });
      } catch {
        // best effort when caller owns a non-reloadable listener
      }
    }
    this.startTaskSweeper();
    const pf = this.portFile();
    if (pf) {
      try {
        mkdirSync(this.store?.root ?? "", { recursive: true });
        writeFileSync(pf, String(this.port), { mode: 0o644 });
      } catch (e) {
        process.stderr.write(`warn: could not write .server-port: ${errMessage(e)}\n`);
      }
    }
    this.startRuntimeStatusEvents();
    this.startServiceMonitor();
    this.hubWarmupTimer = setTimeout(() => {
      this.hubWarmupTimer = undefined;
      if (!this.stopped) this.hubHandle?.warmup();
    }, 200);
    if (this.opts.tunnel) void this.autoStartTunnel();
  }

  /**
   * Serves on a listener the caller owns, inside a process that is not this server's (the runtime
   * daemon, KN-B3NWK3): no signal handlers, and the returned promise settles after POST
   * /api/shutdown or stop() has cleaned up, so a stopped listener frees its port at once.
   */
  attach(bun: ReturnType<typeof Bun.serve>): {
    done: Promise<void>;
    stop(): void;
    onClients(cb: (n: number) => void): void;
  } {
    this.begin(bun);
    const done = this.shutdownPromise.then(() => this.shutdown());
    return {
      done,
      stop: () => this.shutdownResolve?.(),
      onClients: (cb) => {
        this.sse.onChange = (n) => {
          this.operations.clientsChanged(n);
          cb(n);
        };
      },
    };
  }

  private async autoStartTunnel(): Promise<void> {
    let url: string;
    try {
      url = await this.tunnel.start();
    } catch (e) {
      process.stderr.write(`  ✗  tunnel failed to start: ${errMessage(e)}\n`);
      return;
    }
    this.sse.broadcast({ type: "tunnel:status", data: this.tunnel.status() });
    console.log(`  ⇄  ${url}  (cloudflared)`);
    console.log();
  }

  private async shutdown(): Promise<void> {
    this.stopped = true;
    // Each step is independent: one failing (a file busy on Windows) must not skip the rest, above
    // all the one that frees the port, or reject into a process that serves other sessions.
    const step = async (fn: () => unknown): Promise<void> => {
      try {
        await fn();
      } catch {
        // best effort
      }
    };
    await step(() => {
      this.serviceMonitor?.stop();
      if (this.sweepTimer) clearInterval(this.sweepTimer);
      if (this.pendingSweepTimer) clearTimeout(this.pendingSweepTimer);
      if (this.hubWarmupTimer) clearTimeout(this.hubWarmupTimer);
    });
    await step(() => this.unsubStatus?.());
    await step(() => this.workersCleanup?.());
    await step(() => this.hubHandle?.cleanup());
    await step(() => {
      const store = this.manager.getStore();
      if (store) {
        const s = storageFor(store);
        closeListIndexesFor(s.tasks, s.docs);
      }
    });
    await step(() => {
      for (const ws of [...this.activePtySockets]) {
        ws.data.closed = true;
        ws.data.session?.close();
        ws.close(1001, "server shutting down");
      }
      this.activePtySockets.clear();
    });
    await step(() => this.workerRunner.close());
    await step(() => this.operations.close());
    await step(() => this.sse.closeAll());
    await step(() => this.bun?.stop(true));
    await step(() => {
      const pf = this.portFile();
      if (pf) rmSync(pf, { force: true });
    });
    await step(async () => {
      const status = this.tunnel.status();
      if (status.running && status.startedByUs) await this.tunnel.stop().catch(() => undefined);
    });
    await step(async () => {
      if (this.lspManager) await this.lspManager.stopAll(undefined).catch(() => undefined);
    });
    await step(() => this.releaseLspLease());
  }

  /** Requests a graceful stop (tests and the init --open path). */
  close(): void {
    this.stopped = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    if (this.pendingSweepTimer) {
      clearTimeout(this.pendingSweepTimer);
      this.pendingSweepTimer = undefined;
    }
    if (this.hubWarmupTimer) {
      clearTimeout(this.hubWarmupTimer);
      this.hubWarmupTimer = undefined;
    }
    this.hubHandle?.cleanup();
    const store = this.manager.getStore();
    if (store) {
      const s = storageFor(store);
      closeListIndexesFor(s.tasks, s.docs);
    }
    this.operations.close();
    this.shutdownResolve?.();
  }
}

void goEncode;
void goDurationSeconds;
void respondError;

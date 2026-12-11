import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveExecutableOnPath } from "./agents.ts";
import {
  DEFAULT_HERDR_CORE_SESSION,
  KNOWNS_MANAGED_LABEL_KEY,
  KNOWNS_MANAGED_LABEL_VALUE,
  PINNED_HERDR_CORE_VERSION,
  type StartWorkerRequest,
  WorkerError,
  type WorkerEvent,
  type WorkerExecutionMode,
  type WorkerInterruptResult,
  type WorkerKeysResult,
  type WorkerPtyAttachOptions,
  type WorkerPtyCallbacks,
  type WorkerPtySession,
  type WorkerReadResult,
  type WorkerRecord,
  type WorkerRunner,
  type WorkerRunnerStatus,
  type WorkerSendResult,
  type WorkerState,
} from "./types.ts";

export interface HerdrCoreTerminalStatus {
  state: string;
  kind?: string | null;
  msg?: string;
  title?: string;
  progress?: number | null;
  app?: string;
}

export interface HerdrCoreTerminal {
  address: string;
  name?: string | null;
  argv: string[];
  cwd: string;
  state: "live" | "finished" | string;
  status?: HerdrCoreTerminalStatus | null;
  labels?: Record<string, string>;
  pid?: number | null;
  exit_code?: number | null;
  signal?: number | null;
  reason?: string | null;
  turn?: number;
  title?: string;
  created_ms?: number;
  finished_ms?: number | null;
}

interface RpcResponse<T> {
  id?: number;
  result?: T;
  error?: {
    code?: number;
    message?: string;
    data?: { kind?: string; hint?: string };
  };
}

export interface HerdrCoreRunnerOptions {
  binaryPath?: string;
  session?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  rpcTimeoutMs?: number;
}

function isExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveHerdrCoreBinary(opts: HerdrCoreRunnerOptions = {}): string | undefined {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? env.HOME ?? homedir();

  const explicit = (opts.binaryPath ?? env.KNOWNS_HERDR_CORE_BIN ?? "").trim();
  if (explicit !== "") {
    return isExecutable(explicit, platform) ? explicit : undefined;
  }

  const knownsBin = join(
    home,
    ".knowns",
    "bin",
    platform === "win32" ? "herdr-core.exe" : "herdr-core",
  );
  if (isExecutable(knownsBin, platform)) return knownsBin;

  if (platform === "darwin") {
    const macAppBin = join(
      home,
      ".local",
      "share",
      "herdr-core",
      "active",
      "Herdr Core.app",
      "Contents",
      "MacOS",
      "herdr-core",
    );
    if (isExecutable(macAppBin, platform)) return macAppBin;
  }

  const lookupOpts = { pathEnv: env.PATH, pathExtEnv: env.PATHEXT, platform };
  return (
    resolveExecutableOnPath("hc", lookupOpts) ?? resolveExecutableOnPath("herdr-core", lookupOpts)
  );
}

export function isKnownsManagedTerminal(
  term: { labels?: Record<string, string> } | null | undefined,
): boolean {
  return term?.labels?.[KNOWNS_MANAGED_LABEL_KEY] === KNOWNS_MANAGED_LABEL_VALUE;
}

export function mapTerminalState(term: HerdrCoreTerminal): WorkerState {
  if (term.state === "finished") {
    const reason = term.reason?.trim().toLowerCase();
    if (term.exit_code === 0 || reason === "killed" || reason === "stopped") {
      return "done";
    }
    return "error";
  }
  const s = term.status?.state?.toLowerCase();
  if (s === "blocked") return "waiting_approval";
  if (s === "error") return "error";
  // A live terminal whose agent finished a turn (`status.state === "done"`) is still alive at its
  // prompt waiting for user input — only an exited/stopped terminal (`term.state === "finished"`) is "done".
  if (s === "done" || s === "idle") return "idle";
  return "running";
}

export function mapTerminalToWorkerRecord(term: HerdrCoreTerminal, session: string): WorkerRecord {
  const labels = { ...(term.labels ?? {}) };
  const mode: WorkerExecutionMode = labels["knowns.mode"] === "worktree" ? "worktree" : "direct";
  const rawState: "live" | "finished" = term.state === "finished" ? "finished" : "live";
  const createdMs = typeof term.created_ms === "number" ? term.created_ms : Date.now();
  const record: WorkerRecord = {
    id: term.address,
    projectId: labels["knowns.project"] ?? "",
    agent: labels["knowns.agent"] ?? "custom",
    mode,
    state: mapTerminalState(term),
    rawState,
    cwd: term.cwd,
    command: Array.isArray(term.argv) ? [...term.argv] : [],
    turn: typeof term.turn === "number" ? term.turn : 0,
    createdAt: new Date(createdMs).toISOString(),
    finishedAt:
      typeof term.finished_ms === "number" ? new Date(term.finished_ms).toISOString() : null,
    attachCommand: `HC_SESSION=${session} hc attach ${term.address}`,
    labels,
  };
  if (term.name) record.name = term.name;
  if (labels["knowns.projectName"]) record.projectName = labels["knowns.projectName"];
  if (labels["knowns.model"]) record.model = labels["knowns.model"];
  if (labels["knowns.task"]) record.taskId = labels["knowns.task"];
  if (labels["knowns.spec"]) record.specPath = labels["knowns.spec"];
  if (labels["knowns.repo"]) record.repoRoot = labels["knowns.repo"];
  if (labels["knowns.branch"]) record.branch = labels["knowns.branch"];
  if (term.status?.state) record.statusWord = term.status.state;
  if (term.status?.kind) record.statusKind = term.status.kind;
  if (term.status?.msg) record.statusMessage = term.status.msg;
  if (typeof term.pid === "number") record.pid = term.pid;
  if (term.exit_code !== undefined) record.exitCode = term.exit_code;
  if (term.reason !== undefined) record.reason = term.reason;
  if (term.title) record.title = term.title;
  return record;
}

function parseVersionOutput(raw: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(raw.trim());
  return m ? (m[1] as string) : null;
}

function mapRpcError(err: NonNullable<RpcResponse<unknown>["error"]>): WorkerError {
  const kind = err.data?.kind;
  const msg = err.message ?? kind ?? "herdr-core RPC error";
  switch (kind) {
    case "not_found":
      return new WorkerError("worker not found", "NOT_FOUND", 404);
    case "finished":
      return new WorkerError("worker has already finished", "ALREADY_FINISHED", 409);
    case "live":
      return new WorkerError("worker is still running", "STILL_RUNNING", 409);
    case "unavailable":
      return new WorkerError(msg, "UNAVAILABLE", 503);
    default:
      return new WorkerError(msg, "RUNNER_ERROR", 500);
  }
}

export class HerdrCoreRunner implements WorkerRunner {
  readonly session: string;
  readonly pinnedVersion = PINNED_HERDR_CORE_VERSION;
  private readonly opts: HerdrCoreRunnerOptions;
  private readonly platform: NodeJS.Platform;
  private readonly rpcTimeoutMs: number;
  private versionCache = new Map<string, string | null>();
  private readonly activePtys = new Set<WorkerPtySession>();
  private readonly activeSubscriptions = new Set<() => void>();

  constructor(opts: HerdrCoreRunnerOptions = {}) {
    this.opts = opts;
    this.platform = opts.platform ?? process.platform;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 5000;
    const env = opts.env ?? process.env;
    const configured = (opts.session ?? env.KNOWNS_HERDR_CORE_SESSION ?? "").trim();
    this.session = configured !== "" ? configured : DEFAULT_HERDR_CORE_SESSION;
  }

  private env(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private homeDir(): string {
    return this.opts.homeDir ?? this.env().HOME ?? homedir();
  }

  private childEnv(): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = { ...this.env(), HC_SESSION: this.session };
    delete next.HC_TERMINAL_ID;
    delete next.HC_TERMINAL_SOCKET;
    if (!next.TERM || next.TERM === "dumb") next.TERM = "xterm-256color";
    if (!next.COLORTERM) next.COLORTERM = "truecolor";
    return next;
  }

  private resolveBinary(): string | undefined {
    return resolveHerdrCoreBinary({
      ...this.opts,
      env: this.env(),
      homeDir: this.homeDir(),
      platform: this.platform,
    });
  }

  private candidateSocketPaths(): string[] {
    if (this.platform === "win32") return [];
    const env = this.env();
    const out: string[] = [];
    const explicit = (env.HC_SOCKET ?? "").trim();
    if (explicit !== "") out.push(explicit);
    const runtimeDir = (env.XDG_RUNTIME_DIR ?? "").trim();
    if (runtimeDir !== "") {
      out.push(join(runtimeDir, "herdr-core", this.session, `${this.session}.sock`));
    }
    const stateHome = (env.XDG_STATE_HOME ?? "").trim() || join(this.homeDir(), ".local", "state");
    out.push(join(stateHome, "herdr-core", this.session, `${this.session}.sock`));
    return out;
  }

  private findLiveSocketPath(): string | undefined {
    for (const candidate of this.candidateSocketPaths()) {
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  }

  private readBinaryVersion(bin: string): string | null {
    if (this.versionCache.has(bin)) return this.versionCache.get(bin) ?? null;
    const res = spawnSync(bin, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
    });
    const parsed = res.status === 0 ? parseVersionOutput(res.stdout ?? "") : null;
    this.versionCache.set(bin, parsed);
    return parsed;
  }

  private rpcOverSocket<T>(
    socketPath: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<T> {
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      let buf = "";
      const sock = createConnection(socketPath);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        rejectPromise(new WorkerError(`herdr-core RPC timeout (${method})`, "UNAVAILABLE", 503));
      }, timeoutMs);
      timer.unref();

      const finishErr = (err: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        rejectPromise(err);
      };

      sock.once("connect", () => {
        const payload = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`;
        sock.write(payload);
      });

      sock.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl).trim();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        try {
          const parsed = JSON.parse(line) as RpcResponse<T>;
          if (parsed.error) {
            rejectPromise(mapRpcError(parsed.error));
            return;
          }
          resolvePromise(parsed.result as T);
        } catch (e) {
          rejectPromise(
            new WorkerError(
              `invalid JSON-RPC response from herdr-core: ${e instanceof Error ? e.message : String(e)}`,
              "RUNNER_ERROR",
              500,
            ),
          );
        }
      });

      sock.once("error", (err) => {
        finishErr(err);
      });

      sock.once("close", () => {
        if (!settled) {
          finishErr(
            new WorkerError("herdr-core connection closed unexpectedly", "UNAVAILABLE", 503),
          );
        }
      });
    });
  }

  private runCliJson<T>(args: string[], timeoutMs = 15_000): T {
    const bin = this.resolveBinary();
    if (!bin) {
      throw new WorkerError(
        "herdr-core binary not found; install herdr-core or set KNOWNS_HERDR_CORE_BIN",
        "UNAVAILABLE",
        503,
      );
    }
    const res = spawnSync(bin, args, {
      env: this.childEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    if (res.error) {
      throw new WorkerError(
        `failed to execute herdr-core: ${res.error.message}`,
        "UNAVAILABLE",
        503,
      );
    }
    if (res.status !== 0) {
      const stderrText = (res.stderr ?? "").trim();
      try {
        const parsed = JSON.parse(stderrText) as { error?: { kind?: string; message?: string } };
        if (parsed.error) {
          throw mapRpcError({
            message: parsed.error.message,
            data: { kind: parsed.error.kind },
          });
        }
      } catch (e) {
        if (e instanceof WorkerError) throw e;
      }
      throw new WorkerError(
        stderrText || `herdr-core exited with code ${res.status}`,
        "RUNNER_ERROR",
        500,
      );
    }
    const stdoutText = (res.stdout ?? "").trim();
    if (stdoutText === "") return {} as T;
    try {
      return JSON.parse(stdoutText) as T;
    } catch (e) {
      throw new WorkerError(
        `failed to parse herdr-core output: ${e instanceof Error ? e.message : String(e)}`,
        "RUNNER_ERROR",
        500,
      );
    }
  }

  /**
   * Non-spawning status check: inspects binary availability and probes the session socket directly
   * so `GET /api/workers/status` NEVER starts a `herdr-core` daemon.
   */
  async status(): Promise<WorkerRunnerStatus> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      return {
        available: false,
        running: false,
        version: null,
        pinnedVersion: this.pinnedVersion,
        session: this.session,
        activeCount: 0,
      };
    }

    const cliVersion = this.readBinaryVersion(binaryPath);
    const socketPath = this.findLiveSocketPath();
    if (!socketPath) {
      return {
        available: true,
        running: false,
        version: cliVersion,
        pinnedVersion: this.pinnedVersion,
        binaryPath,
        session: this.session,
        activeCount: 0,
      };
    }

    try {
      const st = await this.rpcOverSocket<{ version?: string; live?: number }>(
        socketPath,
        "server.status",
        {},
        1500,
      );
      const list = await this.rpcOverSocket<{ terminals?: HerdrCoreTerminal[] }>(
        socketPath,
        "terminal.list",
        { all: false, labels: { [KNOWNS_MANAGED_LABEL_KEY]: KNOWNS_MANAGED_LABEL_VALUE } },
        1500,
      );
      const activeCount = (list.terminals ?? []).filter(
        (t) => isKnownsManagedTerminal(t) && t.state !== "finished",
      ).length;
      return {
        available: true,
        running: true,
        version: st.version ?? cliVersion,
        pinnedVersion: this.pinnedVersion,
        binaryPath,
        session: this.session,
        activeCount,
      };
    } catch {
      return {
        available: true,
        running: false,
        version: cliVersion,
        pinnedVersion: this.pinnedVersion,
        binaryPath,
        session: this.session,
        activeCount: 0,
      };
    }
  }

  /**
   * Lists Knowns-managed workers without ever spawning `herdr-core`.
   */
  async list(opts: { includeFinished?: boolean } = {}): Promise<WorkerRecord[]> {
    const socketPath = this.findLiveSocketPath();
    if (!socketPath) return [];
    const includeFinished = opts.includeFinished !== false;
    try {
      const res = await this.rpcOverSocket<{ terminals?: HerdrCoreTerminal[] }>(
        socketPath,
        "terminal.list",
        {
          all: includeFinished,
          labels: { [KNOWNS_MANAGED_LABEL_KEY]: KNOWNS_MANAGED_LABEL_VALUE },
        },
      );
      return (res.terminals ?? [])
        .filter((t) => isKnownsManagedTerminal(t))
        .map((t) => mapTerminalToWorkerRecord(t, this.session));
    } catch {
      return [];
    }
  }

  /**
   * Fetches one Knowns-managed worker by ID without spawning `herdr-core`.
   * Returns `null` if the session is stopped, the terminal does not exist, or it lacks
   * `knowns.managed=true`.
   */
  async get(id: string): Promise<WorkerRecord | null> {
    const socketPath = this.findLiveSocketPath();
    if (!socketPath) return null;
    try {
      const term = await this.rpcOverSocket<HerdrCoreTerminal>(socketPath, "terminal.get", {
        terminal: id,
      });
      if (!isKnownsManagedTerminal(term)) return null;
      return mapTerminalToWorkerRecord(term, this.session);
    } catch (e) {
      if (e instanceof WorkerError && e.code === "NOT_FOUND") return null;
      const errCode = (e as NodeJS.ErrnoException)?.code;
      if (errCode === "ENOENT" || errCode === "ECONNREFUSED") return null;
      return null;
    }
  }

  private async requireManagedSocket(
    id: string,
  ): Promise<{ socketPath: string; worker: WorkerRecord }> {
    const socketPath = this.findLiveSocketPath();
    if (!socketPath) {
      throw new WorkerError("worker not found", "NOT_FOUND", 404);
    }
    const worker = await this.get(id);
    if (!worker) {
      throw new WorkerError("worker not found", "NOT_FOUND", 404);
    }
    return { socketPath, worker };
  }

  async read(id: string, lines = 200): Promise<WorkerReadResult> {
    const { socketPath } = await this.requireManagedSocket(id);
    const res = await this.rpcOverSocket<WorkerReadResult>(socketPath, "terminal.read", {
      terminal: id,
      lines: Math.max(0, Math.floor(lines)),
    });
    return {
      text: res.text ?? "",
      complete: res.complete !== false,
      how: res.how ?? "screen",
      ...(res.why !== undefined ? { why: res.why } : {}),
    };
  }

  async start(req: StartWorkerRequest): Promise<WorkerRecord> {
    if (!req.command || req.command.length === 0) {
      throw new WorkerError("command is required to start a worker", "INVALID_REQUEST", 400);
    }
    const labels: Record<string, string> = {
      [KNOWNS_MANAGED_LABEL_KEY]: KNOWNS_MANAGED_LABEL_VALUE,
      "knowns.project": req.projectId,
      "knowns.agent": req.agent,
      "knowns.mode": req.mode,
    };
    if (req.projectName) labels["knowns.projectName"] = req.projectName;
    if (req.model) labels["knowns.model"] = req.model;
    if (req.taskId) labels["knowns.task"] = req.taskId;
    if (req.specPath) labels["knowns.spec"] = req.specPath;
    if (req.branch) labels["knowns.branch"] = req.branch;
    if (req.repoRoot) labels["knowns.repo"] = req.repoRoot;
    if (req.extraLabels) {
      for (const [k, v] of Object.entries(req.extraLabels)) {
        if (k !== KNOWNS_MANAGED_LABEL_KEY && v !== undefined) labels[k] = v;
      }
    }

    const args: string[] = [
      "run",
      "--bg",
      "--no-parent",
      "--no-notify",
      "--outlive-parent",
      "--json",
      "--cwd",
      req.cwd,
    ];
    if (req.name) {
      args.push("--name", req.name);
    }
    for (const [k, v] of Object.entries(labels)) {
      args.push("--label", `${k}=${v}`);
    }
    args.push("--", ...req.command);

    const started = this.runCliJson<{ address?: string }>(args);
    const id = started.address;
    if (!id) {
      throw new WorkerError(
        "herdr-core run did not return a terminal address",
        "RUNNER_ERROR",
        500,
      );
    }

    const full = await this.get(id);
    if (full) return full;

    // Fallback record if socket lookup raced slightly after boot
    return {
      id,
      projectId: req.projectId,
      ...(req.projectName ? { projectName: req.projectName } : {}),
      ...(req.taskId ? { taskId: req.taskId } : {}),
      ...(req.specPath ? { specPath: req.specPath } : {}),
      agent: req.agent,
      mode: req.mode,
      state: "running",
      rawState: "live",
      cwd: req.cwd,
      ...(req.repoRoot ? { repoRoot: req.repoRoot } : {}),
      ...(req.branch ? { branch: req.branch } : {}),
      command: [...req.command],
      turn: 0,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      attachCommand: `HC_SESSION=${this.session} hc attach ${id}`,
      labels,
    };
  }

  async send(id: string, text: string): Promise<WorkerSendResult> {
    const { socketPath } = await this.requireManagedSocket(id);
    const res = await this.rpcOverSocket<WorkerSendResult>(socketPath, "terminal.send", {
      terminal: id,
      text,
    });
    return {
      turn: res.turn ?? 0,
      ...(res.started !== undefined ? { started: res.started } : {}),
      ...(res.status !== undefined ? { status: res.status } : {}),
    };
  }

  async keys(id: string, keys: string[]): Promise<WorkerKeysResult> {
    const { socketPath } = await this.requireManagedSocket(id);
    const res = await this.rpcOverSocket<WorkerKeysResult>(socketPath, "terminal.keys", {
      terminal: id,
      keys,
    });
    return {
      turn: res.turn ?? 0,
      ...(res.status !== undefined ? { status: res.status } : {}),
    };
  }

  async interrupt(id: string): Promise<WorkerInterruptResult> {
    const { socketPath } = await this.requireManagedSocket(id);
    const res = await this.rpcOverSocket<WorkerInterruptResult>(
      socketPath,
      "terminal.interrupt",
      { terminal: id },
      15_000,
    );
    return {
      outcome: res.outcome ?? "unknown",
      key: res.key ?? "ctrl+c",
    };
  }

  async stop(id: string): Promise<WorkerRecord> {
    const { socketPath } = await this.requireManagedSocket(id);
    const term = await this.rpcOverSocket<HerdrCoreTerminal>(socketPath, "terminal.kill", {
      terminal: id,
    });
    return mapTerminalToWorkerRecord(term, this.session);
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    const { socketPath } = await this.requireManagedSocket(id);
    const res = await this.rpcOverSocket<{ removed?: boolean }>(socketPath, "terminal.rm", {
      terminal: id,
    });
    return { removed: res.removed !== false };
  }

  async attach(
    id: string,
    opts: WorkerPtyAttachOptions,
    callbacks: WorkerPtyCallbacks,
  ): Promise<WorkerPtySession> {
    const { worker } = await this.requireManagedSocket(id);
    if (worker.rawState !== "live") {
      throw new WorkerError("worker has already finished", "ALREADY_FINISHED", 409);
    }
    const bin = this.resolveBinary();
    if (!bin) {
      throw new WorkerError("herdr-core binary not available", "UNAVAILABLE", 503);
    }

    const cols = Math.max(10, Math.min(500, Math.floor(opts.cols ?? 120)));
    const rows = Math.max(4, Math.min(200, Math.floor(opts.rows ?? 36)));
    const decoder = new TextDecoder();
    let closed = false;

    const proc = Bun.spawn([bin, "attach", id], {
      env: this.childEnv(),
      terminal: {
        cols,
        rows,
        data(_terminal, data) {
          if (closed) return;
          const chunk = decoder.decode(data, { stream: true });
          if (chunk !== "") callbacks.onData(chunk);
        },
        exit(_terminal, exitCode) {
          if (closed) return;
          closed = true;
          const tail = decoder.decode();
          if (tail !== "") callbacks.onData(tail);
          callbacks.onExit(exitCode);
        },
      },
    });

    const session: WorkerPtySession = {
      write(data: string) {
        if (closed) return;
        try {
          proc.terminal?.write(data);
        } catch (e) {
          callbacks.onError(e instanceof Error ? e.message : String(e));
        }
      },
      resize(nextCols: number, nextRows: number) {
        if (closed) return;
        const c = Math.max(10, Math.min(500, Math.floor(nextCols)));
        const r = Math.max(4, Math.min(200, Math.floor(nextRows)));
        try {
          proc.terminal?.resize(c, r);
        } catch {
          // best effort
        }
      },
      sendKeys: async (keys: string[]) => {
        if (closed) return;
        await this.keys(id, keys);
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.activePtys.delete(session);
        try {
          // Ctrl+\ detaches `hc attach` cleanly without touching the persistent worker.
          proc.terminal?.write("\x1c");
          proc.terminal?.close();
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
          try {
            proc.kill("SIGHUP");
          } catch {
            // already exited
          }
        }, 250);
        killTimer.unref();
      },
    };

    this.activePtys.add(session);
    void proc.exited.finally(() => {
      this.activePtys.delete(session);
    });

    return session;
  }

  /**
   * Lazily subscribes to `knowns.managed=true` events on an already-running `herdr-core` session.
   * Never spawns a daemon if the session is not yet running.
   */
  subscribeEvents(onEvent: (event: WorkerEvent) => void): () => void {
    const socketPath = this.findLiveSocketPath();
    if (!socketPath) {
      return () => {};
    }

    let closed = false;
    let buf = "";
    const sock: Socket = createConnection(socketPath);

    const stop = (): void => {
      if (closed) return;
      closed = true;
      this.activeSubscriptions.delete(stop);
      sock.destroy();
    };
    this.activeSubscriptions.add(stop);

    sock.once("connect", () => {
      const req = {
        jsonrpc: "2.0",
        id: 1,
        method: "events.subscribe",
        params: {
          labels: { [KNOWNS_MANAGED_LABEL_KEY]: KNOWNS_MANAGED_LABEL_VALUE },
        },
      };
      sock.write(`${JSON.stringify(req)}\n`);
    });

    sock.on("data", (chunk: Buffer) => {
      if (closed) return;
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line === "") continue;
        try {
          const msg = JSON.parse(line) as {
            method?: string;
            params?: { type?: string; terminal?: string; seq?: number; data?: unknown };
          };
          if (msg.method === "event" && msg.params) {
            onEvent({
              type: msg.params.type ?? "updated",
              ...(msg.params.terminal ? { workerId: msg.params.terminal } : {}),
              ...(typeof msg.params.seq === "number" ? { seq: msg.params.seq } : {}),
              ...(msg.params.data !== undefined ? { data: msg.params.data } : {}),
            });
          } else if (msg.method === "missed") {
            onEvent({ type: "missed" });
          }
        } catch {
          // ignore malformed event line
        }
      }
    });

    sock.once("error", () => stop());
    sock.once("close", () => stop());
    return stop;
  }

  /**
   * Releases local attach sessions and event subscriptions on server shutdown.
   * Never stops the `herdr-core` daemon or kills persistent workers.
   */
  close(): void {
    for (const pty of [...this.activePtys]) {
      pty.close();
    }
    this.activePtys.clear();
    for (const unsub of [...this.activeSubscriptions]) {
      unsub();
    }
    this.activeSubscriptions.clear();
  }
}

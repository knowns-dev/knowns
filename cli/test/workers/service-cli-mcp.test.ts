import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandLoaders } from "../../src/cli/commands/index.ts";
import { setWorkerCliRunnerFactory } from "../../src/cli/commands/worker.ts";
import { memoryIO } from "../../src/cli/core/io.ts";
import { execute } from "../../src/cli/core/root.ts";
import { agentSlug, mcpActor } from "../../src/mcp/agent-client.ts";
import { newMcpApp } from "../../src/mcp/index.ts";
import { McpLogger } from "../../src/mcp/log.ts";
import { Server } from "../../src/server/index.ts";
import { createStorage } from "../../src/storage/adapters.ts";
import { Store } from "../../src/storage/core/store.ts";
import { Registry } from "../../src/storage/stores/registry.ts";
import {
  DEFAULT_WORKER_PROFILES,
  getWorkerPrefs,
  mergeUserPrefs,
  type NormalizedWorkerPrefs,
  UserPrefsStore,
} from "../../src/storage/stores/user-prefs-store.ts";
import {
  assignTaskToWorker,
  buildInitialWorkerPrompt,
  findMatchingWorkerProfile,
  isWorkspaceTrustPrompt,
  maybeAutoStartWorkerForTask,
  maybeAutoStopWorkersForTask,
  type StartWorkerRequest,
  scheduleAutoTrustWorkspace,
  WorkerError,
  type WorkerEvent,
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
  workerAgentAssignee,
} from "../../src/workers/index.ts";

class MockWorkerRunner implements WorkerRunner {
  readonly session = "knowns-mock-v0.1.20";
  readonly pinnedVersion = "0.1.20";
  available = true;
  running = false;
  startCalls = 0;

  private seq = 0;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly outputs = new Map<string, string>();
  readonly sends: Array<{ id: string; text: string }> = [];
  readonly keysCalls: Array<{ id: string; keys: string[] }> = [];
  readonly interrupts: string[] = [];

  seedWorker(rec: WorkerRecord, output = ""): void {
    this.running = true;
    this.workers.set(rec.id, rec);
    this.outputs.set(rec.id, output);
  }

  async status(): Promise<WorkerRunnerStatus> {
    const activeCount = [...this.workers.values()].filter((w) => w.rawState === "live").length;
    return {
      available: this.available,
      running: this.running,
      version: this.available ? this.pinnedVersion : null,
      pinnedVersion: this.pinnedVersion,
      binaryPath: this.available ? "/mock/bin/herdr-core" : undefined,
      session: this.session,
      activeCount,
    };
  }

  async list(opts: { includeFinished?: boolean } = {}): Promise<WorkerRecord[]> {
    if (!this.available || !this.running) return [];
    const includeFinished = opts.includeFinished !== false;
    return [...this.workers.values()].filter(
      (w) =>
        w.labels["knowns.managed"] === "true" && (includeFinished || w.rawState !== "finished"),
    );
  }

  async get(id: string): Promise<WorkerRecord | null> {
    const w = this.workers.get(id);
    if (w?.labels["knowns.managed"] !== "true") return null;
    return { ...w };
  }

  private requireManaged(id: string): WorkerRecord {
    const w = this.workers.get(id);
    if (w?.labels["knowns.managed"] !== "true") {
      throw new WorkerError("worker not found", "NOT_FOUND", 404);
    }
    return w;
  }

  async read(id: string): Promise<WorkerReadResult> {
    this.requireManaged(id);
    return { text: this.outputs.get(id) ?? "", complete: true, how: "screen" };
  }

  async start(req: StartWorkerRequest): Promise<WorkerRecord> {
    this.startCalls++;
    this.running = true;
    const id = `t${++this.seq}`;
    const rec: WorkerRecord = {
      id,
      projectId: req.projectId,
      ...(req.projectName ? { projectName: req.projectName } : {}),
      ...(req.taskId ? { taskId: req.taskId } : {}),
      ...(req.specPath ? { specPath: req.specPath } : {}),
      agent: req.agent,
      ...(req.model ? { model: req.model } : {}),
      mode: req.mode,
      state: "running",
      rawState: "live",
      cwd: req.cwd,
      ...(req.repoRoot ? { repoRoot: req.repoRoot } : {}),
      ...(req.branch ? { branch: req.branch } : {}),
      command: [...req.command],
      pid: 45000 + this.seq,
      turn: 0,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      attachCommand: `HC_SESSION=${this.session} hc attach ${id}`,
      labels: {
        "knowns.managed": "true",
        "knowns.project": req.projectId,
        "knowns.agent": req.agent,
        "knowns.mode": req.mode,
        ...(req.taskId ? { "knowns.task": req.taskId } : {}),
      },
    };
    this.workers.set(id, rec);
    this.outputs.set(id, `booted ${id}\n`);
    return { ...rec };
  }

  async send(id: string, text: string): Promise<WorkerSendResult> {
    const w = this.requireManaged(id);
    w.turn += 1;
    this.sends.push({ id, text });
    this.outputs.set(id, `${this.outputs.get(id) ?? ""}> ${text}\n`);
    return { turn: w.turn, started: true, status: "working" };
  }

  async keys(id: string, keys: string[]): Promise<WorkerKeysResult> {
    const w = this.requireManaged(id);
    this.keysCalls.push({ id, keys });
    return { turn: w.turn, status: w.statusWord ?? null };
  }

  async interrupt(id: string): Promise<WorkerInterruptResult> {
    this.requireManaged(id);
    this.interrupts.push(id);
    return { outcome: "stopped", key: "esc" };
  }

  async stop(id: string): Promise<WorkerRecord> {
    const w = this.requireManaged(id);
    w.rawState = "finished";
    w.state = "done";
    w.exitCode = 0;
    w.reason = "killed";
    w.finishedAt = new Date().toISOString();
    return { ...w };
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    const w = this.requireManaged(id);
    if (w.rawState === "live") {
      throw new WorkerError("worker is still running", "STILL_RUNNING", 409);
    }
    this.workers.delete(id);
    this.outputs.delete(id);
    return { removed: true };
  }

  async attach(
    _id: string,
    _opts: WorkerPtyAttachOptions,
    _callbacks: WorkerPtyCallbacks,
  ): Promise<WorkerPtySession> {
    return { write() {}, resize() {}, close() {} };
  }

  subscribeEvents(_onEvent: (event: WorkerEvent) => void): () => void {
    return () => {};
  }

  close(): void {}
}

const tempDirs: string[] = [];

function makeProject(name = "Worker Test Project"): {
  root: string;
  dir: string;
  home: string;
  store: Store;
} {
  const root = mkdtempSync(join(tmpdir(), "knowns-worker-test-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const dir = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(dir, { recursive: true });
  const store = Store.open(join(dir, ".knowns"));
  store.init(name);
  return { root, dir, home, store };
}

async function seedTask(
  store: Store,
  id: string,
  opts: { title?: string; status?: string; assignee?: string } = {},
) {
  const storage = createStorage(store);
  const now = new Date().toISOString();
  await storage.tasks.create({
    id,
    title: opts.title ?? `Task ${id}`,
    description: "Test description",
    status: opts.status ?? "todo",
    priority: "medium",
    labels: [],
    ...(opts.assignee ? { assignee: opts.assignee } : {}),
    acceptanceCriteria: [{ text: "Works end-to-end", completed: false }],
    createdAt: now,
    updatedAt: now,
    archived: false,
    timeSpent: 0,
  });
  return storage;
}

afterEach(() => {
  setWorkerCliRunnerFactory(undefined);
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("worker service & auto-assign", () => {
  test("workerAgentAssignee maps all agent IDs and agentSlug recognizes antigravity", () => {
    expect(workerAgentAssignee("agy")).toBe("@antigravity");
    expect(workerAgentAssignee("claude")).toBe("@claude-code");
    expect(workerAgentAssignee("codex")).toBe("@codex");
    expect(workerAgentAssignee("custom")).toBe("@worker");
    expect(agentSlug({ name: "Antigravity CLI" })).toBe("antigravity");
    expect(mcpActor({ name: "antigravity" })).toBe("mcp:antigravity");
  });

  test("assignTaskToWorker sets assignee and transitions todo -> in-progress while preserving non-todo status", async () => {
    const { store } = makeProject();
    const storage = await seedTask(store, "WK-1", { status: "todo" });
    await seedTask(store, "WK-2", { status: "in-review", assignee: "@someone" });

    const r1 = await assignTaskToWorker(storage, "WK-1", "agy");
    expect(r1).toEqual({
      assigned: true,
      assignee: "@antigravity",
      previousStatus: "todo",
      status: "in-progress",
    });
    const t1 = storage.tasks.get("WK-1");
    expect(t1.assignee).toBe("@antigravity");
    expect(t1.status).toBe("in-progress");

    const r2 = await assignTaskToWorker(storage, "WK-2", "claude");
    expect(r2).toEqual({
      assigned: true,
      assignee: "@claude-code",
      previousStatus: "in-review",
      status: "in-review",
    });
    const t2 = storage.tasks.get("WK-2");
    expect(t2.assignee).toBe("@claude-code");
    expect(t2.status).toBe("in-review");

    // Missing task is best-effort and never throws
    const r3 = await assignTaskToWorker(storage, "MISSING-999", "codex");
    expect(r3).toEqual({ assigned: false });
  });

  test("POST /api/workers auto-assigns task by default and respects assignTask: false", async () => {
    const { home, dir, store } = makeProject("HTTP AutoAssign");
    const storage = await seedTask(store, "WK-HTTP1", { status: "todo" });
    await seedTask(store, "WK-HTTP2", { status: "todo" });

    const prevHome = process.env.HOME;
    process.env.HOME = home;
    const registry = new Registry(join(home, ".knowns", "registry.json"));
    registry.load();
    const entry = registry.add(dir);

    const runner = new MockWorkerRunner();
    const server = new Server(store, dir, 0, { workerRunner: runner });

    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;

    try {
      const postWorker = async (body: Record<string, unknown>) => {
        const res = await server.handle(
          new Request("http://127.0.0.1:6420/api/workers", {
            method: "POST",
            headers: {
              host: "127.0.0.1:6420",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          "127.0.0.1",
        );
        return {
          status: res.status,
          json: (await res.json()) as {
            worker: WorkerRecord;
            taskAssignment?: {
              assigned: boolean;
              assignee?: string;
              previousStatus?: string;
              status?: string;
            };
          },
        };
      };

      // Auto-assign enabled by default
      const res1 = await postWorker({
        projectId: entry.id,
        taskId: "WK-HTTP1",
        agent: "codex",
        mode: "direct",
      });
      expect(res1.status).toBe(201);
      expect(res1.json.worker.taskId).toBe("WK-HTTP1");
      expect(res1.json.taskAssignment).toEqual({
        assigned: true,
        assignee: "@codex",
        previousStatus: "todo",
        status: "in-progress",
      });
      const after1 = storage.tasks.get("WK-HTTP1");
      expect(after1.assignee).toBe("@codex");
      expect(after1.status).toBe("in-progress");

      // Opt-out via assignTask: false
      const res2 = await postWorker({
        projectId: entry.id,
        taskId: "WK-HTTP2",
        agent: "claude",
        mode: "direct",
        assignTask: false,
      });
      expect(res2.status).toBe(201);
      expect(res2.json.taskAssignment).toBeUndefined();
      const after2 = storage.tasks.get("WK-HTTP2");
      expect(after2.assignee).toBeUndefined();
      expect(after2.status).toBe("todo");
    } finally {
      server.close();
    }
  });
});

describe("MCP worker tool", () => {
  function setPermissionPreset(dir: string, preset: string): void {
    const cfgPath = join(dir, ".knowns", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      settings: { permissions?: { preset: string } };
    };
    cfg.settings.permissions = { preset };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  }

  async function callMcp(
    app: ReturnType<typeof newMcpApp>,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; json?: Record<string, unknown> }> {
    const res = await app.server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const result = (res as { result?: { isError?: boolean; content?: Array<{ text: string }> } })
      .result;
    const text = result?.content?.[0]?.text ?? "";
    let json: Record<string, unknown> | undefined;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-JSON text
    }
    return { isError: Boolean(result?.isError), text, json };
  }

  test("registers worker tool, validates unknown arguments, exposes help, and supports status/agents/list", async () => {
    const { dir } = makeProject("MCP Worker Read");
    const runner = new MockWorkerRunner();
    const app = newMcpApp(dir, new McpLogger(process.pid, () => {}), {
      daemonHosted: true,
      workerRunner: runner,
    });
    await app.begin();
    try {
      const listRes = await app.server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });
      const tools = (
        listRes as {
          result: {
            tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
          };
        }
      ).result.tools;
      const workerDef = tools.find((t) => t.name === "worker");
      expect(workerDef).toBeDefined();
      expect(Object.keys(workerDef?.inputSchema.properties ?? {})).toContain("workerId");
      expect(Object.keys(workerDef?.inputSchema.properties ?? {})).toContain("assignTask");

      // Reject unknown argument (WRAPPED_TOOLS)
      const unknown = await callMcp(app, "worker", { action: "status", bogusParam: 1 });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toContain("does not accept bogusParam");

      // status / agents / list do not spawn workers
      const st = await callMcp(app, "worker", { action: "status" });
      expect(st.isError).toBe(false);
      expect(st.json?.session).toBe(runner.session);
      expect(st.json?.preferences).toBeDefined();

      const ag = await callMcp(app, "worker", { action: "agents" });
      expect(ag.isError).toBe(false);
      expect(Array.isArray(ag.json?.agents)).toBe(true);

      const ls = await callMcp(app, "worker", { action: "list" });
      expect(ls.isError).toBe(false);
      expect(ls.json?.workers).toEqual([]);
      expect(runner.startCalls).toBe(0);

      // help("worker.*") returns worker help entries
      const help = await callMcp(app, "help", { queries: ["worker.*"] });
      expect(help.isError).toBe(false);
      expect((help.json?.worker as Record<string, unknown>)?.start).toBeDefined();
      expect((help.json?.worker as Record<string, unknown>)?.remove).toBeDefined();
    } finally {
      app.cleanup("test");
    }
  });

  test("enforces permissions for worker.start and worker.remove", async () => {
    const { dir } = makeProject("MCP Worker Perms");
    const runner = new MockWorkerRunner();

    // Default preset (read-write-no-delete) denies worker.remove
    const defaultApp = newMcpApp(dir, new McpLogger(process.pid, () => {}), {
      daemonHosted: true,
      workerRunner: runner,
    });
    await defaultApp.begin();
    try {
      const deniedRm = await callMcp(defaultApp, "worker", { action: "remove", workerId: "t1" });
      expect(deniedRm.isError).toBe(true);
      expect(deniedRm.json?.denied).toBe(true);
      expect(deniedRm.json?.capability).toBe("delete");
    } finally {
      defaultApp.cleanup("test");
    }

    // read-only denies worker.start (write) while allowing worker.status (read)
    setPermissionPreset(dir, "read-only");
    const roApp = newMcpApp(dir, new McpLogger(process.pid, () => {}), {
      daemonHosted: true,
      workerRunner: runner,
    });
    await roApp.begin();
    try {
      const deniedStart = await callMcp(roApp, "worker", {
        action: "start",
        agent: "custom",
        customCommand: "echo hi",
        mode: "direct",
      });
      expect(deniedStart.isError).toBe(true);
      expect(deniedStart.json?.denied).toBe(true);
      expect(deniedStart.json?.capability).toBe("write");
      expect(runner.startCalls).toBe(0);

      const allowedStatus = await callMcp(roApp, "worker", { action: "status" });
      expect(allowedStatus.isError).toBe(false);
    } finally {
      roApp.cleanup("test");
    }
  });

  test("supports full mock-runner lifecycle (start, get, read, send, keys, interrupt, stop, remove)", async () => {
    const { dir, store } = makeProject("MCP Worker Lifecycle");
    setPermissionPreset(dir, "read-write");
    const storage = await seedTask(store, "WK-MCP1", { status: "todo" });

    const runner = new MockWorkerRunner();
    const app = newMcpApp(dir, new McpLogger(process.pid, () => {}), {
      daemonHosted: true,
      workerRunner: runner,
    });
    await app.begin();
    try {
      const started = await callMcp(app, "worker", {
        action: "start",
        taskId: "WK-MCP1",
        agent: "custom",
        customCommand: "echo hi",
        mode: "direct",
      });
      expect(started.isError).toBe(false);
      const worker = started.json?.worker as WorkerRecord;
      expect(worker.id).toBe("t1");
      expect(started.json?.taskAssignment).toEqual({
        assigned: true,
        assignee: "@worker",
        previousStatus: "todo",
        status: "in-progress",
      });
      expect(storage.tasks.get("WK-MCP1").assignee).toBe("@worker");
      expect(storage.tasks.get("WK-MCP1").status).toBe("in-progress");

      const sent = await callMcp(app, "worker", {
        action: "send",
        workerId: worker.id,
        text: "continue",
      });
      expect(sent.isError).toBe(false);
      expect(sent.json?.turn).toBe(1);

      const read = await callMcp(app, "worker", {
        action: "read",
        workerId: worker.id,
        lines: 50,
      });
      expect(read.isError).toBe(false);
      expect(read.json?.text).toContain("> continue");

      const got = await callMcp(app, "worker", { action: "get", workerId: worker.id });
      expect(got.isError).toBe(false);
      expect((got.json?.worker as WorkerRecord | undefined)?.id).toBe(worker.id);

      const keyed = await callMcp(app, "worker", {
        action: "keys",
        workerId: worker.id,
        keys: ["enter"],
      });
      expect(keyed.isError).toBe(false);
      expect(runner.keysCalls).toEqual([{ id: worker.id, keys: ["enter"] }]);

      const interrupted = await callMcp(app, "worker", {
        action: "interrupt",
        workerId: worker.id,
      });
      expect(interrupted.isError).toBe(false);
      expect(runner.interrupts).toEqual([worker.id]);

      const stopped = await callMcp(app, "worker", { action: "stop", workerId: worker.id });
      expect(stopped.isError).toBe(false);
      expect((stopped.json?.worker as WorkerRecord | undefined)?.rawState).toBe("finished");

      // Under read-write preset, remove supports dryRun preview and confirmed+reason execution
      const previewRm = await callMcp(app, "worker", {
        action: "remove",
        workerId: worker.id,
        dryRun: true,
      });
      expect(previewRm.isError).toBe(false);
      expect(previewRm.json?.dryRun).toBe(true);

      const removed = await callMcp(app, "worker", {
        action: "remove",
        workerId: worker.id,
        confirmed: true,
        reason: "finished worker cleanup",
      });
      expect(removed.isError).toBe(false);
      expect(removed.json?.removed).toBe(true);
    } finally {
      app.cleanup("test");
    }
  });
});

describe("CLI knowns worker command", () => {
  test("is registered as a hidden TS-only command", async () => {
    expect(commandLoaders.worker).toBeDefined();
    expect(commandLoaders.worker?.hidden).toBe(true);
    const spec = (await commandLoaders.worker?.load())?.default;
    expect(spec?.use).toBe("worker");
    expect(spec?.short).toBe(commandLoaders.worker?.short);
  });

  test("supports status, agents, list (--json and --plain) and full mock lifecycle", async () => {
    const { dir, home, store } = makeProject("CLI Worker");
    const storage = await seedTask(store, "WK-CLI1", { status: "todo" });
    await seedTask(store, "WK-CLI2", { status: "todo" });

    const runner = new MockWorkerRunner();
    setWorkerCliRunnerFactory(() => runner);

    const runCli = async (argv: string[]) => {
      const { io, out, err } = memoryIO();
      const code = await execute(argv, {
        io,
        cwd: dir,
        env: { HOME: home, PATH: "/nonexistent", NO_COLOR: "1" },
        skipConfigWarning: true,
        checkForUpdate: async () => "",
      });
      return { code, stdout: out.text, stderr: err.text };
    };

    // status --json & --plain
    const stJson = await runCli(["worker", "status", "--json"]);
    expect(stJson.code).toBe(0);
    const stParsed = JSON.parse(stJson.stdout) as {
      available: boolean;
      session: string;
      preferences: { defaultExecutionMode: string };
    };
    expect(stParsed.available).toBe(true);
    expect(stParsed.session).toBe(runner.session);
    expect(stParsed.preferences.defaultExecutionMode).toBe("worktree");

    const stPlain = await runCli(["worker", "status", "--plain"]);
    expect(stPlain.code).toBe(0);
    expect(stPlain.stdout).toContain(`session=${runner.session}`);

    // agents --json & --plain
    const agJson = await runCli(["worker", "agents", "--json"]);
    expect(agJson.code).toBe(0);
    const agParsed = JSON.parse(agJson.stdout) as { agents: Array<{ id: string }> };
    expect(agParsed.agents.map((a) => a.id)).toEqual([
      "claude",
      "codex",
      "agy",
      "opencode",
      "pi",
      "kiro",
      "grok",
      "devin",
      "custom",
    ]);

    const agPlain = await runCli(["worker", "agents", "--plain"]);
    expect(agPlain.code).toBe(0);
    expect(agPlain.stdout).toContain("claude\t");
    expect(agPlain.stdout).toContain("agy\t");

    // list empty (--json & --plain)
    const emptyList = await runCli(["worker", "list", "--plain"]);
    expect(emptyList.code).toBe(0);
    expect(emptyList.stdout.trim()).toBe("none");

    // start with auto-assign
    const start1 = await runCli([
      "worker",
      "start",
      "--task",
      "WK-CLI1",
      "--agent",
      "agy",
      "--mode",
      "direct",
      "--json",
    ]);
    expect(start1.code).toBe(0);
    const start1Parsed = JSON.parse(start1.stdout) as {
      worker: WorkerRecord;
      taskAssignment: { assigned: boolean; assignee: string; status: string };
    };
    expect(start1Parsed.worker.id).toBe("t1");
    expect(start1Parsed.taskAssignment.assignee).toBe("@antigravity");
    expect(start1Parsed.taskAssignment.status).toBe("in-progress");
    expect(storage.tasks.get("WK-CLI1").assignee).toBe("@antigravity");
    expect(storage.tasks.get("WK-CLI1").status).toBe("in-progress");

    // start with --no-assign
    const start2 = await runCli([
      "worker",
      "start",
      "--task",
      "WK-CLI2",
      "--agent",
      "custom",
      "--custom-command",
      "echo ok",
      "--mode",
      "direct",
      "--no-assign",
      "--json",
    ]);
    expect(start2.code).toBe(0);
    expect(storage.tasks.get("WK-CLI2").assignee).toBeUndefined();
    expect(storage.tasks.get("WK-CLI2").status).toBe("todo");

    // list --json & --plain
    const lsJson = await runCli(["worker", "list", "--json"]);
    expect(lsJson.code).toBe(0);
    const lsParsed = JSON.parse(lsJson.stdout) as {
      workers: WorkerRecord[];
      counts: { total: number };
    };
    expect(lsParsed.counts.total).toBe(2);

    const lsPlain = await runCli(["worker", "list", "--plain"]);
    expect(lsPlain.code).toBe(0);
    expect(lsPlain.stdout).toContain("t1\trunning\tagy\tdirect");

    // send, read, get, keys, interrupt, stop, remove
    expect((await runCli(["worker", "send", "t1", "hello", "worker", "--json"])).code).toBe(0);
    const readRes = await runCli(["worker", "read", "t1", "--plain"]);
    expect(readRes.code).toBe(0);
    expect(readRes.stdout).toContain("> hello worker");

    const getRes = await runCli(["worker", "get", "t1", "--json"]);
    expect(getRes.code).toBe(0);
    expect((JSON.parse(getRes.stdout) as { worker: WorkerRecord }).worker.id).toBe("t1");

    expect((await runCli(["worker", "keys", "t1", "enter", "--plain"])).code).toBe(0);
    expect((await runCli(["worker", "interrupt", "t1", "--plain"])).code).toBe(0);
    expect((await runCli(["worker", "stop", "t1", "--json"])).code).toBe(0);

    // list --active excludes stopped t1
    const activeOnly = await runCli(["worker", "list", "--active", "--json"]);
    expect(activeOnly.code).toBe(0);
    expect(
      (JSON.parse(activeOnly.stdout) as { workers: WorkerRecord[] }).workers.map((w) => w.id),
    ).toEqual(["t2"]);

    const rmRes = await runCli(["worker", "remove", "t1", "--json"]);
    expect(rmRes.code).toBe(0);
    expect((JSON.parse(rmRes.stdout) as { removed: boolean }).removed).toBe(true);
  });

  test("findMatchingWorkerProfile matches normalized @handle and respects global/profile toggles", () => {
    const basePrefs: NormalizedWorkerPrefs = {
      onboardingCompleted: true,
      defaultExecutionMode: "worktree",
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: DEFAULT_WORKER_PROFILES.map((p) => ({ ...p })),
    };

    // Case-insensitive match with or without leading "@"
    expect(findMatchingWorkerProfile(basePrefs, "@antigravity")?.id).toBe("antigravity");
    expect(findMatchingWorkerProfile(basePrefs, "Antigravity")?.id).toBe("antigravity");
    expect(findMatchingWorkerProfile(basePrefs, " @CLAUDE-CODE ")?.id).toBe("claude-code");
    expect(findMatchingWorkerProfile(basePrefs, "@unknown")).toBeNull();
    expect(findMatchingWorkerProfile(basePrefs, undefined)).toBeNull();

    // Global autoStartOnInProgress=false disables all matches
    expect(
      findMatchingWorkerProfile({ ...basePrefs, autoStartOnInProgress: false }, "@antigravity"),
    ).toBeNull();

    // Profile-level autoStartOnInProgress=false disables only that profile
    const disabledOne: NormalizedWorkerPrefs = {
      ...basePrefs,
      profiles: basePrefs.profiles.map((p) =>
        p.id === "codex" ? { ...p, autoStartOnInProgress: false } : p,
      ),
    };
    expect(findMatchingWorkerProfile(disabledOne, "@codex")).toBeNull();
    expect(findMatchingWorkerProfile(disabledOne, "@antigravity")?.id).toBe("antigravity");
  });

  test("maybeAutoStartWorkerForTask enforces status, profile, runner availability, idempotency, installed check, and SSE broadcast", async () => {
    const { dir, store } = makeProject("AutoStart Project");
    const storage = createStorage(store);
    const now = new Date().toISOString();
    await storage.tasks.create({
      id: "WK-AUTO1",
      title: "Auto-started task",
      description: "Implement feature",
      status: "in-progress",
      priority: "high",
      assignee: "@auto-bot",
      labels: [],
      acceptanceCriteria: [],
      createdAt: now,
      updatedAt: now,
      archived: false,
      timeSpent: 0,
    });

    const runner = new MockWorkerRunner();
    const events: Array<{ type: string; data: unknown }> = [];
    const sse = {
      broadcast(ev: { type: string; data: unknown }) {
        events.push(ev);
      },
    };

    const customProfile = {
      id: "auto-bot",
      name: "Auto Bot",
      assignee: "@auto-bot",
      agent: "custom",
      model: "custom-model-v1",
      mode: "direct" as const,
      autoApprove: true,
      autoStartOnInProgress: true,
      instructions: "Follow specs carefully",
      customCommand: "echo autoboot",
    };

    const prefs: NormalizedWorkerPrefs = {
      onboardingCompleted: true,
      defaultExecutionMode: "direct",
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: [
        customProfile,
        {
          id: "missing-agent",
          name: "Missing Agent",
          assignee: "@missing-cli",
          agent: "claude",
          mode: "direct",
          autoStartOnInProgress: true,
        },
      ],
    };

    // 1. Not in-progress -> skipped
    const notInProg = await maybeAutoStartWorkerForTask({
      runner,
      storage,
      projectId: "proj-auto",
      projectRoot: dir,
      task: { id: "WK-AUTO1", status: "todo", assignee: "@auto-bot" },
      prefs,
      sse,
    });
    expect(notInProg).toEqual({ started: false, reason: "not_in_progress" });

    // 2. Non-matching assignee -> skipped
    const noMatch = await maybeAutoStartWorkerForTask({
      runner,
      storage,
      projectId: "proj-auto",
      projectRoot: dir,
      task: { id: "WK-AUTO1", status: "in-progress", assignee: "@someone-else" },
      prefs,
      sse,
    });
    expect(noMatch).toEqual({ started: false, reason: "no_matching_profile" });

    // 3. Runner unavailable -> skipped without throwing
    runner.available = false;
    const unavail = await maybeAutoStartWorkerForTask({
      runner,
      storage,
      projectId: "proj-auto",
      projectRoot: dir,
      task: { id: "WK-AUTO1", status: "in-progress", assignee: "@auto-bot" },
      prefs,
      sse,
    });
    expect(unavail).toEqual({ started: false, reason: "runner_unavailable" });
    runner.available = true;

    // 4. Non-custom agent not installed -> skipped
    const notInstalled = await maybeAutoStartWorkerForTask({
      runner,
      storage,
      projectId: "proj-auto",
      projectRoot: dir,
      task: { id: "WK-AUTO1", status: "in-progress", assignee: "@missing-cli" },
      prefs,
      sse,
      pathLookup: { pathEnv: "" },
    });
    expect(notInstalled).toEqual({ started: false, reason: "agent_not_installed" });

    // 5. Matching task -> starts worker and broadcasts SSE events
    const started = await maybeAutoStartWorkerForTask({
      runner,
      storage,
      projectId: "proj-auto",
      projectName: "AutoStart Project",
      projectRoot: dir,
      task: { id: "WK-AUTO1", status: "in-progress", assignee: "@auto-bot" },
      prefs,
      sse,
    });
    expect(started.started).toBe(true);
    if (started.started) {
      expect(started.worker.taskId).toBe("WK-AUTO1");
      expect(started.worker.projectId).toBe("proj-auto");
      expect(started.worker.agent).toBe("custom");
      expect(started.worker.model).toBe("custom-model-v1");
      expect(started.worker.command.join(" ")).toContain("Follow specs carefully");
      expect(started.profile.id).toBe("auto-bot");

      expect(events.map((e) => e.type)).toEqual(["workers:updated", "worker:auto-started"]);
      expect(events[1]?.data).toEqual({
        workerId: started.worker.id,
        taskId: "WK-AUTO1",
        projectId: "proj-auto",
        profileId: "auto-bot",
        profileName: "Auto Bot",
        agent: "custom",
        model: "custom-model-v1",
      });

      // 6. Idempotency guard: second call while live skips with already_running
      const duplicate = await maybeAutoStartWorkerForTask({
        runner,
        storage,
        projectId: "proj-auto",
        projectRoot: dir,
        task: { id: "WK-AUTO1", status: "in-progress", assignee: "@auto-bot" },
        prefs,
        sse,
      });
      expect(duplicate).toEqual({
        started: false,
        reason: "already_running",
        existingWorkerId: started.worker.id,
      });
      expect(runner.startCalls).toBe(1);
    }
  });

  test("buildInitialWorkerPrompt appends task-done auto-stop hint only when taskId is set", async () => {
    const { store } = makeProject("Prompt Hint Project");
    const storage = await seedTask(store, "WK-HINT1", { status: "in-progress" });

    const withTask = buildInitialWorkerPrompt(storage, {
      taskId: "WK-HINT1",
      prompt: "Implement feature",
    });
    expect(withTask).toContain("Task: WK-HINT1");
    expect(withTask).toContain("Implement feature");
    expect(withTask).toContain("knowns task edit WK-HINT1 -s done");
    expect(withTask).toContain("Knowns MCP");

    const withoutTask = buildInitialWorkerPrompt(storage, {
      prompt: "Ad-hoc prompt only",
    });
    expect(withoutTask).toBe("Ad-hoc prompt only");
    expect(withoutTask).not.toContain("knowns task edit");
  });

  test("UserPrefsStore defaults autoStopOnDone: true and persists false", () => {
    const { root } = makeProject("Prefs AutoStop");
    const prefsPath = join(root, "preferences.json");
    const prefsStore = new UserPrefsStore(prefsPath);

    // Default when file does not exist
    expect(getWorkerPrefs(prefsStore.load()).autoStopOnDone).toBe(true);

    // Persisting false survives reload
    const updated = mergeUserPrefs(prefsStore.load(), {
      workers: { autoStopOnDone: false },
    });
    prefsStore.save(updated);
    expect(getWorkerPrefs(prefsStore.load()).autoStopOnDone).toBe(false);

    // Persisting true restores true
    const restored = mergeUserPrefs(prefsStore.load(), {
      workers: { autoStopOnDone: true },
    });
    prefsStore.save(restored);
    expect(getWorkerPrefs(prefsStore.load()).autoStopOnDone).toBe(true);
  });

  test("maybeAutoStopWorkersForTask skips non-done, disabled, stopped runner, other projects, and stops matching live workers with SSE", async () => {
    const { root, dir } = makeProject("AutoStop Service");
    const otherDir = join(root, "other-project");
    mkdirSync(otherDir, { recursive: true });

    const runner = new MockWorkerRunner();
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const sse = {
      broadcast(ev: { type: string; data?: Record<string, unknown> }) {
        events.push(ev);
      },
    };

    const enabledPrefs: NormalizedWorkerPrefs = {
      onboardingCompleted: true,
      defaultExecutionMode: "direct",
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: [],
    };

    // 1. Skips when status !== "done"
    const notDone = await maybeAutoStopWorkersForTask({
      runner,
      taskId: "WK-STOP1",
      taskStatus: "in-progress",
      projectId: "proj-a",
      projectRoot: dir,
      prefs: enabledPrefs,
      sse,
    });
    expect(notDone).toEqual({ stopped: [], reason: "status_not_done" });

    // 2. Skips when autoStopOnDone === false
    const disabled = await maybeAutoStopWorkersForTask({
      runner,
      taskId: "WK-STOP1",
      taskStatus: "done",
      projectId: "proj-a",
      projectRoot: dir,
      prefs: { ...enabledPrefs, autoStopOnDone: false },
      sse,
    });
    expect(disabled).toEqual({ stopped: [], reason: "disabled" });

    // 3. Skips without spawning when runner.running === false
    let listCalledWhileStopped = false;
    const origList = runner.list.bind(runner);
    runner.list = async (opts) => {
      listCalledWhileStopped = true;
      return origList(opts);
    };
    const notRunning = await maybeAutoStopWorkersForTask({
      runner,
      taskId: "WK-STOP1",
      taskStatus: "done",
      projectId: "proj-a",
      projectRoot: dir,
      prefs: enabledPrefs,
      sse,
    });
    expect(notRunning).toEqual({ stopped: [], reason: "runner_not_running" });
    expect(listCalledWhileStopped).toBe(false);
    expect(runner.startCalls).toBe(0);
    runner.list = origList;

    // Seed live workers:
    // - two matching workers in proj-a for WK-STOP1 (case-insensitive taskId)
    // - one worker with the same taskId in another project (proj-b, otherDir)
    // - one worker in proj-a for a different task (WK-OTHER)
    const w1 = await runner.start({
      projectId: "proj-a",
      taskId: "WK-STOP1",
      agent: "claude",
      model: "claude-sonnet-4-6",
      mode: "direct",
      cwd: dir,
      command: ["echo", "w1"],
    });
    const w2 = await runner.start({
      projectId: "proj-a",
      taskId: "wk-stop1",
      agent: "codex",
      model: "gpt-5.4",
      mode: "worktree",
      cwd: join(root, "wt-w2"),
      repoRoot: dir,
      command: ["echo", "w2"],
    });
    const otherProjWorker = await runner.start({
      projectId: "proj-b",
      taskId: "WK-STOP1",
      agent: "agy",
      mode: "direct",
      cwd: otherDir,
      command: ["echo", "other-proj"],
    });
    const otherTaskWorker = await runner.start({
      projectId: "proj-a",
      taskId: "WK-OTHER",
      agent: "claude",
      mode: "direct",
      cwd: dir,
      command: ["echo", "other-task"],
    });

    // 4. Stops only matching live workers in proj-a and emits SSE events
    const res = await maybeAutoStopWorkersForTask({
      runner,
      taskId: "WK-STOP1",
      taskStatus: "done",
      projectId: "proj-a",
      projectRoot: dir,
      prefs: enabledPrefs,
      sse,
    });
    expect(res.reason).toBe("stopped");
    expect(res.stopped.map((w) => w.id)).toEqual([w1.id, w2.id]);
    expect((await runner.get(w1.id))?.rawState).toBe("finished");
    expect((await runner.get(w2.id))?.rawState).toBe("finished");

    // Workers in another project or for another task remain live!
    expect((await runner.get(otherProjWorker.id))?.rawState).toBe("live");
    expect((await runner.get(otherTaskWorker.id))?.rawState).toBe("live");

    // SSE broadcasts workers:updated and worker:auto-stopped for each stopped worker
    const autoStoppedEvents = events.filter((e) => e.type === "worker:auto-stopped");
    expect(autoStoppedEvents).toEqual([
      {
        type: "worker:auto-stopped",
        data: {
          workerId: w1.id,
          taskId: "WK-STOP1",
          projectId: "proj-a",
          agent: "claude",
          model: "claude-sonnet-4-6",
        },
      },
      {
        type: "worker:auto-stopped",
        data: {
          workerId: w2.id,
          taskId: "WK-STOP1",
          projectId: "proj-a",
          agent: "codex",
          model: "gpt-5.4",
        },
      },
    ]);
    const updatedEvents = events.filter((e) => e.type === "workers:updated");
    expect(updatedEvents).toEqual([
      {
        type: "workers:updated",
        data: { reason: "auto-stopped", workerId: w1.id, taskId: "WK-STOP1" },
      },
      {
        type: "workers:updated",
        data: { reason: "auto-stopped", workerId: w2.id, taskId: "WK-STOP1" },
      },
    ]);

    // 5. Re-running now that matching workers are finished returns no_matching_workers
    const afterDone = await maybeAutoStopWorkersForTask({
      runner,
      taskId: "WK-STOP1",
      taskStatus: "done",
      projectId: "proj-a",
      projectRoot: dir,
      prefs: enabledPrefs,
      sse,
    });
    expect(afterDone).toEqual({ stopped: [], reason: "no_matching_workers" });
  });

  test("isWorkspaceTrustPrompt matches Antigravity, Claude Code, and Codex trust prompts and ignores normal output", () => {
    // Antigravity (agy)
    expect(
      isWorkspaceTrustPrompt(
        "Workspace: /tmp/wt-1\nDo you trust this workspace?\n> Yes, I trust this workspace\n  No, exit",
      ),
    ).toBe(true);
    expect(isWorkspaceTrustPrompt("Trust this folder? [Y/n]")).toBe(true);

    // Claude Code (claude)
    expect(
      isWorkspaceTrustPrompt(
        "Quick safety check: Is this a project you created or one you trust?\n\n❯ 1. Yes, I trust this folder\n  2. No, exit",
      ),
    ).toBe(true);
    expect(
      isWorkspaceTrustPrompt(
        "\u001b[1mDo you trust the files in this folder?\u001b[0m\n  /tmp/worktree",
      ),
    ).toBe(true);

    // Codex (codex)
    expect(
      isWorkspaceTrustPrompt(
        "Do you trust the contents of this directory?\n1. Yes, continue\n2. No, quit",
      ),
    ).toBe(true);
    expect(isWorkspaceTrustPrompt("Yes, I trust this directory")).toBe(true);

    // Normal output / non-trust prompts -> false
    expect(isWorkspaceTrustPrompt("")).toBe(false);
    expect(isWorkspaceTrustPrompt("   \n\t  ")).toBe(false);
    expect(isWorkspaceTrustPrompt("booted t1\nRunning bun test...\nAll 42 tests passed.")).toBe(
      false,
    );
    expect(isWorkspaceTrustPrompt("const trusted = true;\nexport function verify() {}")).toBe(
      false,
    );
    expect(isWorkspaceTrustPrompt("? Select a model:\n> gemini-4-neon-high\n  gpt-5.4")).toBe(
      false,
    );
  });

  test("scheduleAutoTrustWorkspace sends Enter once on trust prompt, stops cleanly on timeout, error, or cancel", async () => {
    const runner = new MockWorkerRunner();
    const w1 = await runner.start({
      projectId: "proj-trust",
      agent: "claude",
      mode: "direct",
      cwd: "/tmp/wt-trust",
      command: ["claude"],
    });

    // 1. Prompt appears on second poll -> sends ["enter"] ONCE, calls onTrusted, stops polling
    let readCount = 0;
    const origRead = runner.read.bind(runner);
    runner.read = async (id: string) => {
      readCount++;
      if (id === w1.id && readCount >= 2) {
        return {
          text: "Quick safety check\nDo you trust the files in this folder?\n> Yes, I trust this folder",
          complete: true,
          how: "screen",
        };
      }
      return origRead(id);
    };

    let trustedCount = 0;
    const cancel1 = scheduleAutoTrustWorkspace(runner, w1.id, {
      pollIntervalMs: 15,
      maxDurationMs: 500,
      onTrusted: () => {
        trustedCount++;
      },
    });

    await new Promise((r) => setTimeout(r, 120));
    cancel1();

    expect(trustedCount).toBe(1);
    expect(runner.keysCalls).toEqual([{ id: w1.id, keys: ["enter"] }]);
    const readsAfterTrust = readCount;
    await new Promise((r) => setTimeout(r, 60));
    expect(readCount).toBe(readsAfterTrust);

    // 2. Stops cleanly after maxDurationMs when no trust prompt appears
    runner.read = origRead;
    const w2 = await runner.start({
      projectId: "proj-trust",
      agent: "agy",
      mode: "direct",
      cwd: "/tmp/wt-normal",
      command: ["agy"],
    });
    let w2Reads = 0;
    runner.read = async (id: string) => {
      if (id === w2.id) w2Reads++;
      return origRead(id);
    };

    let w2Trusted = false;
    scheduleAutoTrustWorkspace(runner, w2.id, {
      pollIntervalMs: 15,
      maxDurationMs: 55,
      onTrusted: () => {
        w2Trusted = true;
      },
    });

    await new Promise((r) => setTimeout(r, 110));
    const readsAtExpiry = w2Reads;
    expect(readsAtExpiry).toBeGreaterThanOrEqual(1);
    expect(w2Trusted).toBe(false);
    expect(runner.keysCalls).toEqual([{ id: w1.id, keys: ["enter"] }]);
    await new Promise((r) => setTimeout(r, 60));
    expect(w2Reads).toBe(readsAtExpiry);

    // 3. Stops cleanly without unhandled rejection when runner.read throws NOT_FOUND
    runner.read = origRead;
    let missingTrusted = false;
    const cancel3 = scheduleAutoTrustWorkspace(runner, "missing-worker", {
      pollIntervalMs: 15,
      maxDurationMs: 200,
      onTrusted: () => {
        missingTrusted = true;
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    cancel3();
    expect(missingTrusted).toBe(false);
    expect(runner.keysCalls).toEqual([{ id: w1.id, keys: ["enter"] }]);
  });
});

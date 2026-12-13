import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "../../src/server/index.ts";
import { createStorage } from "../../src/storage/adapters.ts";
import { Store } from "../../src/storage/core/store.ts";
import { Registry } from "../../src/storage/stores/registry.ts";
import { DEFAULT_WORKER_PROFILES } from "../../src/storage/stores/user-prefs-store.ts";
import {
  HerdrCoreRunner,
  resolveHerdrCoreBinary,
  type StartWorkerRequest,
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
} from "../../src/workers/index.ts";

interface MockPtyHandle {
  workerId: string;
  opts: WorkerPtyAttachOptions;
  callbacks: WorkerPtyCallbacks;
  writes: string[];
  resizes: Array<{ cols: number; rows: number }>;
  keysSent: string[][];
  closed: boolean;
}

class MockWorkerRunner implements WorkerRunner {
  readonly session = "knowns-mock-v0.1.20";
  readonly pinnedVersion = "0.1.20";
  available = true;
  running = false;
  startCalls = 0;
  eventSubscriptions = 0;

  private seq = 0;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly unmanagedIds = new Set<string>();
  private readonly outputs = new Map<string, string>();
  readonly sends: Array<{ id: string; text: string }> = [];
  readonly keysCalls: Array<{ id: string; keys: string[] }> = [];
  readonly interrupts: string[] = [];
  readonly ptys: MockPtyHandle[] = [];
  private readonly listeners = new Set<(ev: WorkerEvent) => void>();

  seedUnmanaged(id: string): void {
    this.unmanagedIds.add(id);
  }

  seedWorker(rec: WorkerRecord, output = ""): void {
    this.running = true;
    this.workers.set(rec.id, rec);
    this.outputs.set(rec.id, output);
  }

  emitEvent(ev: WorkerEvent): void {
    for (const l of this.listeners) l(ev);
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
    if (this.unmanagedIds.has(id)) return null;
    const w = this.workers.get(id);
    if (w?.labels["knowns.managed"] !== "true") return null;
    return { ...w };
  }

  private requireManaged(id: string): WorkerRecord {
    const w = this.workers.get(id);
    if (!w || this.unmanagedIds.has(id) || w.labels["knowns.managed"] !== "true") {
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
      pid: 42000 + this.seq,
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
        ...(req.branch ? { "knowns.branch": req.branch } : {}),
        ...(req.repoRoot ? { "knowns.repo": req.repoRoot } : {}),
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
    id: string,
    opts: WorkerPtyAttachOptions,
    callbacks: WorkerPtyCallbacks,
  ): Promise<WorkerPtySession> {
    const w = this.requireManaged(id);
    if (w.rawState !== "live") {
      throw new WorkerError("worker has already finished", "ALREADY_FINISHED", 409);
    }
    const handle: MockPtyHandle = {
      workerId: id,
      opts,
      callbacks,
      writes: [],
      resizes: [],
      keysSent: [],
      closed: false,
    };
    this.ptys.push(handle);

    // Emit initial terminal paint asynchronously so the WS open handler finishes cleanly
    queueMicrotask(() => {
      if (!handle.closed) callbacks.onData(`PTY_WELCOME:${id}`);
    });

    return {
      write(data: string) {
        handle.writes.push(data);
        if (!handle.closed) callbacks.onData(`ECHO:${data}`);
      },
      resize(cols: number, rows: number) {
        handle.resizes.push({ cols, rows });
      },
      sendKeys: async (keys: string[]) => {
        handle.keysSent.push(keys);
        this.keysCalls.push({ id, keys });
      },
      close() {
        handle.closed = true;
      },
    };
  }

  subscribeEvents(onEvent: (event: WorkerEvent) => void): () => void {
    this.eventSubscriptions++;
    this.listeners.add(onEvent);
    return () => {
      this.listeners.delete(onEvent);
    };
  }

  close(): void {
    for (const p of this.ptys) p.closed = true;
    this.listeners.clear();
  }
}

function initGitProject(dir: string, name: string): Store {
  mkdirSync(dir, { recursive: true });
  const run = (args: string[]) => {
    const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "test@knowns.local"]);
  run(["config", "user.name", "Knowns Test"]);
  const store = Store.open(join(dir, ".knowns"));
  store.init(name);
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
  run(["add", "."]);
  run(["commit", "-m", "init"]);
  return store;
}

function initNonGitProject(dir: string, name: string): Store {
  mkdirSync(dir, { recursive: true });
  const store = Store.open(join(dir, ".knowns"));
  store.init(name);
  return store;
}

interface TestFixture {
  root: string;
  home: string;
  gitProject: { id: string; dir: string; store: Store };
  nonGitProject: { id: string; dir: string; store: Store };
  runner: MockWorkerRunner;
  server: Server;
  req(
    method: string,
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string> },
  ): Promise<{ status: number; json: Record<string, unknown> }>;
  cleanup(): void;
}

function createWorkersFixture(opts: { password?: string } = {}): TestFixture {
  const root = mkdtempSync(join(tmpdir(), "knowns-workers-srv-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });

  const prevHome = process.env.HOME;
  process.env.HOME = home;

  const registry = new Registry(join(home, ".knowns", "registry.json"));
  const gitDir = join(root, "git-proj");
  const gitStore = initGitProject(gitDir, "Git Project");
  const gitEntry = registry.add(gitDir);

  const nonGitDir = join(root, "nongit-proj");
  const nonGitStore = initNonGitProject(nonGitDir, "Non-Git Project");
  const nonGitEntry = registry.add(nonGitDir);

  const runner = new MockWorkerRunner();
  const server = new Server(gitStore, gitDir, 0, {
    password: opts.password,
    workerRunner: runner,
  });

  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;

  const req: TestFixture["req"] = async (method, path, ropts = {}) => {
    const headers: Record<string, string> = {
      host: "127.0.0.1:6420",
      ...(ropts.headers ?? {}),
    };
    let body: string | undefined;
    if (ropts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(ropts.body);
    }
    const res = await server.handle(
      new Request(`http://127.0.0.1:6420${path}`, { method, headers, body }),
      "127.0.0.1",
    );
    const text = await res.text();
    const json = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    return { status: res.status, json };
  };

  return {
    root,
    home,
    gitProject: { id: gitEntry.id, dir: gitDir, store: gitStore },
    nonGitProject: { id: nonGitEntry.id, dir: nonGitDir, store: nonGitStore },
    runner,
    server,
    req,
    cleanup() {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("Workers HTTP API + WebSocket PTY bridge", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  test("lazy startup: boot + GET /api/workers/status + GET /api/workers never start runner or subscribe", async () => {
    const fx = createWorkersFixture();
    cleanups.push(() => fx.cleanup());

    const st = await fx.req("GET", "/api/workers/status");
    expect(st.status).toBe(200);
    expect(st.json.available).toBe(true);
    expect(st.json.running).toBe(false);
    expect(st.json.pinnedVersion).toBe("0.1.20");
    expect(st.json.activeCount).toBe(0);
    expect(st.json.preferences).toEqual({
      onboardingCompleted: false,
      defaultExecutionMode: "worktree",
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: [...DEFAULT_WORKER_PROFILES],
    });

    const list = await fx.req("GET", "/api/workers");
    expect(list.status).toBe(200);
    expect(list.json).toEqual({
      workers: [],
      counts: { total: 0, running: 0, waitingApproval: 0, done: 0, error: 0 },
    });

    expect(fx.runner.startCalls).toBe(0);
    expect(fx.runner.eventSubscriptions).toBe(0);

    // Finished-only workers still must not subscribe
    fx.runner.seedWorker(
      {
        id: "t-done",
        projectId: fx.gitProject.id,
        agent: "custom",
        mode: "direct",
        state: "done",
        rawState: "finished",
        cwd: fx.gitProject.dir,
        command: ["echo", "done"],
        turn: 0,
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        exitCode: 0,
        attachCommand: `HC_SESSION=${fx.runner.session} hc attach t-done`,
        labels: { "knowns.managed": "true", "knowns.project": fx.gitProject.id },
      },
      "line1\nline2\r\nline3\n",
    );
    const doneOnly = await fx.req("GET", "/api/workers");
    expect(doneOnly.status).toBe(200);
    expect((doneOnly.json.workers as WorkerRecord[]).length).toBe(1);
    expect(fx.runner.eventSubscriptions).toBe(0);

    // Pre-existing live worker (e.g. after app restart) triggers lazy event subscription once
    fx.runner.seedWorker({
      id: "t-live",
      projectId: fx.gitProject.id,
      agent: "custom",
      mode: "direct",
      state: "running",
      rawState: "live",
      cwd: fx.gitProject.dir,
      command: ["sh"],
      turn: 0,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      attachCommand: `HC_SESSION=${fx.runner.session} hc attach t-live`,
      labels: { "knowns.managed": "true", "knowns.project": fx.gitProject.id },
    });
    const withLive = await fx.req("GET", "/api/workers");
    expect(withLive.status).toBe(200);
    expect(fx.runner.eventSubscriptions).toBe(1);

    // Subsequent listings reuse the existing subscription
    await fx.req("GET", "/api/workers");
    expect(fx.runner.eventSubscriptions).toBe(1);
  });

  test("GET /api/workers/agents and PATCH /api/workers/preferences", async () => {
    const fx = createWorkersFixture();
    cleanups.push(() => fx.cleanup());

    const agentsRes = await fx.req("GET", "/api/workers/agents");
    expect(agentsRes.status).toBe(200);
    const agents = agentsRes.json.agents as Array<{ id: string; installed: boolean }>;
    expect(agents.map((a) => a.id)).toEqual([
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
    expect(agents.find((a) => a.id === "custom")?.installed).toBe(true);

    const badPatch = await fx.req("PATCH", "/api/workers/preferences", {
      body: { defaultExecutionMode: "invalid" },
    });
    expect(badPatch.status).toBe(400);

    const wtDir = join(fx.root, "custom-wt");
    const okPatch = await fx.req("PATCH", "/api/workers/preferences", {
      body: {
        onboardingCompleted: true,
        defaultExecutionMode: "direct",
        defaultAgent: "codex",
        worktreeBaseDir: wtDir,
      },
    });
    expect(okPatch.status).toBe(200);
    expect(okPatch.json.preferences).toEqual({
      onboardingCompleted: true,
      defaultExecutionMode: "direct",
      defaultAgent: "codex",
      worktreeBaseDir: wtDir,
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: [...DEFAULT_WORKER_PROFILES],
    });

    const st = await fx.req("GET", "/api/workers/status");
    expect(st.json.preferences).toEqual({
      onboardingCompleted: true,
      defaultExecutionMode: "direct",
      defaultAgent: "codex",
      worktreeBaseDir: wtDir,
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: [...DEFAULT_WORKER_PROFILES],
    });

    // Validation & persistence of profiles + autoStartOnInProgress + autoStopOnDone
    const badAutoStart = await fx.req("PATCH", "/api/workers/preferences", {
      body: { autoStartOnInProgress: "yes" },
    });
    expect(badAutoStart.status).toBe(400);

    const badAutoStop = await fx.req("PATCH", "/api/workers/preferences", {
      body: { autoStopOnDone: "no" },
    });
    expect(badAutoStop.status).toBe(400);

    const disableAutoStop = await fx.req("PATCH", "/api/workers/preferences", {
      body: { autoStopOnDone: false },
    });
    expect(disableAutoStop.status).toBe(200);
    expect((disableAutoStop.json.preferences as { autoStopOnDone: boolean }).autoStopOnDone).toBe(
      false,
    );

    const badProfileAgent = await fx.req("PATCH", "/api/workers/preferences", {
      body: {
        profiles: [{ id: "p1", name: "Bad", assignee: "@bad", agent: "invalid-agent" }],
      },
    });
    expect(badProfileAgent.status).toBe(400);

    const customProfilesPatch = await fx.req("PATCH", "/api/workers/preferences", {
      body: {
        autoStartOnInProgress: false,
        profiles: [
          {
            id: "my-runner",
            name: "My Runner",
            assignee: "my-runner",
            agent: "custom",
            model: "custom-v2",
            mode: "direct",
            autoApprove: true,
            autoStartOnInProgress: true,
            instructions: "Ship it",
            customCommand: "echo run",
          },
        ],
      },
    });
    expect(customProfilesPatch.status).toBe(200);
    expect(customProfilesPatch.json.preferences).toMatchObject({
      autoStartOnInProgress: false,
      profiles: [
        {
          id: "my-runner",
          name: "My Runner",
          assignee: "@my-runner",
          agent: "custom",
          model: "custom-v2",
          mode: "direct",
          autoApprove: true,
          autoStartOnInProgress: true,
          instructions: "Ship it",
          customCommand: "echo run",
        },
      ],
    });

    // Explicit empty profiles list is honored and persisted
    const emptyProfilesPatch = await fx.req("PATCH", "/api/workers/preferences", {
      body: { profiles: [] },
    });
    expect(emptyProfilesPatch.status).toBe(200);
    expect((emptyProfilesPatch.json.preferences as { profiles: unknown[] }).profiles).toEqual([]);
  });

  test("strict knowns.managed=true isolation rejects non-Knowns terminals on every route", async () => {
    const fx = createWorkersFixture();
    cleanups.push(() => fx.cleanup());

    fx.runner.seedUnmanaged("t99");

    const list = await fx.req("GET", "/api/workers");
    expect(list.status).toBe(200);
    expect(list.json.workers).toEqual([]);

    expect((await fx.req("GET", "/api/workers/t99")).status).toBe(404);
    expect((await fx.req("POST", "/api/workers/t99/send", { body: { text: "hi" } })).status).toBe(
      404,
    );
    expect(
      (await fx.req("POST", "/api/workers/t99/keys", { body: { keys: ["enter"] } })).status,
    ).toBe(404);
    expect((await fx.req("POST", "/api/workers/t99/interrupt")).status).toBe(404);
    expect((await fx.req("POST", "/api/workers/t99/stop")).status).toBe(404);
    expect((await fx.req("DELETE", "/api/workers/t99")).status).toBe(404);
  });

  test("full HTTP lifecycle: worktree mode, task prompt context, diff summary, send/keys/interrupt/stop/delete, and non-git direct fallback", async () => {
    const fx = createWorkersFixture();
    cleanups.push(() => fx.cleanup());

    // Configure worktreeBaseDir inside temp root so we never touch /Volumes/DATA
    const wtBase = join(fx.root, "wt-base");
    await fx.req("PATCH", "/api/workers/preferences", {
      body: { worktreeBaseDir: wtBase, defaultExecutionMode: "worktree" },
    });

    // Seed a task in the git project to verify prompt context construction
    const storage = createStorage(fx.gitProject.store);
    const now = new Date().toISOString();
    const taskId = "KN-TEST1";
    await storage.tasks.create({
      id: taskId,
      title: "Implement worker API",
      description: "Build local worker endpoints",
      status: "todo",
      priority: "high",
      labels: [],
      acceptanceCriteria: [{ text: "Lazy startup works", completed: false }],
      createdAt: now,
      updatedAt: now,
      archived: false,
      timeSpent: 0,
    });

    // Unknown project -> 404
    expect(
      (
        await fx.req("POST", "/api/workers", {
          body: { projectId: "missing-project", agent: "custom", customCommand: "echo hi" },
        })
      ).status,
    ).toBe(404);

    // Start worktree worker on Git project
    const created = await fx.req("POST", "/api/workers", {
      body: {
        projectId: fx.gitProject.id,
        taskId,
        agent: "custom",
        customCommand: "echo worker",
        prompt: "Report when done",
        mode: "worktree",
      },
    });
    expect(created.status).toBe(201);
    const worker = created.json.worker as WorkerRecord;
    expect(worker.mode).toBe("worktree");
    expect(worker.branch).toMatch(/^knowns\/worker-kn-test1-/);
    expect(worker.cwd.startsWith(wtBase)).toBe(true);
    expect(existsSync(worker.cwd)).toBe(true);
    expect(worker.attachCommand).toBe(`HC_SESSION=${fx.runner.session} hc attach ${worker.id}`);
    // Prompt includes task context + user prompt
    const lastArg = worker.command[worker.command.length - 1] ?? "";
    expect(lastArg).toContain("KN-TEST1");
    expect(lastArg).toContain("Implement worker API");
    expect(lastArg).toContain("Report when done");
    expect(lastArg).toContain("knowns task edit KN-TEST1 -s done");
    expect(fx.runner.eventSubscriptions).toBe(1);

    // Non-git folder gracefully falls back to direct mode even when worktree is requested
    const directRes = await fx.req("POST", "/api/workers", {
      body: {
        projectId: fx.nonGitProject.id,
        agent: "custom",
        customCommand: "sh",
        mode: "worktree",
      },
    });
    expect(directRes.status).toBe(201);
    const directWorker = directRes.json.worker as WorkerRecord;
    expect(directWorker.mode).toBe("direct");
    expect(directWorker.cwd).toBe(fx.nonGitProject.dir);
    expect(directWorker.branch).toBeUndefined();

    // Dirty the git worktree and inspect GET /api/workers/:id diffSummary
    writeFileSync(join(worker.cwd, "app.ts"), "export const v = 2;\nexport const w = 3;\n");
    const detail = await fx.req("GET", `/api/workers/${worker.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.output).toContain(`booted ${worker.id}`);
    const diff = detail.json.diffSummary as { filesChanged: number; insertions: number };
    expect(diff.filesChanged).toBe(1);
    expect(diff.insertions).toBe(2);

    // Filter GET /api/workers by project & task
    const filtered = await fx.req("GET", `/api/workers?project=${fx.gitProject.id}&task=${taskId}`);
    expect(filtered.status).toBe(200);
    expect((filtered.json.workers as WorkerRecord[]).length).toBe(1);
    expect(filtered.json.counts).toEqual({
      total: 1,
      running: 1,
      waitingApproval: 0,
      done: 0,
      error: 0,
    });

    // Send, keys, interrupt
    const sendRes = await fx.req("POST", `/api/workers/${worker.id}/send`, {
      body: { text: "continue" },
    });
    expect(sendRes.status).toBe(200);
    expect(fx.runner.sends).toEqual([{ id: worker.id, text: "continue" }]);

    const keysRes = await fx.req("POST", `/api/workers/${worker.id}/keys`, {
      body: { keys: ["down", "enter"] },
    });
    expect(keysRes.status).toBe(200);
    expect(fx.runner.keysCalls).toEqual([{ id: worker.id, keys: ["down", "enter"] }]);

    const intRes = await fx.req("POST", `/api/workers/${worker.id}/interrupt`);
    expect(intRes.status).toBe(200);
    expect(fx.runner.interrupts).toEqual([worker.id]);

    // Deleting a live worker without force is rejected (409)
    expect((await fx.req("DELETE", `/api/workers/${worker.id}`)).status).toBe(409);

    // Stop worker
    const stopRes = await fx.req("POST", `/api/workers/${worker.id}/stop`);
    expect(stopRes.status).toBe(200);
    expect((stopRes.json.worker as WorkerRecord).rawState).toBe("finished");

    // includeFinished=false excludes stopped worker
    const liveOnly = await fx.req("GET", "/api/workers?includeFinished=false");
    expect((liveOnly.json.workers as WorkerRecord[]).map((w) => w.id)).toEqual([directWorker.id]);

    // Deleting with removeWorktree=true&force=false refuses dirty worktree (409)
    expect(
      (await fx.req("DELETE", `/api/workers/${worker.id}?removeWorktree=true&force=false`)).status,
    ).toBe(409);

    // Deleting with removeWorktree=true&force=true removes worker and worktree cleanly
    const delRes = await fx.req(
      "DELETE",
      `/api/workers/${worker.id}?removeWorktree=true&force=true`,
    );
    expect(delRes.status).toBe(200);
    expect(delRes.json).toEqual({ removed: true, worktreeRemoved: true });
    expect(existsSync(worker.cwd)).toBe(false);
  });

  test("WebSocket /api/workers/:id/pty enforces auth/origin, rejects unmanaged with 4404, and streams bidirectional PTY without killing worker on close", async () => {
    const fx = createWorkersFixture({ password: "secret-pass" });
    cleanups.push(() => fx.cleanup());

    // Bind a real ephemeral Bun listener and attach Server (just like knowns browser / desktop sidecar)
    const bun = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("booting", { status: 503 }),
    });
    const attached = fx.server.attach(bun);
    cleanups.push(() => {
      attached.stop();
      bun.stop(true);
    });
    const port = bun.port;
    expect(typeof port).toBe("number");

    // Seed one managed live worker and one unmanaged terminal
    const started = await fx.runner.start({
      projectId: fx.gitProject.id,
      agent: "custom",
      mode: "direct",
      cwd: fx.gitProject.dir,
      command: ["sh"],
    });
    fx.runner.seedUnmanaged("t999");

    // 1. Unauthenticated WS upgrade is rejected before upgrade (401)
    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/workers/${started.id}/pty`, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    });
    expect(unauthRes.status).toBe(401);

    // 2. Untrusted Origin is rejected (403)
    const loginRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "secret-pass" }),
    });
    const loginBody = (await loginRes.json()) as { token: string };
    expect(loginRes.status).toBe(200);
    const token = loginBody.token;

    const badOriginRes = await fetch(
      `http://127.0.0.1:${port}/api/workers/${started.id}/pty?token=${token}`,
      {
        headers: {
          Origin: "https://evil.example",
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
        },
      },
    );
    expect(badOriginRes.status).toBe(403);

    // 3. Unmanaged worker closes with 4404
    const unmanagedClose = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/workers/t999/pty?token=${token}`);
      ws.onclose = (ev) => resolve(ev.code);
    });
    expect(unmanagedClose).toBe(4404);

    // 4. Bidirectional PTY round-trip on managed worker
    const received: Array<{ type: string; data?: string; code?: number | null }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/api/workers/${started.id}/pty?token=${token}&cols=100&rows=30`,
      );
      const timeout = setTimeout(() => reject(new Error("WS PTY test timed out")), 5000);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; data?: string };
        received.push(msg);
        if (msg.data === `PTY_WELCOME:${started.id}`) {
          ws.send(JSON.stringify({ type: "resize", cols: 132, rows: 42 }));
          ws.send(JSON.stringify({ type: "input", data: "ls -la\n" }));
          ws.send(JSON.stringify({ type: "keys", keys: ["ctrl+c"] }));
          ws.send("raw-text");
        } else if (msg.data === "ECHO:raw-text") {
          clearTimeout(timeout);
          ws.close();
        }
      };
      ws.onclose = () => {
        clearTimeout(timeout);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("WS error"));
      };
    });

    // Wait a tick for server close handler
    await new Promise((r) => setTimeout(r, 50));

    expect(
      received.some((m) => m.type === "output" && m.data === `PTY_WELCOME:${started.id}`),
    ).toBe(true);
    expect(received.some((m) => m.type === "output" && m.data === "ECHO:ls -la\n")).toBe(true);
    expect(received.some((m) => m.type === "output" && m.data === "ECHO:raw-text")).toBe(true);

    const pty = fx.runner.ptys[0];
    expect(pty).toBeDefined();
    expect(pty?.opts.cols).toBe(100);
    expect(pty?.opts.rows).toBe(30);
    expect(pty?.resizes).toEqual([{ cols: 132, rows: 42 }]);
    expect(pty?.writes).toEqual(["ls -la\n", "raw-text"]);
    expect(pty?.keysSent).toEqual([["ctrl+c"]]);
    expect(pty?.closed).toBe(true);

    // Closing the WebSocket MUST NOT kill the underlying persistent worker!
    const stillLive = await fx.runner.get(started.id);
    expect(stillLive?.rawState).toBe("live");

    // 5. Finished-worker WS replay normalizes LF to CRLF without doubling existing CRLF
    fx.runner.seedWorker(
      {
        id: "t-finished",
        projectId: fx.gitProject.id,
        agent: "custom",
        mode: "direct",
        state: "done",
        rawState: "finished",
        cwd: fx.gitProject.dir,
        command: ["echo", "done"],
        turn: 0,
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        exitCode: 0,
        attachCommand: `HC_SESSION=${fx.runner.session} hc attach t-finished`,
        labels: { "knowns.managed": "true", "knowns.project": fx.gitProject.id },
      },
      "line1\nline2\r\nline3\n",
    );
    const replayMessages: Array<{ type: string; data?: string; code?: number | null }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/workers/t-finished/pty?token=${token}`);
      const timeout = setTimeout(() => reject(new Error("WS finished replay timed out")), 5000);
      ws.onmessage = (ev) => {
        replayMessages.push(JSON.parse(String(ev.data)) as { type: string; data?: string });
      };
      ws.onclose = () => {
        clearTimeout(timeout);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("WS replay error"));
      };
    });
    expect(replayMessages).toEqual([
      { type: "output", data: "line1\r\nline2\r\nline3\r\n" },
      { type: "exit", code: 0 },
    ]);
  });

  test("real HerdrCoreRunner isolated session smoke test (lazy startup, isolation, PTY attach)", async () => {
    const bin = resolveHerdrCoreBinary();
    if (!bin) return; // skip cleanly on machines without herdr-core installed

    // macOS limits Unix domain socket paths to 103 bytes, whereas os.tmpdir() is ~50 bytes.
    const tmpBase = process.platform === "win32" ? tmpdir() : "/tmp";
    const stateDir = mkdtempSync(join(tmpBase, "khc-"));
    const session = `kn-${randomBytes(3).toString("hex")}`;
    const testEnv: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_STATE_HOME: stateDir,
      XDG_RUNTIME_DIR: "",
      HC_SESSION: session,
    };
    delete testEnv.HC_SOCKET;
    delete testEnv.HC_TERMINAL_ID;
    delete testEnv.HC_TERMINAL_SOCKET;

    const runner = new HerdrCoreRunner({
      binaryPath: bin,
      session,
      env: testEnv,
    });

    try {
      // 1. Before starting any worker, session is not running and status/list never boot it
      const before = await runner.status();
      expect(before.available).toBe(true);
      expect(before.running).toBe(false);
      expect(await runner.list()).toEqual([]);

      // 2. Start a managed worker (lazily starts isolated session)
      const w = await runner.start({
        projectId: "proj-iso",
        taskId: "KN-ISO",
        agent: "custom",
        mode: "direct",
        cwd: stateDir,
        command: ["sh", "-c", "echo ISOLATED_READY; cat"],
      });
      expect(w.rawState).toBe("live");
      expect(w.labels["knowns.managed"]).toBe("true");
      expect(w.attachCommand).toBe(`HC_SESSION=${session} hc attach ${w.id}`);

      // 3. Start an UNMANAGED terminal in the same isolated session and confirm strict filtering
      const unmanaged = spawnSync(
        bin,
        [
          "run",
          "--bg",
          "--no-parent",
          "--no-notify",
          "--outlive-parent",
          "--json",
          "--",
          "sh",
          "-c",
          "sleep 30",
        ],
        { env: testEnv, encoding: "utf8" },
      );
      expect(unmanaged.status).toBe(0);
      const unmanagedId = (JSON.parse(unmanaged.stdout) as { address: string }).address;
      expect(await runner.get(unmanagedId)).toBeNull();
      const listed = await runner.list();
      expect(listed.map((x) => x.id)).toEqual([w.id]);

      // 4. PTY attach round-trip + clean detach leaves worker alive
      let ptyOut = "";
      const pty = await runner.attach(
        w.id,
        { cols: 80, rows: 24 },
        {
          onData: (chunk) => {
            ptyOut += chunk;
          },
          onExit: () => {},
          onError: () => {},
        },
      );
      await new Promise((r) => setTimeout(r, 350));
      pty.resize(100, 30);
      pty.write("PTY_PING_123\n");
      await new Promise((r) => setTimeout(r, 350));
      pty.close();
      await new Promise((r) => setTimeout(r, 200));

      expect(ptyOut).toContain("ISOLATED_READY");
      expect(ptyOut).toContain("PTY_PING_123");
      expect((await runner.get(w.id))?.rawState).toBe("live");

      // 5. Stop & remove managed worker
      const stopped = await runner.stop(w.id);
      expect(stopped.rawState).toBe("finished");
      expect(stopped.state).toBe("done");
      expect((await runner.remove(w.id)).removed).toBe(true);
    } finally {
      runner.close();
      spawnSync(bin, ["server", "stop"], { env: testEnv, stdio: "ignore" });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("PUT /api/tasks/{id} auto-starts matching worker on todo -> in-progress without double-triggering", async () => {
    const fx = createWorkersFixture();
    cleanups.push(() => fx.cleanup());

    // Configure a custom profile that never depends on external binaries on PATH
    const prefRes = await fx.req("PATCH", "/api/workers/preferences", {
      body: {
        autoStartOnInProgress: true,
        profiles: [
          {
            id: "auto-custom",
            name: "Auto Custom",
            assignee: "@auto-custom",
            agent: "custom",
            model: "test-model",
            mode: "direct",
            autoApprove: true,
            autoStartOnInProgress: true,
            instructions: "Auto-run instructions",
            customCommand: "echo auto-worker",
          },
        ],
      },
    });
    expect(prefRes.status).toBe(200);

    // Seed two todo tasks assigned to @auto-custom
    const storage = createStorage(fx.gitProject.store);
    const now = new Date().toISOString();
    for (const id of ["KN-AUTO1", "KN-AUTO2"]) {
      await storage.tasks.create({
        id,
        title: `Task ${id}`,
        description: "Test auto-start",
        status: "todo",
        priority: "high",
        assignee: "@auto-custom",
        labels: [],
        acceptanceCriteria: [],
        createdAt: now,
        updatedAt: now,
        archived: false,
        timeSpent: 0,
      });
    }

    // Subscribe to SSE to capture worker:auto-started
    const sseEvents: Array<{ type: string; data: unknown }> = [];
    const origBroadcast = fx.server.sse.broadcast.bind(fx.server.sse);
    fx.server.sse.broadcast = (ev) => {
      sseEvents.push(ev);
      origBroadcast(ev);
    };

    // 1. Transition KN-AUTO1 from todo -> in-progress triggers auto-start
    const moveRes = await fx.req("PUT", "/api/tasks/KN-AUTO1", {
      body: { status: "in-progress" },
    });
    expect(moveRes.status).toBe(200);

    // Wait briefly for fire-and-forget async auto-start to finish
    await new Promise((r) => setTimeout(r, 80));

    expect(fx.runner.startCalls).toBe(1);
    const liveWorkers = await fx.runner.list({ includeFinished: false });
    expect(liveWorkers.length).toBe(1);
    expect(liveWorkers[0]?.taskId).toBe("KN-AUTO1");
    expect(liveWorkers[0]?.projectId).toBe(fx.gitProject.id);
    expect(liveWorkers[0]?.agent).toBe("custom");
    expect(liveWorkers[0]?.model).toBe("test-model");

    const autoStartedEv = sseEvents.find((e) => e.type === "worker:auto-started");
    expect(autoStartedEv?.data).toEqual({
      workerId: liveWorkers[0]?.id,
      taskId: "KN-AUTO1",
      projectId: fx.gitProject.id,
      profileId: "auto-custom",
      profileName: "Auto Custom",
      agent: "custom",
      model: "test-model",
    });

    // 2. Updating an already in-progress task does NOT double-trigger
    const secondPut = await fx.req("PUT", "/api/tasks/KN-AUTO1", {
      body: { title: "Task KN-AUTO1 updated", status: "in-progress" },
    });
    expect(secondPut.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(fx.runner.startCalls).toBe(1);

    // 3. Passing x-knowns-no-autostart: 1 suppresses auto-start on KN-AUTO2
    const suppressedPut = await fx.req("PUT", "/api/tasks/KN-AUTO2", {
      headers: { "x-knowns-no-autostart": "1" },
      body: { status: "in-progress" },
    });
    expect(suppressedPut.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(fx.runner.startCalls).toBe(1);
  });

  test("PUT /api/tasks/{id} auto-starts worker when assignee changes on an already in-progress task without re-triggering on title/notes edits", async () => {
    const fx = createWorkersFixture();
    cleanups.push(() => fx.cleanup());

    // Configure an @antigravity profile backed by custom command so test does not rely on PATH
    const prefRes = await fx.req("PATCH", "/api/workers/preferences", {
      body: {
        autoStartOnInProgress: true,
        profiles: [
          {
            id: "antigravity",
            name: "Antigravity",
            assignee: "@antigravity",
            agent: "custom",
            model: "gemini-4-neon-high",
            mode: "direct",
            autoApprove: true,
            autoStartOnInProgress: true,
            customCommand: "echo antigravity-worker",
          },
        ],
      },
    });
    expect(prefRes.status).toBe(200);

    const storage = createStorage(fx.gitProject.store);
    const now = new Date().toISOString();
    await storage.tasks.create({
      id: "KN-REASSIGN1",
      title: "Already in-progress human task",
      description: "Reassign to @antigravity",
      status: "in-progress",
      priority: "high",
      assignee: "howznguyen",
      labels: [],
      acceptanceCriteria: [],
      createdAt: now,
      updatedAt: now,
      archived: false,
      timeSpent: 0,
    });
    await storage.tasks.create({
      id: "KN-REASSIGN2",
      title: "Already in-progress unassigned task",
      description: "Assign to @antigravity",
      status: "in-progress",
      priority: "medium",
      labels: [],
      acceptanceCriteria: [],
      createdAt: now,
      updatedAt: now,
      archived: false,
      timeSpent: 0,
    });

    // 1. Updating assignee from "howznguyen" -> "@antigravity" on an already in-progress task auto-starts once
    const assignRes = await fx.req("PUT", "/api/tasks/KN-REASSIGN1", {
      body: { assignee: "@antigravity" },
    });
    expect(assignRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));

    expect(fx.runner.startCalls).toBe(1);
    const live1 = await fx.runner.list({ includeFinished: false });
    expect(live1.length).toBe(1);
    expect(live1[0]?.taskId).toBe("KN-REASSIGN1");

    // 2. Updating title / implementationNotes on that same in-progress task without changing assignee does NOT trigger
    const editRes = await fx.req("PUT", "/api/tasks/KN-REASSIGN1", {
      body: {
        title: "Already in-progress human task (updated)",
        implementationNotes: "Added some notes",
      },
    });
    expect(editRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(fx.runner.startCalls).toBe(1);

    // 3. Updating assignee to same handle in different casing/prefix ("Antigravity") does NOT trigger
    const sameHandleRes = await fx.req("PUT", "/api/tasks/KN-REASSIGN1", {
      body: { assignee: "Antigravity" },
    });
    expect(sameHandleRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(fx.runner.startCalls).toBe(1);

    // 4. Updating unassigned -> "@antigravity" on an already in-progress task also auto-starts once
    const assignUnassignedRes = await fx.req("PUT", "/api/tasks/KN-REASSIGN2", {
      body: { assignee: "@antigravity" },
    });
    expect(assignUnassignedRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect(fx.runner.startCalls).toBe(2);
    const live2 = await fx.runner.list({ includeFinished: false });
    expect(live2.map((w) => w.taskId).sort()).toEqual(["KN-REASSIGN1", "KN-REASSIGN2"]);
  });

  test("PUT /api/tasks/{id} auto-stops live worker on in-progress -> done and respects x-knowns-no-autostop: 1", async () => {
    const fx = createWorkersFixture();
    cleanups.push(() => fx.cleanup());

    const storage = createStorage(fx.gitProject.store);
    const now = new Date().toISOString();
    for (const id of ["KN-STOP1", "KN-STOP2"]) {
      await storage.tasks.create({
        id,
        title: `Task ${id}`,
        description: "Test auto-stop",
        status: "in-progress",
        priority: "high",
        labels: [],
        acceptanceCriteria: [],
        createdAt: now,
        updatedAt: now,
        archived: false,
        timeSpent: 0,
      });
    }

    // Start one live worker for KN-STOP1, one for KN-STOP2, and one for another project with same task ID
    const w1 = await fx.runner.start({
      projectId: fx.gitProject.id,
      taskId: "KN-STOP1",
      agent: "claude",
      model: "claude-sonnet-4-6",
      mode: "direct",
      cwd: fx.gitProject.dir,
      command: ["echo", "stop1"],
    });
    const w2 = await fx.runner.start({
      projectId: fx.gitProject.id,
      taskId: "KN-STOP2",
      agent: "codex",
      mode: "direct",
      cwd: fx.gitProject.dir,
      command: ["echo", "stop2"],
    });
    const otherProjWorker = await fx.runner.start({
      projectId: fx.nonGitProject.id,
      taskId: "KN-STOP1",
      agent: "agy",
      mode: "direct",
      cwd: fx.nonGitProject.dir,
      command: ["echo", "other-proj"],
    });

    const sseEvents: Array<{ type: string; data: unknown }> = [];
    const origBroadcast = fx.server.sse.broadcast.bind(fx.server.sse);
    fx.server.sse.broadcast = (ev) => {
      sseEvents.push(ev);
      origBroadcast(ev);
    };

    // 1. Transition KN-STOP1 from in-progress -> done auto-stops w1 and emits SSE
    const doneRes = await fx.req("PUT", "/api/tasks/KN-STOP1", {
      body: { status: "done" },
    });
    expect(doneRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));

    expect((await fx.runner.get(w1.id))?.rawState).toBe("finished");
    expect((await fx.runner.get(w2.id))?.rawState).toBe("live");
    expect((await fx.runner.get(otherProjWorker.id))?.rawState).toBe("live");

    const autoStoppedEv = sseEvents.find((e) => e.type === "worker:auto-stopped");
    expect(autoStoppedEv?.data).toEqual({
      workerId: w1.id,
      taskId: "KN-STOP1",
      projectId: fx.gitProject.id,
      agent: "claude",
      model: "claude-sonnet-4-6",
    });

    // 2. Passing x-knowns-no-autostop: 1 skips stopping w2 when KN-STOP2 moves to done
    const skippedRes = await fx.req("PUT", "/api/tasks/KN-STOP2", {
      headers: { "x-knowns-no-autostop": "1" },
      body: { status: "done" },
    });
    expect(skippedRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));

    expect((await fx.runner.get(w2.id))?.rawState).toBe("live");
  });
});

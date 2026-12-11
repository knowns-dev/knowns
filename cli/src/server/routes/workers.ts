// Local Worker Runner HTTP routes (/api/workers/*).
import { dirname, join } from "node:path";
import type { Storage } from "../../storage/adapters.ts";
import {
  getWorkerPrefs,
  mergeUserPrefs,
  type NormalizedWorkerPrefs,
  UserPrefsStore,
  type WorkerExecutionMode,
} from "../../storage/stores/user-prefs-store.ts";
import {
  buildAgentCommand,
  computeWorkerCounts,
  createWorkerWorktree,
  detectWorkerAgents,
  getGitDiffSummary,
  getGitRepoRoot,
  isGitRepo,
  isWorktreeDirty,
  removeWorkerWorktree,
  VALID_WORKER_AGENT_IDS,
  type WorkerAgentId,
  WorkerError,
  type WorkerRecord,
} from "../../workers/index.ts";
import { type App, storageFor } from "../app.ts";
import { errMessage, jsonResponse, type Router, respondError } from "../http.ts";
import { readMap } from "./support.ts";

function parseBoolFlag(raw: string, defaultValue: boolean): boolean {
  const v = raw.trim().toLowerCase();
  if (v === "") return defaultValue;
  return v === "true" || v === "1";
}

function parseCsvSet(raw: string): Set<string> | undefined {
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
  return parts.length > 0 ? new Set(parts) : undefined;
}

function handleWorkerError(e: unknown): Response {
  if (e instanceof WorkerError) {
    return respondError(e.statusCode, e.message);
  }
  return respondError(500, errMessage(e));
}

function buildInitialPrompt(
  storage: Storage,
  opts: { taskId?: string; specPath?: string; prompt?: string },
): string {
  const sections: string[] = [];

  if (opts.taskId) {
    try {
      const task = storage.tasks.get(opts.taskId);
      const lines = [`Task: ${task.id} — ${task.title}`];
      if (task.description?.trim()) {
        lines.push(`Description: ${task.description.trim()}`);
      }
      if (task.acceptanceCriteria && task.acceptanceCriteria.length > 0) {
        lines.push("Acceptance Criteria:");
        for (const ac of task.acceptanceCriteria) {
          lines.push(`- [${ac.completed ? "x" : " "}] ${ac.text}`);
        }
      }
      if (task.spec) {
        lines.push(`Linked Spec: @doc/${task.spec}`);
      }
      sections.push(lines.join("\n"));
    } catch {
      sections.push(`Task: ${opts.taskId}`);
    }
  }

  if (opts.specPath) {
    const cleanPath = opts.specPath.replace(/^@doc\//, "").replace(/^\/+/, "");
    try {
      const doc = storage.docs.get(cleanPath);
      const lines = [`Spec: @doc/${doc.path} (${doc.title})`];
      if (doc.description?.trim()) {
        lines.push(`Summary: ${doc.description.trim()}`);
      }
      sections.push(lines.join("\n"));
    } catch {
      sections.push(`Spec: @doc/${cleanPath}`);
    }
  }

  if (opts.prompt?.trim()) {
    sections.push(opts.prompt.trim());
  }

  return sections.join("\n\n").trim();
}

function stateSortOrder(state: WorkerRecord["state"]): number {
  switch (state) {
    case "waiting_approval":
      return 0;
    case "running":
      return 1;
    case "idle":
      return 2;
    case "error":
      return 3;
    case "done":
      return 4;
  }
}

export function registerWorkers(r: Router, app: App): { cleanup: () => void } {
  const prefsStore = new UserPrefsStore(
    app.registry ? join(dirname(app.registry.filePath), "preferences.json") : undefined,
  );
  const runner = app.workerRunner;

  let unsubEvents: (() => void) | undefined;
  let eventTimer: ReturnType<typeof setTimeout> | undefined;

  const broadcastUpdated = (data: Record<string, unknown>): void => {
    app.sse.broadcast({ type: "workers:updated", data });
  };

  /**
   * Starts the runner's event stream lazily (only after a worker has been started).
   * Coalesces rapid burst events into a single `workers:updated` SSE broadcast.
   */
  const ensureEventSubscription = (): void => {
    if (unsubEvents) return;
    unsubEvents = runner.subscribeEvents((ev) => {
      if (eventTimer) return;
      eventTimer = setTimeout(() => {
        eventTimer = undefined;
        broadcastUpdated({
          reason: ev.type,
          ...(ev.workerId ? { workerId: ev.workerId } : {}),
        });
      }, 150);
      eventTimer.unref();
    });
  };

  const loadWorkerPrefs = (): NormalizedWorkerPrefs => {
    try {
      return getWorkerPrefs(prefsStore.load());
    } catch {
      return { onboardingCompleted: false, defaultExecutionMode: "worktree" };
    }
  };

  // GET /api/workers/status — NEVER spawns herdr-core!
  r.get("/api/workers/status", async () => {
    try {
      const status = await runner.status();
      const preferences = loadWorkerPrefs();
      return jsonResponse(200, {
        ...status,
        preferences,
      });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // GET /api/workers/agents
  r.get("/api/workers/agents", () => {
    const agents = detectWorkerAgents();
    return jsonResponse(200, { agents });
  });

  // PATCH /api/workers/preferences
  r.patch("/api/workers/preferences", async (c) => {
    const m = await readMap(c);
    if (!m.ok) return m.res;
    const body = m.v;

    if ("onboardingCompleted" in body && typeof body.onboardingCompleted !== "boolean") {
      return respondError(400, "onboardingCompleted must be a boolean");
    }
    if (
      "defaultExecutionMode" in body &&
      body.defaultExecutionMode !== "worktree" &&
      body.defaultExecutionMode !== "direct"
    ) {
      return respondError(400, 'defaultExecutionMode must be "worktree" or "direct"');
    }
    if (
      "defaultAgent" in body &&
      body.defaultAgent !== null &&
      typeof body.defaultAgent !== "string"
    ) {
      return respondError(400, "defaultAgent must be a string or null");
    }
    if (
      "worktreeBaseDir" in body &&
      body.worktreeBaseDir !== null &&
      typeof body.worktreeBaseDir !== "string"
    ) {
      return respondError(400, "worktreeBaseDir must be a string or null");
    }

    let loaded: ReturnType<UserPrefsStore["load"]>;
    try {
      loaded = prefsStore.load();
    } catch (e) {
      return respondError(500, `load user prefs: ${errMessage(e)}`);
    }

    const updated = mergeUserPrefs(loaded, { workers: body });
    try {
      prefsStore.save(updated);
    } catch (e) {
      return respondError(500, errMessage(e));
    }

    const preferences = getWorkerPrefs(updated);
    broadcastUpdated({ reason: "preferences", preferences });
    return jsonResponse(200, { preferences });
  });

  // GET /api/workers — NEVER spawns herdr-core if unavailable/stopped!
  r.get("/api/workers", async (c) => {
    try {
      const projectFilter = c.query("project").trim();
      const taskFilter = c.query("task").trim();
      const stateFilter = parseCsvSet(c.query("state"));
      const includeFinished = parseBoolFlag(c.query("includeFinished"), true);

      const all = await runner.list({ includeFinished });
      const filtered = all.filter((w) => {
        if (!includeFinished && w.rawState === "finished") return false;
        if (projectFilter !== "" && w.projectId !== projectFilter) return false;
        if (taskFilter !== "" && w.taskId !== taskFilter) return false;
        if (stateFilter && !stateFilter.has(w.state.toLowerCase())) return false;
        return true;
      });

      filtered.sort((a, b) => {
        const sd = stateSortOrder(a.state) - stateSortOrder(b.state);
        if (sd !== 0) return sd;
        const td = Date.parse(b.createdAt) - Date.parse(a.createdAt);
        return td !== 0 ? td : a.id.localeCompare(b.id);
      });

      return jsonResponse(200, {
        workers: filtered,
        counts: computeWorkerCounts(filtered),
      });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // POST /api/workers — starts a managed worker (lazily boots herdr-core if needed)
  r.post("/api/workers", async (c) => {
    const m = await readMap(c);
    if (!m.ok) return m.res;
    const body = m.v;

    const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
    if (projectId === "") {
      return respondError(400, "projectId is required");
    }

    const store = app.manager.getStoreForProject(projectId);
    if (!store) {
      return respondError(404, "project not found");
    }

    const rawAgent = typeof body.agent === "string" ? body.agent.trim().toLowerCase() : "";
    if (!VALID_WORKER_AGENT_IDS.has(rawAgent)) {
      return respondError(400, "agent must be one of claude, codex, agy, or custom");
    }
    const agent = rawAgent as WorkerAgentId;

    const taskId =
      typeof body.taskId === "string" && body.taskId.trim() !== "" ? body.taskId.trim() : undefined;
    const specPath =
      typeof body.specPath === "string" && body.specPath.trim() !== ""
        ? body.specPath.trim()
        : undefined;
    const rawPrompt = typeof body.prompt === "string" ? body.prompt : undefined;

    let requestedMode: WorkerExecutionMode;
    if (body.mode !== undefined) {
      if (body.mode !== "worktree" && body.mode !== "direct") {
        return respondError(400, 'mode must be "worktree" or "direct"');
      }
      requestedMode = body.mode;
    } else {
      requestedMode = loadWorkerPrefs().defaultExecutionMode;
    }

    let customCommand: string | string[] | undefined;
    if (agent === "custom") {
      if (typeof body.customCommand === "string" && body.customCommand.trim() !== "") {
        customCommand = body.customCommand;
      } else if (
        Array.isArray(body.customCommand) &&
        body.customCommand.every((v) => typeof v === "string") &&
        body.customCommand.length > 0
      ) {
        customCommand = body.customCommand as string[];
      } else {
        return respondError(400, "customCommand is required when agent is custom");
      }
    }

    const storage = storageFor(store);
    let projectName: string | undefined;
    try {
      projectName = storage.config.load().name?.trim() || undefined;
    } catch {
      projectName = undefined;
    }

    const combinedPrompt = buildInitialPrompt(storage, {
      taskId,
      specPath,
      prompt: rawPrompt,
    });

    let command: string[];
    try {
      command = buildAgentCommand(agent, {
        prompt: combinedPrompt || undefined,
        customCommand,
      });
    } catch (e) {
      return respondError(400, errMessage(e));
    }

    const projectRoot = store.projectRoot;
    let cwd = projectRoot;
    let effectiveMode: WorkerExecutionMode = "direct";
    let branch: string | undefined;
    let repoRoot: string | undefined;

    if (requestedMode === "worktree" && isGitRepo(projectRoot)) {
      const prefs = loadWorkerPrefs();
      const gitRoot = getGitRepoRoot(projectRoot) ?? projectRoot;
      try {
        const wt = createWorkerWorktree({
          repoRoot: gitRoot,
          projectId,
          taskId,
          worktreeBaseDir: prefs.worktreeBaseDir,
        });
        cwd = wt.cwd;
        branch = wt.branch;
        repoRoot = wt.repoRoot;
        effectiveMode = "worktree";
      } catch (e) {
        return handleWorkerError(e);
      }
    }

    try {
      const worker = await runner.start({
        projectId,
        projectName,
        taskId,
        specPath,
        agent,
        mode: effectiveMode,
        cwd,
        repoRoot,
        branch,
        command,
      });
      ensureEventSubscription();
      broadcastUpdated({ reason: "started", workerId: worker.id, projectId });
      return jsonResponse(201, { worker });
    } catch (e) {
      // Best-effort cleanup of newly created worktree if spawning the worker failed.
      if (effectiveMode === "worktree" && repoRoot) {
        try {
          removeWorkerWorktree({ repoRoot, worktreePath: cwd, branch, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
      return handleWorkerError(e);
    }
  });

  // GET /api/workers/{id}
  r.get("/api/workers/{id}", async (c) => {
    const id = (c.params.id ?? "").trim();
    if (id === "") return respondError(400, "worker id is required");

    try {
      const worker = await runner.get(id);
      if (!worker) return respondError(404, "worker not found");

      const linesParam = Number.parseInt(c.query("lines"), 10);
      const lines = Number.isFinite(linesParam) && linesParam >= 0 ? linesParam : 200;
      let output = "";
      try {
        const readRes = await runner.read(id, lines);
        output = readRes.text;
      } catch {
        output = "";
      }

      const diffSummary = getGitDiffSummary(worker.cwd);
      const enrichedWorker: WorkerRecord = diffSummary ? { ...worker, diffSummary } : worker;
      return jsonResponse(200, {
        worker: enrichedWorker,
        output,
        ...(diffSummary ? { diffSummary } : {}),
      });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // POST /api/workers/{id}/send
  r.post("/api/workers/{id}/send", async (c) => {
    const id = (c.params.id ?? "").trim();
    if (id === "") return respondError(400, "worker id is required");
    const m = await readMap(c);
    if (!m.ok) return m.res;
    const text = typeof m.v.text === "string" ? m.v.text : "";
    if (text === "") return respondError(400, "text is required");

    try {
      const result = await runner.send(id, text);
      broadcastUpdated({ reason: "send", workerId: id });
      return jsonResponse(200, { ok: true, ...result });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // POST /api/workers/{id}/keys
  r.post("/api/workers/{id}/keys", async (c) => {
    const id = (c.params.id ?? "").trim();
    if (id === "") return respondError(400, "worker id is required");
    const m = await readMap(c);
    if (!m.ok) return m.res;
    if (
      !Array.isArray(m.v.keys) ||
      m.v.keys.length === 0 ||
      !m.v.keys.every((k) => typeof k === "string" && k.trim() !== "")
    ) {
      return respondError(400, "keys must be a non-empty array of strings");
    }

    try {
      const result = await runner.keys(id, m.v.keys as string[]);
      broadcastUpdated({ reason: "keys", workerId: id });
      return jsonResponse(200, { ok: true, ...result });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // POST /api/workers/{id}/interrupt
  r.post("/api/workers/{id}/interrupt", async (c) => {
    const id = (c.params.id ?? "").trim();
    if (id === "") return respondError(400, "worker id is required");

    try {
      const result = await runner.interrupt(id);
      broadcastUpdated({ reason: "interrupt", workerId: id });
      return jsonResponse(200, { ok: true, ...result });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // POST /api/workers/{id}/stop
  r.post("/api/workers/{id}/stop", async (c) => {
    const id = (c.params.id ?? "").trim();
    if (id === "") return respondError(400, "worker id is required");

    try {
      const worker = await runner.stop(id);
      broadcastUpdated({ reason: "stopped", workerId: id });
      return jsonResponse(200, { worker });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // DELETE /api/workers/{id}?removeWorktree=true&force=false
  r.delete("/api/workers/{id}", async (c) => {
    const id = (c.params.id ?? "").trim();
    if (id === "") return respondError(400, "worker id is required");
    const removeWorktree = parseBoolFlag(c.query("removeWorktree"), false);
    const force = parseBoolFlag(c.query("force"), false);

    try {
      const worker = await runner.get(id);
      if (!worker) return respondError(404, "worker not found");

      if (worker.rawState === "live" && !force) {
        return respondError(409, "worker is still running; stop it first or pass force=true");
      }

      if (removeWorktree && worker.mode === "worktree" && worker.repoRoot && !force) {
        if (isWorktreeDirty(worker.cwd)) {
          return respondError(
            409,
            "worktree has uncommitted changes; pass force=true to remove it",
          );
        }
      }

      if (worker.rawState === "live" && force) {
        await runner.stop(id);
      }

      await runner.remove(id);

      let worktreeRemoved = false;
      if (removeWorktree && worker.mode === "worktree" && worker.repoRoot) {
        const res = removeWorkerWorktree({
          repoRoot: worker.repoRoot,
          worktreePath: worker.cwd,
          branch: worker.branch,
          force,
        });
        worktreeRemoved = res.removed;
      }

      broadcastUpdated({ reason: "removed", workerId: id });
      return jsonResponse(200, { removed: true, worktreeRemoved });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  return {
    cleanup() {
      if (eventTimer) {
        clearTimeout(eventTimer);
        eventTimer = undefined;
      }
      unsubEvents?.();
      unsubEvents = undefined;
    },
  };
}

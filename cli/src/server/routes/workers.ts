// Local Worker Runner HTTP routes (/api/workers/*).
import { dirname, join } from "node:path";
import {
  getWorkerPrefs,
  mergeUserPrefs,
  type NormalizedWorkerPrefs,
  normalizeWorkerAssignee,
  UserPrefsStore,
} from "../../storage/stores/user-prefs-store.ts";
import {
  computeWorkerCounts,
  detectWorkerAgents,
  filterAndSortWorkers,
  getWorkerDetail,
  loadWorkerPreferences,
  removeProjectWorker,
  startProjectWorker,
  VALID_WORKER_AGENT_IDS,
  WorkerError,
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

  const loadWorkerPrefs = (): NormalizedWorkerPrefs => loadWorkerPreferences(prefsStore);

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
      "defaultModels" in body &&
      body.defaultModels !== null &&
      (typeof body.defaultModels !== "object" || Array.isArray(body.defaultModels))
    ) {
      return respondError(400, "defaultModels must be an object or null");
    }
    if ("autoApprove" in body && typeof body.autoApprove !== "boolean") {
      return respondError(400, "autoApprove must be a boolean");
    }
    if (
      "worktreeBaseDir" in body &&
      body.worktreeBaseDir !== null &&
      typeof body.worktreeBaseDir !== "string"
    ) {
      return respondError(400, "worktreeBaseDir must be a string or null");
    }
    if ("autoStartOnInProgress" in body && typeof body.autoStartOnInProgress !== "boolean") {
      return respondError(400, "autoStartOnInProgress must be a boolean");
    }
    if ("autoStopOnDone" in body && typeof body.autoStopOnDone !== "boolean") {
      return respondError(400, "autoStopOnDone must be a boolean");
    }
    if ("profiles" in body && body.profiles !== null) {
      if (!Array.isArray(body.profiles)) {
        return respondError(400, "profiles must be an array or null");
      }
      const seenIds = new Set<string>();
      for (let i = 0; i < body.profiles.length; i++) {
        const raw = body.profiles[i];
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          return respondError(400, `profiles[${i}] must be an object`);
        }
        const p = raw as Record<string, unknown>;
        const id = typeof p.id === "string" ? p.id.trim() : "";
        if (id === "") return respondError(400, `profiles[${i}].id is required`);
        if (seenIds.has(id)) return respondError(400, `profiles[${i}].id "${id}" is duplicated`);
        seenIds.add(id);

        if (typeof p.name !== "string" || p.name.trim() === "") {
          return respondError(400, `profiles[${i}].name is required`);
        }
        if (normalizeWorkerAssignee(p.assignee) === undefined) {
          return respondError(400, `profiles[${i}].assignee is required`);
        }
        const agent = typeof p.agent === "string" ? p.agent.trim().toLowerCase() : "";
        if (!VALID_WORKER_AGENT_IDS.has(agent)) {
          return respondError(
            400,
            `profiles[${i}].agent must be one of ${[...VALID_WORKER_AGENT_IDS].join(", ")}`,
          );
        }
        if (
          "model" in p &&
          p.model !== undefined &&
          p.model !== null &&
          typeof p.model !== "string"
        ) {
          return respondError(400, `profiles[${i}].model must be a string`);
        }
        if (
          "mode" in p &&
          p.mode !== undefined &&
          p.mode !== null &&
          p.mode !== "worktree" &&
          p.mode !== "direct"
        ) {
          return respondError(400, `profiles[${i}].mode must be "worktree" or "direct"`);
        }
        if (
          "autoApprove" in p &&
          p.autoApprove !== undefined &&
          typeof p.autoApprove !== "boolean"
        ) {
          return respondError(400, `profiles[${i}].autoApprove must be a boolean`);
        }
        if (
          "autoStartOnInProgress" in p &&
          p.autoStartOnInProgress !== undefined &&
          typeof p.autoStartOnInProgress !== "boolean"
        ) {
          return respondError(400, `profiles[${i}].autoStartOnInProgress must be a boolean`);
        }
        if (
          "instructions" in p &&
          p.instructions !== undefined &&
          p.instructions !== null &&
          typeof p.instructions !== "string"
        ) {
          return respondError(400, `profiles[${i}].instructions must be a string`);
        }
        if (
          "customCommand" in p &&
          p.customCommand !== undefined &&
          p.customCommand !== null &&
          typeof p.customCommand !== "string"
        ) {
          return respondError(400, `profiles[${i}].customCommand must be a string`);
        }
      }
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
      if (all.some((w) => w.rawState === "live")) {
        ensureEventSubscription();
      }
      const filtered = filterAndSortWorkers(all, {
        includeFinished,
        projectId: projectFilter,
        taskId: taskFilter,
        states: stateFilter,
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

    const rawAgent = typeof body.agent === "string" ? body.agent : "";
    const taskId =
      typeof body.taskId === "string" && body.taskId.trim() !== "" ? body.taskId.trim() : undefined;
    const specPath =
      typeof body.specPath === "string" && body.specPath.trim() !== ""
        ? body.specPath.trim()
        : undefined;
    const rawPrompt = typeof body.prompt === "string" ? body.prompt : undefined;
    const requestedModel =
      typeof body.model === "string" && body.model.trim() !== "" ? body.model.trim() : undefined;
    const requestedAutoApprove =
      typeof body.autoApprove === "boolean" ? body.autoApprove : undefined;
    const assignTask = typeof body.assignTask === "boolean" ? body.assignTask : undefined;

    if (body.mode !== undefined && body.mode !== "worktree" && body.mode !== "direct") {
      return respondError(400, 'mode must be "worktree" or "direct"');
    }

    const customCommand =
      typeof body.customCommand === "string" ||
      (Array.isArray(body.customCommand) && body.customCommand.every((v) => typeof v === "string"))
        ? (body.customCommand as string | string[])
        : undefined;

    try {
      const result = await startProjectWorker({
        runner,
        storage: storageFor(store),
        projectId,
        projectRoot: store.projectRoot,
        agent: rawAgent,
        requireExplicitAgent: true,
        taskId,
        specPath,
        prompt: rawPrompt,
        model: requestedModel,
        mode: typeof body.mode === "string" ? body.mode : undefined,
        autoApprove: requestedAutoApprove,
        assignTask,
        customCommand,
        prefsStore,
      });
      ensureEventSubscription();
      broadcastUpdated({ reason: "started", workerId: result.worker.id, projectId });
      if (result.taskAssignment?.assigned) {
        app.sse.broadcast({
          type: "refresh",
          data: { reason: "worker-task-assigned", taskId, projectId },
        });
      }
      return jsonResponse(201, {
        worker: result.worker,
        ...(result.taskAssignment ? { taskAssignment: result.taskAssignment } : {}),
      });
    } catch (e) {
      return handleWorkerError(e);
    }
  });

  // GET /api/workers/{id}
  r.get("/api/workers/{id}", async (c) => {
    const id = (c.params.id ?? "").trim();
    if (id === "") return respondError(400, "worker id is required");

    try {
      const linesParam = Number.parseInt(c.query("lines"), 10);
      const lines = Number.isFinite(linesParam) && linesParam >= 0 ? linesParam : 200;
      const detail = await getWorkerDetail(runner, id, lines);
      return jsonResponse(200, detail);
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
      const result = await removeProjectWorker(runner, id, { removeWorktree, force });
      broadcastUpdated({ reason: "removed", workerId: id });
      return jsonResponse(200, result);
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

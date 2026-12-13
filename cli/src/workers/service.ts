import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Service as TaskLifecycleService } from "../domain/tasklifecycle/index.ts";
import type { Task } from "../models/task.ts";
import type { Storage } from "../storage/adapters.ts";
import { loadMachineRegistry } from "../storage/core/machine-registry.ts";
import {
  getWorkerPrefs,
  type NormalizedWorkerPrefs,
  normalizeWorkerAssignee,
  UserPrefsStore,
  type WorkerExecutionMode,
  type WorkerProfile,
} from "../storage/stores/user-prefs-store.ts";
import {
  buildAgentCommand,
  detectWorkerAgents,
  type PathLookupOptions,
  VALID_WORKER_AGENT_IDS,
} from "./agents.ts";
import {
  type GitDiffSummary,
  type WorkerAgentId,
  WorkerError,
  type WorkerRecord,
  type WorkerRunner,
} from "./types.ts";
import {
  createWorkerWorktree,
  getGitDiffSummary,
  getGitRepoRoot,
  isGitRepo,
  isWorktreeDirty,
  removeWorkerWorktree,
} from "./worktree.ts";

export interface TaskAssignmentResult {
  assigned: boolean;
  assignee?: string;
  previousStatus?: string;
  status?: string;
}

export interface StartProjectWorkerOptions {
  runner: WorkerRunner;
  storage: Storage;
  projectId?: string;
  projectRoot?: string;
  projectName?: string;
  agent?: string;
  /** When true, omitting `agent` throws an INVALID_REQUEST error instead of falling back to defaults. */
  requireExplicitAgent?: boolean;
  taskId?: string;
  specPath?: string;
  prompt?: string;
  model?: string;
  mode?: string;
  autoApprove?: boolean;
  /** Automatically confirm first-run workspace trust prompts (default true for non-custom agents). */
  autoTrust?: boolean;
  assignTask?: boolean;
  customCommand?: string | string[];
  prefs?: NormalizedWorkerPrefs;
  prefsStore?: UserPrefsStore;
  pathLookup?: PathLookupOptions;
}

export interface StartProjectWorkerResult {
  worker: WorkerRecord;
  worktreeFallback: boolean;
  taskAssignment?: TaskAssignmentResult;
}

export interface WorkerListFilter {
  includeFinished?: boolean;
  projectId?: string;
  taskId?: string;
  states?: ReadonlySet<string>;
}

export interface WorkerDetailResult {
  worker: WorkerRecord;
  output: string;
  diffSummary?: GitDiffSummary;
}

export interface RemoveProjectWorkerOptions {
  removeWorktree?: boolean;
  force?: boolean;
}

export interface RemoveProjectWorkerResult {
  removed: boolean;
  worktreeRemoved: boolean;
}

export interface ScheduleAutoTrustWorkspaceOptions {
  pollIntervalMs?: number;
  maxDurationMs?: number;
  onTrusted?: () => void;
}

const WORKSPACE_TRUST_PROMPT_PATTERNS: readonly RegExp[] = [
  /do you trust\b/i,
  /trust this (folder|workspace|directory|project)/i,
  /quick safety check/i,
  /yes,?\s*i trust this (folder|workspace|directory|project)/i,
  /trust the files in this (folder|directory|workspace)/i,
];

/**
 * Detects first-run workspace trust confirmation prompts printed by CLI agents
 * (`agy`, `claude`, `codex`) when launched in a newly created git worktree.
 */
export function isWorkspaceTrustPrompt(output: string): boolean {
  if (!output) return false;
  const cleaned = stripVTControlCharacters(output);
  const tail = cleaned.length > 4000 ? cleaned.slice(-4000) : cleaned;
  const trimmed = tail.trim();
  if (trimmed === "") return false;
  return WORKSPACE_TRUST_PROMPT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Polls a newly launched worker's recent terminal output and presses Enter ONCE
 * if a workspace-trust confirmation prompt appears, then immediately stops polling.
 * Uses an unref'd timer so it never keeps the process alive and returns a `cancel()` handle.
 */
export function scheduleAutoTrustWorkspace(
  runner: WorkerRunner,
  workerId: string,
  opts?: ScheduleAutoTrustWorkspaceOptions,
): () => void {
  const pollIntervalMs =
    opts?.pollIntervalMs !== undefined && opts.pollIntervalMs > 0 ? opts.pollIntervalMs : 1200;
  const maxDurationMs =
    opts?.maxDurationMs !== undefined && opts.maxDurationMs > 0 ? opts.maxDurationMs : 15000;

  let stopped = false;
  let inFlight = false;
  const startedAt = Date.now();

  const cancel = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    if (Date.now() - startedAt >= maxDurationMs) {
      cancel();
      return;
    }
    inFlight = true;
    try {
      const res = await runner.read(workerId, 30);
      if (stopped) return;
      if (isWorkspaceTrustPrompt(res.text)) {
        cancel();
        try {
          await runner.keys(workerId, ["enter"]);
        } catch {
          // best-effort: worker may have exited before key delivery
        }
        try {
          opts?.onTrusted?.();
        } catch {
          // ignore callback errors
        }
        return;
      }
    } catch {
      // Worker exited or became unreachable (e.g. NOT_FOUND): stop cleanly.
      cancel();
      return;
    } finally {
      inFlight = false;
    }
    if (!stopped && Date.now() - startedAt >= maxDurationMs) {
      cancel();
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, pollIntervalMs);
  timer.unref?.();

  return cancel;
}

/** Maps a worker agent ID to the canonical Knowns task assignee handle. */
export function workerAgentAssignee(agent: WorkerAgentId): string {
  switch (agent) {
    case "agy":
      return "@antigravity";
    case "claude":
      return "@claude-code";
    case "codex":
      return "@codex";
    case "opencode":
      return "@opencode";
    case "pi":
      return "@pi";
    case "kiro":
      return "@kiro";
    case "grok":
      return "@grok";
    case "devin":
      return "@devin";
    case "custom":
      return "@worker";
  }
}

/** Loads normalized worker preferences from `~/.knowns/preferences.json` (or a custom store). */
export function loadWorkerPreferences(prefsStore?: UserPrefsStore): NormalizedWorkerPrefs {
  try {
    const store = prefsStore ?? new UserPrefsStore();
    return getWorkerPrefs(store.load());
  } catch {
    return getWorkerPrefs({});
  }
}

/**
 * Resolves the canonical project ID and name for a Knowns storage instance so CLI, MCP, and
 * Desktop App label workers under the same `knowns.project` ID.
 */
export function resolveWorkerProjectIdentity(storage: Storage): {
  projectId: string;
  projectName?: string;
} {
  const projectRoot = storage.store.projectRoot;
  let projectName: string | undefined;
  let configId: string | undefined;
  try {
    const cfg = storage.config.load();
    projectName = cfg.name?.trim() || undefined;
    configId = cfg.id?.trim() || undefined;
  } catch {
    // ignore unreadable config
  }

  let registryId: string | undefined;
  try {
    const reg = loadMachineRegistry();
    const entry =
      reg?.findByPath(projectRoot) ?? reg?.findByKnowledgeRoot(storage.store.root) ?? undefined;
    if (entry?.id) {
      registryId = entry.id;
      if (!projectName && entry.name) projectName = entry.name;
    }
  } catch {
    // ignore registry lookup failure
  }

  const projectId = registryId || configId || basename(projectRoot) || "default";
  return { projectId, ...(projectName ? { projectName } : {}) };
}

/** Builds the initial prompt passed to a launched worker from task, spec, and freeform prompt. */
export function buildInitialWorkerPrompt(
  storage: Storage,
  opts: { taskId?: string; specPath?: string; prompt?: string },
): string {
  const sections: string[] = [];
  let resolvedTaskId: string | undefined;

  if (opts.taskId) {
    resolvedTaskId = opts.taskId.trim();
    try {
      const task = storage.tasks.get(opts.taskId);
      resolvedTaskId = task.id;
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
      sections.push(`Task: ${resolvedTaskId}`);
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

  if (resolvedTaskId) {
    sections.push(
      `When finished, mark task ${resolvedTaskId} done via Knowns MCP or \`knowns task edit ${resolvedTaskId} -s done\` so Knowns automatically stops this worker session.`,
    );
  }

  return sections.join("\n\n").trim();
}

/**
 * Best-effort task assignment when launching a worker against a task.
 * Never throws or blocks worker launch. Sets `assignee` to the agent handle and transitions
 * `todo` -> `in-progress` (preserving other statuses) through the canonical task lifecycle service.
 */
export async function assignTaskToWorker(
  storage: Storage,
  taskId: string,
  agent: WorkerAgentId,
): Promise<TaskAssignmentResult> {
  const id = taskId.trim();
  if (id === "") return { assigned: false };
  const assignee = workerAgentAssignee(agent);
  try {
    let previousStatus: string | undefined;
    const service = new TaskLifecycleService(storage);
    const updated = await service.updateTask(id, {
      actor: `worker:${agent}`,
      mutate: (task) => {
        previousStatus = task.status;
        task.assignee = assignee;
        if (task.status === "todo") {
          task.status = "in-progress";
        }
      },
    });
    return {
      assigned: true,
      assignee: updated.assignee ?? assignee,
      ...(previousStatus !== undefined ? { previousStatus } : {}),
      status: updated.status,
    };
  } catch {
    return { assigned: false };
  }
}

function resolveAgentId(
  rawAgent: string | undefined,
  prefs: NormalizedWorkerPrefs,
  requireExplicit: boolean,
  pathLookup?: PathLookupOptions,
): WorkerAgentId {
  const trimmed = (rawAgent ?? "").trim().toLowerCase();
  if (trimmed !== "") {
    if (!VALID_WORKER_AGENT_IDS.has(trimmed)) {
      throw new WorkerError(
        "agent must be one of claude, codex, agy, or custom",
        "INVALID_REQUEST",
        400,
      );
    }
    return trimmed as WorkerAgentId;
  }

  if (requireExplicit) {
    throw new WorkerError(
      "agent must be one of claude, codex, agy, or custom",
      "INVALID_REQUEST",
      400,
    );
  }

  const prefAgent = prefs.defaultAgent?.trim().toLowerCase();
  if (prefAgent && VALID_WORKER_AGENT_IDS.has(prefAgent) && prefAgent !== "custom") {
    return prefAgent as WorkerAgentId;
  }

  const detected = detectWorkerAgents(pathLookup).find((a) => a.id !== "custom" && a.installed);
  return detected?.id ?? "claude";
}

function normalizeCustomCommand(
  agent: WorkerAgentId,
  raw: string | string[] | undefined,
): string | string[] | undefined {
  if (agent !== "custom") return undefined;
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw;
  }
  if (Array.isArray(raw) && raw.length > 0 && raw.every((v) => typeof v === "string")) {
    const cleaned = raw.map((s) => s.trim()).filter((s) => s !== "");
    if (cleaned.length > 0) return cleaned;
  }
  throw new WorkerError("customCommand is required when agent is custom", "INVALID_REQUEST", 400);
}

/**
 * Canonical worker launch flow shared by HTTP routes, CLI, and MCP:
 * resolves preferences, validates parameters, creates a git worktree (falling back to direct for
 * non-git folders), builds the agent command, starts the runner, and auto-assigns the linked task.
 */
export async function startProjectWorker(
  opts: StartProjectWorkerOptions,
): Promise<StartProjectWorkerResult> {
  const prefs = opts.prefs ?? loadWorkerPreferences(opts.prefsStore);
  const agent = resolveAgentId(
    opts.agent,
    prefs,
    opts.requireExplicitAgent === true,
    opts.pathLookup,
  );

  const taskId = opts.taskId?.trim() || undefined;
  const specPath = opts.specPath?.trim() || undefined;
  const rawPrompt = typeof opts.prompt === "string" ? opts.prompt : undefined;
  const requestedModel = opts.model?.trim() || undefined;
  const requestedAutoApprove = typeof opts.autoApprove === "boolean" ? opts.autoApprove : undefined;

  let requestedMode: WorkerExecutionMode;
  if (opts.mode !== undefined && opts.mode.trim() !== "") {
    const normalizedMode = opts.mode.trim().toLowerCase();
    if (normalizedMode !== "worktree" && normalizedMode !== "direct") {
      throw new WorkerError('mode must be "worktree" or "direct"', "INVALID_REQUEST", 400);
    }
    requestedMode = normalizedMode;
  } else {
    requestedMode = prefs.defaultExecutionMode;
  }

  const customCommand = normalizeCustomCommand(agent, opts.customCommand);

  const identity = resolveWorkerProjectIdentity(opts.storage);
  const projectId = opts.projectId?.trim() || identity.projectId;
  const projectName = opts.projectName?.trim() || identity.projectName;
  const projectRoot = opts.projectRoot?.trim() || opts.storage.store.projectRoot;

  const combinedPrompt = buildInitialWorkerPrompt(opts.storage, {
    taskId,
    specPath,
    prompt: rawPrompt,
  });

  const effectiveModel = requestedModel ?? prefs.defaultModels?.[agent];
  const effectiveAutoApprove = requestedAutoApprove ?? prefs.autoApprove ?? false;

  let command: string[];
  try {
    command = buildAgentCommand(agent, {
      prompt: combinedPrompt || undefined,
      model: effectiveModel,
      autoApprove: effectiveAutoApprove,
      customCommand,
      pathLookup: opts.pathLookup,
    });
  } catch (e) {
    throw new WorkerError(e instanceof Error ? e.message : String(e), "INVALID_REQUEST", 400);
  }

  let cwd = projectRoot;
  let effectiveMode: WorkerExecutionMode = "direct";
  let branch: string | undefined;
  let repoRoot: string | undefined;
  let worktreeFallback = false;

  if (requestedMode === "worktree") {
    if (isGitRepo(projectRoot)) {
      const gitRoot = getGitRepoRoot(projectRoot) ?? projectRoot;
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
    } else {
      worktreeFallback = true;
    }
  }

  let worker: WorkerRecord;
  try {
    worker = await opts.runner.start({
      projectId,
      projectName,
      taskId,
      specPath,
      agent,
      model: effectiveModel,
      mode: effectiveMode,
      cwd,
      repoRoot,
      branch,
      command,
    });
  } catch (e) {
    // Best-effort cleanup of newly created worktree if spawning the worker failed.
    if (effectiveMode === "worktree" && repoRoot) {
      try {
        removeWorkerWorktree({ repoRoot, worktreePath: cwd, branch, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    throw e;
  }

  const shouldAutoTrust =
    agent !== "custom" && opts.autoTrust !== false && process.env.KNOWNS_NO_AUTOTRUST !== "1";
  if (shouldAutoTrust) {
    scheduleAutoTrustWorkspace(opts.runner, worker.id);
  }

  let taskAssignment: TaskAssignmentResult | undefined;
  if (taskId && opts.assignTask !== false) {
    taskAssignment = await assignTaskToWorker(opts.storage, taskId, agent);
  }

  return {
    worker,
    worktreeFallback,
    ...(taskAssignment ? { taskAssignment } : {}),
  };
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

export function sortWorkers(workers: readonly WorkerRecord[]): WorkerRecord[] {
  return [...workers].sort((a, b) => {
    const sd = stateSortOrder(a.state) - stateSortOrder(b.state);
    if (sd !== 0) return sd;
    const td = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return td !== 0 ? td : a.id.localeCompare(b.id);
  });
}

export function filterAndSortWorkers(
  workers: readonly WorkerRecord[],
  filter: WorkerListFilter = {},
): WorkerRecord[] {
  const includeFinished = filter.includeFinished !== false;
  const projectFilter = filter.projectId?.trim() ?? "";
  const taskFilter = filter.taskId?.trim() ?? "";
  const stateFilter = filter.states;

  const filtered = workers.filter((w) => {
    if (!includeFinished && w.rawState === "finished") return false;
    if (projectFilter !== "" && w.projectId !== projectFilter) return false;
    if (taskFilter !== "" && w.taskId !== taskFilter) return false;
    if (stateFilter && stateFilter.size > 0 && !stateFilter.has(w.state.toLowerCase())) {
      return false;
    }
    return true;
  });

  return sortWorkers(filtered);
}

export async function getWorkerDetail(
  runner: WorkerRunner,
  id: string,
  lines = 200,
): Promise<WorkerDetailResult> {
  const worker = await runner.get(id);
  if (!worker) {
    throw new WorkerError("worker not found", "NOT_FOUND", 404);
  }

  const safeLines = Number.isFinite(lines) && lines >= 0 ? Math.floor(lines) : 200;
  let output = "";
  try {
    const readRes = await runner.read(id, safeLines);
    output = readRes.text;
  } catch {
    output = "";
  }

  const diffSummary = getGitDiffSummary(worker.cwd);
  const enrichedWorker: WorkerRecord = diffSummary ? { ...worker, diffSummary } : worker;
  return {
    worker: enrichedWorker,
    output,
    ...(diffSummary ? { diffSummary } : {}),
  };
}

export async function removeProjectWorker(
  runner: WorkerRunner,
  id: string,
  opts: RemoveProjectWorkerOptions = {},
): Promise<RemoveProjectWorkerResult> {
  const removeWorktree = opts.removeWorktree === true;
  const force = opts.force === true;

  const worker = await runner.get(id);
  if (!worker) {
    throw new WorkerError("worker not found", "NOT_FOUND", 404);
  }

  if (worker.rawState === "live" && !force) {
    throw new WorkerError(
      "worker is still running; stop it first or pass force=true",
      "STILL_RUNNING",
      409,
    );
  }

  if (removeWorktree && worker.mode === "worktree" && worker.repoRoot && !force) {
    if (isWorktreeDirty(worker.cwd)) {
      throw new WorkerError(
        "worktree has uncommitted changes; pass force=true to remove it",
        "WORKTREE_DIRTY",
        409,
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

  return { removed: true, worktreeRemoved };
}

export interface WorkerSseBroadcaster {
  broadcast(event: { type: string; data: unknown }): void;
}

export interface MaybeAutoStartWorkerOptions {
  runner: WorkerRunner;
  storage: Storage;
  projectId: string;
  projectName?: string;
  projectRoot: string;
  task: Pick<Task, "id" | "status" | "assignee" | "spec">;
  prefs: NormalizedWorkerPrefs;
  sse?: WorkerSseBroadcaster;
  prefsStore?: UserPrefsStore;
  pathLookup?: PathLookupOptions;
}

export type MaybeAutoStartWorkerResult =
  | {
      started: true;
      worker: WorkerRecord;
      profile: WorkerProfile;
    }
  | {
      started: false;
      reason:
        | "not_in_progress"
        | "no_matching_profile"
        | "runner_unavailable"
        | "already_running"
        | "agent_not_installed"
        | "start_failed";
      existingWorkerId?: string;
      error?: string;
    };

/**
 * Finds the first enabled worker profile matching the given task assignee handle
 * (case-insensitive, with or without leading "@"). Returns null when global or
 * profile-level `autoStartOnInProgress` is disabled.
 */
export function findMatchingWorkerProfile(
  prefs: NormalizedWorkerPrefs,
  assignee?: string,
): WorkerProfile | null {
  if (prefs.autoStartOnInProgress === false) return null;
  const normalizedTarget = normalizeWorkerAssignee(assignee)?.toLowerCase();
  if (!normalizedTarget) return null;

  for (const profile of prefs.profiles) {
    if (profile.autoStartOnInProgress === false) continue;
    const profileHandle = normalizeWorkerAssignee(profile.assignee)?.toLowerCase();
    if (profileHandle && profileHandle === normalizedTarget) {
      return profile;
    }
  }
  return null;
}

/**
 * Best-effort automatic worker launch when a task transitions to `in-progress`.
 * Enforces profile matching, runner availability, live-worker idempotency, and agent
 * installation checks without throwing.
 */
export async function maybeAutoStartWorkerForTask(
  opts: MaybeAutoStartWorkerOptions,
): Promise<MaybeAutoStartWorkerResult> {
  const { runner, storage, projectId, projectName, projectRoot, task, prefs, sse } = opts;

  if (task.status !== "in-progress") {
    return { started: false, reason: "not_in_progress" };
  }

  const profile = findMatchingWorkerProfile(prefs, task.assignee);
  if (!profile) {
    return { started: false, reason: "no_matching_profile" };
  }

  try {
    const status = await runner.status();
    if (!status.available) {
      return { started: false, reason: "runner_unavailable" };
    }
  } catch {
    return { started: false, reason: "runner_unavailable" };
  }

  try {
    const liveWorkers = await runner.list({ includeFinished: false });
    const existing = liveWorkers.find(
      (w) => w.rawState !== "finished" && w.taskId === task.id && w.projectId === projectId,
    );
    if (existing) {
      return {
        started: false,
        reason: "already_running",
        existingWorkerId: existing.id,
      };
    }
  } catch {
    return { started: false, reason: "runner_unavailable" };
  }

  const agentId = profile.agent.trim().toLowerCase();
  if (agentId !== "custom") {
    const detected = detectWorkerAgents(opts.pathLookup);
    const info = detected.find((a) => a.id === agentId);
    if (!info?.installed) {
      return { started: false, reason: "agent_not_installed" };
    }
  }

  try {
    const result = await startProjectWorker({
      runner,
      storage,
      projectId,
      projectName,
      projectRoot,
      agent: profile.agent,
      requireExplicitAgent: true,
      taskId: task.id,
      specPath: task.spec || undefined,
      prompt: profile.instructions,
      model: profile.model,
      mode: profile.mode,
      autoApprove: profile.autoApprove,
      customCommand: profile.customCommand,
      assignTask: false,
      prefs,
      prefsStore: opts.prefsStore,
      pathLookup: opts.pathLookup,
    });

    const worker = result.worker;
    if (sse) {
      sse.broadcast({
        type: "workers:updated",
        data: {
          reason: "auto-started",
          workerId: worker.id,
          projectId,
          taskId: task.id,
        },
      });
      sse.broadcast({
        type: "worker:auto-started",
        data: {
          workerId: worker.id,
          taskId: task.id,
          projectId,
          profileId: profile.id,
          profileName: profile.name,
          agent: worker.agent,
          model: worker.model,
        },
      });
    }

    return { started: true, worker, profile };
  } catch (e) {
    return {
      started: false,
      reason: "start_failed",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export interface MaybeAutoStopWorkersOptions {
  runner: WorkerRunner;
  taskId: string;
  taskStatus: string;
  projectId?: string;
  projectRoot?: string;
  prefs?: NormalizedWorkerPrefs;
  prefsStore?: UserPrefsStore;
  sse?: { broadcast: (event: { type: string; data: Record<string, unknown> }) => void };
}

export interface MaybeAutoStopWorkersResult {
  stopped: WorkerRecord[];
  reason: "status_not_done" | "disabled" | "runner_not_running" | "no_matching_workers" | "stopped";
}

/**
 * Best-effort automatic worker shutdown when a task transitions to `done`.
 * Strictly lazy: checks `runner.status()` first and never spawns `herdr-core`
 * when it is not already running.
 */
export async function maybeAutoStopWorkersForTask(
  opts: MaybeAutoStopWorkersOptions,
): Promise<MaybeAutoStopWorkersResult> {
  if (opts.taskStatus !== "done") {
    return { stopped: [], reason: "status_not_done" };
  }

  const prefs = opts.prefs ?? loadWorkerPreferences(opts.prefsStore);
  if (prefs.autoStopOnDone === false) {
    return { stopped: [], reason: "disabled" };
  }

  try {
    const st = await opts.runner.status();
    if (!st.available || !st.running) {
      return { stopped: [], reason: "runner_not_running" };
    }
  } catch {
    return { stopped: [], reason: "runner_not_running" };
  }

  let live: WorkerRecord[];
  try {
    live = await opts.runner.list({ includeFinished: false });
  } catch {
    return { stopped: [], reason: "runner_not_running" };
  }

  const targetTaskId = opts.taskId.trim().toLowerCase();
  if (targetTaskId === "") {
    return { stopped: [], reason: "no_matching_workers" };
  }
  const projectId = opts.projectId?.trim() || undefined;
  const projectRoot = opts.projectRoot?.trim() || undefined;

  const matching = live.filter((w) => {
    if (w.rawState !== "live") return false;
    if ((w.taskId?.trim().toLowerCase() ?? "") !== targetTaskId) return false;
    if (projectId && w.projectId === projectId) return true;
    if (projectRoot && (w.repoRoot === projectRoot || w.cwd === projectRoot)) return true;
    if (!projectId && !projectRoot) return true;
    return false;
  });

  if (matching.length === 0) {
    return { stopped: [], reason: "no_matching_workers" };
  }

  const stopped: WorkerRecord[] = [];
  for (const w of matching) {
    try {
      const stoppedRecord = await opts.runner.stop(w.id);
      stopped.push(stoppedRecord);
      if (opts.sse) {
        opts.sse.broadcast({
          type: "workers:updated",
          data: { reason: "auto-stopped", workerId: w.id, taskId: opts.taskId },
        });
        opts.sse.broadcast({
          type: "worker:auto-stopped",
          data: {
            workerId: w.id,
            taskId: opts.taskId,
            projectId: w.projectId,
            agent: w.agent,
            model: w.model,
          },
        });
      }
    } catch {
      // best-effort: one worker stop failure must not skip remaining workers
    }
  }

  return { stopped, reason: "stopped" };
}

// Knowledge a git worktree holds of its own while it shares its main checkout's knowledge root
// (@doc/specs/2026-12-01/worktree-shared-knowledge FR-6, FR-7, D3). Nothing here deletes or
// merges automatically: the warning only counts, and adopt copies on request.
import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { MemoryEntry } from "../../models/memory.ts";
import type { Task } from "../../models/task.ts";
import type { TimeEntry } from "../../models/time.ts";
import { readFileRetrying } from "../../platform/fs-retry.ts";
import { createStorage, type Storage } from "../../storage/adapters.ts";
import type { ProjectLocation } from "../../storage/core/project-location.ts";
import { Store } from "../../storage/core/store.ts";
import { idFromFilename, taskFileMatches } from "../../storage/core/util.ts";

function names(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(".md"));
  } catch {
    return [];
  }
}

function readEntries(file: string): Record<string, Array<{ id?: unknown }>> {
  try {
    const parsed = JSON.parse(readFileRetrying(file, "utf8").replace(/^﻿/, "")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, Array<{ id?: unknown }>>;
    }
  } catch {
    // missing or unreadable: no entries
  }
  return {};
}

function entryIds(all: Record<string, Array<{ id?: unknown }>>): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(all)) {
    if (!Array.isArray(list)) continue;
    for (const e of list) if (typeof e?.id === "string") out.add(e.id);
  }
  return out;
}

/** The worktree's own .knowns directory, when the location shares a main checkout's knowledge. */
export function ownKnownsDir(loc: ProjectLocation): string | undefined {
  if (!loc.worktree) return undefined;
  const own = join(loc.worktree.root, ".knowns");
  if (resolve(own) === resolve(loc.knowledgeRoot) || !existsSync(own)) return undefined;
  return own;
}

export interface OrphanCounts {
  knownsDir: string;
  tasks: number;
  timeEntries: number;
  memories: number;
}

/**
 * countWorktreeOrphans: tasks, time entries and project memories in the worktree's own .knowns
 * whose ids the shared project does not have. A checked-out (tracked) copy carries the same ids
 * as the main checkout, so it never counts; once adopted, the copies stop counting too. Reads
 * directory listings and the two time-entry files only; parses no task.
 */
export function countWorktreeOrphans(loc: ProjectLocation): OrphanCounts | undefined {
  const own = ownKnownsDir(loc);
  if (!own) return undefined;
  const shared = loc.knowledgeRoot;

  const sharedTaskFiles = [...names(join(shared, "tasks")), ...names(join(shared, "archive"))];
  let tasks = 0;
  for (const n of names(join(own, "tasks"))) {
    const id = idFromFilename(n);
    if (id !== "" && !sharedTaskFiles.some((s) => taskFileMatches(s, id))) tasks++;
  }

  let timeEntries = 0;
  const ownEntries = readEntries(join(own, "time-entries.json"));
  if (Object.keys(ownEntries).length > 0) {
    const sharedIds = entryIds(readEntries(join(shared, "time-entries.json")));
    for (const id of entryIds(ownEntries)) if (!sharedIds.has(id)) timeEntries++;
  }

  const sharedMemories = new Set(names(join(shared, "memory")));
  let memories = 0;
  for (const n of names(join(own, "memory"))) {
    if (n.startsWith("memory-") && !sharedMemories.has(n)) memories++;
  }

  if (tasks + timeEntries + memories === 0) return undefined;
  return { knownsDir: own, tasks, timeEntries, memories };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The one-line warning for orphaned worktree knowledge, or "" when there is none. */
export function worktreeOrphanWarning(loc: ProjectLocation): string {
  let counts: OrphanCounts | undefined;
  try {
    counts = countWorktreeOrphans(loc);
  } catch {
    return "";
  }
  if (!counts) return "";
  const parts: string[] = [];
  if (counts.tasks > 0) parts.push(plural(counts.tasks, "task", "tasks"));
  if (counts.timeEntries > 0) parts.push(plural(counts.timeEntries, "time entry", "time entries"));
  if (counts.memories > 0) parts.push(plural(counts.memories, "memory", "memories"));
  return `${counts.knownsDir} holds ${parts.join(", ")} that this worktree no longer uses (knowledge now comes from ${loc.knowledgeRoot}). Run 'knowns worktree adopt' to copy them into the shared project.`;
}

// --- adopt -----------------------------------------------------------------------------------

export interface AdoptPlan {
  ownKnowns: string;
  sharedRoot: string;
  tasks: Task[];
  timeEntries: Array<{ taskId: string; entry: TimeEntry }>;
  memories: MemoryEntry[];
  /** Task ids the shared project already has (or reserved by a deletion); the run refuses. */
  collisions: string[];
  /** What was left out and why. */
  skipped: string[];
}

export class AdoptRefusedError extends Error {}

/**
 * gitTrackedKnownsFiles: paths under <root>/.knowns tracked by git, relative to <root> with "/"
 * separators; undefined when git cannot answer (then nothing is treated as tracked).
 */
export function gitTrackedKnownsFiles(root: string): Set<string> | undefined {
  try {
    const r = Bun.spawnSync(["git", "ls-files", "-z", "--", ".knowns"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) return undefined;
    return new Set(
      r.stdout
        .toString()
        .split("\0")
        .filter((p) => p !== ""),
    );
  } catch {
    return undefined;
  }
}

/**
 * planAdoption: what `knowns worktree adopt` would copy from the worktree's own .knowns into the
 * shared project. Files git tracks in the worktree are checked-out copies, not orphaned knowledge,
 * and are left out (FR-6). `tracked` is injectable for tests.
 */
export function planAdoption(
  loc: ProjectLocation,
  tracked: Set<string> | undefined = loc.worktree
    ? gitTrackedKnownsFiles(loc.worktree.root)
    : undefined,
): AdoptPlan {
  const own = ownKnownsDir(loc);
  if (!loc.worktree) {
    throw new Error(
      loc.worktreeFallback
        ? `this git worktree does not share its main checkout's knowledge because ${loc.worktreeFallback}`
        : "this directory is not a git worktree that shares its main checkout's knowledge",
    );
  }
  const plan: AdoptPlan = {
    ownKnowns: own ?? join(loc.worktree.root, ".knowns"),
    sharedRoot: loc.knowledgeRoot,
    tasks: [],
    timeEntries: [],
    memories: [],
    collisions: [],
    skipped: [],
  };
  if (!own) return plan;

  const isTracked = (abs: string): boolean => {
    if (!tracked) return false;
    const rel = relative(loc.worktree?.root ?? "", abs)
      .split(sep)
      .join("/");
    return tracked.has(rel);
  };

  const ownStorage = createStorage(new Store(own, loc.worktree.root));
  const shared = sharedStorage(loc);

  for (const task of ownStorage.tasks.listActiveReadOnly()) {
    let path: string | undefined;
    try {
      path = ownStorage.tasks.findFile(task.id);
    } catch {
      path = undefined;
    }
    if (path && isTracked(path)) continue;
    if (sharedHasTask(shared, task.id)) plan.collisions.push(task.id);
    else plan.tasks.push(task);
  }
  const archived = ownStorage.tasks.listArchivedReadOnly().length;
  if (archived > 0) {
    plan.skipped.push(
      `${plural(archived, "archived task", "archived tasks")} (only active tasks are adopted)`,
    );
  }

  const adoptedIds = new Set(plan.tasks.map((t) => t.id));
  if (!isTracked(join(own, "time-entries.json"))) {
    const sharedIds = entryIds(readEntries(join(loc.knowledgeRoot, "time-entries.json")));
    let dangling = 0;
    for (const [taskId, entries] of Object.entries(ownStorage.time.getAllEntries())) {
      const taskKnown = adoptedIds.has(taskId) || sharedHasTask(shared, taskId);
      for (const entry of entries) {
        if (sharedIds.has(entry.id)) continue;
        if (!taskKnown) {
          dangling++;
          continue;
        }
        plan.timeEntries.push({ taskId, entry });
      }
    }
    if (dangling > 0) {
      plan.skipped.push(
        `${plural(dangling, "time entry", "time entries")} for tasks that are neither adopted nor in the shared project`,
      );
    }
  }

  for (const entry of ownStorage.memory.listLocal()) {
    if (isTracked(join(own, "memory", `memory-${entry.id}.md`))) continue;
    try {
      shared.memory.getInLayer(entry.id, "project");
    } catch {
      plan.memories.push(entry);
    }
  }
  return plan;
}

function sharedStorage(loc: ProjectLocation): Storage {
  return createStorage(new Store(loc.knowledgeRoot, loc.projectRoot));
}

function sharedHasTask(shared: Storage, id: string): boolean {
  try {
    shared.tasks.findFile(id);
    return true;
  } catch {
    return shared.tasks.isIdReserved(id);
  }
}

export interface AdoptResult {
  tasks: string[];
  timeEntries: number;
  memories: string[];
  failed: string[];
}

/**
 * adopt: copy the planned tasks (history recorded as creations), time entries and memories into
 * the shared project through its stores. Refuses the whole run on any task id collision and never
 * touches the worktree's own .knowns.
 */
export async function adopt(loc: ProjectLocation, plan: AdoptPlan): Promise<AdoptResult> {
  if (plan.collisions.length > 0) {
    throw new AdoptRefusedError(
      `refusing to adopt: the shared project already has task ${plan.collisions.length === 1 ? "id" : "ids"} ${plan.collisions.join(", ")}; nothing was copied`,
    );
  }
  const shared = sharedStorage(loc);
  const { createTaskWithHistory } = await import("../../storage/history/index.ts");
  const result: AdoptResult = { tasks: [], timeEntries: 0, memories: [], failed: [] };

  for (const original of plan.tasks) {
    const task = structuredClone(original);
    try {
      await createTaskWithHistory(shared.ctx, task, {
        author: task.assignee ?? "",
        changes: shared.versions.trackChanges(null, task),
      });
      result.tasks.push(task.id);
    } catch (e) {
      result.failed.push(`task ${task.id}: ${(e as Error).message}`);
    }
  }
  for (const { taskId, entry } of plan.timeEntries) {
    try {
      await shared.time.saveEntry(taskId, structuredClone(entry));
      result.timeEntries++;
    } catch (e) {
      result.failed.push(`time entry ${entry.id}: ${(e as Error).message}`);
    }
  }
  for (const original of plan.memories) {
    const entry = structuredClone(original);
    entry.layer = "project";
    try {
      await shared.memory.create(entry);
      result.memories.push(entry.id);
    } catch (e) {
      result.failed.push(`memory ${entry.id}: ${(e as Error).message}`);
    }
  }
  return result;
}

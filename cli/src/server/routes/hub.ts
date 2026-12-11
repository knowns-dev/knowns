// Multi-Project Hub aggregation & preference routes (/api/hub/*).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DecisionEntry } from "../../models/decision.ts";
import type { Doc } from "../../models/doc.ts";
import type { MemoryEntry } from "../../models/memory.ts";
import type { Task } from "../../models/task.ts";
import type { Storage } from "../../storage/adapters.ts";
import { goTimeJson, parseIso } from "../../storage/stores/internal.ts";
import {
  getHubPrefs,
  type NormalizedHubPrefs,
  UserPrefsStore,
} from "../../storage/stores/user-prefs-store.ts";
import { type App, storageFor } from "../app.ts";
import { errMessage, jsonResponse, type Router, respondError } from "../http.ts";
import { type Obj, readMap } from "./support.ts";
import { attachAgent, summaryResponse, taskResponse } from "./tasks.ts";

const PREVIEW_LIMIT = 3;
const DESCRIPTION_PREVIEW_CHARS = 180;
const VALID_KNOWLEDGE_KINDS = new Set(["all", "docs", "specs", "decisions", "memory"]);

function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function parseBoolFlag(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1";
}

function parseCsvSet(raw: string): Set<string> | undefined {
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
  return parts.length > 0 ? new Set(parts) : undefined;
}

function timestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  return parseIso(iso)?.ms ?? (Date.parse(iso) || 0);
}

function formatRFC3339(ts: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(ts);
  if (!m) return ts;
  return `${m[1]}${m[2] === "+00:00" || m[2] === "-00:00" ? "Z" : m[2]}`;
}

function truncatePreview(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return undefined;
  if (flat.length <= DESCRIPTION_PREVIEW_CHARS) return flat;
  return `${flat.slice(0, DESCRIPTION_PREVIEW_CHARS - 1)}…`;
}

function isSpecDoc(doc: Doc): boolean {
  const p = doc.path.replace(/^\/+/, "").toLowerCase();
  if (p.startsWith("specs/") || p === "specs") return true;
  return (doc.tags ?? []).some((t) => t.trim().toLowerCase() === "spec");
}

function normalizeHandle(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^@+/, "").toLowerCase();
}

function resolveProjectName(storage: Storage, fallbackName: string): string {
  const cfgName = safeCall(() => storage.config.load().name?.trim() ?? "", "");
  return cfgName !== "" ? cfgName : fallbackName;
}

/**
 * Read `[user] name` and `email` from `~/.gitconfig` without spawning a `git` subprocess.
 * Respects `HOME` so isolated test environments remain deterministic.
 */
function readGitUserHandles(homeDir: string): string[] {
  const handles: string[] = [];
  let text: string;
  try {
    text = readFileSync(join(homeDir, ".gitconfig"), "utf8");
  } catch {
    return handles;
  }
  let inUser = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inUser = /^\[user\s*\]$/i.test(line);
      continue;
    }
    if (!inUser) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if ((key === "name" || key === "email") && val !== "") {
      const normalized = normalizeHandle(val);
      if (normalized !== "") handles.push(normalized);
    }
  }
  return handles;
}

/**
 * Resolves the user handles used by `GET /api/hub/tasks?view=mine`:
 * 1. Explicit `assignee` query param (overrides everything when present).
 * 2. Configured identities: `KNOWNS_USER`, project `defaultAssignee`, and `~/.gitconfig` `[user]`.
 *    Always includes `"me"` as a self-alias when any configured identity exists.
 * 3. When no explicit identity is configured at all, returns `null` so `view=mine`
 *    matches any task with a non-empty `assignee`.
 */
function resolveMineHandles(
  explicitAssignee: string,
  projectDefaultAssignee: string,
  homeDir: string,
): Set<string> | null {
  const explicit = normalizeHandle(explicitAssignee);
  if (explicit !== "") return new Set([explicit]);

  const configured = new Set<string>();
  const add = (v: string | undefined) => {
    const n = normalizeHandle(v);
    if (n !== "") configured.add(n);
  };
  add(process.env.KNOWNS_USER);
  add(projectDefaultAssignee);
  for (const h of readGitUserHandles(homeDir)) configured.add(h);

  if (configured.size === 0) return null;
  configured.add("me");
  return configured;
}

function dedupeTasks(active: readonly Task[], archived: readonly Task[]): Task[] {
  const byId = new Map<string, Task>();
  for (const t of active) byId.set(t.id, t);
  for (const t of archived) {
    const prev = byId.get(t.id);
    if (!prev || timestampMs(t.updatedAt) > timestampMs(prev.updatedAt)) byId.set(t.id, t);
  }
  return [...byId.values()];
}

function matchesTaskSearch(task: Task, projectName: string, needle: string): boolean {
  if (needle === "") return true;
  if (task.id.toLowerCase().includes(needle)) return true;
  if (task.title.toLowerCase().includes(needle)) return true;
  if ((task.description ?? "").toLowerCase().includes(needle)) return true;
  if ((task.assignee ?? "").toLowerCase().includes(needle)) return true;
  if (projectName.toLowerCase().includes(needle)) return true;
  for (const label of task.labels ?? []) {
    if (label.toLowerCase().includes(needle)) return true;
  }
  return false;
}

interface HubKnowledgeItem {
  kind: "doc" | "spec" | "decision" | "memory";
  id: string;
  path?: string;
  title: string;
  description?: string;
  status?: string;
  tags: string[];
  updatedAt: string;
  projectId: string;
  projectName: string;
}

function matchesKnowledgeSearch(item: HubKnowledgeItem, needle: string): boolean {
  if (needle === "") return true;
  if (item.title.toLowerCase().includes(needle)) return true;
  if (item.id.toLowerCase().includes(needle)) return true;
  if ((item.path ?? "").toLowerCase().includes(needle)) return true;
  if ((item.description ?? "").toLowerCase().includes(needle)) return true;
  if (item.projectName.toLowerCase().includes(needle)) return true;
  for (const tag of item.tags) {
    if (tag.toLowerCase().includes(needle)) return true;
  }
  return false;
}

function toKnowledgeDocItem(doc: Doc, projectId: string, projectName: string): HubKnowledgeItem {
  const item: HubKnowledgeItem = {
    kind: isSpecDoc(doc) ? "spec" : "doc",
    id: doc.id || doc.path,
    path: doc.path,
    title: doc.title,
    tags: doc.tags ?? [],
    updatedAt: formatRFC3339(doc.updatedAt),
    projectId,
    projectName,
  };
  if (doc.description) item.description = doc.description;
  return item;
}

function toKnowledgeDecisionItem(
  d: DecisionEntry,
  projectId: string,
  projectName: string,
): HubKnowledgeItem {
  const item: HubKnowledgeItem = {
    kind: "decision",
    id: d.id,
    title: d.title,
    status: d.status,
    tags: d.tags ?? [],
    updatedAt: goTimeJson(d.updatedAt),
    projectId,
    projectName,
  };
  const desc = truncatePreview(d.decision || d.context || d.content);
  if (desc) item.description = desc;
  return item;
}

function toKnowledgeMemoryItem(
  m: MemoryEntry,
  projectId: string,
  projectName: string,
): HubKnowledgeItem {
  const item: HubKnowledgeItem = {
    kind: "memory",
    id: m.id,
    title: m.title,
    tags: m.tags ?? [],
    updatedAt: goTimeJson(m.updatedAt),
    projectId,
    projectName,
  };
  if (m.status) item.status = m.status;
  const desc = truncatePreview(m.content);
  if (desc) item.description = desc;
  return item;
}

function validateStringArray(raw: unknown, field: string): string[] | string {
  if (!Array.isArray(raw)) return `${field} must be an array of strings`;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const el of raw) {
    if (typeof el !== "string") return `${field} must contain only strings`;
    const trimmed = el.trim();
    if (trimmed !== "" && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function validateOptionalString(
  raw: unknown,
  field: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: `${field} must be a string` };
  return { ok: true, value: raw.trim() };
}

export function registerHub(r: Router, app: App): void {
  const prefsStore = new UserPrefsStore(
    app.registry ? join(dirname(app.registry.filePath), "preferences.json") : undefined,
  );
  const homeDir = (): string =>
    app.registry ? dirname(dirname(app.registry.filePath)) : process.env.HOME || homedir();

  const loadHubPrefs = (): NormalizedHubPrefs => {
    try {
      return getHubPrefs(prefsStore.load());
    } catch {
      return { pinnedProjectIds: [], hiddenProjectIds: [] };
    }
  };

  r.get("/api/hub/summary", () => {
    const valid = app.manager.listValidProjects();
    const preferences = loadHubPrefs();
    const pinnedOrder = new Map(preferences.pinnedProjectIds.map((id, i) => [id, i]));
    const hiddenSet = new Set(preferences.hiddenProjectIds);

    let globalMemoriesCount = 0;
    const firstValid = valid[0];
    if (firstValid) {
      const firstStorage = storageFor(firstValid.store);
      globalMemoriesCount = safeCall(() => firstStorage.memory.listGlobalOnly().length, 0);
    }

    const projects = valid.map(({ project, store, isActive }) => {
      const storage = storageFor(store);
      const name = resolveProjectName(storage, project.name);
      const tasks = safeCall(() => storage.tasks.listActiveReadOnly(), []);
      const docs = safeCall(() => storage.docs.listReadOnly(), []);
      const decisions = safeCall(() => storage.decisions.list(), []);
      const memories = safeCall(() => storage.memory.listLocal(), []);

      let openTasks = 0;
      let inProgressTasks = 0;
      const previewCandidates: Task[] = [];
      for (const t of tasks) {
        if (t.archived) continue;
        if (t.status !== "done") openTasks++;
        if (t.status === "in-progress") inProgressTasks++;
        if (t.status === "in-progress" || t.status === "in-review") {
          previewCandidates.push(t);
        }
      }
      previewCandidates.sort((a, b) => {
        const diff = timestampMs(b.updatedAt) - timestampMs(a.updatedAt);
        return diff !== 0 ? diff : a.id.localeCompare(b.id);
      });
      const activeTasksPreview = previewCandidates.slice(0, PREVIEW_LIMIT).map((t) => {
        const preview: Obj = {
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
        };
        if (t.assignee) preview.assignee = t.assignee;
        return preview;
      });

      const specsCount = docs.filter(isSpecDoc).length;
      const counts = {
        openTasks,
        inProgressTasks,
        totalTasks: tasks.length,
        docs: docs.length,
        specs: specsCount,
        decisions: decisions.length,
        memories: memories.length,
      };

      return {
        id: project.id,
        name,
        path: project.path,
        lastUsed: goTimeJson(project.lastUsed),
        isActive,
        pinned: pinnedOrder.has(project.id),
        hidden: hiddenSet.has(project.id),
        counts,
        activeTasksPreview,
      };
    });

    projects.sort((a, b) => {
      const pinA = pinnedOrder.get(a.id);
      const pinB = pinnedOrder.get(b.id);
      if (pinA !== undefined && pinB !== undefined) return pinA - pinB;
      if (pinA !== undefined) return -1;
      if (pinB !== undefined) return 1;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      const timeDiff = timestampMs(b.lastUsed) - timestampMs(a.lastUsed);
      if (timeDiff !== 0) return timeDiff;
      return a.name.localeCompare(b.name);
    });

    const totals = {
      projects: projects.length,
      visibleProjects: 0,
      openTasks: 0,
      inProgressTasks: 0,
      totalTasks: 0,
      docs: 0,
      specs: 0,
      decisions: 0,
      memories: globalMemoriesCount,
    };
    for (const p of projects) {
      if (p.hidden) continue;
      totals.visibleProjects++;
      totals.openTasks += p.counts.openTasks;
      totals.inProgressTasks += p.counts.inProgressTasks;
      totals.totalTasks += p.counts.totalTasks;
      totals.docs += p.counts.docs;
      totals.specs += p.counts.specs;
      totals.decisions += p.counts.decisions;
      totals.memories += p.counts.memories;
    }

    const activeProjectId = projects.find((p) => p.isActive)?.id ?? null;
    return jsonResponse(200, {
      activeProjectId,
      preferences,
      totals,
      projects,
    });
  });

  r.get("/api/hub/tasks", (c) => {
    const view = (c.query("view") || "all").trim().toLowerCase();
    if (view !== "all" && view !== "mine") {
      return respondError(400, "invalid view: must be all or mine");
    }
    const projectFilter = c.query("project").trim();
    const statusSet = parseCsvSet(c.query("status"));
    const prioritySet = parseCsvSet(c.query("priority"));
    const searchNeedle = c.query("q").trim().toLowerCase();
    const assigneeOverride = c.query("assignee").trim();
    const includeArchived = parseBoolFlag(c.query("includeArchived"));
    const includeHidden = parseBoolFlag(c.query("includeHidden"));
    const summary = parseBoolFlag(c.query("summary"));

    const preferences = loadHubPrefs();
    const hiddenSet = new Set(preferences.hiddenProjectIds);
    const valid = app.manager.listValidProjects();
    const selected = valid.filter(({ project }) => {
      if (projectFilter !== "") return project.id === projectFilter;
      if (!includeHidden && hiddenSet.has(project.id)) return false;
      return true;
    });

    const userHome = homeDir();
    const includedProjects: Array<{ id: string; name: string }> = [];
    const annotated: Array<{ wire: Obj; updatedMs: number; id: string }> = [];

    for (const { project, store } of selected) {
      const storage = storageFor(store);
      const projectName = resolveProjectName(storage, project.name);
      includedProjects.push({ id: project.id, name: projectName });

      const activeTasks = safeCall(() => storage.tasks.listActiveReadOnly(), []);
      const rawTasks = includeArchived
        ? dedupeTasks(
            activeTasks,
            safeCall(() => storage.tasks.listArchivedReadOnly(), []),
          )
        : activeTasks;

      const defaultAssignee = safeCall(
        () => storage.config.load().settings.defaultAssignee ?? "",
        "",
      );
      const mineHandles =
        view === "mine"
          ? resolveMineHandles(assigneeOverride, defaultAssignee, userHome)
          : assigneeOverride !== ""
            ? new Set([normalizeHandle(assigneeOverride)])
            : undefined;

      const matching: Task[] = [];
      for (const t of rawTasks) {
        if (statusSet && !statusSet.has(t.status.toLowerCase())) continue;
        if (prioritySet && !prioritySet.has(t.priority.toLowerCase())) continue;
        if (mineHandles !== undefined) {
          const handle = normalizeHandle(t.assignee);
          if (mineHandles === null) {
            if (handle === "") continue;
          } else if (handle === "" || !mineHandles.has(handle)) {
            continue;
          }
        }
        if (!matchesTaskSearch(t, projectName, searchNeedle)) continue;
        matching.push({ ...t });
      }

      if (matching.length === 0) continue;
      attachAgent(storage, matching);
      for (const t of matching) {
        const wire = summary ? summaryResponse(t) : taskResponse(t);
        wire.projectId = project.id;
        wire.projectName = projectName;
        annotated.push({ wire, updatedMs: timestampMs(t.updatedAt), id: t.id });
      }
    }

    annotated.sort((a, b) => {
      const diff = b.updatedMs - a.updatedMs;
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });

    const tasks = annotated.map((a) => a.wire);
    return jsonResponse(200, {
      tasks,
      total: tasks.length,
      projects: includedProjects,
    });
  });

  r.get("/api/hub/knowledge", (c) => {
    const kind = (c.query("kind") || "all").trim().toLowerCase();
    if (!VALID_KNOWLEDGE_KINDS.has(kind)) {
      return respondError(400, "invalid kind: must be all, docs, specs, decisions, or memory");
    }
    const projectFilter = c.query("project").trim();
    const searchNeedle = c.query("q").trim().toLowerCase();
    const includeHidden = parseBoolFlag(c.query("includeHidden"));

    const preferences = loadHubPrefs();
    const hiddenSet = new Set(preferences.hiddenProjectIds);
    const valid = app.manager.listValidProjects();
    const selected = valid.filter(({ project }) => {
      if (projectFilter !== "") return project.id === projectFilter;
      if (!includeHidden && hiddenSet.has(project.id)) return false;
      return true;
    });

    const allItems: HubKnowledgeItem[] = [];
    for (const { project, store } of selected) {
      const storage = storageFor(store);
      const projectName = resolveProjectName(storage, project.name);

      for (const doc of safeCall(() => storage.docs.listReadOnly(), [])) {
        allItems.push(toKnowledgeDocItem(doc, project.id, projectName));
      }
      for (const decision of safeCall(() => storage.decisions.list(), [])) {
        allItems.push(toKnowledgeDecisionItem(decision, project.id, projectName));
      }
      for (const memory of safeCall(() => storage.memory.listLocal(), [])) {
        allItems.push(toKnowledgeMemoryItem(memory, project.id, projectName));
      }
    }

    const firstValid = valid[0];
    if (projectFilter === "" && firstValid) {
      const firstStorage = storageFor(firstValid.store);
      for (const memory of safeCall(() => firstStorage.memory.listGlobalOnly(), [])) {
        allItems.push(toKnowledgeMemoryItem(memory, "global", "Global"));
      }
    }

    const searched = allItems.filter((item) => matchesKnowledgeSearch(item, searchNeedle));
    const counts = {
      all: searched.length,
      docs: 0,
      specs: 0,
      decisions: 0,
      memory: 0,
    };
    for (const item of searched) {
      if (item.kind === "doc") {
        counts.docs++;
      } else if (item.kind === "spec") {
        counts.docs++;
        counts.specs++;
      } else if (item.kind === "decision") {
        counts.decisions++;
      } else if (item.kind === "memory") {
        counts.memory++;
      }
    }

    const filtered = searched.filter((item) => {
      if (kind === "all") return true;
      if (kind === "docs") return item.kind === "doc" || item.kind === "spec";
      if (kind === "specs") return item.kind === "spec";
      if (kind === "decisions") return item.kind === "decision";
      return item.kind === "memory";
    });

    filtered.sort((a, b) => {
      const diff = timestampMs(b.updatedAt) - timestampMs(a.updatedAt);
      if (diff !== 0) return diff;
      const titleDiff = a.title.localeCompare(b.title);
      return titleDiff !== 0 ? titleDiff : a.id.localeCompare(b.id);
    });

    return jsonResponse(200, {
      items: filtered,
      total: filtered.length,
      counts,
    });
  });

  r.patch("/api/hub/preferences", async (c) => {
    const m = await readMap(c);
    if (!m.ok) return m.res;
    const body = m.v;

    let loaded: ReturnType<UserPrefsStore["load"]>;
    try {
      loaded = prefsStore.load();
    } catch (e) {
      return respondError(500, `load user prefs: ${errMessage(e)}`);
    }
    const current = getHubPrefs(loaded);
    let pinned = [...current.pinnedProjectIds];
    let hidden = [...current.hiddenProjectIds];

    if ("pinnedProjectIds" in body) {
      const res = validateStringArray(body.pinnedProjectIds, "pinnedProjectIds");
      if (typeof res === "string") return respondError(400, res);
      pinned = res;
    }
    if ("hiddenProjectIds" in body) {
      const res = validateStringArray(body.hiddenProjectIds, "hiddenProjectIds");
      if (typeof res === "string") return respondError(400, res);
      hidden = res;
    }
    if ("pinProjectId" in body) {
      const res = validateOptionalString(body.pinProjectId, "pinProjectId");
      if (!res.ok) return respondError(400, res.error);
      if (res.value !== "") {
        if (!pinned.includes(res.value)) pinned.push(res.value);
        hidden = hidden.filter((id) => id !== res.value);
      }
    }
    if ("unpinProjectId" in body) {
      const res = validateOptionalString(body.unpinProjectId, "unpinProjectId");
      if (!res.ok) return respondError(400, res.error);
      if (res.value !== "") pinned = pinned.filter((id) => id !== res.value);
    }
    if ("hideProjectId" in body) {
      const res = validateOptionalString(body.hideProjectId, "hideProjectId");
      if (!res.ok) return respondError(400, res.error);
      if (res.value !== "") {
        if (!hidden.includes(res.value)) hidden.push(res.value);
        pinned = pinned.filter((id) => id !== res.value);
      }
    }
    if ("unhideProjectId" in body) {
      const res = validateOptionalString(body.unhideProjectId, "unhideProjectId");
      if (!res.ok) return respondError(400, res.error);
      if (res.value !== "") hidden = hidden.filter((id) => id !== res.value);
    }

    const updatedHub: NormalizedHubPrefs = {
      pinnedProjectIds: pinned,
      hiddenProjectIds: hidden,
    };
    try {
      prefsStore.save({ ...loaded, hub: updatedHub });
    } catch (e) {
      return respondError(500, errMessage(e));
    }
    app.sse.broadcast({ type: "hub:refresh", data: { reason: "preferences" } });
    return jsonResponse(200, updatedHub);
  });
}

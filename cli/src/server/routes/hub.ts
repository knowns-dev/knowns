// Multi-Project Hub aggregation & preference routes (/api/hub/*).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_PAGE_SIZE, parseLimit } from "../../domain/tasklifecycle/summary.ts";
import type { DecisionEntry } from "../../models/decision.ts";
import type { Doc } from "../../models/doc.ts";
import type { MemoryEntry } from "../../models/memory.ts";
import { goTimeJson, parseIso } from "../../storage/stores/internal.ts";
import {
  getHubPrefs,
  type NormalizedHubPrefs,
  UserPrefsStore,
} from "../../storage/stores/user-prefs-store.ts";
import { type App, storageFor } from "../app.ts";
import { errMessage, jsonResponse, type Router, respondError } from "../http.ts";
import { HubMetaIndex, parseHubTaskSort } from "../hub-index.ts";
import { docIndexFor, parseLifecycle } from "../list-index.ts";
import { readMap } from "./support.ts";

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
  gitHandles: readonly string[],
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
  for (const h of gitHandles) configured.add(h);

  if (configured.size === 0) return null;
  configured.add("me");
  return configured;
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

export interface HubHandle {
  cleanup(): void;
  warmup(): void;
  invalidateProject(projectId?: string): void;
}

export function registerHub(r: Router, app: App): HubHandle {
  const prefsStore = new UserPrefsStore(
    app.registry ? join(dirname(app.registry.filePath), "preferences.json") : undefined,
  );
  const homeDir = (): string =>
    app.registry ? dirname(dirname(app.registry.filePath)) : process.env.HOME || homedir();

  const dbPath = app.registry
    ? join(dirname(app.registry.filePath), "cache", "hub-meta.sqlite")
    : ":memory:";
  const hubIndex = new HubMetaIndex(dbPath, {
    onBgDiff: () => {
      app.sse.broadcast({ type: "hub:refresh", data: { reason: "reconcile" } });
    },
  });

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
      globalMemoriesCount = safeCall(() => hubIndex.countGlobalMemories(firstStorage), 0);
    }

    const projects = valid.map((entry) => {
      const { project, isActive } = entry;
      const metrics = safeCall(() => hubIndex.getProjectSummary(entry), {
        projectName: project.name,
        defaultAssignee: "",
        openTasks: 0,
        inProgressTasks: 0,
        totalTasks: 0,
        docs: 0,
        specs: 0,
        decisions: 0,
        memories: 0,
        activeTasksPreview: [],
      });

      const counts = {
        openTasks: metrics.openTasks,
        inProgressTasks: metrics.inProgressTasks,
        totalTasks: metrics.totalTasks,
        docs: metrics.docs,
        specs: metrics.specs,
        decisions: metrics.decisions,
        memories: metrics.memories,
      };

      return {
        id: project.id,
        name: metrics.projectName,
        path: project.path,
        lastUsed: goTimeJson(project.lastUsed),
        isActive,
        pinned: pinnedOrder.has(project.id),
        hidden: hiddenSet.has(project.id),
        counts,
        activeTasksPreview: metrics.activeTasksPreview,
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

  const buildMineHandlesMap = (
    selected: ReturnType<App["manager"]["listValidProjects"]>,
    view: "all" | "mine",
    assigneeOverride: string,
    userHome: string,
  ): Map<string, Set<string> | null> | undefined => {
    if (view !== "mine" && assigneeOverride === "") return undefined;
    const gitHandles =
      view === "mine" && assigneeOverride === "" ? readGitUserHandles(userHome) : [];
    const map = new Map<string, Set<string> | null>();
    for (const entry of selected) {
      if (view === "mine") {
        const state = hubIndex.syncProject(entry, {});
        map.set(
          entry.project.id,
          resolveMineHandles(assigneeOverride, state.default_assignee, gitHandles),
        );
      } else {
        map.set(entry.project.id, new Set([normalizeHandle(assigneeOverride)]));
      }
    }
    return map;
  };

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
    const label = c.query("label").trim();
    const parent = c.query("parent").trim();
    const unassigned = parseBoolFlag(c.query("unassigned"));
    const includeArchived = parseBoolFlag(c.query("includeArchived"));
    const includeHidden = parseBoolFlag(c.query("includeHidden"));
    const summary = parseBoolFlag(c.query("summary"));

    const lifecycleRaw = c.url.searchParams.get("lifecycle");
    const lifecycle =
      lifecycleRaw !== null && lifecycleRaw !== ""
        ? parseLifecycle(lifecycleRaw, includeArchived)
        : undefined;
    if (lifecycle !== undefined && typeof lifecycle !== "string") {
      return respondError(400, lifecycle.error);
    }

    const sort = parseHubTaskSort(c.query("sort"));
    if (typeof sort !== "string") return respondError(400, sort.error);

    const limitRaw = c.url.searchParams.get("limit");
    const cursorRaw = c.url.searchParams.get("cursor");
    const paged = limitRaw !== null || cursorRaw !== null;
    const limit = parseLimit(limitRaw ?? undefined, DEFAULT_PAGE_SIZE);
    if (typeof limit !== "number") return respondError(400, limit.error);

    const preferences = loadHubPrefs();
    const hiddenSet = new Set(preferences.hiddenProjectIds);
    const valid = app.manager.listValidProjects();
    const selected = valid.filter(({ project }) => {
      if (projectFilter !== "") return project.id === projectFilter;
      if (!includeHidden && hiddenSet.has(project.id)) return false;
      return true;
    });

    const userHome = homeDir();
    const mineHandlesByProject = unassigned
      ? undefined
      : buildMineHandlesMap(selected, view, assigneeOverride, userHome);

    const result = hubIndex.queryTasks({
      entries: selected,
      view,
      ...(projectFilter !== "" && { projectFilter }),
      ...(lifecycle !== undefined && { lifecycle }),
      includeArchived,
      ...(statusSet && { statusSet }),
      ...(prioritySet && { prioritySet }),
      ...(label !== "" && { label }),
      ...(parent !== "" && { parent }),
      ...(unassigned && { unassigned }),
      ...(searchNeedle !== "" && { searchNeedle }),
      ...(assigneeOverride !== "" && { assigneeOverride }),
      ...(mineHandlesByProject && { mineHandlesByProject }),
      sort,
      summary,
      paged,
      limit,
      ...(cursorRaw !== null && cursorRaw !== "" && { cursor: cursorRaw }),
    });

    if ("error" in result) return respondError(400, result.error);
    return jsonResponse(200, result);
  });

  r.get("/api/hub/tasks/counts", (c) => {
    const view = (c.query("view") || "all").trim().toLowerCase();
    if (view !== "all" && view !== "mine") {
      return respondError(400, "invalid view: must be all or mine");
    }
    const projectFilter = c.query("project").trim();
    const prioritySet = parseCsvSet(c.query("priority"));
    const searchNeedle = c.query("q").trim().toLowerCase();
    const assigneeOverride = c.query("assignee").trim();
    const label = c.query("label").trim();
    const parent = c.query("parent").trim();
    const unassigned = parseBoolFlag(c.query("unassigned"));
    const includeArchived = parseBoolFlag(c.query("includeArchived"));
    const includeHidden = parseBoolFlag(c.query("includeHidden"));

    const lifecycleRaw = c.url.searchParams.get("lifecycle");
    const lifecycle =
      lifecycleRaw !== null && lifecycleRaw !== ""
        ? parseLifecycle(lifecycleRaw, includeArchived)
        : undefined;
    if (lifecycle !== undefined && typeof lifecycle !== "string") {
      return respondError(400, lifecycle.error);
    }

    const preferences = loadHubPrefs();
    const hiddenSet = new Set(preferences.hiddenProjectIds);
    const valid = app.manager.listValidProjects();
    const selected = valid.filter(({ project }) => {
      if (projectFilter !== "") return project.id === projectFilter;
      if (!includeHidden && hiddenSet.has(project.id)) return false;
      return true;
    });

    const userHome = homeDir();
    const mineHandlesByProject = unassigned
      ? undefined
      : buildMineHandlesMap(selected, view, assigneeOverride, userHome);

    const counts = hubIndex.queryCounts({
      entries: selected,
      ...(lifecycle !== undefined && { lifecycle }),
      includeArchived,
      ...(prioritySet && { prioritySet }),
      ...(label !== "" && { label }),
      ...(parent !== "" && { parent }),
      ...(unassigned && { unassigned }),
      ...(searchNeedle !== "" && { searchNeedle }),
      ...(mineHandlesByProject && { mineHandlesByProject }),
    });

    return jsonResponse(200, counts);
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
    for (const entry of selected) {
      const { project, store } = entry;
      const storage = storageFor(store);
      const projectName = safeCall(
        () => hubIndex.syncProject(entry, {}).project_name,
        project.name,
      );

      for (const doc of safeCall(() => docIndexFor(storage.docs).all({}), [])) {
        allItems.push(toKnowledgeDocItem(doc, project.id, projectName));
      }
      for (const decision of safeCall(() => storage.decisions.listReadOnly(), [])) {
        allItems.push(toKnowledgeDecisionItem(decision, project.id, projectName));
      }
      for (const memory of safeCall(() => storage.memory.listLocalReadOnly(), [])) {
        allItems.push(toKnowledgeMemoryItem(memory, project.id, projectName));
      }
    }

    const firstValid = valid[0];
    if (projectFilter === "" && firstValid) {
      const firstStorage = storageFor(firstValid.store);
      for (const memory of safeCall(() => firstStorage.memory.listGlobalOnlyReadOnly(), [])) {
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

  return {
    cleanup: () => hubIndex.close(),
    invalidateProject: (projectId?: string) => hubIndex.invalidateProject(projectId),
    warmup: () => {
      const valid = app.manager.listValidProjects();
      const prefs = loadHubPrefs();
      const pinnedOrder = new Map(prefs.pinnedProjectIds.map((id, i) => [id, i]));
      const hiddenSet = new Set(prefs.hiddenProjectIds);
      const visible = valid.filter((v) => !hiddenSet.has(v.project.id));
      visible.sort((a, b) => {
        const pinA = pinnedOrder.get(a.project.id);
        const pinB = pinnedOrder.get(b.project.id);
        if (pinA !== undefined && pinB !== undefined) return pinA - pinB;
        if (pinA !== undefined) return -1;
        if (pinB !== undefined) return 1;
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return timestampMs(b.project.lastUsed) - timestampMs(a.project.lastUsed);
      });
      void hubIndex.warmupProjects(visible);
    },
  };
}

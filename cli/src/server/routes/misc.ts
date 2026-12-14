// internal/server/routes: search, activities, user prefs, workspaces, notify, skills, audit.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { taskToWire } from "../../domain/tasklifecycle/wire.ts";
import { normalizeTaskIdPrefix } from "../../models/id.ts";
import type { RegistryProject } from "../../models/registry.ts";
import { goFsError, goNotExistReason } from "../../platform/goerror.ts";
import { canonicalPath } from "../../storage/core/canonical-path.ts";
import { loadMachineRegistry } from "../../storage/core/manager.ts";
import { sortKeysDeep } from "../../storage/core/util.ts";
import type { AuditFilter } from "../../storage/stores/audit-store.ts";
import { AuditStore } from "../../storage/stores/audit-store.ts";
import { goTimeJson } from "../../storage/stores/internal.ts";
import { mergeUserPrefs, UserPrefsStore } from "../../storage/stores/user-prefs-store.ts";
import { VERSION } from "../../version.ts";
import { type App, requireProjectStore, type ScopedHandler } from "../app.ts";
import { isDesktopMode } from "../cors.ts";
import { emptyJson, errMessage, jsonResponse, type Router, respondError } from "../http.ts";
import {
  initializeWorkspaceDir,
  resolveInitPath,
  validateProjectInitPath,
  validateResolvedInitTarget,
  type WorkspaceGitTrackingMode,
} from "../workspace-init.ts";
import { atoi, goMap, goTop, type Obj, readMap, readStruct } from "./support.ts";
import { attachAgent, parseIncludeHistorical, taskResponse } from "./tasks.ts";

// ---- search -----------------------------------------------------------------------------------

export function registerSearch(r: Router, app: App): void {
  const guard = (h: ScopedHandler) => requireProjectStore(app, h);
  const limitOf = (v: string): number => {
    const n = v === "" ? undefined : atoi(v);
    return n !== undefined && n > 0 ? n : 20;
  };

  r.get(
    "/api/search",
    guard(async (c, s) => {
      const limit = limitOf(c.query("limit"));
      const inc = parseIncludeHistorical(c);
      if (typeof inc === "string") return respondError(400, inc);
      const { searchWithRuntime } = await import("../../search/runtime.ts");
      const { buildSearchEnvironment } = await import("../../domain/searchenv/index.ts");
      let response: Awaited<ReturnType<typeof searchWithRuntime>>;
      try {
        response = await searchWithRuntime(s, buildSearchEnvironment(), {
          query: c.query("q"),
          type: c.query("type"),
          mode: c.query("mode"),
          status: c.query("status"),
          priority: c.query("priority"),
          assignee: c.query("assignee"),
          label: c.query("label"),
          tag: c.query("tag"),
          limit,
          includeHistorical: inc,
        });
      } catch (e) {
        return respondError(500, errMessage(e));
      }
      const by = (type: string) => response.results.filter((x) => x.type === type);
      const payload: Obj = {
        code: by("code"),
        decisions: by("decision"),
        docs: by("doc"),
        memories: by("memory"),
        tasks: by("task"),
      };
      if (response.runtime) payload._runtime = response.runtime;
      // map[string]interface{}: keys sorted ("_runtime" sorts before the letters).
      return jsonResponse(200, goTop(payload));
    }),
  );

  r.get(
    "/api/retrieve",
    guard(async (c, s) => {
      const limit = limitOf(c.query("limit"));
      const raw = c.query("expandReferences");
      const expand = raw !== "" && (raw.toLowerCase() === "true" || raw === "1");
      const sourceTypes = c.url.searchParams.getAll("sourceType");
      const { retrieveWithRuntime } = await import("../../search/runtime.ts");
      const { buildSearchEnvironment } = await import("../../domain/searchenv/index.ts");
      try {
        const { response, runtime } = await retrieveWithRuntime(s, buildSearchEnvironment(), {
          query: c.query("q"),
          mode: c.query("mode"),
          limit,
          ...(sourceTypes.length > 0 && { sourceTypes }),
          expandReferences: expand,
          status: c.query("status"),
          priority: c.query("priority"),
          assignee: c.query("assignee"),
          label: c.query("label"),
          tag: c.query("tag"),
        });
        if (runtime) {
          return jsonResponse(
            200,
            goTop({
              query: response.query,
              mode: response.mode,
              candidates: response.candidates,
              contextPack: response.contextPack,
              _runtime: runtime,
            }),
          );
        }
        return jsonResponse(200, response);
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  r.get(
    "/api/resolve",
    guard(async (c, s) => {
      const raw = c.query("ref");
      if (raw.trim() === "") return respondError(400, "missing ref query parameter");
      const { resolveRaw } = await import("../../cli/commands/resolve-support.ts");
      try {
        return jsonResponse(200, await resolveRaw(s, raw));
      } catch (e) {
        return respondError(400, errMessage(e));
      }
    }),
  );

  const maskApiKey = (key: string): string => {
    const k = key.trim();
    if (k === "") return "";
    if (k.length <= 8) return "••••••••";
    return `${k.slice(0, 3)}••••${k.slice(-4)}`;
  };
  const isMaskedApiKey = (key: string): boolean => key.includes("••••") || key === "***";

  const readSemanticState = async (s: ReturnType<App["need"]>) => {
    const { buildSearchEnvironment } = await import("../../domain/searchenv/index.ts");
    const { resolveApiKey } = await import("../../search/config.ts");
    const { resolveSemanticIndexReadiness } = await import("../../search/readiness.ts");
    const { SQLiteVectorStore } = await import("../../search/sqlite-store.ts");
    const { EmbeddingSettingsStore } = await import(
      "../../storage/stores/embedding-settings-store.ts"
    );
    const project = s.config.load();
    const ss = project.settings.semanticSearch;
    const embStore = new EmbeddingSettingsStore();
    let embSettings = { providers: {}, models: {} } as ReturnType<
      InstanceType<typeof EmbeddingSettingsStore>["load"]
    >;
    try {
      embSettings = embStore.load();
    } catch {
      // default empty
    }
    const model = ss?.model ?? "";
    const regModel = model ? embSettings.models[model] : undefined;
    const providerId = regModel?.provider || ss?.provider || "api";
    const regProvider = embSettings.providers[providerId] ?? embSettings.providers.api;
    const apiBase = (ss?.apiBase ?? "").trim() || (regProvider?.apiBase ?? "").trim();
    const rawKey = (ss?.apiKey ?? "").trim() || (regProvider?.apiKey ?? "").trim();
    const effectiveKey = resolveApiKey(rawKey, process.env);
    const dimensions = ss?.dimensions ?? regModel?.dimensions ?? 0;
    const maxTokens = ss?.maxTokens ?? regModel?.maxTokens ?? 0;
    const enabled = ss?.enabled === true;
    const configured = apiBase !== "" && model !== "" && dimensions > 0;
    const env = buildSearchEnvironment();
    const readiness = resolveSemanticIndexReadiness(s, env);
    const stats = new SQLiteVectorStore(join(s.store.root, ".search"), "", 0).stats();
    const indexedCount = readiness.chunkCount ?? stats.chunkCount;
    return {
      enabled,
      provider: "api",
      apiBase,
      apiKey: maskApiKey(rawKey),
      hasApiKey: effectiveKey !== "",
      model,
      dimensions,
      ...(maxTokens > 0 ? { maxTokens } : {}),
      backend: "sqlite",
      indexedCount,
      configured,
      ready: readiness.ready,
      ...(stats.indexedAt ? { indexedAt: stats.indexedAt } : {}),
    };
  };

  r.get(
    "/api/search/status",
    guard(async (_c, s) => {
      try {
        const state = await readSemanticState(s);
        return jsonResponse(200, {
          enabled: state.enabled,
          backend: state.backend,
          indexedCount: state.indexedCount,
          configured: state.configured,
          ready: state.ready,
          ...(state.model ? { model: state.model } : {}),
          ...(state.dimensions > 0 ? { dimensions: state.dimensions } : {}),
          ...(state.indexedAt ? { indexedAt: state.indexedAt } : {}),
        });
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  r.get(
    "/api/search/settings",
    guard(async (_c, s) => {
      try {
        const state = await readSemanticState(s);
        return jsonResponse(200, state);
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  const saveSemanticSettings = guard(async (c, s) => {
    const m = await readMap(c);
    if (!m.ok) return m.res;
    const payload = m.v;
    const { EmbeddingSettingsStore } = await import(
      "../../storage/stores/embedding-settings-store.ts"
    );
    const { SEMANTIC_VECTOR_BACKEND_SQLITE } = await import("../../models/config.ts");

    let project: ReturnType<typeof s.config.load>;
    try {
      project = s.config.load();
    } catch (e) {
      return respondError(500, `load config: ${errMessage(e)}`);
    }

    const embStore = new EmbeddingSettingsStore();
    let embSettings: ReturnType<InstanceType<typeof EmbeddingSettingsStore>["load"]>;
    try {
      embSettings = embStore.load();
    } catch {
      embSettings = { providers: {}, models: {} };
    }

    const current = project.settings.semanticSearch ?? { enabled: false, model: "" };
    const existingProvider = embSettings.providers.api;

    const enabled =
      typeof payload.enabled === "boolean" ? payload.enabled : (current.enabled ?? false);
    const model = typeof payload.model === "string" ? payload.model.trim() : (current.model ?? "");
    const apiBase =
      typeof payload.apiBase === "string"
        ? payload.apiBase.trim()
        : (current.apiBase ?? existingProvider?.apiBase ?? "");
    const dimensions =
      typeof payload.dimensions === "number" && Number.isInteger(payload.dimensions)
        ? payload.dimensions
        : (current.dimensions ?? (model ? embSettings.models[model]?.dimensions : undefined) ?? 0);
    const maxTokens =
      typeof payload.maxTokens === "number" && Number.isInteger(payload.maxTokens)
        ? payload.maxTokens
        : current.maxTokens;

    let apiKey = existingProvider?.apiKey ?? "";
    if (typeof payload.apiKey === "string") {
      const trimmed = payload.apiKey.trim();
      if (trimmed === "") apiKey = "";
      else if (!isMaskedApiKey(trimmed)) apiKey = trimmed;
    }

    if (apiBase !== "" || apiKey !== "") {
      embSettings.providers.api = {
        ...(existingProvider ?? { name: "API Provider", apiBase: "" }),
        name: existingProvider?.name || "API Provider",
        apiBase,
        ...(apiKey !== "" ? { apiKey } : { apiKey: "" }),
      };
    }
    if (model !== "" && dimensions > 0) {
      embSettings.models[model] = {
        ...(embSettings.models[model] ?? { provider: "api", model, dimensions }),
        provider: "api",
        model,
        dimensions,
        ...(maxTokens && maxTokens > 0 ? { maxTokens } : {}),
      };
    }
    try {
      embStore.save(embSettings);
    } catch (e) {
      return respondError(500, `save embedding settings: ${errMessage(e)}`);
    }

    project.settings.semanticSearch = {
      enabled,
      provider: "api",
      model,
      ...(apiBase !== "" ? { apiBase } : {}),
      ...(dimensions > 0 ? { dimensions } : {}),
      ...(maxTokens && maxTokens > 0 ? { maxTokens } : {}),
      vectorStore: { backend: SEMANTIC_VECTOR_BACKEND_SQLITE },
    };
    try {
      s.config.save(project);
    } catch (e) {
      return respondError(500, `save config: ${errMessage(e)}`);
    }
    try {
      return jsonResponse(200, await readSemanticState(s));
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });
  r.put("/api/search/settings", saveSemanticSettings);
  r.patch("/api/search/settings", saveSemanticSettings);

  r.post(
    "/api/search/reindex",
    guard(async (_c, s) => {
      const { buildSearchEnvironment } = await import("../../domain/searchenv/index.ts");
      const { IndexService } = await import("../../runtime/index/index-service.ts");
      const { initSemanticSqlite } = await import("../../runtime/index/init-semantic.ts");
      const { SemanticNotConfiguredError } = await import("../../search/errors.ts");
      const env = buildSearchEnvironment();
      let sem: ReturnType<typeof initSemanticSqlite>;
      try {
        sem = initSemanticSqlite(s, env);
      } catch (e) {
        if (e instanceof SemanticNotConfiguredError) {
          return respondError(
            400,
            "semantic search is not enabled; configure an embedding API provider first",
          );
        }
        return respondError(400, errMessage(e));
      }
      try {
        await new IndexService(s, sem.embedder, sem.store).reindex();
        const indexedCount = sem.store.count();
        const model = sem.store.model();
        return jsonResponse(200, {
          ok: true,
          backend: "sqlite",
          indexedCount,
          configured: true,
          enabled: true,
          model,
        });
      } catch (e) {
        return respondError(500, errMessage(e));
      } finally {
        sem.embedder.close();
        sem.store.close();
      }
    }),
  );
}

// ---- activities, preferences, notify ------------------------------------------------------------

export function registerSmall(r: Router, app: App): void {
  const guard = (h: ScopedHandler) => requireProjectStore(app, h);

  r.get("/api/health", () =>
    jsonResponse(200, {
      ok: true,
      status: "ok",
      version: VERSION,
      desktopMode: isDesktopMode(),
      port: app.port,
    }),
  );

  r.get(
    "/api/activities",
    guard(async (c, s) => {
      const v = c.query("limit");
      const n = v === "" ? undefined : atoi(v);
      const limit = n !== undefined && n > 0 ? n : 20;
      try {
        const entries = s.versions.listRecentActivities(limit, c.query("type"));
        return jsonResponse(200, {
          activities: entries.map((e) => {
            const o: Obj = {
              taskId: e.taskId,
              taskTitle: e.taskTitle,
              version: e.version,
              timestamp: e.timestamp,
            };
            if (e.author) o.author = e.author;
            o.changes =
              e.changes === null
                ? null
                : e.changes.map((ch) => ({
                    field: ch.field,
                    oldValue: sortKeysDeep(ch.oldValue ?? null),
                    newValue: sortKeysDeep(ch.newValue ?? null),
                  }));
            return o;
          }),
        });
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  const prefs = new UserPrefsStore(
    app.registry ? join(dirname(app.registry.filePath), "preferences.json") : undefined,
  );
  r.get("/api/user-preferences", () => {
    try {
      return jsonResponse(200, prefs.load());
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });
  r.post("/api/user-preferences", async (c) => {
    let loaded: ReturnType<UserPrefsStore["load"]>;
    try {
      loaded = prefs.load();
    } catch (e) {
      return respondError(500, `load user prefs: ${errMessage(e)}`);
    }
    const m = await readMap(c);
    if (!m.ok) return m.res;
    const next = mergeUserPrefs(loaded, m.v);
    try {
      prefs.save(next);
    } catch (e) {
      return respondError(500, errMessage(e));
    }
    return jsonResponse(200, next);
  });

  // MCP -> server notifications relayed as SSE.
  r.post(
    "/api/notify/task/{id}",
    guard((c, s) => {
      try {
        const task = s.tasks.get(c.params.id as string);
        attachAgent(s, [task]);
        app.sse.broadcast({ type: "tasks:updated", data: { task: taskResponse(task) } });
      } catch {
        app.sse.broadcast({ type: "tasks:refresh", data: {} });
      }
      return jsonResponse(200, { status: "broadcast" });
    }),
  );
  r.post(
    "/api/notify/doc/*",
    guard((c) => {
      const path = (c.params["*"] as string).replace(/^\//, "");
      app.sse.broadcast({ type: "docs:updated", data: { path } });
      return jsonResponse(200, { status: "broadcast" });
    }),
  );
  r.post(
    "/api/notify/time",
    guard(async (_c, s) => {
      try {
        const { timeStateWire } = await import("./time.ts");
        app.sse.broadcast({ type: "time:updated", data: timeStateWire(s.time.getState().active) });
      } catch (e) {
        return respondError(500, errMessage(e));
      }
      return jsonResponse(200, { status: "broadcast" });
    }),
  );
  r.post(
    "/api/notify/refresh",
    guard(() => {
      app.sse.broadcast({ type: "refresh", data: { full: true } });
      return jsonResponse(200, { status: "broadcast" });
    }),
  );
}

/** A Go *PathError text; Windows tells a missing parent from a missing file. */
function fsError(op: string, path: string, e: unknown): string {
  if ((e as NodeJS.ErrnoException).code === "ENOENT") {
    return `${op} ${path}: ${goNotExistReason(existsSync(dirname(path)))}`;
  }
  return goFsError(op, path, e).message;
}

// ---- skills -------------------------------------------------------------------------------------

interface Skill {
  name: string;
  description: string;
  usage?: string;
  example?: string;
}

function parseSkill(dirName: string, content: string): Skill {
  const skill: Skill = {
    name: `/${dirName.startsWith("kn-") ? dirName.slice(3) : dirName}`,
    description: "",
  };
  let inFront = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line === "---") {
      inFront = !inFront;
      continue;
    }
    if (!inFront) break;
    const idx = line.indexOf(":");
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (key === "name") skill.name = `/${value.startsWith("kn-") ? value.slice(3) : value}`;
      else if (key === "description") skill.description = value;
    }
  }
  let inCode = false;
  let code = "";
  for (const line of content.split("\n")) {
    if (line.trim().startsWith("```")) {
      if (inCode) break;
      inCode = true;
      continue;
    }
    if (inCode) code += `${line}\n`;
  }
  if (code !== "") {
    let usage = code.trim();
    const idx = usage.indexOf("\n");
    if (idx > 0) usage = usage.slice(0, idx).trim();
    skill.usage = usage.replaceAll("mcp__knowns__", "");
  }
  return skill;
}

function loadSkills(projectRoot: string): Skill[] {
  const dir = join(projectRoot, ".claude", "skills");
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch (e) {
    throw new Error(`read skills dir: ${fsError("open", dir, e)}`);
  }
  const out: Skill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      out.push(parseSkill(entry.name, readFileSync(join(dir, entry.name, "SKILL.md"), "utf8")));
    } catch {
      // skipped, as in Go
    }
  }
  return out;
}

export function registerSkills(r: Router, app: App): void {
  r.get("/api/skills", () => {
    try {
      return jsonResponse(200, loadSkills(app.projectRoot));
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });
  r.get("/api/skills/{name}", (c) => {
    const name = c.params.name as string;
    try {
      const skill = loadSkills(app.projectRoot).find(
        (s) => s.name === name || s.name === `/${name}`,
      );
      if (skill) return jsonResponse(200, skill);
      return respondError(404, "skill not found");
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });
}

// ---- audit --------------------------------------------------------------------------------------

function auditEventJson(e: import("../../models/audit.ts").AuditEvent): Obj {
  const out: Obj = { timestamp: goTimeJson(e.timestamp), toolName: e.toolName };
  if (e.action) out.action = e.action;
  out.actionClass = e.actionClass;
  if (e.projectRoot) out.projectRoot = e.projectRoot;
  if (e.dryRun) out.dryRun = true;
  out.result = e.result;
  out.durationMs = e.durationMs;
  if (e.errorMessage) out.errorMessage = e.errorMessage;
  if (e.entityRefs && e.entityRefs.length > 0) out.entityRefs = e.entityRefs;
  // KN-4FQN0P: the agent that made the call, only for known agent clients; absent otherwise, like Go.
  if (e.client) out.client = e.client;
  if (e.argumentSummary && Object.keys(e.argumentSummary).length > 0) {
    out.argumentSummary = goMap(e.argumentSummary);
  }
  return out;
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The instant a YYYY-MM-DD calendar day starts in `tz`. */
function dayStart(day: string, tz: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return undefined;
  if (tz === "UTC") return probe;
  // Find the offset of tz at that wall-clock time (two passes cover DST edges).
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const offsetAt = (t: number): number => {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    return asUtc - t;
  };
  let t = probe.getTime() - offsetAt(probe.getTime());
  t = probe.getTime() - offsetAt(t);
  return new Date(t);
}

function buildAuditFilter(c: import("../http.ts").Ctx): AuditFilter | undefined {
  const tool = c.query("tool");
  const result = c.query("result");
  const project = c.query("project");
  const from = c.query("from");
  const to = c.query("to");
  if (tool === "" && result === "" && project === "" && from === "" && to === "") return undefined;
  const filter: AuditFilter = {};
  if (tool) filter.toolName = tool;
  if (result) filter.result = result;
  if (project) filter.project = project;
  let tz = "UTC";
  const q = c.query("timezone");
  if (q !== "" && validTimeZone(q)) tz = q;
  const since = dayStart(from, tz);
  if (since) filter.since = since;
  const until = dayStart(to, tz);
  if (until) {
    // AddDate(0,0,1).Add(-1ns): the last nanosecond of the day (ms resolution here).
    const next = dayStart(nextDay(to), tz) ?? new Date(until.getTime() + 86_400_000);
    filter.until = new Date(next.getTime() - 1);
  }
  return filter;
}

function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function registerAudit(r: Router): void {
  const store = new AuditStore();
  r.get("/api/audit/recent", (c) => {
    const v = c.query("limit");
    const n = v === "" ? undefined : atoi(v);
    const limit = n !== undefined && n > 0 ? n : 50;
    try {
      const events = store.recent(limit, buildAuditFilter(c));
      return jsonResponse(200, { count: events.length, events: events.map(auditEventJson) });
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });
  r.get("/api/audit/stats", (c) => {
    try {
      return jsonResponse(200, statsJson(store.stats(buildAuditFilter(c))));
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });
  r.get("/api/audit/analytics", (c) => {
    let days = 30;
    const v = c.query("days");
    if (v !== "") {
      const n = atoi(v);
      if (n === undefined || (n !== 7 && n !== 30 && n !== 90)) {
        return respondError(400, "days must be 7, 30, or 90");
      }
      days = n;
    }
    const timezone = c.query("timezone") || "UTC";
    if (!validTimeZone(timezone)) return respondError(400, "unknown timezone");
    const scope = c.query("scope");
    const project = c.query("project");
    const allProjects = scope === "all" || (scope === "" && project === "");
    try {
      const a = store.analytics({
        days,
        timezone,
        ...(project !== "" && { project }),
        ...(allProjects && { allProjects }),
      });
      return jsonResponse(200, analyticsJson(a));
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });
}

function nilMap<T>(m: Record<string, T> | null | undefined): unknown {
  return m == null ? null : goMap(m);
}

function statsJson(s: import("../../models/audit.ts").AuditStats): Obj {
  return {
    totalCalls: s.totalCalls,
    byTool: nilMap(s.byTool),
    byActionClass: nilMap(s.byActionClass),
    byResult: nilMap(s.byResult),
    dryRunCount: s.dryRunCount,
    executeCount: s.executeCount,
    byToolResult: s.byToolResult == null ? null : goMap(s.byToolResult),
  };
}

function analyticsJson(a: import("../../models/audit.ts").AuditAnalytics): Obj {
  const cov: Obj = {};
  if (a.coverage.startDate) cov.startDate = a.coverage.startDate;
  if (a.coverage.endDate) cov.endDate = a.coverage.endDate;
  cov.partial = a.coverage.partial;
  return {
    ...statsJson(a),
    timezone: a.timezone,
    rangeStart: a.rangeStart,
    rangeEnd: a.rangeEnd,
    coverage: cov,
    dailyBuckets:
      a.dailyBuckets === null
        ? null
        : a.dailyBuckets.map((b) => {
            const o: Obj = {
              date: b.date,
              covered: b.covered,
              totalCalls: b.totalCalls,
              successCount: b.successCount,
              errorCount: b.errorCount,
              deniedCount: b.deniedCount,
              needsAttention: b.needsAttention,
              averageDurationMs: b.averageDurationMs,
            };
            if (b.topTool) o.topTool = b.topTool;
            o.topToolCalls = b.topToolCalls;
            return o;
          }),
    tools:
      a.tools === null
        ? null
        : a.tools.map((t) => ({
            tool: t.tool,
            totalCalls: t.totalCalls,
            byResult: nilMap(t.byResult),
            averageDurationMs: t.averageDurationMs,
          })),
    byProject: nilMap(a.byProject),
    needsAttention: a.needsAttention,
    averageDurationMs: a.averageDurationMs,
  };
}

// ---- workspaces ---------------------------------------------------------------------------------

function projectJson(p: RegistryProject): Obj {
  const out: Obj = { id: p.id, name: p.name, path: p.path, lastUsed: goTimeJson(p.lastUsed) };
  if (p.store) {
    const st: Obj = { name: p.store.name, project: p.store.project };
    if (p.store.remote) st.remote = p.store.remote;
    out.store = st;
  }
  if (p.machine && Object.keys(p.machine).length > 0) out.machine = sortKeysDeep(p.machine);
  return out;
}

function scanCandidates(home: string): string[] {
  const names = [
    "",
    "Projects",
    "projects",
    "Developer",
    "developer",
    "Documents",
    "Code",
    "code",
    "repos",
    "Repos",
    "workspace",
    "Workspace",
    "workspaces",
    "Workspaces",
    "src",
    join("go", "src"),
    "dev",
    "Dev",
  ];
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const n of names) {
    const d = n === "" ? home : join(home, n);
    try {
      if (!statSync(d).isDirectory()) continue;
    } catch {
      continue;
    }
    const canonical = canonicalPath(d);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    dirs.push(canonical);
  }
  return dirs;
}

export function registerWorkspaces(r: Router, app: App): void {
  r.get("/api/workspaces/browse", (c) => {
    let dir = c.query("path");
    if (dir === "") {
      const home = process.env.HOME || process.env.USERPROFILE || homedir();
      if (!home) return respondError(500, "cannot determine home directory");
      dir = home;
    }
    const absDir = resolve(dir);
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch (e) {
      return respondError(400, `cannot read directory: ${fsError("open", absDir, e)}`);
    }
    const result: Obj[] = [];
    for (const e of entries) {
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          isDir = statSync(join(absDir, e.name)).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir || e.name.startsWith(".")) continue;
      const full = join(absDir, e.name);
      let resolved = full;
      try {
        resolved = realpathSync(full);
      } catch {
        // keep full
      }
      if (resolved.startsWith("/private")) continue;
      let isProject = false;
      const kn = join(full, ".knowns");
      try {
        if (statSync(kn).isDirectory() && existsSync(join(kn, "config.json"))) isProject = true;
      } catch {
        // not a project
      }
      let hasChildren = false;
      try {
        for (const s of readdirSync(full, { withFileTypes: true })) {
          let d = s.isDirectory();
          if (s.isSymbolicLink()) {
            try {
              d = statSync(join(full, s.name)).isDirectory();
            } catch {
              d = false;
            }
          }
          if (d && !s.name.startsWith(".")) {
            hasChildren = true;
            break;
          }
        }
      } catch {
        // unreadable
      }
      result.push({ name: e.name, path: full, isProject, hasChildren });
    }
    return jsonResponse(200, result);
  });

  r.get("/api/workspaces", () => {
    const reg = app.registry;
    if (!reg) return jsonResponse(200, []);
    const projects = reg.projects;
    if (projects.length === 0) return jsonResponse(200, []);
    return jsonResponse(200, projects.filter((p) => reg.isValid(p)).map(projectJson));
  });

  r.post("/api/workspaces/init", async (c) => {
    const body = await readStruct(c, "", {
      path: "string",
      name: "string",
      gitTrackingMode: "string",
      taskPrefix: "string",
      syncAgentFiles: "bool",
      createIfMissing: "bool",
      initGit: "bool",
    });
    if (!body.ok) return body.res;
    const rawPath = ((body.v.path as string | undefined) ?? "").trim();
    const rawName = ((body.v.name as string | undefined) ?? "").trim();
    const rawGitMode = ((body.v.gitTrackingMode as string | undefined) ?? "").trim();
    const rawTaskPrefix = ((body.v.taskPrefix as string | undefined) ?? "").trim();
    const syncAgentFiles =
      typeof body.v.syncAgentFiles === "boolean" ? body.v.syncAgentFiles : true;
    const createIfMissing = body.v.createIfMissing === true;
    const initGit = body.v.initGit === true;

    if (rawPath === "") {
      return jsonResponse(400, {
        error: "path is required",
        code: "INVALID_PATH",
        message: "Please choose a project folder first.",
      });
    }

    let gitTrackingMode: WorkspaceGitTrackingMode | undefined;
    if (rawGitMode !== "") {
      if (rawGitMode !== "git-tracked" && rawGitMode !== "git-ignored" && rawGitMode !== "none") {
        return respondError(400, 'gitTrackingMode must be "git-tracked", "git-ignored", or "none"');
      }
      gitTrackingMode = rawGitMode;
    }

    let taskPrefix: string | undefined;
    if (rawTaskPrefix !== "") {
      try {
        taskPrefix = normalizeTaskIdPrefix(rawTaskPrefix);
      } catch (e) {
        return respondError(400, errMessage(e));
      }
    }

    const reg = app.registry;
    if (!reg) return respondError(500, "registry not available");

    const absPath = resolveInitPath(rawPath);
    const checkRaw = validateProjectInitPath(absPath);
    if (!checkRaw.ok) {
      return jsonResponse(400, {
        error: checkRaw.message,
        code: checkRaw.code,
        message: checkRaw.message,
      });
    }

    const pathExists = existsSync(absPath);
    if (pathExists) {
      let isDir = false;
      try {
        isDir = statSync(absPath).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) {
        const msg = "The selected folder does not exist or is not a directory.";
        return jsonResponse(400, {
          error: msg,
          code: "INVALID_DIRECTORY",
          message: msg,
        });
      }
    } else if (!createIfMissing) {
      const msg = "The selected folder does not exist or is not a directory.";
      return jsonResponse(400, {
        error: msg,
        code: "INVALID_DIRECTORY",
        message: msg,
      });
    }

    const checkResolved = validateResolvedInitTarget(absPath, createIfMissing);
    if (!checkResolved.ok) {
      return jsonResponse(400, {
        error: checkResolved.message,
        code: checkResolved.code,
        message: checkResolved.message,
      });
    }

    let alreadyInitialized = false;
    let syncedAgentFiles: string[] = [];
    let gitInitialized = false;
    try {
      ({ alreadyInitialized, syncedAgentFiles, gitInitialized } = initializeWorkspaceDir(absPath, {
        ...(rawName !== "" ? { name: rawName } : {}),
        ...(gitTrackingMode !== undefined ? { gitTrackingMode } : {}),
        ...(taskPrefix !== undefined ? { taskPrefix } : {}),
        syncAgentFiles,
        createIfMissing,
        initGit,
      }));
    } catch (e) {
      return respondError(500, errMessage(e));
    }

    let project: RegistryProject;
    try {
      project = reg.add(absPath);
      reg.setActive(project.id);
      app.manager.switch(absPath);
    } catch (e) {
      return respondError(500, errMessage(e));
    }

    app.sse.broadcast({ type: "refresh", data: { reason: "workspace-switch" } });
    const canonical = canonicalPath(absPath);
    const found = reg.projects.find((p) => p.path === canonical) ?? project;
    return jsonResponse(200, {
      ok: true,
      alreadyInitialized,
      project: projectJson(found),
      syncedAgentFiles,
      gitInitialized,
    });
  });

  r.post("/api/workspaces/switch", async (c) => {
    const body = await readStruct(c, "", { id: "string", path: "string" });
    const id = body.ok ? ((body.v.id as string | undefined) ?? "") : "";
    const path = body.ok ? ((body.v.path as string | undefined) ?? "") : "";
    if (!body.ok || (id === "" && path === "")) return respondError(400, "id or path is required");
    const reg = app.registry;
    if (!reg) return respondError(500, "registry not available");
    let projectPath = path;
    if (projectPath === "") {
      projectPath = reg.projects.find((p) => p.id === id)?.path ?? "";
      if (projectPath === "") return respondError(404, "project not found");
    }
    try {
      app.manager.switch(projectPath);
    } catch (e) {
      return respondError(500, errMessage(e));
    }
    app.triggerAutoArchiveSweep?.(1500);
    app.sse.broadcast({ type: "refresh", data: { reason: "workspace-switch" } });
    const canonical = canonicalPath(projectPath);
    const found = reg.projects.find((p) => p.path === canonical);
    if (found) return jsonResponse(200, projectJson(found));
    return jsonResponse(200, { path: projectPath, status: "switched" });
  });

  const scanResponse = (added: RegistryProject[] | undefined): Response =>
    jsonResponse(200, !added || added.length === 0 ? [] : added.map(projectJson));

  r.post("/api/workspaces/scan", async (c) => {
    const body = await readStruct(c, "", { dirs: "strings" });
    const dirs = body.ok ? ((body.v.dirs as string[] | undefined) ?? []) : [];
    if (!body.ok || dirs.length === 0) return respondError(400, "dirs array is required");
    const reg = app.registry;
    if (!reg) return respondError(500, "registry not available");
    try {
      return scanResponse(reg.scan(dirs));
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });

  r.post("/api/workspaces/auto-scan", () => {
    const reg = app.registry;
    if (!reg) return respondError(500, "registry not available");
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    if (!home) return respondError(500, "cannot determine home directory");
    try {
      return scanResponse(reg.scan(scanCandidates(home)));
    } catch (e) {
      return respondError(500, errMessage(e));
    }
  });

  r.delete("/api/workspaces/{id}", (c) => {
    const id = c.params.id as string;
    const reg = app.registry;
    if (!reg) return respondError(500, "registry not available");
    try {
      reg.remove(id);
      app.manager.invalidateProject(id);
    } catch (e) {
      return respondError(404, errMessage(e));
    }
    return new Response(null, { status: 204 });
  });
}

void taskToWire;
void emptyJson;
void loadMachineRegistry;

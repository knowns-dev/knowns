// internal/server/routes/tasks.go

import { dirname, join } from "node:path";
import { taskLifecycleSeams } from "../../cli/commands/task-lifecycle.ts";
import { findError, isNotFound as lifecycleNotFound } from "../../domain/tasklifecycle/errors.ts";
import {
  applyStatusTransition,
  FailureConflict,
  FailureDenied,
  FailureInvalidRequest,
  FailureNone,
  FailureNotFound,
  FailurePermission,
  failureKindFor,
  type Request as LifecycleRequest,
  Service,
} from "../../domain/tasklifecycle/index.ts";
import { DEFAULT_PAGE_SIZE, parseLimit } from "../../domain/tasklifecycle/summary.ts";
import {
  eventToWire,
  historyMetadataPageToWire,
  responseToWire,
  taskToWire,
  taskVersionHistoryToWire,
  taskVersionToWire,
} from "../../domain/tasklifecycle/wire.ts";
import { effectiveTaskLifecycle } from "../../models/config.ts";
import { parseTaskLifecycleDuration } from "../../models/duration.ts";
import { normalizeTaskIdPrefix } from "../../models/id.ts";
import { type Task, taskLifecycleState } from "../../models/task.ts";
import type { Operation as TrayOperation } from "../../runtime/operation-types.ts";
import type { Storage } from "../../storage/adapters.ts";
import { goNow } from "../../storage/history/go-json.ts";
import {
  createTaskWithHistory,
  HistoryConflictError,
  MutationConflictError,
} from "../../storage/history/index.ts";
import { attachWorkedBy } from "../../storage/stores/agent-work-store.ts";
import { normalizeWorkerAssignee, UserPrefsStore } from "../../storage/stores/user-prefs-store.ts";
import {
  findMatchingWorkerProfile,
  loadWorkerPreferences,
  maybeAutoStartWorkerForTask,
  maybeAutoStopWorkersForTask,
  resolveWorkerProjectIdentity,
} from "../../workers/index.ts";
import { type App, requestProjectId, requireProjectStore, type ScopedHandler } from "../app.ts";
import { decodeStruct, type FieldType, jsonKind, timeField } from "../gojson.ts";
import { type Ctx, errMessage, jsonResponse, type Router, respondError } from "../http.ts";
import { parseLifecycle, parseTaskSort, taskIndexFor } from "../list-index.ts";
import { atoi, type Obj, readMap, readStruct } from "./support.ts";

// ---- response shape -------------------------------------------------------------------------

/** newTaskResponse: NormalizeTask then the derived lifecycleState after the Task fields. */
/** Fills Task.workedBy (KN-4FQN0P) before a task is serialized; advisory, so it never fails a request. */
export function attachAgent(s: Storage, tasks: Task[]): void {
  try {
    attachWorkedBy(tasks, s.agentWork, () => s.time.getState());
  } catch {
    // ignore
  }
}

export function taskResponse(task: Task): Obj {
  const wire = taskToWire(task);
  if (wire.labels === null || wire.labels === undefined) wire.labels = [];
  if (wire.acceptanceCriteria === null) wire.acceptanceCriteria = [];
  wire.lifecycleState = taskLifecycleState(task);
  return wire;
}

const TASK_FIELDS: Record<string, FieldType> = {
  id: "string",
  title: "string",
  description: "string",
  status: "string",
  priority: "string",
  assignee: "string",
  labels: "strings",
  parent: "string",
  subtasks: "strings",
  spec: "string",
  fulfills: "strings",
  order: "int",
  createdAt: timeField,
  updatedAt: timeField,
  completedAt: timeField,
  archivedAt: timeField,
  archived: "bool",
  acceptanceCriteria: {
    array: {
      custom: (v) =>
        jsonKind(v) === "object" &&
        (((v as Obj).text ?? "") === "" || typeof (v as Obj).text === "string") &&
        ((v as Obj).completed === undefined || typeof (v as Obj).completed === "boolean"),
      goName: "models.AcceptanceCriterion",
    },
    goName: "[]models.AcceptanceCriterion",
  },
  timeSpent: "int",
  timeEntries: "object",
  activeTimer: "object",
  canonicalHash: "string",
  implementationPlan: "string",
  implementationNotes: "string",
};
// timeEntries/activeTimer arrive as arrays/objects; accept loosely.
TASK_FIELDS.timeEntries = { array: "object", goName: "[]models.TimeEntry" };

const NULLABLE = new Set([
  "labels",
  "subtasks",
  "fulfills",
  "order",
  "completedAt",
  "archivedAt",
  "acceptanceCriteria",
  "timeEntries",
  "activeTimer",
]);

/** Applies a decoded Task JSON object onto `task` with json.Unmarshal semantics. */
function applyTaskJson(task: Task, fields: Obj, rawKeys: Obj): void {
  const t = task as unknown as Obj;
  for (const key of Object.keys(TASK_FIELDS)) {
    if (!(key in rawKeys)) continue;
    if (rawKeys[key] === null) {
      if (NULLABLE.has(key)) {
        if (key === "labels" || key === "acceptanceCriteria") t[key] = null;
        else delete t[key];
      }
      continue;
    }
    if (key in fields) {
      if (key === "acceptanceCriteria") {
        t[key] = (fields[key] as Obj[]).map((a) => ({
          text: (a.text as string | undefined) ?? "",
          completed: (a.completed as boolean | undefined) ?? false,
        }));
      } else t[key] = fields[key];
    }
  }
}

/** Canonical (lowercase-insensitive) key lookup so "Title" patches "title", as encoding/json does. */
function canonicalKeys(raw: Obj): Obj {
  const byLower = new Map(Object.keys(TASK_FIELDS).map((k) => [k.toLowerCase(), k]));
  const out: Obj = {};
  for (const [k, v] of Object.entries(raw)) out[byLower.get(k.toLowerCase()) ?? k] = v;
  return out;
}

// ---- lifecycle service ----------------------------------------------------------------------

export async function bestEffort(fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch {
    // search indexing never fails a request
  }
}

export function lifecycleService(app: App, storage: Storage): Service {
  return new Service(storage, {
    ...(taskLifecycleSeams.purgeReconciler && {
      purgeReconciler: taskLifecycleSeams.purgeReconciler,
    }),
    hooks: {
      indexTask: (id) => bestEffort(() => taskLifecycleSeams.indexTask?.(storage, id)),
      removeTask: (id) => bestEffort(() => taskLifecycleSeams.removeTask?.(storage, id)),
      emit: (event) => {
        app.sse.broadcast({ type: "tasks:lifecycle", data: eventToWire(event) });
      },
    },
  });
}

const isConflictErr = (e: Error): e is HistoryConflictError | MutationConflictError =>
  e instanceof HistoryConflictError || e instanceof MutationConflictError;

function historyPageQuery(c: Ctx): { offset: number; limit: number } | string {
  const parse = (name: string): number | undefined => {
    const v = c.query(name);
    if (v === "") return 0;
    const n = atoi(v);
    return n === undefined || n < 0 ? undefined : n;
  };
  const offset = parse("offset");
  if (offset === undefined) return "invalid history offset";
  const limit = parse("limit");
  if (limit === undefined) return "invalid history limit";
  return { offset, limit };
}

export { historyPageQuery };

function parseIncludeHistorical(c: Ctx): boolean | string {
  const values = c.url.searchParams.getAll("includeHistorical");
  if (values.length === 0) return false;
  if (values.length !== 1 || (values[0] !== "true" && values[0] !== "false")) {
    return "includeHistorical must be true or false";
  }
  return values[0] === "true";
}

export { parseIncludeHistorical };

/** Fields a list view never reads; GET /api/tasks/:id has them (KN-F1DQ03). */
const HEAVY_FIELDS = ["description", "implementationPlan", "implementationNotes", "timeEntries"];

const PREVIEW_CHARS = 140;

/** Everything but the heavy fields, plus one short line of the description for cards. */
export function summaryResponse(task: Task): Obj {
  const wire = taskResponse(task);
  for (const k of HEAVY_FIELDS) delete wire[k];
  const flat = (task.description ?? "").replace(/\s+/g, " ").trim();
  if (flat !== "")
    wire.descriptionPreview =
      flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS - 1)}…` : flat;
  return wire;
}

/** limit, cursor and the filters of GET /api/tasks; any of limit or cursor switches to the paged envelope. */
function parseListQuery(c: Ctx) {
  const p = c.url.searchParams;
  const limitRaw = p.get("limit");
  const limit = parseLimit(limitRaw ?? undefined, DEFAULT_PAGE_SIZE);
  if (typeof limit !== "number") return limit.error;
  const sort = parseTaskSort(p.get("sort"));
  if ("error" in sort) return sort.error;
  const flag = (name: string) => p.get(name) === "true" || p.get(name) === "1";
  return {
    sort,
    lifecycleRaw: p.get("lifecycle"),
    summary: flag("summary"),
    paged: limitRaw !== null || p.has("cursor"),
    limit,
    cursor: p.get("cursor") ?? undefined,
    query: {
      status: p.get("status") ?? undefined,
      priority: p.get("priority") ?? undefined,
      assignee: p.get("assignee") ?? undefined,
      unassigned: flag("unassigned") || undefined,
      label: p.get("label") ?? undefined,
      parent: p.get("parent") ?? undefined,
      query: p.get("query") ?? undefined,
    },
  };
}

function loadTimeEntries(s: Storage, t: Task): void {
  try {
    const entries = s.time.getEntries(t.id);
    t.timeEntries = entries;
  } catch {
    // Go ignores the error and keeps whatever the task had
  }
}

function lifecycleStatus(response: Parameters<typeof failureKindFor>[0], err?: Error): number {
  switch (failureKindFor(response, err)) {
    case FailureNone:
      return 200;
    case FailureInvalidRequest:
      return 400;
    case FailurePermission:
      return 403;
    case FailureNotFound:
      return 404;
    case FailureConflict:
    case FailureDenied:
      return 409;
    default:
      return 500;
  }
}

const isBatchRun = (r: LifecycleRequest): boolean =>
  r.execute === true &&
  (r.operation === "batch_archive" || r.operation === "batch_unarchive") &&
  (r.ids?.length ?? 0) > 0;

async function executeLifecycle(
  app: App,
  storage: Storage,
  request: LifecycleRequest,
  background = false,
): Promise<Response> {
  if (!request.actor) request.actor = "api";
  // An executed batch is an operation of the Activity Tray: progress per chunk, cancel after the
  // current chunk, and (background) an answer at once so closing the dialog changes nothing.
  if (isBatchRun(request)) {
    // A background batch (the tray's) runs only what the preview calls eligible; a plain request
    // keeps the API's own contract (every id is processed and the denied ones are reported).
    const run = await startBatchOperation(app, storage, request, "as-sent");
    if (background) return jsonResponse(202, { operation: run.operation });
    const { response, error } = await run.done;
    return jsonResponse(lifecycleStatus(response, error), responseToWire(response));
  }
  const { response, error } = await lifecycleService(app, storage).executePublic(
    request,
    app.opts.allowTaskHardDelete === true,
  );
  return jsonResponse(lifecycleStatus(response, error), responseToWire(response));
}

type LifecycleOutcome = Awaited<ReturnType<Service["executePublic"]>>;

/**
 * The ids of a batch the lifecycle rules would change now. A batch with none of them is "nothing to
 * archive" (a finished operation), not a denied request; a run again carries only these ids.
 */
async function eligibleOnly(
  app: App,
  storage: Storage,
  request: LifecycleRequest,
): Promise<{ ids: string[]; preview: LifecycleOutcome }> {
  const preview = await lifecycleService(app, storage).executePublic(
    { ...request, execute: false },
    app.opts.allowTaskHardDelete === true,
  );
  const eligible = new Set(preview.response.items.filter((i) => i.eligible).map((i) => i.taskId));
  return { ids: (request.ids ?? []).filter((id) => eligible.has(id)), preview };
}

async function startBatchOperation(
  app: App,
  storage: Storage,
  request: LifecycleRequest,
  mode: "as-sent" | "retry" = "as-sent",
): Promise<{ operation: TrayOperation; done: Promise<LifecycleOutcome> }> {
  if (mode === "retry" && request.operation === "batch_archive") {
    const { ids, preview } = await eligibleOnly(app, storage, request);
    if (ids.length === 0) {
      const handle = app.operations.start({
        kind: request.operation,
        title: "Nothing to archive",
        project: projectNameOf(storage),
        projectRoot: storage.store.projectRoot,
        state: "running",
      });
      const why = unchangedReasons(
        preview.response.items.map((i) => ({
          taskId: i.taskId,
          changed: false,
          reasons: i.reasons,
        })),
      );
      handle.finish(`None of the ${(request.ids ?? []).length} tasks can be archived now${why}`);
      return {
        operation: app.operations.get(handle.id) as TrayOperation,
        done: Promise.resolve(preview),
      };
    }
    // A run again takes only what can be changed now. A first run is answered at once (a preview of
    // hundreds of tasks would delay the 202) and keeps the ids it was sent.
    request = { ...request, ids };
  }
  return startBatchRun(app, storage, request);
}

function projectNameOf(storage: Storage): string | null {
  try {
    return storage.config.load()?.name ?? null;
  } catch {
    return null;
  }
}

function startBatchRun(
  app: App,
  storage: Storage,
  request: LifecycleRequest,
): { operation: TrayOperation; done: Promise<LifecycleOutcome> } {
  const archive = request.operation === "batch_archive";
  const total = request.ids?.length ?? 0;
  const verb = archive ? "Archiving" : "Restoring";
  let project: string | null = null;
  try {
    project = storage.config.load()?.name ?? null;
  } catch {
    project = null;
  }
  let remaining: readonly string[] = request.ids ?? [];
  const handle = app.operations.start({
    kind: request.operation,
    title: `${verb} ${total} ${total === 1 ? "task" : "tasks"}`,
    project,
    projectRoot: storage.store.projectRoot,
    progress: { done: 0, total },
    cancellable: true,
    // "Run again" retries only what is left: the tasks this run did not change.
    // Run again re-previews what is left: only the tasks that can be changed now are sent.
    retry: async () =>
      (await startBatchOperation(app, storage, { ...request, ids: [...remaining] }, "retry"))
        .operation,
  });
  const done = (async (): Promise<LifecycleOutcome> => {
    let outcome: LifecycleOutcome;
    try {
      outcome = await lifecycleService(app, storage).executePublic(
        request,
        app.opts.allowTaskHardDelete === true,
        {
          onProgress: (processed, of) => handle.progress(processed, of),
          shouldStop: () => handle.cancelRequested,
        },
      );
    } catch (e) {
      handle.fail(errMessage(e));
      throw e;
    }
    const r = outcome.response;
    const word = archive ? "archived" : "restored";
    const changedIds = new Set(r.items.filter((i) => i.changed).map((i) => i.taskId));
    remaining = (request.ids ?? []).filter((id) => !changedIds.has(id));
    const left = Math.max(0, total - r.processed);
    const why = unchangedReasons(r.items);
    if (r.stopped) handle.cancelled(`${r.changed} ${word}, ${left} left${why}`);
    else if (
      archive &&
      r.changed === 0 &&
      r.items.length > 0 &&
      r.items.every(
        (i) =>
          (i.reasons?.length ?? 0) > 0 && !i.reasons?.some((x) => x.code === "operation_failed"),
      )
    ) {
      // Not a failure: none of the tasks can be archived now (not done, or held by an active child).
      handle.finish(`Nothing to archive${why}`);
    } else if (outcome.error) {
      handle.fail(
        firstLine(errMessage(outcome.error)),
        `${r.changed} ${word}, ${r.items.filter((i) => !i.changed).length} not changed${why}`,
      );
    } else {
      const skipped = r.items.filter((i) => !i.changed).length;
      handle.finish(`${r.changed} ${word}${skipped > 0 ? `, ${skipped} not changed` : ""}${why}`);
    }
    return outcome;
  })();
  // Background callers never await it: a rejection must not become unhandled.
  done.catch(() => {});
  const operation = app.operations.get(handle.id) as TrayOperation;
  return { operation, done };
}

const REASONS_SHOWN = 3;

/** ": #12 Task has an active child; #15 Task is not done (+4 more)": why tasks of a batch did not change. */
function unchangedReasons(
  items: readonly {
    taskId: string;
    changed: boolean;
    reasons: readonly { message: string }[] | null;
  }[],
): string {
  const rows = items.filter((i) => !i.changed && (i.reasons?.length ?? 0) > 0);
  if (rows.length === 0) return "";
  const shown = rows
    .slice(0, REASONS_SHOWN)
    .map((i) => `#${i.taskId} ${firstLine(i.reasons?.[0]?.message ?? "")}`);
  const more = rows.length - shown.length;
  return `: ${shown.join("; ")}${more > 0 ? ` (+${more} more)` : ""}`;
}

const firstLine = (s: string): string => s.split("\n", 1)[0]?.slice(0, 300) ?? "";

function normalizeAssigneeHandle(assignee: string | undefined): string {
  return normalizeWorkerAssignee(assignee)?.toLowerCase() ?? "";
}

const LIFECYCLE_FIELDS: Record<string, FieldType> = {
  operation: "string",
  taskId: "string",
  ids: "strings",
  execute: "bool",
  actor: "string",
  reason: "string",
  confirmed: "bool",
  status: "string",
  minimumAgeMs: "int64",
  expectedHash: "string",
  expectedHashes: "stringMap",
  background: "bool",
};

async function decodeLifecycleRequest(
  c: Ctx,
): Promise<
  { ok: true; req: LifecycleRequest; background?: boolean } | { ok: false; res: Response }
> {
  const req = {
    operation: "" as LifecycleRequest["operation"],
    execute: false,
  } as LifecycleRequest;
  // No body (Content-Length 0) is a plain request.
  const text = await c.text();
  if (text.length === 0) return { ok: true, req };
  const r = await readStruct(c, "Request", LIFECYCLE_FIELDS);
  if (!r.ok) return r;
  const v = r.v;
  if (v.operation !== undefined) req.operation = v.operation as LifecycleRequest["operation"];
  if (v.taskId !== undefined) req.taskId = v.taskId as string;
  if (v.ids !== undefined) req.ids = v.ids as string[];
  if (v.execute !== undefined) req.execute = v.execute as boolean;
  if (v.actor !== undefined) req.actor = v.actor as string;
  if (v.reason !== undefined) req.reason = v.reason as string;
  if (v.confirmed !== undefined) req.confirmed = v.confirmed as boolean;
  if (v.status !== undefined) req.status = v.status as string;
  if (v.minimumAgeMs !== undefined) req.minimumAgeMs = v.minimumAgeMs as number;
  if (v.expectedHash !== undefined) req.expectedHash = v.expectedHash as string;
  if (v.expectedHashes !== undefined)
    req.expectedHashes = v.expectedHashes as Record<string, string>;
  return { ok: true, req, background: v.background === true };
}

export function registerTasks(r: Router, app: App): void {
  const guard = (h: ScopedHandler) => requireProjectStore(app, h);

  r.get(
    "/api/tasks",
    guard((c, s) => {
      const inc = parseIncludeHistorical(c);
      if (typeof inc === "string") return respondError(400, inc);
      const q = parseListQuery(c);
      if (typeof q === "string") return respondError(400, q);
      const lifecycle = parseLifecycle(q.lifecycleRaw, inc);
      if (typeof lifecycle !== "string") return respondError(400, lifecycle.error);
      const index = taskIndexFor(s.tasks);
      // The index serves frozen, shared tasks; a response copies the ones it shows.
      const shown = (tasks: readonly Task[]): Task[] => {
        const copies = tasks.map((t) => ({ ...t }));
        attachAgent(s, copies);
        return copies;
      };
      const wire = (t: Task): Obj => {
        if (q.summary) return summaryResponse(t);
        loadTimeEntries(s, t);
        return taskResponse(t);
      };
      try {
        if (!q.paged) {
          // The unpaged call old UIs make: every task, in full unless summary=true.
          const all = index.all({ lifecycle, sort: q.sort, query: q.query });
          return jsonResponse(200, shown(all).map(wire));
        }
        const page = index.page({
          lifecycle,
          sort: q.sort,
          query: q.query,
          limit: q.limit,
          ...(q.cursor !== undefined && { cursor: q.cursor }),
        });
        if ("error" in page) return respondError(400, page.error);
        const body: Obj = {
          tasks: shown(page.items).map(wire),
          total: page.total,
          limit: page.limit,
        };
        if (page.nextCursor) body.nextCursor = page.nextCursor;
        return jsonResponse(200, body);
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  // Counts per status (and of the archive), under every filter but status, without a page.
  r.get(
    "/api/tasks/counts",
    guard((c, s) => {
      const q = parseListQuery(c);
      if (typeof q === "string") return respondError(400, q);
      const inc = parseIncludeHistorical(c);
      if (typeof inc === "string") return respondError(400, inc);
      const lifecycle = parseLifecycle(q.lifecycleRaw, inc);
      if (typeof lifecycle !== "string") return respondError(400, lifecycle.error);
      try {
        return jsonResponse(200, taskIndexFor(s.tasks).counts(q.query, lifecycle));
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  r.post(
    "/api/tasks",
    guard(async (c, s) => {
      const body = await readStruct(c, "taskCreateRequest", { ...TASK_FIELDS, prefix: "string" });
      if (!body.ok) return body.res;
      const task: Task = {
        id: "",
        title: "",
        status: "",
        priority: "",
        labels: null,
        createdAt: "",
        updatedAt: "",
        archived: false,
        acceptanceCriteria: null,
        timeSpent: 0,
      };
      applyTaskJson(task, body.v, canonicalKeys(body.raw as Obj));
      const prefix = (body.v.prefix as string | undefined) ?? "";
      try {
        normalizeTaskIdPrefix(prefix);
      } catch (e) {
        return respondError(400, errMessage(e));
      }
      const nowDate = new Date();
      const now = goNow(nowDate);
      if (!task.createdAt) task.createdAt = now;
      task.updatedAt = now;
      let requested = task.status;
      if (requested === "") requested = "todo";
      task.status = "todo";
      delete task.completedAt;
      task.archived = false;
      delete task.archivedAt;
      applyStatusTransition(task, requested, nowDate);
      if (task.priority === "") task.priority = "medium";
      if (task.labels === null) task.labels = [];
      try {
        await createTaskWithHistory(
          s.ctx,
          task,
          { changes: s.versions.trackChanges(null, task) },
          prefix,
        );
      } catch (e) {
        return respondError(500, errMessage(e));
      }
      await bestEffort(() => taskLifecycleSeams.indexTask?.(s, task.id));
      attachAgent(s, [task]);
      const response = taskResponse(task);
      app.sse.broadcast({ type: "tasks:updated", data: { task: response } });
      return jsonResponse(201, response);
    }),
  );

  r.get(
    "/api/tasks/{id}",
    guard((c, s) => {
      let task: Task;
      try {
        task = s.tasks.get(c.params.id as string);
      } catch (e) {
        return respondError(404, errMessage(e));
      }
      loadTimeEntries(s, task);
      const timer = s.time.getActiveTimer(task.id);
      if (timer) task.activeTimer = timer;
      else delete task.activeTimer;
      attachAgent(s, [task]);
      return jsonResponse(200, taskResponse(task));
    }),
  );

  r.put(
    "/api/tasks/{id}",
    guard(async (c, s) => {
      const id = c.params.id as string;
      const m = await readMap(c);
      if (!m.ok) return m.res;
      const patch = { ...m.v };
      let expectedHash = "";
      if ("expectedHash" in patch) {
        const v = patch.expectedHash;
        if (v !== null && typeof v !== "string")
          return respondError(400, "expectedHash must be a string");
        expectedHash = (v as string | null) ?? "";
        delete patch.expectedHash;
      }
      const keys = canonicalKeys(patch);
      let previousStatus: string | undefined;
      let previousAssignee: string | undefined;
      let updated: Task;
      try {
        updated = await lifecycleService(app, s).updateTask(id, {
          actor: "api",
          expectedHash,
          mutate: (task) => {
            previousStatus = task.status;
            previousAssignee = task.assignee;
            // Marshal, overlay the patch keys, unmarshal back: typed decoding errors surface here.
            applyTaskJson(task, checkTaskPatch(keys), keys);
          },
        });
      } catch (e) {
        let status = 500;
        if (lifecycleNotFound(e)) status = 404;
        if (findError(e, isConflictErr)) status = 409;
        return respondError(status, errMessage(e));
      }
      attachAgent(s, [updated]);
      const response = taskResponse(updated);
      app.sse.broadcast({ type: "tasks:updated", data: { task: response } });

      const noAutoStart = (c.req.headers.get("x-knowns-no-autostart") ?? "").trim() === "1";
      const enteredInProgress =
        previousStatus !== "in-progress" && updated.status === "in-progress";
      const assigneeChangedWhileInProgress =
        updated.status === "in-progress" &&
        normalizeAssigneeHandle(previousAssignee) !== normalizeAssigneeHandle(updated.assignee);
      if (
        !noAutoStart &&
        app.workerRunner &&
        (enteredInProgress || assigneeChangedWhileInProgress)
      ) {
        try {
          const prefsStore = new UserPrefsStore(
            app.registry ? join(dirname(app.registry.filePath), "preferences.json") : undefined,
          );
          const prefs = loadWorkerPreferences(prefsStore);
          if (findMatchingWorkerProfile(prefs, updated.assignee)) {
            const requestedProjectId = requestProjectId(c);
            const regEntry =
              app.registry?.findByPath(s.store.projectRoot) ??
              app.registry?.findByKnowledgeRoot(s.store.root);
            const identity = resolveWorkerProjectIdentity(s);
            const projectId = requestedProjectId || regEntry?.id || identity.projectId;
            const projectName = regEntry?.name || identity.projectName;
            void maybeAutoStartWorkerForTask({
              runner: app.workerRunner,
              storage: s,
              projectId,
              projectName,
              projectRoot: s.store.projectRoot,
              task: updated,
              prefs,
              prefsStore,
              sse: app.sse,
            }).catch(() => {
              // best-effort: auto-start must never fail PUT /api/tasks/{id}
            });
          }
        } catch {
          // best-effort: ignore preference loading or dispatch errors
        }
      }

      const noAutoStop = (c.req.headers.get("x-knowns-no-autostop") ?? "").trim() === "1";
      if (
        !noAutoStop &&
        app.workerRunner &&
        previousStatus !== "done" &&
        updated.status === "done"
      ) {
        try {
          const prefsStore = new UserPrefsStore(
            app.registry ? join(dirname(app.registry.filePath), "preferences.json") : undefined,
          );
          const requestedProjectId = requestProjectId(c);
          const regEntry =
            app.registry?.findByPath(s.store.projectRoot) ??
            app.registry?.findByKnowledgeRoot(s.store.root);
          const identity = resolveWorkerProjectIdentity(s);
          const projectId = requestedProjectId || regEntry?.id || identity.projectId;
          void maybeAutoStopWorkersForTask({
            runner: app.workerRunner,
            taskId: updated.id,
            taskStatus: updated.status,
            projectId,
            projectRoot: s.store.projectRoot,
            prefsStore,
            sse: app.sse,
          }).catch(() => {
            // best-effort: auto-stop must never fail PUT /api/tasks/{id}
          });
        } catch {
          // best-effort: ignore preference loading or dispatch errors
        }
      }

      if (previousStatus !== "done" && updated.status === "done") {
        try {
          const lc = effectiveTaskLifecycle(s.config.load().settings);
          if (lc.autoArchive && parseTaskLifecycleDuration(lc.archiveAfter) === 0n) {
            app.triggerAutoArchiveSweep?.(1500);
          }
        } catch {
          // best-effort: auto-archive trigger must never fail PUT /api/tasks/{id}
        }
      }

      return jsonResponse(200, response);
    }),
  );

  r.post(
    "/api/tasks/batch-archive",
    guard(async (c, s) => {
      const body = await readStruct(c, "batchArchiveRequest", {
        ids: "strings",
        execute: "bool",
        actor: "string",
        minimumAgeMs: "int64",
        olderThanMs: "int64",
        expectedHashes: "stringMap",
        background: "bool",
      });
      if (!body.ok) return body.res;
      const v = body.v;
      const minimumAge = (v.minimumAgeMs ?? v.olderThanMs) as number | undefined;
      return executeLifecycle(
        app,
        s,
        {
          operation: "batch_archive",
          ...(v.ids !== undefined && { ids: v.ids as string[] }),
          execute: (v.execute as boolean | undefined) ?? false,
          ...(v.actor !== undefined && { actor: v.actor as string }),
          ...(minimumAge !== undefined && { minimumAgeMs: minimumAge }),
          ...(v.expectedHashes !== undefined && {
            expectedHashes: v.expectedHashes as Record<string, string>,
          }),
        },
        v.background === true,
      );
    }),
  );

  r.post(
    "/api/tasks/batch-unarchive",
    guard(async (c, s) => {
      const d = await decodeLifecycleRequest(c);
      if (!d.ok) return d.res;
      d.req.operation = "batch_unarchive";
      return executeLifecycle(app, s, d.req, d.background === true);
    }),
  );

  r.post(
    "/api/tasks/auto-archive",
    guard(async (_c, s) => {
      try {
        const result = await lifecycleService(app, s).autoArchive("api");
        app.sse.broadcast({
          type: "tasks:lifecycle-sweep",
          data: { error: "", result: responseToWire(result) },
        });
        return jsonResponse(200, {
          archived: result.changed,
          checked: result.processed,
          result: responseToWire(result),
        });
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  r.post(
    "/api/tasks/reorder",
    guard(async (c, s) => {
      const body = await readStruct(c, "reorderRequest", {
        orders: {
          array: {
            custom: (v) =>
              jsonKind(v) === "object" &&
              ((v as Obj).id === undefined || typeof (v as Obj).id === "string") &&
              ((v as Obj).order === undefined || Number.isInteger((v as Obj).order)),
            goName: "routes.reorderItem",
          },
          goName: "[]routes.reorderItem",
        },
        expectedHashes: "stringMap",
      });
      if (!body.ok) return body.res;
      const items = ((body.v.orders as Obj[] | undefined) ?? []).map((o) => ({
        taskId: (o.id as string | undefined) ?? "",
        order: (o.order as number | undefined) ?? 0,
      }));
      let updated: number;
      try {
        updated = await lifecycleService(app, s).reorderTasks(
          items,
          body.v.expectedHashes as Record<string, string> | undefined,
        );
      } catch (e) {
        let status = 500;
        if (findError(e, isConflictErr)) status = 409;
        else if (lifecycleNotFound(e)) status = 404;
        return respondError(status, errMessage(e));
      }
      if (updated > 0) app.sse.broadcast({ type: "tasks:reordered", data: { updated } });
      return jsonResponse(200, { success: true, updated });
    }),
  );

  r.post(
    "/api/tasks/sync-spec-acs",
    guard((_c, s) => {
      let tasks: Task[];
      try {
        tasks = s.tasks.listAll();
      } catch (e) {
        return respondError(500, errMessage(e));
      }
      let synced = 0;
      for (const t of tasks) {
        if (t.status !== "done" || !t.spec || (t.fulfills ?? []).length === 0) continue;
        try {
          s.docs.get(t.spec);
        } catch {
          continue;
        }
        synced++;
      }
      if (synced > 0) app.sse.broadcast({ type: "docs:updated", data: { synced } });
      return jsonResponse(200, { success: true, synced });
    }),
  );

  for (const [path, op] of [
    ["archive", "archive"],
    ["unarchive", "reopen"],
    ["hard-delete", "hard_delete"],
  ] as const) {
    r.post(
      `/api/tasks/{id}/${path}`,
      guard(async (c, s) => {
        const d = await decodeLifecycleRequest(c);
        if (!d.ok) return d.res;
        d.req.operation = op;
        d.req.taskId = c.params.id as string;
        if (op === "hard_delete") d.req.execute = d.req.confirmed === true;
        return executeLifecycle(app, s, d.req);
      }),
    );
  }

  r.get(
    "/api/tasks/{id}/history",
    guard(async (c, s) => {
      const id = c.params.id as string;
      const meta = c.query("metadata");
      if (meta.toLowerCase() === "true" || c.query("offset") !== "" || c.query("limit") !== "") {
        const q = historyPageQuery(c);
        if (typeof q === "string") return respondError(400, q);
        try {
          const page = await s.versions.listTaskHistoryMetadata(id, q.offset, q.limit);
          return jsonResponse(200, historyMetadataPageToWire(page));
        } catch (e) {
          return respondError(500, errMessage(e));
        }
      }
      try {
        const h = await s.versions.getHistory(id);
        return jsonResponse(200, taskVersionHistoryToWire(h));
      } catch (e) {
        return respondError(500, errMessage(e));
      }
    }),
  );

  r.get(
    "/api/tasks/{id}/history/{revision}",
    guard(async (c, s) => {
      try {
        const v = await s.versions.getTaskRevisionDetail(
          c.params.id as string,
          c.params.revision as string,
        );
        return jsonResponse(200, taskVersionToWire(v));
      } catch (e) {
        return respondError(404, errMessage(e));
      }
    }),
  );
}

/** Type-checks a PUT patch against the Task fields; throws Go's UnmarshalTypeError text. */
function checkTaskPatch(keys: Obj): Obj {
  return decodeStruct(keys, "Task", TASK_FIELDS);
}

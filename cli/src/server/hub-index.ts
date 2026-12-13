// Persistent SQLite-backed metadata index for Multi-Project Hub (/api/hub/*).
//
// Solves two scaling problems when a workspace has many repositories with many tasks:
// 1. Warm requests: skips per-file statSync/readdirSync when directories are unchanged
//    (DirFreshness + fs.watch) and answers summary/counts/paged queries via indexed SQLite queries.
// 2. Cold restarts: persists lightweight task metadata, summary rollups & directory signatures in
//    `~/.knowns/cache/hub-meta.sqlite` (or `:memory:` without a registry). On restart, unchanged
//    directories serve immediately from SQLite (< 5ms) and schedule an async background stat pass
//    to catch any rare in-place edits made while the server was stopped.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Doc } from "../models/doc.ts";
import type { AcceptanceCriterion, Task } from "../models/task.ts";
import { taskLifecycleState } from "../models/task.ts";
import type { Storage } from "../storage/adapters.ts";
import { DIR_RACY_MS, DirFreshness } from "../storage/core/dir-freshness.ts";
import { readUtf8Retrying } from "../storage/core/fs-retry.ts";
import type { ValidProjectEntry } from "../storage/core/manager.ts";
import { statSignature, statSignatureStrict } from "../storage/core/stat-signature.ts";
import { parseTaskMetaContent } from "../storage/stores/task-meta.ts";
import { storageFor } from "./app.ts";
import { docIndexFor } from "./list-index.ts";
import type { Obj } from "./routes/support.ts";
import { attachAgent } from "./routes/tasks.ts";

const SCHEMA_VERSION = "2";
const VERIFY_CHUNK_SIZE = 32;
const HUB_FRESHNESS_MAX_AGE_MS = 2000;
const GLOBAL_MEM_FRESHNESS_MS = 2000;

export const HUB_TASK_SORT_KEYS = [
  "updated",
  "updated-desc",
  "created",
  "created-desc",
  "priority",
  "priority-desc",
  "status",
  "status-desc",
  "id",
  "id-desc",
  "title",
  "title-desc",
  "assignee",
  "assignee-desc",
  "spec",
  "spec-desc",
  "progress",
  "progress-desc",
  "board",
] as const;

export type HubTaskSort = (typeof HUB_TASK_SORT_KEYS)[number];

export function parseHubTaskSort(raw: string): HubTaskSort | { error: string } {
  const s = raw.trim().toLowerCase();
  if (s === "") return "updated-desc";
  if ((HUB_TASK_SORT_KEYS as readonly string[]).includes(s)) return s as HubTaskSort;
  return { error: `invalid sort: must be one of ${HUB_TASK_SORT_KEYS.join(", ")}` };
}

function normalizeHandle(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^@+/, "").toLowerCase();
}

function isSpecDoc(doc: Doc): boolean {
  const p = doc.path.replace(/^\/+/, "").toLowerCase();
  if (p.startsWith("specs/") || p === "specs") return true;
  return (doc.tags ?? []).some((t) => t.trim().toLowerCase() === "spec");
}

function dirSignatureNow(dir: string, now: number = Date.now()): string | undefined {
  try {
    const st = statSync(dir, { bigint: true });
    const horizon = BigInt(Math.trunc(now - DIR_RACY_MS));
    if (st.mtimeMs >= horizon || st.ctimeMs >= horizon) return undefined;
    return statSignatureStrict(st);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : undefined;
  }
}

function fileSignatureNow(filePath: string, now: number = Date.now()): string | undefined {
  try {
    const st = statSync(filePath, { bigint: true });
    return statSignature(st, now);
  } catch {
    return undefined;
  }
}

function countMdFiles(dir: string, prefix = ""): number {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    let n = 0;
    for (const e of entries) {
      if (e.isDirectory() || !e.name.endsWith(".md")) continue;
      if (prefix !== "" && !e.name.startsWith(prefix)) continue;
      n++;
    }
    return n;
  } catch {
    return 0;
  }
}

function collectDocSubdirs(root: string): string[] {
  const dirs: string[] = [];
  const walk = (dir: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirs.push(dir);
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".")) {
        walk(join(dir, e.name));
      }
    }
  };
  walk(root);
  return dirs;
}

function docDirsSignature(storage: Storage, now: number): string | undefined {
  const roots = [storage.docs.docsDir(), storage.docs.importsDir()];
  const allDirs: string[] = [];
  for (const r of roots) {
    if (!existsSync(r)) {
      allDirs.push(r);
      continue;
    }
    allDirs.push(...collectDocSubdirs(r));
  }
  const parts: string[] = [];
  for (const d of allDirs) {
    const sig = dirSignatureNow(d, now);
    if (sig === undefined) return undefined;
    parts.push(`${d}=${sig}`);
  }
  return parts.join("|");
}

interface ProjectStateRow {
  project_id: string;
  knowledge_root: string;
  project_name: string;
  default_assignee: string;
  config_sig: string | null;
  tasks_dir_sig: string | null;
  archive_dir_sig: string | null;
  docs_dir_sig: string | null;
  decisions_dir_sig: string | null;
  memory_dir_sig: string | null;
  open_tasks: number;
  in_progress_tasks: number;
  total_tasks: number;
  active_preview_json: string;
  active_labels_json: string;
  docs_count: number;
  specs_count: number;
  decisions_count: number;
  memories_count: number;
  synced_at_ms: number;
}

interface HubTaskRow {
  project_id: string;
  task_id: string;
  archived: number;
  file_path: string;
  title: string;
  status: string;
  priority: string;
  assignee: string;
  assignee_norm: string;
  labels_json: string;
  parent: string;
  spec: string;
  fulfills_json: string;
  order_num: number | null;
  time_spent: number;
  created_at: string;
  created_ms: number;
  updated_at: string;
  updated_ms: number;
  completed_at: string | null;
  archived_at: string | null;
  ac_json: string;
  ac_total: number;
  ac_done: number;
  desc_preview: string;
}

interface ProjectMemState {
  tasksFresh: DirFreshness;
  archiveFresh: DirFreshness;
  docsFresh: DirFreshness;
  decisionsFresh: DirFreshness;
  memoryFresh: DirFreshness;
  configSig: string | undefined;
  projectName: string;
  defaultAssignee: string;
  tasksSynced: boolean;
  archiveSynced: boolean;
  knowledgeSynced: boolean;
  bgVerified: boolean;
  cachedRow: ProjectStateRow | undefined;
}

export interface ProjectSummaryMetrics {
  projectName: string;
  defaultAssignee: string;
  openTasks: number;
  inProgressTasks: number;
  totalTasks: number;
  docs: number;
  specs: number;
  decisions: number;
  memories: number;
  activeTasksPreview: Obj[];
}

export interface HubTaskQueryOpts {
  entries: readonly ValidProjectEntry[];
  view: "all" | "mine";
  projectFilter?: string;
  lifecycle?: "current" | "active" | "done" | "archived" | "all";
  includeArchived: boolean;
  statusSet?: Set<string>;
  prioritySet?: Set<string>;
  label?: string;
  parent?: string;
  unassigned?: boolean;
  searchNeedle?: string;
  assigneeOverride?: string;
  mineHandlesByProject?: Map<string, Set<string> | null>;
  sort: HubTaskSort;
  summary: boolean;
  paged: boolean;
  limit: number;
  cursor?: string;
}

export interface HubTaskQueryResult {
  tasks: Obj[];
  total: number;
  projects: Array<{ id: string; name: string }>;
  limit?: number;
  nextCursor?: string;
}

export interface HubTaskCountsResult {
  total: number;
  byStatus: Record<string, number>;
  byProject: Record<string, number>;
  byAssignee: Record<string, number>;
  labels: string[];
  archivedTotal: number;
  projects: Array<{ id: string; name: string }>;
}

interface DecodedCursor {
  /** Keyset tuple for updated-desc: [updatedMs, taskId, projectId] */
  u?: [number, string, string];
  /** Offset fallback for secondary sort orders */
  o?: number;
}

function encodeHubCursor(c: DecodedCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function decodeHubCursor(raw: string): DecodedCursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as DecodedCursor;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    if (
      parsed.u !== undefined &&
      (!Array.isArray(parsed.u) ||
        parsed.u.length !== 3 ||
        typeof parsed.u[0] !== "number" ||
        typeof parsed.u[1] !== "string" ||
        typeof parsed.u[2] !== "string")
    ) {
      return undefined;
    }
    if (parsed.o !== undefined && (typeof parsed.o !== "number" || parsed.o < 0)) {
      return undefined;
    }
    if (parsed.u === undefined && parsed.o === undefined) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function parseJsonArray<T>(raw: string): T[] {
  if (raw === "[]" || raw === "") return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

export class HubMetaIndex {
  private readonly db: Database;
  private readonly mem = new Map<string, ProjectMemState>();
  private readonly globalMemFresh = new DirFreshness({ maxAgeMs: GLOBAL_MEM_FRESHNESS_MS });
  private globalMemCount: number | undefined;
  private readonly bgQueue: Array<{ projectId: string; dir: string; archived: 0 | 1 }> = [];
  private bgRunning = false;
  private closed = false;
  private readonly onBgDiff?: () => void;

  // Prepared statements
  private readonly stmtGetProject: ReturnType<Database["query"]>;
  private readonly stmtUpsertProject: ReturnType<Database["query"]>;
  private readonly stmtListFileSigs: ReturnType<Database["query"]>;
  private readonly stmtDeleteFile: ReturnType<Database["query"]>;
  private readonly stmtUpsertTask: ReturnType<Database["query"]>;
  private readonly stmtProjectRollupCounts: ReturnType<Database["query"]>;
  private readonly stmtProjectRollupPreview: ReturnType<Database["query"]>;
  private readonly stmtProjectRollupLabels: ReturnType<Database["query"]>;

  constructor(dbPath: string, opts: { onBgDiff?: () => void } = {}) {
    this.onBgDiff = opts.onBgDiff;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    let db: Database;
    try {
      db = new Database(dbPath, { create: true });
      db.exec(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;",
      );
    } catch {
      db = new Database(":memory:");
    }
    this.db = db;
    this.initSchema();

    this.stmtGetProject = this.db.query("SELECT * FROM project_state WHERE project_id = ?");
    this.stmtUpsertProject = this.db.query(`
      INSERT INTO project_state (
        project_id, knowledge_root, project_name, default_assignee, config_sig,
        tasks_dir_sig, archive_dir_sig, docs_dir_sig, decisions_dir_sig, memory_dir_sig,
        open_tasks, in_progress_tasks, total_tasks, active_preview_json, active_labels_json,
        docs_count, specs_count, decisions_count, memories_count, synced_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        knowledge_root = excluded.knowledge_root,
        project_name = excluded.project_name,
        default_assignee = excluded.default_assignee,
        config_sig = excluded.config_sig,
        tasks_dir_sig = excluded.tasks_dir_sig,
        archive_dir_sig = excluded.archive_dir_sig,
        docs_dir_sig = excluded.docs_dir_sig,
        decisions_dir_sig = excluded.decisions_dir_sig,
        memory_dir_sig = excluded.memory_dir_sig,
        open_tasks = excluded.open_tasks,
        in_progress_tasks = excluded.in_progress_tasks,
        total_tasks = excluded.total_tasks,
        active_preview_json = excluded.active_preview_json,
        active_labels_json = excluded.active_labels_json,
        docs_count = excluded.docs_count,
        specs_count = excluded.specs_count,
        decisions_count = excluded.decisions_count,
        memories_count = excluded.memories_count,
        synced_at_ms = excluded.synced_at_ms
    `);
    this.stmtListFileSigs = this.db.query(
      "SELECT file_name, file_sig, file_path FROM hub_tasks WHERE project_id = ? AND archived = ?",
    );
    this.stmtDeleteFile = this.db.query(
      "DELETE FROM hub_tasks WHERE project_id = ? AND archived = ? AND file_name = ?",
    );
    this.stmtUpsertTask = this.db.query(`
      INSERT INTO hub_tasks (
        project_id, archived, file_name, file_path, file_sig,
        dir_winner, all_winner,
        task_id, title, status, priority, assignee, assignee_norm,
        labels_json, parent, spec, fulfills_json, order_num, time_spent,
        created_at, created_ms, updated_at, updated_ms, completed_at, archived_at,
        ac_json, ac_total, ac_done, desc_preview, search_blob
      ) VALUES (
        ?, ?, ?, ?, ?,
        1, 1,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(project_id, archived, file_name) DO UPDATE SET
        file_path = excluded.file_path,
        file_sig = excluded.file_sig,
        dir_winner = 1,
        all_winner = 1,
        task_id = excluded.task_id,
        title = excluded.title,
        status = excluded.status,
        priority = excluded.priority,
        assignee = excluded.assignee,
        assignee_norm = excluded.assignee_norm,
        labels_json = excluded.labels_json,
        parent = excluded.parent,
        spec = excluded.spec,
        fulfills_json = excluded.fulfills_json,
        order_num = excluded.order_num,
        time_spent = excluded.time_spent,
        created_at = excluded.created_at,
        created_ms = excluded.created_ms,
        updated_at = excluded.updated_at,
        updated_ms = excluded.updated_ms,
        completed_at = excluded.completed_at,
        archived_at = excluded.archived_at,
        ac_json = excluded.ac_json,
        ac_total = excluded.ac_total,
        ac_done = excluded.ac_done,
        desc_preview = excluded.desc_preview,
        search_blob = excluded.search_blob
    `);
    this.stmtProjectRollupCounts = this.db.query(`
      SELECT
        COUNT(*) AS total_tasks,
        COALESCE(SUM(CASE WHEN status != 'done' THEN 1 ELSE 0 END), 0) AS open_tasks,
        COALESCE(SUM(CASE WHEN status = 'in-progress' THEN 1 ELSE 0 END), 0) AS in_progress_tasks
      FROM hub_tasks
      WHERE project_id = ? AND archived = 0 AND dir_winner = 1
    `);
    this.stmtProjectRollupPreview = this.db.query(`
      SELECT task_id, title, status, priority, assignee
      FROM hub_tasks
      WHERE project_id = ? AND archived = 0 AND dir_winner = 1
        AND status IN ('in-progress', 'in-review')
      ORDER BY updated_ms DESC, task_id ASC
      LIMIT 3
    `);
    this.stmtProjectRollupLabels = this.db.query(`
      SELECT DISTINCT TRIM(je.value) AS lbl
      FROM hub_tasks t, json_each(t.labels_json) je
      WHERE t.project_id = ? AND t.archived = 0 AND t.dir_winner = 1 AND TRIM(je.value) != ''
      ORDER BY lbl ASC
    `);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hub_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const row = this.db.query("SELECT value FROM hub_meta WHERE key = 'schema_version'").get() as {
      value: string;
    } | null;
    if (row?.value !== SCHEMA_VERSION) {
      this.db.exec(`
        DROP TABLE IF EXISTS hub_tasks;
        DROP TABLE IF EXISTS project_state;
        CREATE TABLE project_state (
          project_id TEXT PRIMARY KEY,
          knowledge_root TEXT NOT NULL,
          project_name TEXT NOT NULL,
          default_assignee TEXT NOT NULL DEFAULT '',
          config_sig TEXT,
          tasks_dir_sig TEXT,
          archive_dir_sig TEXT,
          docs_dir_sig TEXT,
          decisions_dir_sig TEXT,
          memory_dir_sig TEXT,
          open_tasks INTEGER NOT NULL DEFAULT 0,
          in_progress_tasks INTEGER NOT NULL DEFAULT 0,
          total_tasks INTEGER NOT NULL DEFAULT 0,
          active_preview_json TEXT NOT NULL DEFAULT '[]',
          active_labels_json TEXT NOT NULL DEFAULT '[]',
          docs_count INTEGER NOT NULL DEFAULT 0,
          specs_count INTEGER NOT NULL DEFAULT 0,
          decisions_count INTEGER NOT NULL DEFAULT 0,
          memories_count INTEGER NOT NULL DEFAULT 0,
          synced_at_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE hub_tasks (
          project_id TEXT NOT NULL,
          archived INTEGER NOT NULL,
          file_name TEXT NOT NULL,
          file_path TEXT NOT NULL,
          file_sig TEXT NOT NULL,
          dir_winner INTEGER NOT NULL DEFAULT 1,
          all_winner INTEGER NOT NULL DEFAULT 1,
          task_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          priority TEXT NOT NULL,
          assignee TEXT NOT NULL DEFAULT '',
          assignee_norm TEXT NOT NULL DEFAULT '',
          labels_json TEXT NOT NULL DEFAULT '[]',
          parent TEXT NOT NULL DEFAULT '',
          spec TEXT NOT NULL DEFAULT '',
          fulfills_json TEXT NOT NULL DEFAULT '[]',
          order_num INTEGER,
          time_spent INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          updated_ms INTEGER NOT NULL,
          completed_at TEXT,
          archived_at TEXT,
          ac_json TEXT NOT NULL DEFAULT '[]',
          ac_total INTEGER NOT NULL DEFAULT 0,
          ac_done INTEGER NOT NULL DEFAULT 0,
          desc_preview TEXT NOT NULL DEFAULT '',
          search_blob TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (project_id, archived, file_name)
        );
        CREATE INDEX idx_hub_tasks_feed ON hub_tasks(archived, dir_winner, updated_ms DESC, task_id ASC, project_id ASC);
        CREATE INDEX idx_hub_tasks_feed_all ON hub_tasks(all_winner, updated_ms DESC, task_id ASC, project_id ASC);
        CREATE INDEX idx_hub_tasks_proj_status ON hub_tasks(project_id, archived, dir_winner, status, updated_ms DESC, task_id ASC);
        CREATE INDEX idx_hub_tasks_assignee ON hub_tasks(archived, dir_winner, assignee_norm, updated_ms DESC);
        CREATE INDEX idx_hub_tasks_parent ON hub_tasks(project_id, parent);
        CREATE INDEX idx_hub_tasks_task_id ON hub_tasks(project_id, task_id);
        INSERT OR REPLACE INTO hub_meta(key, value) VALUES ('schema_version', '${SCHEMA_VERSION}');
      `);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.bgQueue.length = 0;
    this.globalMemFresh.closeWatchers();
    for (const m of this.mem.values()) {
      m.tasksFresh.closeWatchers();
      m.archiveFresh.closeWatchers();
      m.docsFresh.closeWatchers();
      m.decisionsFresh.closeWatchers();
      m.memoryFresh.closeWatchers();
    }
    this.mem.clear();
    for (const stmt of [
      this.stmtGetProject,
      this.stmtUpsertProject,
      this.stmtListFileSigs,
      this.stmtDeleteFile,
      this.stmtUpsertTask,
      this.stmtProjectRollupCounts,
      this.stmtProjectRollupPreview,
      this.stmtProjectRollupLabels,
    ]) {
      try {
        stmt.finalize();
      } catch {
        // ignore
      }
    }
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore
    }
    try {
      this.db.close(false);
    } catch {
      // ignore
    }
  }

  /** Marks a project's in-memory freshness dirty after local mutations. */
  invalidateProject(projectId?: string): void {
    if (!projectId) {
      for (const m of this.mem.values()) {
        m.tasksFresh.markDirty();
        m.archiveFresh.markDirty();
        m.docsFresh.markDirty();
        m.decisionsFresh.markDirty();
        m.memoryFresh.markDirty();
      }
      this.globalMemFresh.markDirty();
      return;
    }
    const m = this.mem.get(projectId);
    if (!m) return;
    m.tasksFresh.markDirty();
    m.archiveFresh.markDirty();
    m.docsFresh.markDirty();
    m.decisionsFresh.markDirty();
    m.memoryFresh.markDirty();
  }

  private getMemState(projectId: string, fallbackName: string): ProjectMemState {
    let m = this.mem.get(projectId);
    if (!m) {
      m = {
        tasksFresh: new DirFreshness({ maxAgeMs: HUB_FRESHNESS_MAX_AGE_MS }),
        archiveFresh: new DirFreshness({ maxAgeMs: HUB_FRESHNESS_MAX_AGE_MS }),
        docsFresh: new DirFreshness({ maxAgeMs: HUB_FRESHNESS_MAX_AGE_MS }),
        decisionsFresh: new DirFreshness({ maxAgeMs: HUB_FRESHNESS_MAX_AGE_MS }),
        memoryFresh: new DirFreshness({ maxAgeMs: HUB_FRESHNESS_MAX_AGE_MS }),
        configSig: undefined,
        projectName: fallbackName,
        defaultAssignee: "",
        tasksSynced: false,
        archiveSynced: false,
        knowledgeSynced: false,
        bgVerified: false,
        cachedRow: undefined,
      };
      this.mem.set(projectId, m);
    }
    return m;
  }

  /** Counts global memories (`~/.knowns/memory/memory-*.md`) without parsing YAML. */
  countGlobalMemories(storage: Storage): number {
    const dir = storage.memory.globalDir();
    if (this.globalMemCount !== undefined && this.globalMemFresh.fresh()) {
      return this.globalMemCount;
    }
    this.globalMemFresh.watchDirs([dir]);
    const pass = this.globalMemFresh.begin([dir]);
    const count = countMdFiles(dir, "memory-");
    this.globalMemCount = count;
    this.globalMemFresh.commit(pass, [dir], true);
    return count;
  }

  /**
   * Ensures a project's SQLite metadata is up to date for the requested surfaces.
   * Returns the resolved `project_state` row (served from in-memory cache when fresh).
   */
  syncProject(
    entry: ValidProjectEntry,
    opts: { needTasks?: boolean; needArchived?: boolean; needKnowledgeCounts?: boolean },
  ): ProjectStateRow {
    const { project, store } = entry;
    const m = this.getMemState(project.id, project.name);

    // Ultra-fast warm path: if all requested surfaces are already fresh in memory, skip SQLite read
    if (
      m.cachedRow &&
      m.cachedRow.knowledge_root === store.root &&
      (!opts.needTasks || (m.tasksSynced && m.tasksFresh.fresh())) &&
      (!opts.needArchived || (m.archiveSynced && m.archiveFresh.fresh())) &&
      (!opts.needKnowledgeCounts ||
        (m.knowledgeSynced &&
          m.docsFresh.fresh() &&
          m.decisionsFresh.fresh() &&
          m.memoryFresh.fresh()))
    ) {
      return m.cachedRow;
    }

    const storage = storageFor(store);
    const now = Date.now();

    let row =
      m.cachedRow ?? (this.stmtGetProject.get(project.id) as ProjectStateRow | null) ?? undefined;
    if (row && row.knowledge_root !== store.root) {
      this.db.query("DELETE FROM hub_tasks WHERE project_id = ?").run(project.id);
      this.db.query("DELETE FROM project_state WHERE project_id = ?").run(project.id);
      row = undefined;
      m.cachedRow = undefined;
      m.tasksSynced = false;
      m.archiveSynced = false;
      m.knowledgeSynced = false;
    }

    let stateDirty = false;
    let projectName = row?.project_name || project.name;
    let defaultAssignee = row?.default_assignee ?? "";
    let configSig = row?.config_sig ?? null;
    let tasksDirSig = row?.tasks_dir_sig ?? null;
    let archiveDirSig = row?.archive_dir_sig ?? null;
    let docsDirSig = row?.docs_dir_sig ?? null;
    let decisionsDirSig = row?.decisions_dir_sig ?? null;
    let memoryDirSig = row?.memory_dir_sig ?? null;
    let openTasks = row?.open_tasks ?? 0;
    let inProgressTasks = row?.in_progress_tasks ?? 0;
    let totalTasks = row?.total_tasks ?? 0;
    let activePreviewJson = row?.active_preview_json ?? "[]";
    let activeLabelsJson = row?.active_labels_json ?? "[]";
    let docsCount = row?.docs_count ?? 0;
    let specsCount = row?.specs_count ?? 0;
    let decisionsCount = row?.decisions_count ?? 0;
    let memoriesCount = row?.memories_count ?? 0;

    // 1. Config metadata (project name & defaultAssignee) validated by config.json stat
    const cfgPath = storage.config.configPath;
    const currentCfgSig = fileSignatureNow(cfgPath, now);
    if (currentCfgSig === undefined || currentCfgSig !== (configSig ?? undefined) || !row) {
      try {
        const cfg = storage.config.load();
        const cfgName = cfg.name?.trim() ?? "";
        projectName = cfgName !== "" ? cfgName : project.name;
        defaultAssignee = cfg.settings.defaultAssignee ?? "";
      } catch {
        projectName = project.name;
        defaultAssignee = "";
      }
      configSig = currentCfgSig ?? null;
      stateDirty = true;
    }
    m.configSig = currentCfgSig;
    m.projectName = projectName;
    m.defaultAssignee = defaultAssignee;

    // 2. Active tasks dir
    if (opts.needTasks) {
      const tasksDir = storage.tasks.tasksDir();
      if (!m.tasksSynced || !m.tasksFresh.fresh()) {
        m.tasksFresh.watchDirs([tasksDir]);
        const curSig = dirSignatureNow(tasksDir, now);
        if (!m.tasksSynced && row && curSig !== undefined && curSig === row.tasks_dir_sig) {
          // Cold-restart fast path: directory signature matches persisted SQLite!
          const pass = m.tasksFresh.begin([tasksDir]);
          m.tasksFresh.commit(pass, [tasksDir], true);
          m.tasksSynced = true;
          if (!m.bgVerified) {
            m.bgVerified = true;
            this.enqueueBackgroundVerify(project.id, tasksDir, 0);
          }
        } else {
          const pass = m.tasksFresh.begin([tasksDir]);
          const { clean, changed } = this.syncTaskDir(project.id, tasksDir, 0, now);
          m.tasksFresh.commit(pass, [tasksDir], clean);
          m.tasksSynced = true;
          m.bgVerified = true;
          if (changed || !row) {
            const rollup = this.computeActiveRollup(project.id);
            openTasks = rollup.openTasks;
            inProgressTasks = rollup.inProgressTasks;
            totalTasks = rollup.totalTasks;
            activePreviewJson = rollup.activePreviewJson;
            activeLabelsJson = rollup.activeLabelsJson;
            stateDirty = true;
          }
          const nextSig = clean ? (pass.sigs?.get(tasksDir) ?? null) : null;
          if (nextSig !== tasksDirSig) {
            tasksDirSig = nextSig;
            stateDirty = true;
          }
        }
      }
    }

    // 3. Archive tasks dir (only when caller asks for archived tasks)
    if (opts.needArchived) {
      const archiveDir = storage.tasks.archiveDir();
      if (!m.archiveSynced || !m.archiveFresh.fresh()) {
        m.archiveFresh.watchDirs([archiveDir]);
        const curSig = dirSignatureNow(archiveDir, now);
        if (!m.archiveSynced && row && curSig !== undefined && curSig === row.archive_dir_sig) {
          const pass = m.archiveFresh.begin([archiveDir]);
          m.archiveFresh.commit(pass, [archiveDir], true);
          m.archiveSynced = true;
          this.enqueueBackgroundVerify(project.id, archiveDir, 1);
        } else {
          const pass = m.archiveFresh.begin([archiveDir]);
          const { clean } = this.syncTaskDir(project.id, archiveDir, 1, now);
          m.archiveFresh.commit(pass, [archiveDir], clean);
          m.archiveSynced = true;
          const nextSig = clean ? (pass.sigs?.get(archiveDir) ?? null) : null;
          if (nextSig !== archiveDirSig) {
            archiveDirSig = nextSig;
            stateDirty = true;
          }
        }
      }
    }

    // 4. Knowledge counts for /api/hub/summary
    if (opts.needKnowledgeCounts) {
      const decDir = storage.decisions.decisionsDir();
      if (!m.knowledgeSynced || !m.decisionsFresh.fresh()) {
        m.decisionsFresh.watchDirs([decDir]);
        const curSig = dirSignatureNow(decDir, now);
        if (!m.knowledgeSynced && row && curSig !== undefined && curSig === row.decisions_dir_sig) {
          const pass = m.decisionsFresh.begin([decDir]);
          m.decisionsFresh.commit(pass, [decDir], true);
        } else {
          const pass = m.decisionsFresh.begin([decDir]);
          decisionsCount = countMdFiles(decDir);
          m.decisionsFresh.commit(pass, [decDir], true);
          decisionsDirSig = pass.sigs?.get(decDir) ?? null;
          stateDirty = true;
        }
      }

      const memDir = storage.memory.projectDir();
      if (!m.knowledgeSynced || !m.memoryFresh.fresh()) {
        m.memoryFresh.watchDirs([memDir]);
        const curSig = dirSignatureNow(memDir, now);
        if (!m.knowledgeSynced && row && curSig !== undefined && curSig === row.memory_dir_sig) {
          const pass = m.memoryFresh.begin([memDir]);
          m.memoryFresh.commit(pass, [memDir], true);
        } else {
          const pass = m.memoryFresh.begin([memDir]);
          memoriesCount = countMdFiles(memDir, "memory-");
          m.memoryFresh.commit(pass, [memDir], true);
          memoryDirSig = pass.sigs?.get(memDir) ?? null;
          stateDirty = true;
        }
      }

      if (!m.knowledgeSynced || !m.docsFresh.fresh()) {
        const docsDir = storage.docs.docsDir();
        const importsDir = storage.docs.importsDir();
        const curDocSig = docDirsSignature(storage, now);
        if (
          !m.knowledgeSynced &&
          row &&
          curDocSig !== undefined &&
          curDocSig === row.docs_dir_sig
        ) {
          const dirsToWatch = [docsDir, importsDir];
          m.docsFresh.watchDirs(dirsToWatch);
          const pass = m.docsFresh.begin(dirsToWatch);
          m.docsFresh.commit(pass, dirsToWatch, true);
        } else {
          const allDirs = [
            ...(existsSync(docsDir) ? collectDocSubdirs(docsDir) : [docsDir]),
            ...(existsSync(importsDir) ? collectDocSubdirs(importsDir) : [importsDir]),
          ];
          m.docsFresh.watchDirs(allDirs.slice(0, 32));
          const pass = m.docsFresh.begin(allDirs);
          let docs: Doc[] = [];
          try {
            docs = docIndexFor(storage.docs).all({});
          } catch {
            docs = [];
          }
          docsCount = docs.length;
          let specs = 0;
          for (const d of docs) if (isSpecDoc(d)) specs++;
          specsCount = specs;
          m.docsFresh.commit(pass, allDirs, true);
          docsDirSig = docDirsSignature(storage, now) ?? null;
          stateDirty = true;
        }
      }

      m.knowledgeSynced = true;
    }

    const updatedRow: ProjectStateRow = {
      project_id: project.id,
      knowledge_root: store.root,
      project_name: projectName,
      default_assignee: defaultAssignee,
      config_sig: configSig,
      tasks_dir_sig: tasksDirSig,
      archive_dir_sig: archiveDirSig,
      docs_dir_sig: docsDirSig,
      decisions_dir_sig: decisionsDirSig,
      memory_dir_sig: memoryDirSig,
      open_tasks: openTasks,
      in_progress_tasks: inProgressTasks,
      total_tasks: totalTasks,
      active_preview_json: activePreviewJson,
      active_labels_json: activeLabelsJson,
      docs_count: docsCount,
      specs_count: specsCount,
      decisions_count: decisionsCount,
      memories_count: memoriesCount,
      synced_at_ms: now,
    };

    if (stateDirty || !row) {
      this.stmtUpsertProject.run(
        updatedRow.project_id,
        updatedRow.knowledge_root,
        updatedRow.project_name,
        updatedRow.default_assignee,
        updatedRow.config_sig,
        updatedRow.tasks_dir_sig,
        updatedRow.archive_dir_sig,
        updatedRow.docs_dir_sig,
        updatedRow.decisions_dir_sig,
        updatedRow.memory_dir_sig,
        updatedRow.open_tasks,
        updatedRow.in_progress_tasks,
        updatedRow.total_tasks,
        updatedRow.active_preview_json,
        updatedRow.active_labels_json,
        updatedRow.docs_count,
        updatedRow.specs_count,
        updatedRow.decisions_count,
        updatedRow.memories_count,
        updatedRow.synced_at_ms,
      );
    }

    m.cachedRow = updatedRow;
    return updatedRow;
  }

  private computeActiveRollup(projectId: string): {
    openTasks: number;
    inProgressTasks: number;
    totalTasks: number;
    activePreviewJson: string;
    activeLabelsJson: string;
  } {
    const c = this.stmtProjectRollupCounts.get(projectId) as {
      total_tasks: number;
      open_tasks: number;
      in_progress_tasks: number;
    } | null;
    const previews = this.stmtProjectRollupPreview.all(projectId) as Array<{
      task_id: string;
      title: string;
      status: string;
      priority: string;
      assignee: string;
    }>;
    const previewObjs: Obj[] = previews.map((t) => {
      const obj: Obj = {
        id: t.task_id,
        title: t.title,
        status: t.status,
        priority: t.priority,
      };
      if (t.assignee !== "") obj.assignee = t.assignee;
      return obj;
    });
    const labelRows = this.stmtProjectRollupLabels.all(projectId) as Array<{ lbl: string }>;
    return {
      openTasks: c?.open_tasks ?? 0,
      inProgressTasks: c?.in_progress_tasks ?? 0,
      totalTasks: c?.total_tasks ?? 0,
      activePreviewJson: previewObjs.length === 0 ? "[]" : JSON.stringify(previewObjs),
      activeLabelsJson: labelRows.length === 0 ? "[]" : JSON.stringify(labelRows.map((r) => r.lbl)),
    };
  }

  /**
   * Reconciles `dir_winner` and `all_winner` flags for any duplicate task_ids in a project.
   * Fast-paths when no duplicate task_ids exist (the 99.9% case).
   */
  private reconcileWinners(projectId: string): void {
    const dups = this.db
      .query(
        `SELECT task_id FROM hub_tasks WHERE project_id = ? GROUP BY task_id HAVING COUNT(*) > 1`,
      )
      .all(projectId) as Array<{ task_id: string }>;
    if (dups.length === 0) return;

    for (const { task_id } of dups) {
      const copies = this.db
        .query(
          `SELECT archived, file_name, updated_ms FROM hub_tasks
           WHERE project_id = ? AND task_id = ?
           ORDER BY updated_ms DESC, archived ASC, file_name ASC`,
        )
        .all(projectId, task_id) as Array<{
        archived: number;
        file_name: string;
        updated_ms: number;
      }>;
      let seenActive = false;
      let seenArchived = false;
      for (let i = 0; i < copies.length; i++) {
        const c = copies[i] as { archived: number; file_name: string; updated_ms: number };
        const isAllWinner = i === 0 ? 1 : 0;
        let isDirWinner = 0;
        if (c.archived === 0 && !seenActive) {
          seenActive = true;
          isDirWinner = 1;
        } else if (c.archived === 1 && !seenArchived) {
          seenArchived = true;
          isDirWinner = 1;
        }
        this.db
          .query(
            `UPDATE hub_tasks SET dir_winner = ?, all_winner = ?
             WHERE project_id = ? AND archived = ? AND file_name = ?`,
          )
          .run(isDirWinner, isAllWinner, projectId, c.archived, c.file_name);
      }
    }
  }

  /**
   * Incrementally synchronizes one task directory (`tasks/` or `archive/`) into SQLite.
   * Only reads & parses files whose stat signature is missing, changed, or inside the racy window.
   */
  private syncTaskDir(
    projectId: string,
    dir: string,
    archived: 0 | 1,
    now: number,
  ): { clean: boolean; changed: boolean } {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const res = this.db
          .query("DELETE FROM hub_tasks WHERE project_id = ? AND archived = ?")
          .run(projectId, archived);
        return { clean: true, changed: res.changes > 0 };
      }
      return { clean: false, changed: false };
    }

    const existingRows = this.stmtListFileSigs.all(projectId, archived) as Array<{
      file_name: string;
      file_sig: string;
      file_path: string;
    }>;
    const existing = new Map<string, string>();
    for (const r of existingRows) existing.set(r.file_name, r.file_sig);

    const seenNames = new Set<string>();
    const toUpsert: Array<{
      fileName: string;
      filePath: string;
      fileSig: string;
      meta: ReturnType<typeof parseTaskMetaContent>;
    }> = [];
    let clean = true;

    for (const e of entries) {
      if (e.isDirectory() || !e.name.endsWith(".md")) continue;
      const fileName = e.name;
      seenNames.add(fileName);
      const filePath = join(dir, fileName);

      let sig: string | undefined;
      try {
        const st = statSync(filePath, { bigint: true });
        sig = statSignature(st, now);
      } catch {
        clean = false;
        continue;
      }

      const prevSig = existing.get(fileName);
      if (sig !== undefined && prevSig !== undefined && prevSig !== "" && prevSig === sig) {
        continue; // Unchanged file — 0 reads, 0 parses!
      }

      try {
        const content = readUtf8Retrying(filePath, { listed: true });
        const meta = parseTaskMetaContent(content, archived === 1);
        toUpsert.push({
          fileName,
          filePath,
          fileSig: sig ?? "",
          meta,
        });
      } catch {
        clean = false;
      }
    }

    const toDelete: string[] = [];
    for (const prevName of existing.keys()) {
      if (!seenNames.has(prevName)) toDelete.push(prevName);
    }

    const changed = toDelete.length > 0 || toUpsert.length > 0;
    if (changed) {
      const tx = this.db.transaction(() => {
        for (const name of toDelete) {
          this.stmtDeleteFile.run(projectId, archived, name);
        }
        for (const item of toUpsert) {
          const { meta } = item;
          let acDone = 0;
          for (const c of meta.acceptanceCriteria) if (c.completed) acDone++;
          this.stmtUpsertTask.run(
            projectId,
            archived,
            item.fileName,
            item.filePath,
            item.fileSig,
            meta.id,
            meta.title,
            meta.status,
            meta.priority,
            meta.assignee,
            normalizeHandle(meta.assignee),
            meta.labels.length === 0 ? "[]" : JSON.stringify(meta.labels),
            meta.parent,
            meta.spec,
            meta.fulfills.length === 0 ? "[]" : JSON.stringify(meta.fulfills),
            meta.order,
            meta.timeSpent,
            meta.createdAt,
            meta.createdMs,
            meta.updatedAt,
            meta.updatedMs,
            meta.completedAt,
            meta.archivedAt,
            meta.acceptanceCriteria.length === 0 ? "[]" : JSON.stringify(meta.acceptanceCriteria),
            meta.acceptanceCriteria.length,
            acDone,
            meta.descriptionPreview,
            meta.searchBlob,
          );
        }
        this.reconcileWinners(projectId);
      });
      tx();
    }

    return { clean, changed };
  }

  private enqueueBackgroundVerify(projectId: string, dir: string, archived: 0 | 1): void {
    if (this.closed) return;
    this.bgQueue.push({ projectId, dir, archived });
    if (!this.bgRunning) {
      this.bgRunning = true;
      const timer = setTimeout(() => {
        void this.drainBackgroundVerify();
      }, 25);
      timer.unref?.();
    }
  }

  private async drainBackgroundVerify(): Promise<void> {
    try {
      let anyDiff = false;
      while (!this.closed && this.bgQueue.length > 0) {
        const job = this.bgQueue.shift();
        if (!job) break;
        const rows = this.stmtListFileSigs.all(job.projectId, job.archived) as Array<{
          file_name: string;
          file_sig: string;
          file_path: string;
        }>;
        const now = Date.now();
        let dirHasDiff = false;
        for (let i = 0; i < rows.length && !this.closed; i += VERIFY_CHUNK_SIZE) {
          const chunk = rows.slice(i, i + VERIFY_CHUNK_SIZE);
          const checks = await Promise.all(
            chunk.map(async (r) => {
              try {
                const st = await statAsync(r.file_path, { bigint: true });
                const sig = statSignature(st, now);
                return sig === undefined || sig !== r.file_sig;
              } catch {
                return true;
              }
            }),
          );
          if (checks.some(Boolean)) {
            dirHasDiff = true;
            break;
          }
          await new Promise<void>((r) => {
            const t = setTimeout(r, 0);
            t.unref?.();
          });
        }
        if (dirHasDiff && !this.closed) {
          const { changed } = this.syncTaskDir(job.projectId, job.dir, job.archived, Date.now());
          if (changed) {
            const m = this.mem.get(job.projectId);
            if (m) m.cachedRow = undefined;
            if (job.archived === 0) {
              const rollup = this.computeActiveRollup(job.projectId);
              this.db
                .query(
                  `UPDATE project_state
                   SET open_tasks = ?, in_progress_tasks = ?, total_tasks = ?,
                       active_preview_json = ?, active_labels_json = ?
                   WHERE project_id = ?`,
                )
                .run(
                  rollup.openTasks,
                  rollup.inProgressTasks,
                  rollup.totalTasks,
                  rollup.activePreviewJson,
                  rollup.activeLabelsJson,
                  job.projectId,
                );
            }
            anyDiff = true;
          }
        }
      }
      if (anyDiff && !this.closed) {
        this.onBgDiff?.();
      }
    } catch {
      // best effort
    } finally {
      this.bgRunning = false;
    }
  }

  /** Non-blocking startup warm-up prioritized by caller's project order (active/pinned/recent first). */
  async warmupProjects(entries: readonly ValidProjectEntry[]): Promise<void> {
    for (const entry of entries) {
      if (this.closed) return;
      try {
        this.syncProject(entry, { needTasks: true, needKnowledgeCounts: true });
      } catch {
        // ignore individual broken repo
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 0);
        t.unref?.();
      });
    }
  }

  /** Computes per-project counts + top-3 activeTasksPreview directly from cached project_state rollup. */
  getProjectSummary(entry: ValidProjectEntry): ProjectSummaryMetrics {
    const state = this.syncProject(entry, { needTasks: true, needKnowledgeCounts: true });
    return {
      projectName: state.project_name,
      defaultAssignee: state.default_assignee,
      openTasks: state.open_tasks,
      inProgressTasks: state.in_progress_tasks,
      totalTasks: state.total_tasks,
      docs: state.docs_count,
      specs: state.specs_count,
      decisions: state.decisions_count,
      memories: state.memories_count,
      activeTasksPreview: parseJsonArray<Obj>(state.active_preview_json),
    };
  }

  /** Builds shared SQL WHERE clause + bound parameters without JOIN or correlated subqueries. */
  private buildTaskWhere(
    opts: {
      projectIds: string[];
      projectNames: Map<string, string>;
      lifecycle?: "current" | "active" | "done" | "archived" | "all";
      includeArchived: boolean;
      statusSet?: Set<string>;
      prioritySet?: Set<string>;
      label?: string;
      parent?: string;
      unassigned?: boolean;
      searchNeedle?: string;
      mineHandlesByProject?: Map<string, Set<string> | null>;
      preferFeedIndex?: boolean;
    },
    includeStatusFilter: boolean,
    includeAssigneeFilter: boolean,
  ): { where: string; params: Array<string | number>; includeArchivedMode: boolean } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (opts.projectIds.length === 0) {
      return { where: "1 = 0", params: [], includeArchivedMode: false };
    }

    const lc = opts.lifecycle;
    let includeArchivedMode = opts.includeArchived;
    if (lc === "archived") {
      includeArchivedMode = true;
      clauses.push("t.archived = 1");
      clauses.push("t.dir_winner = 1");
    } else if (lc === "all") {
      includeArchivedMode = true;
      clauses.push("t.all_winner = 1");
    } else if (lc === "active") {
      includeArchivedMode = false;
      clauses.push("t.archived = 0");
      clauses.push("t.dir_winner = 1");
      clauses.push("t.status != 'done'");
    } else if (lc === "done") {
      includeArchivedMode = false;
      clauses.push("t.archived = 0");
      clauses.push("t.dir_winner = 1");
      clauses.push("t.status = 'done'");
    } else if (includeArchivedMode) {
      clauses.push("t.all_winner = 1");
    } else {
      clauses.push("t.archived = 0");
      clauses.push("t.dir_winner = 1");
    }

    // When querying multiple projects ordered by updated_ms DESC with LIMIT, prefixing `+t.project_id`
    // tells SQLite to walk `idx_hub_tasks_feed` in order and stop at LIMIT instead of scanning every
    // project and sorting in a temp B-tree.
    const projCol =
      opts.preferFeedIndex && opts.projectIds.length > 1 ? "+t.project_id" : "t.project_id";
    clauses.push(`${projCol} IN (${opts.projectIds.map(() => "?").join(",")})`);
    params.push(...opts.projectIds);

    if (includeStatusFilter && opts.statusSet && opts.statusSet.size > 0) {
      const vals = [...opts.statusSet];
      clauses.push(`LOWER(t.status) IN (${vals.map(() => "?").join(",")})`);
      params.push(...vals);
    }

    if (opts.prioritySet && opts.prioritySet.size > 0) {
      const vals = [...opts.prioritySet];
      clauses.push(`LOWER(t.priority) IN (${vals.map(() => "?").join(",")})`);
      params.push(...vals);
    }

    if (opts.label && opts.label !== "") {
      clauses.push(`EXISTS (SELECT 1 FROM json_each(t.labels_json) WHERE json_each.value = ?)`);
      params.push(opts.label);
    }

    if (opts.parent && opts.parent !== "") {
      if (opts.parent === "none") {
        clauses.push("t.parent = ''");
      } else {
        clauses.push("t.parent = ?");
        params.push(opts.parent);
      }
    }

    if (includeAssigneeFilter) {
      if (opts.unassigned) {
        clauses.push("t.assignee_norm = ''");
      } else if (opts.mineHandlesByProject && opts.mineHandlesByProject.size > 0) {
        const groups = new Map<string, { handles: Set<string> | null; projects: string[] }>();
        for (const [pid, handles] of opts.mineHandlesByProject) {
          const key = handles === null ? "__ANY_NONEMPTY__" : [...handles].sort().join("\0");
          const g = groups.get(key);
          if (g) g.projects.push(pid);
          else groups.set(key, { handles, projects: [pid] });
        }
        if (groups.size === 1) {
          const only = [...groups.values()][0];
          if (only?.handles === null) {
            clauses.push("t.assignee_norm != ''");
          } else if (only && only.handles.size > 0) {
            const vals = [...only.handles];
            clauses.push(`t.assignee_norm IN (${vals.map(() => "?").join(",")})`);
            params.push(...vals);
          } else {
            clauses.push("1 = 0");
          }
        } else {
          const perGroup: string[] = [];
          for (const g of groups.values()) {
            const pPlace = g.projects.map(() => "?").join(",");
            if (g.handles === null) {
              perGroup.push(`(t.project_id IN (${pPlace}) AND t.assignee_norm != '')`);
              params.push(...g.projects);
            } else if (g.handles.size > 0) {
              const hVals = [...g.handles];
              const hPlace = hVals.map(() => "?").join(",");
              perGroup.push(`(t.project_id IN (${pPlace}) AND t.assignee_norm IN (${hPlace}))`);
              params.push(...g.projects, ...hVals);
            }
          }
          clauses.push(perGroup.length > 0 ? `(${perGroup.join(" OR ")})` : "1 = 0");
        }
      }
    }

    if (opts.searchNeedle && opts.searchNeedle !== "") {
      const matchedNamePids: string[] = [];
      for (const pid of opts.projectIds) {
        const pname = opts.projectNames.get(pid) ?? "";
        if (pname.toLowerCase().includes(opts.searchNeedle)) matchedNamePids.push(pid);
      }
      if (matchedNamePids.length === opts.projectIds.length) {
        // Every selected project's name matches the needle -> no extra filter needed
      } else if (matchedNamePids.length > 0) {
        clauses.push(
          `(instr(t.search_blob, ?) > 0 OR t.project_id IN (${matchedNamePids.map(() => "?").join(",")}))`,
        );
        params.push(opts.searchNeedle, ...matchedNamePids);
      } else {
        clauses.push("instr(t.search_blob, ?) > 0");
        params.push(opts.searchNeedle);
      }
    }

    return { where: clauses.join(" AND "), params, includeArchivedMode };
  }

  private orderBySql(sort: HubTaskSort): string {
    const prioExpr =
      "CASE LOWER(t.priority) WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END";
    switch (sort) {
      case "updated-desc":
        return "t.updated_ms DESC, t.task_id ASC, t.project_id ASC";
      case "updated":
        return "t.updated_ms ASC, t.task_id ASC, t.project_id ASC";
      case "created-desc":
        return "t.created_ms DESC, t.task_id ASC, t.project_id ASC";
      case "created":
        return "t.created_ms ASC, t.task_id ASC, t.project_id ASC";
      case "priority":
        return `${prioExpr} ASC, t.updated_ms DESC, t.task_id ASC, t.project_id ASC`;
      case "priority-desc":
        return `${prioExpr} DESC, t.updated_ms DESC, t.task_id ASC, t.project_id ASC`;
      case "status":
        return "t.status ASC, t.updated_ms DESC, t.task_id ASC, t.project_id ASC";
      case "status-desc":
        return "t.status DESC, t.updated_ms DESC, t.task_id ASC, t.project_id ASC";
      case "id":
        return "t.task_id ASC, t.project_id ASC";
      case "id-desc":
        return "t.task_id DESC, t.project_id ASC";
      case "title":
        return "LOWER(t.title) ASC, t.task_id ASC, t.project_id ASC";
      case "title-desc":
        return "LOWER(t.title) DESC, t.task_id ASC, t.project_id ASC";
      case "assignee":
        return "CASE WHEN t.assignee_norm = '' THEN 1 ELSE 0 END ASC, t.assignee_norm ASC, t.task_id ASC, t.project_id ASC";
      case "assignee-desc":
        return "CASE WHEN t.assignee_norm = '' THEN 1 ELSE 0 END ASC, t.assignee_norm DESC, t.task_id ASC, t.project_id ASC";
      case "spec":
        return "CASE WHEN t.spec = '' THEN 1 ELSE 0 END ASC, t.spec ASC, t.task_id ASC, t.project_id ASC";
      case "spec-desc":
        return "CASE WHEN t.spec = '' THEN 1 ELSE 0 END ASC, t.spec DESC, t.task_id ASC, t.project_id ASC";
      case "progress":
        return "CASE WHEN t.ac_total = 0 THEN 1 ELSE 0 END ASC, (CAST(t.ac_done AS REAL) / NULLIF(t.ac_total, 0)) ASC, t.task_id ASC, t.project_id ASC";
      case "progress-desc":
        return "CASE WHEN t.ac_total = 0 THEN 1 ELSE 0 END ASC, (CAST(t.ac_done AS REAL) / NULLIF(t.ac_total, 0)) DESC, t.task_id ASC, t.project_id ASC";
      case "board":
        return `CASE WHEN t.order_num IS NULL THEN 1 ELSE 0 END ASC, COALESCE(t.order_num, 0) ASC, ${prioExpr} ASC, t.updated_ms DESC, t.task_id ASC, t.project_id ASC`;
    }
  }

  /** Executes a filtered, sorted, optionally cursor-paged Hub task query directly against SQLite. */
  queryTasks(opts: HubTaskQueryOpts): HubTaskQueryResult | { error: string } {
    const needArchived =
      opts.includeArchived || opts.lifecycle === "archived" || opts.lifecycle === "all";
    const needActive = opts.lifecycle !== "archived";

    const includedProjects: Array<{ id: string; name: string }> = [];
    const projectNames = new Map<string, string>();
    const storeByProjectId = new Map<string, Storage>();
    const syncedStates: ProjectStateRow[] = [];

    for (const entry of opts.entries) {
      const state = this.syncProject(entry, {
        needTasks: needActive,
        needArchived,
        needKnowledgeCounts: false,
      });
      includedProjects.push({ id: entry.project.id, name: state.project_name });
      projectNames.set(entry.project.id, state.project_name);
      storeByProjectId.set(entry.project.id, storageFor(entry.store));
      syncedStates.push(state);
    }

    const projectIds = includedProjects.map((p) => p.id);
    if (projectIds.length === 0) {
      return {
        tasks: [],
        total: 0,
        projects: [],
        ...(opts.paged ? { limit: opts.limit } : {}),
      };
    }

    const isUnfilteredActive =
      !needArchived &&
      (opts.lifecycle === undefined || opts.lifecycle === "current") &&
      !opts.statusSet &&
      !opts.prioritySet &&
      !opts.label &&
      !opts.parent &&
      !opts.unassigned &&
      !opts.searchNeedle &&
      !opts.mineHandlesByProject;

    const preferFeedIndex = opts.paged && opts.sort === "updated-desc";
    const { where, params } = this.buildTaskWhere(
      {
        projectIds,
        projectNames,
        lifecycle: opts.lifecycle,
        includeArchived: opts.includeArchived,
        statusSet: opts.statusSet,
        prioritySet: opts.prioritySet,
        label: opts.label,
        parent: opts.parent,
        unassigned: opts.unassigned,
        searchNeedle: opts.searchNeedle,
        mineHandlesByProject: opts.mineHandlesByProject,
        preferFeedIndex,
      },
      true,
      true,
    );

    // Fast path for unfiltered active total: sum precomputed per-project totals (0 SQL scan!)
    let total: number;
    if (isUnfilteredActive) {
      total = 0;
      for (const s of syncedStates) total += s.total_tasks;
    } else {
      const countRow = this.db
        .query(`SELECT COUNT(*) AS cnt FROM hub_tasks t WHERE ${where}`)
        .get(...params) as { cnt: number } | null;
      total = countRow?.cnt ?? 0;
    }

    if (total === 0) {
      return {
        tasks: [],
        total: 0,
        projects: includedProjects,
        ...(opts.paged ? { limit: opts.limit } : {}),
      };
    }

    let cursorClause = "";
    const queryParams: Array<string | number> = [...params];
    let offset = 0;

    if (opts.paged && opts.cursor) {
      const decoded = decodeHubCursor(opts.cursor);
      if (!decoded) {
        return { error: "cursor is not valid; use the nextCursor of a previous call" };
      }
      if (opts.sort === "updated-desc" && decoded.u) {
        const [uMs, uId, uPid] = decoded.u;
        cursorClause =
          " AND (t.updated_ms < ? OR (t.updated_ms = ? AND (t.task_id > ? OR (t.task_id = ? AND t.project_id > ?))))";
        queryParams.push(uMs, uMs, uId, uId, uPid);
      } else if (decoded.o !== undefined) {
        offset = decoded.o;
      } else {
        return { error: "cursor does not match current sort order" };
      }
    }

    const orderBy = this.orderBySql(opts.sort);
    let limitSql = "";
    if (opts.paged) {
      limitSql = ` LIMIT ?${offset > 0 ? " OFFSET ?" : ""}`;
      queryParams.push(opts.limit + 1);
      if (offset > 0) queryParams.push(offset);
    }

    const rows = this.db
      .query(
        `SELECT
          t.project_id, t.task_id, t.archived, t.file_path,
          t.title, t.status, t.priority, t.assignee, t.assignee_norm,
          t.labels_json, t.parent, t.spec, t.fulfills_json, t.order_num, t.time_spent,
          t.created_at, t.created_ms, t.updated_at, t.updated_ms, t.completed_at, t.archived_at,
          t.ac_json, t.ac_total, t.ac_done, t.desc_preview
        FROM hub_tasks t
        WHERE ${where}${cursorClause}
        ORDER BY ${orderBy}${limitSql}`,
      )
      .all(...queryParams) as HubTaskRow[];

    let hasMore = false;
    let slice = rows;
    if (opts.paged && rows.length > opts.limit) {
      hasMore = true;
      slice = rows.slice(0, opts.limit);
    }

    const subtasksByKey = this.loadSubtasksFor(slice);

    const tasksByProject = new Map<string, Array<{ row: HubTaskRow; task: Task }>>();
    const orderedEntries: Array<{ row: HubTaskRow; task: Task }> = [];

    for (const r of slice) {
      const storage = storeByProjectId.get(r.project_id);
      let task: Task;
      if (!opts.summary && storage) {
        try {
          task = { ...storage.tasks.parseFile(r.file_path) };
        } catch {
          task = this.rowToTask(r);
        }
      } else {
        task = this.rowToTask(r);
      }
      const subs = subtasksByKey.get(`${r.project_id}\0${r.task_id}`);
      if (subs && subs.length > 0) {
        task.subtasks =
          task.subtasks && task.subtasks.length > 0
            ? [...new Set([...task.subtasks, ...subs])]
            : subs;
      }
      const item = { row: r, task };
      orderedEntries.push(item);
      const list = tasksByProject.get(r.project_id);
      if (list) list.push(item);
      else tasksByProject.set(r.project_id, [item]);
    }

    for (const [pid, items] of tasksByProject) {
      const storage = storeByProjectId.get(pid);
      if (!storage) continue;
      attachAgent(
        storage,
        items.map((x) => x.task),
      );
    }

    const wireTasks: Obj[] = orderedEntries.map(({ row, task }) => {
      const wire = opts.summary ? this.toSummaryWire(row, task) : this.toFullWire(task);
      wire.projectId = row.project_id;
      wire.projectName = projectNames.get(row.project_id) ?? row.project_id;
      return wire;
    });

    let nextCursor: string | undefined;
    if (opts.paged && hasMore) {
      const last = slice[slice.length - 1];
      if (last) {
        nextCursor =
          opts.sort === "updated-desc"
            ? encodeHubCursor({ u: [last.updated_ms, last.task_id, last.project_id] })
            : encodeHubCursor({ o: offset + slice.length });
      }
    }

    return {
      tasks: wireTasks,
      total,
      projects: includedProjects,
      ...(opts.paged ? { limit: opts.limit } : {}),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  /** Fast SQLite aggregation for filter chips, column headers, and sidebar counts. */
  queryCounts(opts: {
    entries: readonly ValidProjectEntry[];
    lifecycle?: "current" | "active" | "done" | "archived" | "all";
    includeArchived: boolean;
    prioritySet?: Set<string>;
    label?: string;
    parent?: string;
    unassigned?: boolean;
    searchNeedle?: string;
    mineHandlesByProject?: Map<string, Set<string> | null>;
  }): HubTaskCountsResult {
    const needArchived =
      opts.includeArchived || opts.lifecycle === "archived" || opts.lifecycle === "all";
    const needActive = opts.lifecycle !== "archived";

    const includedProjects: Array<{ id: string; name: string }> = [];
    const projectNames = new Map<string, string>();
    const syncedStates: ProjectStateRow[] = [];

    for (const entry of opts.entries) {
      const state = this.syncProject(entry, {
        needTasks: needActive,
        needArchived,
        needKnowledgeCounts: false,
      });
      includedProjects.push({ id: entry.project.id, name: state.project_name });
      projectNames.set(entry.project.id, state.project_name);
      syncedStates.push(state);
    }

    const projectIds = includedProjects.map((p) => p.id);
    if (projectIds.length === 0) {
      return {
        total: 0,
        byStatus: {},
        byProject: {},
        byAssignee: {},
        labels: [],
        archivedTotal: 0,
        projects: [],
      };
    }

    const { where, params } = this.buildTaskWhere(
      {
        projectIds,
        projectNames,
        lifecycle: opts.lifecycle,
        includeArchived: opts.includeArchived,
        prioritySet: opts.prioritySet,
        label: opts.label,
        parent: opts.parent,
        unassigned: opts.unassigned,
        searchNeedle: opts.searchNeedle,
        mineHandlesByProject: opts.mineHandlesByProject,
      },
      false,
      true,
    );

    const statusRows = this.db
      .query(`SELECT t.status, COUNT(*) AS cnt FROM hub_tasks t WHERE ${where} GROUP BY t.status`)
      .all(...params) as Array<{ status: string; cnt: number }>;

    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const r of statusRows) {
      byStatus[r.status] = r.cnt;
      total += r.cnt;
    }

    const projRows = this.db
      .query(
        `SELECT t.project_id, COUNT(*) AS cnt FROM hub_tasks t WHERE ${where} GROUP BY t.project_id`,
      )
      .all(...params) as Array<{ project_id: string; cnt: number }>;

    const byProject: Record<string, number> = {};
    for (const r of projRows) byProject[r.project_id] = r.cnt;

    const { where: noAssigneeWhere, params: noAssigneeParams } = this.buildTaskWhere(
      {
        projectIds,
        projectNames,
        lifecycle: opts.lifecycle,
        includeArchived: opts.includeArchived,
        prioritySet: opts.prioritySet,
        label: opts.label,
        parent: opts.parent,
        searchNeedle: opts.searchNeedle,
      },
      false,
      false,
    );

    const assigneeRows = this.db
      .query(
        `SELECT TRIM(t.assignee) AS assignee, COUNT(*) AS cnt
         FROM hub_tasks t WHERE ${noAssigneeWhere} GROUP BY TRIM(t.assignee)`,
      )
      .all(...noAssigneeParams) as Array<{ assignee: string; cnt: number }>;

    const byAssignee: Record<string, number> = {};
    for (const r of assigneeRows) byAssignee[r.assignee] = r.cnt;

    const isUnfilteredActive =
      !needArchived &&
      (opts.lifecycle === undefined || opts.lifecycle === "current") &&
      !opts.prioritySet &&
      !opts.label &&
      !opts.parent &&
      !opts.unassigned &&
      !opts.searchNeedle &&
      !opts.mineHandlesByProject;

    let labels: string[];
    if (isUnfilteredActive) {
      const labelSet = new Set<string>();
      for (const s of syncedStates) {
        for (const l of parseJsonArray<string>(s.active_labels_json)) labelSet.add(l);
      }
      labels = [...labelSet].sort((a, b) => a.localeCompare(b));
    } else {
      const labelRows = this.db
        .query(
          `SELECT DISTINCT TRIM(je.value) AS lbl
           FROM hub_tasks t, json_each(t.labels_json) je
           WHERE ${where} AND TRIM(je.value) != ''
           ORDER BY lbl ASC`,
        )
        .all(...params) as Array<{ lbl: string }>;
      labels = labelRows.map((r) => r.lbl);
    }

    let archivedTotal = 0;
    if (needArchived) {
      const archRow = this.db
        .query(
          `SELECT COUNT(*) AS cnt FROM hub_tasks
           WHERE project_id IN (${projectIds.map(() => "?").join(",")}) AND archived = 1 AND dir_winner = 1`,
        )
        .get(...projectIds) as { cnt: number } | null;
      archivedTotal = archRow?.cnt ?? 0;
    }

    return {
      total,
      byStatus,
      byProject,
      byAssignee,
      labels,
      archivedTotal,
      projects: includedProjects,
    };
  }

  private loadSubtasksFor(rows: readonly HubTaskRow[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (rows.length === 0) return out;
    const byProject = new Map<string, string[]>();
    for (const r of rows) {
      const list = byProject.get(r.project_id);
      if (list) list.push(r.task_id);
      else byProject.set(r.project_id, [r.task_id]);
    }
    for (const [pid, ids] of byProject) {
      for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400);
        const childRows = this.db
          .query(
            `SELECT DISTINCT parent, task_id FROM hub_tasks
             WHERE project_id = ? AND parent IN (${chunk.map(() => "?").join(",")})
             ORDER BY task_id ASC`,
          )
          .all(pid, ...chunk) as Array<{ parent: string; task_id: string }>;
        for (const c of childRows) {
          const k = `${pid}\0${c.parent}`;
          const list = out.get(k);
          if (list) list.push(c.task_id);
          else out.set(k, [c.task_id]);
        }
      }
    }
    return out;
  }

  private rowToTask(r: HubTaskRow): Task {
    const labels = parseJsonArray<string>(r.labels_json);
    const fulfills = parseJsonArray<string>(r.fulfills_json);
    const ac = parseJsonArray<AcceptanceCriterion>(r.ac_json);
    const task: Task = {
      id: r.task_id,
      title: r.title,
      status: r.status,
      priority: r.priority,
      labels: labels.length === 0 ? null : labels,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      archived: r.archived === 1,
      acceptanceCriteria: ac.length === 0 ? null : ac,
      timeSpent: r.time_spent,
    };
    if (r.assignee !== "") task.assignee = r.assignee;
    if (r.parent !== "") task.parent = r.parent;
    if (r.spec !== "") task.spec = r.spec;
    if (fulfills.length > 0) task.fulfills = fulfills;
    if (r.order_num !== null) task.order = r.order_num;
    if (r.completed_at !== null) task.completedAt = r.completed_at;
    if (r.archived_at !== null) task.archivedAt = r.archived_at;
    return task;
  }

  private toSummaryWire(r: HubTaskRow, t: Task): Obj {
    const out: Obj = {
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
    };
    if (t.assignee) out.assignee = t.assignee;
    out.labels = t.labels ?? [];
    if (t.parent) out.parent = t.parent;
    if (t.subtasks && t.subtasks.length > 0) out.subtasks = t.subtasks;
    if (t.spec) out.spec = t.spec;
    if (t.fulfills && t.fulfills.length > 0) out.fulfills = t.fulfills;
    if (t.order !== undefined) out.order = t.order;
    out.createdAt = t.createdAt;
    out.updatedAt = t.updatedAt;
    if (t.completedAt !== undefined) out.completedAt = t.completedAt;
    if (t.archivedAt !== undefined) out.archivedAt = t.archivedAt;
    out.archived = t.archived;
    out.acceptanceCriteria = t.acceptanceCriteria ?? [];
    out.timeSpent = t.timeSpent;
    if (t.workedBy) {
      out.workedBy = {
        client: t.workedBy.client,
        ...(t.workedBy.version ? { version: t.workedBy.version } : {}),
        since: t.workedBy.since,
        active: t.workedBy.active,
      };
    }
    out.lifecycleState = taskLifecycleState(t);
    if (r.desc_preview !== "") out.descriptionPreview = r.desc_preview;
    return out;
  }

  private toFullWire(t: Task): Obj {
    const out: Obj = { id: t.id, title: t.title };
    if (t.description) out.description = t.description;
    out.status = t.status;
    out.priority = t.priority;
    if (t.assignee) out.assignee = t.assignee;
    out.labels = t.labels ?? [];
    if (t.parent) out.parent = t.parent;
    if (t.subtasks && t.subtasks.length > 0) out.subtasks = t.subtasks;
    if (t.spec) out.spec = t.spec;
    if (t.fulfills && t.fulfills.length > 0) out.fulfills = t.fulfills;
    if (t.order !== undefined) out.order = t.order;
    out.createdAt = t.createdAt;
    out.updatedAt = t.updatedAt;
    if (t.completedAt !== undefined) out.completedAt = t.completedAt;
    if (t.archivedAt !== undefined) out.archivedAt = t.archivedAt;
    out.archived = t.archived;
    out.acceptanceCriteria = t.acceptanceCriteria ?? [];
    out.timeSpent = t.timeSpent;
    if (t.workedBy) {
      out.workedBy = {
        client: t.workedBy.client,
        ...(t.workedBy.version ? { version: t.workedBy.version } : {}),
        since: t.workedBy.since,
        active: t.workedBy.active,
      };
    }
    if (t.canonicalHash) out.canonicalHash = t.canonicalHash;
    if (t.implementationPlan) out.implementationPlan = t.implementationPlan;
    if (t.implementationNotes) out.implementationNotes = t.implementationNotes;
    out.lifecycleState = taskLifecycleState(t);
    return out;
  }
}

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathsForProject } from "../../src/lspdaemon/identity.ts";
import { Server } from "../../src/server/index.ts";
import { createStorage } from "../../src/storage/adapters.ts";
import { Store } from "../../src/storage/core/store.ts";
import { Registry } from "../../src/storage/stores/registry.ts";
import { UserPrefsStore } from "../../src/storage/stores/user-prefs-store.ts";
import { testEnv } from "./harness.ts";

const MAIN = join(import.meta.dir, "..", "..", "src", "main.ts");

interface SeededProject {
  id: string;
  name: string;
  dir: string;
  store: Store;
}

interface HubFixture {
  root: string;
  home: string;
  registry: Registry;
  server: Server;
  projects: Record<string, SeededProject>;
  project(key: string): SeededProject;
  req(
    method: string,
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string> },
  ): Promise<{ status: number; json: unknown }>;
  cleanup(): Promise<void>;
}

function initProject(dir: string, name: string): Store {
  mkdirSync(dir, { recursive: true });
  const store = Store.open(join(dir, ".knowns"));
  store.init(name);
  return store;
}

function createHubFixture(
  defs: Array<{ key: string; name: string; lastUsed?: string }>,
  opts: { activeKey?: string } = {},
): HubFixture {
  const root = mkdtempSync(join(tmpdir(), "knowns-hub-test-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const registry = new Registry(join(home, ".knowns", "registry.json"));
  const projects: Record<string, SeededProject> = {};
  for (const def of defs) {
    const dir = join(root, def.key);
    const store = initProject(dir, def.name);
    const entry = registry.add(dir);
    if (def.lastUsed) {
      entry.lastUsed = def.lastUsed;
      registry.save();
    }
    projects[def.key] = { id: entry.id, name: def.name, dir, store };
  }

  const activeProj = opts.activeKey ? projects[opts.activeKey] : undefined;
  const server = new Server(activeProj?.store, activeProj?.dir ?? root, 0);

  // Restore HOME/USERPROFILE immediately after Server construction; Server keeps registry/prefs paths bound to `home`.
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;

  const req: HubFixture["req"] = async (method, path, ropts = {}) => {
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
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };

  return {
    root,
    home,
    registry,
    server,
    projects,
    project(key: string): SeededProject {
      const p = projects[key];
      if (!p) throw new Error(`missing fixture project ${key}`);
      return p;
    },
    req,
    async cleanup() {
      server.close();
      // Yield to libuv so Windows ReadDirectoryChangesW fs.watch / SQLite handles finish closing before rm.
      await new Promise((r) => setTimeout(r, 25));
      try {
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch (err) {
        if (process.platform !== "win32") throw err;
      }
    },
  };
}

async function waitForServerUrl(
  stdout: ReadableStream<Uint8Array>,
  timeoutMs = 15_000,
): Promise<string> {
  const reader = stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (next.value) {
        buf += dec.decode(next.value, { stream: true });
        for (const line of buf.split("\n")) {
          const m = /^KNOWNS_SERVER_URL=(http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim());
          if (m) return m[1] as string;
        }
      }
      if (next.done) break;
    }
    throw new Error(`timed out waiting for KNOWNS_SERVER_URL; stdout was:\n${buf}`);
  } finally {
    reader.releaseLock();
  }
}

describe("Multi-Project Hub backend (StorePool, ?project=<id>, /api/hub/*)", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  test("StorePool lazy lookup + ?project=<id> and X-Knowns-Project read/write isolate projects", async () => {
    const fx = createHubFixture(
      [
        { key: "alpha", name: "Alpha" },
        { key: "beta", name: "Beta" },
      ],
      { activeKey: "alpha" },
    );
    cleanups.push(() => fx.cleanup());

    const alpha = fx.project("alpha");
    const beta = fx.project("beta");

    // Parameterless write goes to active project (Alpha)
    const createA = await fx.req("POST", "/api/tasks", {
      body: { title: "Alpha active task", status: "todo", priority: "medium" },
    });
    expect(createA.status).toBe(201);

    // ?project=<betaId> writes into Beta while Alpha remains active and untouched
    const createB = await fx.req("POST", `/api/tasks?project=${beta.id}`, {
      body: { title: "Beta targeted task", status: "in-progress", priority: "high" },
    });
    expect(createB.status).toBe(201);
    const betaTaskId = (createB.json as { id: string }).id;

    // Active project did NOT switch
    expect(fx.server.manager.activeProjectRoot()).toBe(alpha.store.projectRoot);

    // Parameterless GET /api/tasks returns only Alpha's task
    const listA = await fx.req("GET", "/api/tasks");
    expect(listA.status).toBe(200);
    expect((listA.json as Array<{ title: string }>).map((t) => t.title)).toEqual([
      "Alpha active task",
    ]);

    // ?project=<betaId> GET /api/tasks returns only Beta's task
    const listB = await fx.req("GET", `/api/tasks?project=${beta.id}`);
    expect(listB.status).toBe(200);
    expect((listB.json as Array<{ title: string }>).map((t) => t.title)).toEqual([
      "Beta targeted task",
    ]);

    // X-Knowns-Project header works for GET/PUT task, docs, decisions, memories, config, and search
    const putB = await fx.req("PUT", `/api/tasks/${betaTaskId}`, {
      headers: { "X-Knowns-Project": beta.id },
      body: { status: "in-review" },
    });
    expect(putB.status).toBe(200);
    expect((putB.json as { status: string }).status).toBe("in-review");

    const docB = await fx.req("POST", "/api/docs", {
      headers: { "X-Knowns-Project": beta.id },
      body: { path: "guides/beta-guide", title: "Beta Guide", content: "Beta secret keyword" },
    });
    expect(docB.status).toBe(201);

    const docsA = await fx.req("GET", "/api/docs");
    expect((docsA.json as { docs: unknown[] }).docs).toHaveLength(0);

    const docsB = await fx.req("GET", `/api/docs?project=${beta.id}`);
    expect((docsB.json as { docs: Array<{ path: string }> }).docs.map((d) => d.path)).toEqual([
      "guides/beta-guide",
    ]);

    const cfgB = await fx.req("GET", `/api/config?project=${beta.id}`);
    expect(cfgB.status).toBe(200);
    expect((cfgB.json as { config: { name: string } }).config.name).toBe("Beta");

    const memB = await fx.req("POST", `/api/memories?project=${beta.id}`, {
      body: { title: "Beta Mem", content: "Scoped memory", layer: "project", skipReview: true },
    });
    expect(memB.status).toBe(201);
    const memsA = await fx.req("GET", "/api/memories?layer=project");
    expect(memsA.json as unknown[]).toHaveLength(0);
    const memsB = await fx.req("GET", `/api/memories?layer=project&project=${beta.id}`);
    expect(memsB.json as unknown[]).toHaveLength(1);

    const decB = await fx.req("POST", `/api/decisions?project=${beta.id}`, {
      body: { title: "Beta Decision", status: "draft", decision: "Use Beta rules" },
    });
    expect(decB.status).toBe(201);
    const decsA = await fx.req("GET", "/api/decisions?includeAll=true");
    expect(decsA.json as unknown[]).toHaveLength(0);
    const decsB = await fx.req("GET", `/api/decisions?includeAll=true&project=${beta.id}`);
    expect(decsB.json as unknown[]).toHaveLength(1);

    const searchB = await fx.req("GET", `/api/search?q=Beta&project=${beta.id}`);
    expect(searchB.status).toBe(200);
    expect((searchB.json as { docs: unknown[]; tasks: unknown[] }).tasks.length).toBeGreaterThan(0);

    // Unknown project returns 404
    const missing = await fx.req("GET", "/api/tasks?project=nonexistent-id");
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: "project not found" });

    // invalidateProject evicts cache and re-opens cleanly on next access
    const firstStore = fx.server.manager.getStoreForProject(beta.id);
    expect(firstStore).toBeDefined();
    expect(fx.server.manager.getStoreForProject(beta.id)).toBe(firstStore);
    fx.server.manager.invalidateProject(beta.id);
    const reopenedStore = fx.server.manager.getStoreForProject(beta.id);
    expect(reopenedStore).toBeDefined();
    expect(reopenedStore).not.toBe(firstStore);
  });

  test("parameterless requests return 503 when no project is active while ?project=<id> still works", async () => {
    const fx = createHubFixture([{ key: "solo", name: "Solo" }]);
    cleanups.push(() => fx.cleanup());
    const solo = fx.project("solo");

    const noActive = await fx.req("GET", "/api/tasks");
    expect(noActive.status).toBe(503);

    const scoped = await fx.req("GET", `/api/tasks?project=${solo.id}`);
    expect(scoped.status).toBe(200);
    expect(scoped.json).toEqual([]);

    const summary = await fx.req("GET", "/api/hub/summary");
    expect(summary.status).toBe(200);
    expect((summary.json as { activeProjectId: string | null }).activeProjectId).toBeNull();
  });

  test("GET /api/hub/summary computes accurate counts, activeTasksPreview <= 3, and pinned-first sorting", async () => {
    const fx = createHubFixture(
      [
        { key: "old", name: "OldRepo", lastUsed: "2026-01-01T00:00:00Z" },
        { key: "active", name: "ActiveRepo", lastUsed: "2026-02-01T00:00:00Z" },
        { key: "recent", name: "RecentRepo", lastUsed: "2026-03-01T00:00:00Z" },
      ],
      { activeKey: "active" },
    );
    cleanups.push(() => fx.cleanup());

    const active = fx.project("active");
    const old = fx.project("old");
    const recent = fx.project("recent");

    // Seed ActiveRepo with 5 active tasks (4 in-progress/in-review, 1 todo) + 1 done task
    const storageA = createStorage(active.store);
    const mkTask = async (id: string, status: string, updatedAt: string, assignee?: string) => {
      await storageA.tasks.create({
        id,
        title: `Task ${id}`,
        status,
        priority: "high",
        ...(assignee ? { assignee } : {}),
        labels: [],
        createdAt: updatedAt,
        updatedAt,
        archived: false,
        acceptanceCriteria: [],
        timeSpent: 0,
      });
    };
    await mkTask("T-1", "in-progress", "2026-12-01T10:00:00Z", "@alice");
    await mkTask("T-2", "in-review", "2026-12-02T10:00:00Z", "@bob");
    await mkTask("T-3", "in-progress", "2026-12-04T10:00:00Z");
    await mkTask("T-4", "in-progress", "2026-12-03T10:00:00Z");
    await mkTask("T-5", "todo", "2026-12-05T10:00:00Z");
    await mkTask("T-6", "done", "2026-12-06T10:00:00Z");

    // Seed docs (1 normal doc + 2 specs: one by path, one by tag), 1 decision, 1 memory
    storageA.docs.create({
      path: "architecture",
      title: "Architecture",
      content: "Overview",
      tags: ["guide"],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    storageA.docs.create({
      path: "specs/feature-a",
      title: "Feature A Spec",
      content: "Spec body",
      tags: ["approved"],
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
    });
    storageA.docs.create({
      path: "rfcs/tagged-spec",
      title: "Tagged Spec",
      content: "Tagged body",
      tags: ["spec"],
      createdAt: "2026-12-03T00:00:00Z",
      updatedAt: "2026-12-03T00:00:00Z",
    });
    await storageA.decisions.create({
      id: "",
      title: "Use SQLite",
      status: "accepted",
      decision: "Store vectors in SQLite",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    await storageA.memory.create({
      id: "mem-001",
      title: "Keep it fast",
      content: "Avoid background daemons",
      layer: "project",
      category: "pattern",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    });

    // Before pinning: active first, then lastUsed desc (ActiveRepo, RecentRepo, OldRepo)
    const before = await fx.req("GET", "/api/hub/summary");
    expect(before.status).toBe(200);
    const beforeBody = before.json as {
      activeProjectId: string;
      totals: Record<string, number>;
      projects: Array<{
        id: string;
        name: string;
        isActive: boolean;
        pinned: boolean;
        hidden: boolean;
        counts: Record<string, number>;
        activeTasksPreview: Array<{ id: string; status: string }>;
      }>;
    };
    expect(beforeBody.activeProjectId).toBe(active.id);
    expect(beforeBody.projects.map((p) => p.id)).toEqual([active.id, recent.id, old.id]);

    const activeSummary = beforeBody.projects[0];
    expect(activeSummary).toBeDefined();
    expect(activeSummary?.counts).toEqual({
      openTasks: 5,
      inProgressTasks: 3,
      totalTasks: 6,
      docs: 3,
      specs: 2,
      decisions: 1,
      memories: 1,
    });
    // Capped at 3, sorted by updatedAt desc: T-3 (Dec 4), T-4 (Dec 3), T-2 (Dec 2)
    expect(activeSummary?.activeTasksPreview.map((t) => t.id)).toEqual(["T-3", "T-4", "T-2"]);

    // Pin OldRepo then RecentRepo: pinned order wins over active
    const patch = await fx.req("PATCH", "/api/hub/preferences", {
      body: { pinnedProjectIds: [old.id, recent.id] },
    });
    expect(patch.status).toBe(200);
    expect(patch.json).toEqual({
      pinnedProjectIds: [old.id, recent.id],
      hiddenProjectIds: [],
    });

    const after = await fx.req("GET", "/api/hub/summary");
    expect(after.status).toBe(200);
    const afterProjects = (after.json as { projects: Array<{ id: string; pinned: boolean }> })
      .projects;
    expect(afterProjects.map((p) => p.id)).toEqual([old.id, recent.id, active.id]);
    expect(afterProjects[0]?.pinned).toBe(true);
    expect(afterProjects[1]?.pinned).toBe(true);
    expect(afterProjects[2]?.pinned).toBe(false);
  });

  test("deleted/missing directory in registry degrades gracefully with HTTP 200 across all hub GET endpoints", async () => {
    const fx = createHubFixture(
      [
        { key: "healthy", name: "Healthy" },
        { key: "doomed", name: "Doomed" },
      ],
      { activeKey: "healthy" },
    );
    cleanups.push(() => fx.cleanup());

    const healthy = fx.project("healthy");
    const doomed = fx.project("doomed");

    // Warm the pool with doomed first so we also test evicting a cached store once deleted on disk
    expect(fx.server.manager.getStoreForProject(doomed.id)).toBeDefined();

    // Delete doomed directory completely from disk
    rmSync(doomed.dir, { recursive: true, force: true });

    // All 3 hub GET endpoints return HTTP 200 with only the healthy repo
    const sum = await fx.req("GET", "/api/hub/summary");
    expect(sum.status).toBe(200);
    expect((sum.json as { projects: Array<{ id: string }> }).projects.map((p) => p.id)).toEqual([
      healthy.id,
    ]);

    const tasks = await fx.req("GET", "/api/hub/tasks");
    expect(tasks.status).toBe(200);
    expect((tasks.json as { projects: Array<{ id: string }> }).projects.map((p) => p.id)).toEqual([
      healthy.id,
    ]);

    const knowledge = await fx.req("GET", "/api/hub/knowledge");
    expect(knowledge.status).toBe(200);
    expect((knowledge.json as { total: number }).total).toBe(0);

    // Scoped request targeting the deleted project returns 404 cleanly
    const scopedDeleted = await fx.req("GET", `/api/tasks?project=${doomed.id}`);
    expect(scopedDeleted.status).toBe(404);
  });

  test("GET /api/hub/tasks and GET /api/hub/knowledge aggregate across projects and honor all filters", async () => {
    const fx = createHubFixture(
      [
        { key: "p1", name: "Project One" },
        { key: "p2", name: "Project Two" },
      ],
      { activeKey: "p1" },
    );
    cleanups.push(() => fx.cleanup());

    const p1 = fx.project("p1");
    const p2 = fx.project("p2");
    const s1 = createStorage(p1.store);
    const s2 = createStorage(p2.store);

    await s1.tasks.create({
      id: "P1-1",
      title: "Build auth login",
      status: "in-progress",
      priority: "high",
      assignee: "@alice",
      labels: ["backend"],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-03T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });
    await s1.tasks.create({
      id: "P1-2",
      title: "Unassigned cleanup",
      status: "todo",
      priority: "low",
      labels: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });
    await s2.tasks.create({
      id: "P2-1",
      title: "Design auth modal",
      status: "todo",
      priority: "high",
      assignee: "@bob",
      labels: ["frontend"],
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-04T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });

    // Aggregate all tasks
    const allTasks = await fx.req("GET", "/api/hub/tasks");
    expect(allTasks.status).toBe(200);
    const allBody = allTasks.json as {
      tasks: Array<{ id: string; projectId: string; projectName: string }>;
      total: number;
      projects: Array<{ id: string; name: string }>;
    };
    expect(allBody.total).toBe(3);
    expect(allBody.tasks[0]).toMatchObject({
      id: "P2-1",
      projectId: p2.id,
      projectName: "Project Two",
    });
    expect(allBody.tasks[1]).toMatchObject({
      id: "P1-1",
      projectId: p1.id,
      projectName: "Project One",
    });

    // Filter by status, priority, q, project, and view=mine
    const filtered = await fx.req("GET", "/api/hub/tasks?status=todo&priority=high&q=auth");
    expect(filtered.status).toBe(200);
    expect((filtered.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "P2-1",
    ]);

    const onlyP1 = await fx.req("GET", `/api/hub/tasks?project=${p1.id}`);
    expect((onlyP1.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "P1-1",
      "P1-2",
    ]);

    // view=mine with no configured git user/defaultAssignee excludes unassigned tasks
    const mineDefault = await fx.req("GET", "/api/hub/tasks?view=mine");
    expect((mineDefault.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "P2-1",
      "P1-1",
    ]);

    // view=mine with assignee override
    const mineAlice = await fx.req("GET", "/api/hub/tasks?view=mine&assignee=@alice");
    expect((mineAlice.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "P1-1",
    ]);

    // Knowledge items across p1 and p2
    s1.docs.create({
      path: "guides/auth",
      title: "Auth Guide",
      content: "Guide body",
      tags: ["auth"],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    s1.docs.create({
      path: "specs/auth-spec",
      title: "Auth Spec",
      content: "Spec body",
      tags: ["spec"],
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
    });
    const authDecision = {
      id: "",
      title: "JWT Auth Decision",
      status: "accepted",
      decision: "Use short-lived tokens",
      tags: ["auth"],
      createdAt: "2026-12-03T00:00:00Z",
      updatedAt: "2026-12-03T00:00:00Z",
    };
    await s2.decisions.create(authDecision);
    await s2.memory.create({
      id: "mem-auth",
      title: "Auth Token Pitfall",
      content: "Remember refresh rotation",
      layer: "project",
      category: "pattern",
      tags: ["auth"],
      createdAt: "2026-12-04T00:00:00Z",
      updatedAt: "2026-12-04T00:00:00Z",
    });

    const kAll = await fx.req("GET", "/api/hub/knowledge");
    expect(kAll.status).toBe(200);
    const kAllBody = kAll.json as {
      items: Array<{ kind: string; id: string; projectId: string; projectName: string }>;
      total: number;
      counts: { all: number; docs: number; specs: number; decisions: number; memory: number };
    };
    expect(kAllBody.total).toBe(4);
    expect(kAllBody.counts).toEqual({
      all: 4,
      docs: 2,
      specs: 1,
      decisions: 1,
      memory: 1,
    });

    const kSpecs = await fx.req("GET", "/api/hub/knowledge?kind=specs");
    expect(
      (kSpecs.json as { items: Array<{ kind: string; title: string }> }).items.map((i) => i.title),
    ).toEqual(["Auth Spec"]);

    const kDecisions = await fx.req("GET", `/api/hub/knowledge?kind=decisions&project=${p2.id}`);
    expect((kDecisions.json as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([
      authDecision.id,
    ]);

    const kSearch = await fx.req("GET", "/api/hub/knowledge?q=pitfall");
    expect((kSearch.json as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([
      "mem-auth",
    ]);
  });

  test("PATCH /api/hub/preferences persists Pin/Hide in UserPrefsStore without touching repo files and hides from hub views", async () => {
    const fx = createHubFixture(
      [
        { key: "visible", name: "VisibleRepo" },
        { key: "archived", name: "ArchivedRepo" },
      ],
      { activeKey: "visible" },
    );
    cleanups.push(() => fx.cleanup());

    const visible = fx.project("visible");
    const archived = fx.project("archived");

    const sArch = createStorage(archived.store);
    await sArch.tasks.create({
      id: "ARC-1",
      title: "Archived project task",
      status: "todo",
      priority: "medium",
      labels: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });
    sArch.docs.create({
      path: "old-doc",
      title: "Old Doc",
      content: "Hidden doc",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    });

    const cfgBeforeVis = readFileSync(join(visible.dir, ".knowns", "config.json"), "utf8");
    const cfgBeforeArc = readFileSync(join(archived.dir, ".knowns", "config.json"), "utf8");

    // Subscribe to SSE to verify PATCH /api/hub/preferences broadcasts hub:refresh
    const sseController = new AbortController();
    const sseRes = await fx.server.handle(
      new Request("http://127.0.0.1:6420/api/events", {
        headers: { host: "127.0.0.1:6420" },
        signal: sseController.signal,
      }),
      "127.0.0.1",
    );
    const sseReader = sseRes.body?.getReader();
    expect(sseReader).toBeDefined();
    // Drain initial connected event
    await sseReader?.read();

    // Hide ArchivedRepo and Pin VisibleRepo using single-item helpers
    const r1 = await fx.req("PATCH", "/api/hub/preferences", {
      body: { pinProjectId: visible.id, hideProjectId: archived.id },
    });
    expect(r1.status).toBe(200);
    expect(r1.json).toEqual({
      pinnedProjectIds: [visible.id],
      hiddenProjectIds: [archived.id],
    });

    const sseEvent = await sseReader?.read();
    const sseChunk = sseEvent?.value ? new TextDecoder().decode(sseEvent.value) : "";
    expect(sseChunk).toContain("hub:refresh");
    expect(sseChunk).toContain("preferences");
    sseController.abort();
    sseReader?.releaseLock();

    // Persisted in ~/.knowns/preferences.json and repo config.json untouched
    const prefsStore = new UserPrefsStore(join(fx.home, ".knowns", "preferences.json"));
    expect(prefsStore.load()).toEqual({
      hub: {
        pinnedProjectIds: [visible.id],
        hiddenProjectIds: [archived.id],
      },
    });
    expect(readFileSync(join(visible.dir, ".knowns", "config.json"), "utf8")).toBe(cfgBeforeVis);
    expect(readFileSync(join(archived.dir, ".knowns", "config.json"), "utf8")).toBe(cfgBeforeArc);

    // POST /api/user-preferences preserves hub while dropping unknown keys
    const up = await fx.req("POST", "/api/user-preferences", {
      body: { unknownKey: 123 },
    });
    expect(up.status).toBe(200);
    expect(up.json).toEqual({
      hub: {
        pinnedProjectIds: [visible.id],
        hiddenProjectIds: [archived.id],
      },
    });

    // Hidden project is excluded from default /api/hub/tasks, /api/hub/knowledge, and summary totals
    const summary = await fx.req("GET", "/api/hub/summary");
    expect(summary.status).toBe(200);
    const sumBody = summary.json as {
      totals: { projects: number; visibleProjects: number; totalTasks: number; docs: number };
      projects: Array<{ id: string; hidden: boolean; pinned: boolean }>;
    };
    expect(sumBody.totals).toMatchObject({
      projects: 2,
      visibleProjects: 1,
      totalTasks: 0,
      docs: 0,
    });
    expect(sumBody.projects.find((p) => p.id === archived.id)?.hidden).toBe(true);

    const defaultTasks = await fx.req("GET", "/api/hub/tasks");
    expect((defaultTasks.json as { total: number }).total).toBe(0);

    const withHiddenTasks = await fx.req("GET", "/api/hub/tasks?includeHidden=true");
    expect((withHiddenTasks.json as { total: number }).total).toBe(1);

    const defaultKnowledge = await fx.req("GET", "/api/hub/knowledge");
    expect((defaultKnowledge.json as { total: number }).total).toBe(0);

    const withHiddenKnowledge = await fx.req("GET", "/api/hub/knowledge?includeHidden=true");
    expect((withHiddenKnowledge.json as { total: number }).total).toBe(1);

    // Unhide + unpin
    const r2 = await fx.req("PATCH", "/api/hub/preferences", {
      body: { unpinProjectId: visible.id, unhideProjectId: archived.id },
    });
    expect(r2.status).toBe(200);
    expect(r2.json).toEqual({
      pinnedProjectIds: [],
      hiddenProjectIds: [],
    });
  });

  test("hub endpoints spawn zero __lsp-daemon processes in KNOWNS_DESKTOP_MODE=1 across multiple TS repos", async () => {
    const root = mkdtempSync(join(tmpdir(), "knowns-hub-nolsp-"));
    const home = join(root, "home");
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    const repoC = join(root, "repo-c");
    mkdirSync(home, { recursive: true });

    const reg = new Registry(join(home, ".knowns", "registry.json"));
    const ids: string[] = [];
    for (const [dir, name] of [
      [repoA, "Repo A"],
      [repoB, "Repo B"],
      [repoC, "Repo C"],
    ] as const) {
      initProject(dir, name);
      writeFileSync(join(dir, "tsconfig.json"), "{}");
      writeFileSync(join(dir, "index.ts"), `export const name = "${name}";\n`);
      ids.push(reg.add(dir).id);
    }

    const env = testEnv(home);
    // Clear KNOWNS_LSP_DAEMON and KNOWNS_LSP_DAEMON_DISABLED so Desktop mode + StorePool alone prevent spawning
    delete env.KNOWNS_LSP_DAEMON;
    delete env.KNOWNS_LSP_DAEMON_DISABLED;

    const proc = Bun.spawn(["bun", MAIN, "browser", "--desktop-sidecar"], {
      cwd: repoA,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const serverUrl = await waitForServerUrl(proc.stdout);

      const sumRes = await fetch(`${serverUrl}/api/hub/summary`);
      expect(sumRes.status).toBe(200);
      const sumJson = (await sumRes.json()) as { projects: Array<{ id: string }> };
      expect(sumJson.projects.length).toBe(3);

      expect((await fetch(`${serverUrl}/api/hub/tasks`)).status).toBe(200);
      expect((await fetch(`${serverUrl}/api/hub/knowledge`)).status).toBe(200);

      // Query scoped routes across all 3 projects
      for (const id of ids) {
        expect((await fetch(`${serverUrl}/api/tasks?project=${id}`)).status).toBe(200);
        expect((await fetch(`${serverUrl}/api/docs?project=${id}`)).status).toBe(200);
        expect((await fetch(`${serverUrl}/api/config?project=${id}`)).status).toBe(200);
      }

      const savedHome = process.env.HOME;
      process.env.HOME = home;
      try {
        for (const dir of [repoA, repoB, repoC]) {
          expect(existsSync(pathsForProject(dir).statePath)).toBe(false);
          expect(existsSync(pathsForProject(dir).socketPath)).toBe(false);
        }
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
      }

      proc.kill("SIGTERM");
      const exitCode = await proc.exited;
      if (process.platform === "win32") expect([0, 143]).toContain(exitCode);
      else expect(exitCode).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("GET /api/hub/tasks supports keyset cursor pagination, sort, label/parent/unassigned/lifecycle filters, and GET /api/hub/tasks/counts", async () => {
    const fx = createHubFixture(
      [
        { key: "p1", name: "Alpha" },
        { key: "p2", name: "Beta" },
      ],
      { activeKey: "p1" },
    );
    cleanups.push(() => fx.cleanup());

    const p1 = fx.project("p1");
    const p2 = fx.project("p2");
    const s1 = createStorage(p1.store);
    const s2 = createStorage(p2.store);

    await s1.tasks.create({
      id: "A-1",
      title: "Root task",
      status: "in-progress",
      priority: "high",
      assignee: "@alice",
      labels: ["perf", "backend"],
      createdAt: "2026-12-01T01:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      archived: false,
      acceptanceCriteria: [
        { text: "AC 1", completed: true },
        { text: "AC 2", completed: false },
      ],
      timeSpent: 0,
    });
    await s1.tasks.create({
      id: "A-2",
      title: "Child task",
      status: "todo",
      priority: "medium",
      parent: "A-1",
      labels: ["backend"],
      createdAt: "2026-12-01T02:00:00Z",
      updatedAt: "2026-12-04T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });
    await s2.tasks.create({
      id: "B-1",
      title: "Done task",
      status: "done",
      priority: "low",
      assignee: "@bob",
      labels: ["frontend"],
      createdAt: "2026-12-01T03:00:00Z",
      updatedAt: "2026-12-03T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });
    await s2.tasks.create({
      id: "B-2",
      title: "Second beta task",
      status: "todo",
      priority: "high",
      labels: ["perf"],
      createdAt: "2026-12-01T04:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });

    // Multi-page traversal with limit=2 (summary=true)
    const page1 = await fx.req("GET", "/api/hub/tasks?summary=true&limit=2");
    expect(page1.status).toBe(200);
    const b1 = page1.json as {
      tasks: Array<{ id: string; subtasks?: string[] }>;
      total: number;
      limit: number;
      nextCursor?: string;
    };
    expect(b1.total).toBe(4);
    expect(b1.limit).toBe(2);
    expect(b1.tasks.map((t) => t.id)).toEqual(["A-1", "A-2"]);
    expect(b1.tasks[0]?.subtasks).toEqual(["A-2"]);
    expect(b1.nextCursor).toBeDefined();

    const page2 = await fx.req(
      "GET",
      `/api/hub/tasks?summary=true&limit=2&cursor=${encodeURIComponent(b1.nextCursor as string)}`,
    );
    expect(page2.status).toBe(200);
    const b2 = page2.json as { tasks: Array<{ id: string }>; total: number; nextCursor?: string };
    expect(b2.total).toBe(4);
    expect(b2.tasks.map((t) => t.id)).toEqual(["B-1", "B-2"]);
    expect(b2.nextCursor).toBeUndefined();

    // Invalid cursor returns 400
    const badCursor = await fx.req("GET", "/api/hub/tasks?limit=2&cursor=not-valid");
    expect(badCursor.status).toBe(400);

    // Filters: label, parent=none, unassigned, lifecycle=active|done, sort=priority
    const byLabel = await fx.req("GET", "/api/hub/tasks?summary=true&label=perf");
    expect((byLabel.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "A-1",
      "B-2",
    ]);

    const rootsOnly = await fx.req("GET", "/api/hub/tasks?summary=true&parent=none");
    expect((rootsOnly.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "A-1",
      "B-1",
      "B-2",
    ]);

    const unassignedOnly = await fx.req("GET", "/api/hub/tasks?summary=true&unassigned=true");
    expect(
      (unassignedOnly.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id),
    ).toEqual(["A-2", "B-2"]);

    const doneOnly = await fx.req("GET", "/api/hub/tasks?summary=true&lifecycle=done");
    expect((doneOnly.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "B-1",
    ]);

    const byPriority = await fx.req("GET", "/api/hub/tasks?summary=true&sort=priority&limit=2");
    expect((byPriority.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
      "A-1",
      "B-2",
    ]);

    // GET /api/hub/tasks/counts aggregates facets accurately
    const countsRes = await fx.req("GET", "/api/hub/tasks/counts");
    expect(countsRes.status).toBe(200);
    const counts = countsRes.json as {
      total: number;
      byStatus: Record<string, number>;
      byProject: Record<string, number>;
      byAssignee: Record<string, number>;
      labels: string[];
    };
    expect(counts.total).toBe(4);
    expect(counts.byStatus).toEqual({ "in-progress": 1, todo: 2, done: 1 });
    expect(counts.byProject).toEqual({ [p1.id]: 2, [p2.id]: 2 });
    expect(counts.byAssignee).toEqual({ "@alice": 1, "@bob": 1, "": 2 });
    expect(counts.labels).toEqual(["backend", "frontend", "perf"]);
  });

  test("persistent hub-meta.sqlite cache survives server restart and reconciles new writes", async () => {
    const fx = createHubFixture([{ key: "p1", name: "RepoOne" }], { activeKey: "p1" });
    cleanups.push(() => fx.cleanup());
    const p1 = fx.project("p1");
    const s1 = createStorage(p1.store);

    await s1.tasks.create({
      id: "R1-1",
      title: "Initial persisted task",
      status: "in-progress",
      priority: "high",
      labels: ["cache"],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });

    // Populate SQLite cache on server 1
    const first = await fx.req("GET", "/api/hub/summary");
    expect(first.status).toBe(200);
    expect(existsSync(join(fx.home, ".knowns", "cache", "hub-meta.sqlite"))).toBe(true);
    fx.server.close();

    // Add a new task while server is stopped, then boot a fresh Server 2
    await s1.tasks.create({
      id: "R1-2",
      title: "Created offline",
      status: "todo",
      priority: "medium",
      labels: [],
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      archived: false,
      acceptanceCriteria: [],
      timeSpent: 0,
    });

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fx.home;
    process.env.USERPROFILE = fx.home;
    const server2 = new Server(p1.store, p1.dir, 0);
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    try {
      const res = await server2.handle(
        new Request("http://127.0.0.1:6420/api/hub/tasks?summary=true&limit=10", {
          headers: { host: "127.0.0.1:6420" },
        }),
        "127.0.0.1",
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { tasks: Array<{ id: string }>; total: number };
      expect(body.total).toBe(2);
      expect(body.tasks.map((t) => t.id)).toEqual(["R1-2", "R1-1"]);
    } finally {
      server2.close();
    }
  });
});

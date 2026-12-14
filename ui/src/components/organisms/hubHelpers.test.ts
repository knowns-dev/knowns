import { afterEach, describe, expect, it } from "bun:test";
import {
	api,
	createDoc,
	decisionApi,
	getConfig,
	getDoc,
	getDocs,
	hubApi,
	memoryApi,
	type HubProjectSummary,
	type HubSummaryResponse,
} from "@/ui/api/client";
import {
	applyActiveProjectToSummary,
	applyHubPreferencesToSummary,
	countHiddenProjects,
	countVisibleProjects,
	formatActiveTasksPreview,
	formatWorkspaceTooltip,
	hasOverflowProjects,
	resolveDefaultKnowledgeScope,
	resolveDefaultWorkScope,
	resolveRailSection,
	resolveSidebarMode,
	selectHiddenProjects,
	selectVisibleSidebarProjects,
} from "./hubHelpers";

function makeProject(overrides: Partial<HubProjectSummary> & { id: string; name: string }): HubProjectSummary {
	return {
		id: overrides.id,
		name: overrides.name,
		path: overrides.path ?? `/Users/dev/${overrides.id}`,
		lastUsed: overrides.lastUsed ?? "2026-12-01T10:00:00Z",
		isActive: overrides.isActive ?? false,
		pinned: overrides.pinned ?? false,
		hidden: overrides.hidden ?? false,
		counts: {
			openTasks: 2,
			inProgressTasks: 1,
			totalTasks: 4,
			docs: 3,
			specs: 1,
			decisions: 1,
			memories: 2,
			...overrides.counts,
		},
		activeTasksPreview: overrides.activeTasksPreview ?? [],
	};
}

function makeSummary(projects: HubProjectSummary[]): HubSummaryResponse {
	const pinnedProjectIds = projects.filter((p) => p.pinned).map((p) => p.id);
	const hiddenProjectIds = projects.filter((p) => p.hidden).map((p) => p.id);
	const visible = projects.filter((p) => !p.hidden);
	return {
		activeProjectId: projects.find((p) => p.isActive)?.id ?? null,
		preferences: { pinnedProjectIds, hiddenProjectIds },
		totals: {
			projects: projects.length,
			visibleProjects: visible.length,
			openTasks: visible.reduce((sum, p) => sum + p.counts.openTasks, 0),
			inProgressTasks: visible.reduce((sum, p) => sum + p.counts.inProgressTasks, 0),
			totalTasks: visible.reduce((sum, p) => sum + p.counts.totalTasks, 0),
			docs: visible.reduce((sum, p) => sum + p.counts.docs, 0),
			specs: visible.reduce((sum, p) => sum + p.counts.specs, 0),
			decisions: visible.reduce((sum, p) => sum + p.counts.decisions, 0),
			memories: visible.reduce((sum, p) => sum + p.counts.memories, 0) + 4, // +4 global memories
		},
		projects,
	};
}

describe("hubHelpers project folding and ordering", () => {
	const sampleProjects: HubProjectSummary[] = [
		makeProject({ id: "p-old", name: "Old Repo", lastUsed: "2026-11-01T10:00:00Z" }),
		makeProject({ id: "p-hidden", name: "Hidden Repo", hidden: true, lastUsed: "2026-12-07T12:00:00Z" }),
		makeProject({ id: "p-pin-1", name: "Pinned Alpha", pinned: true, lastUsed: "2026-11-10T10:00:00Z" }),
		makeProject({ id: "p-recent-1", name: "Recent One", lastUsed: "2026-12-06T12:00:00Z" }),
		makeProject({ id: "p-active", name: "Active Repo", isActive: true, lastUsed: "2026-11-20T10:00:00Z" }),
		makeProject({ id: "p-recent-2", name: "Recent Two", lastUsed: "2026-12-05T12:00:00Z" }),
		makeProject({ id: "p-pin-2", name: "Pinned Beta", pinned: true, lastUsed: "2026-11-09T10:00:00Z" }),
		makeProject({ id: "p-recent-3", name: "Recent Three", lastUsed: "2026-12-04T12:00:00Z" }),
		makeProject({ id: "p-hidden-2", name: "Archived Sandbox", hidden: true, lastUsed: "2026-12-07T11:00:00Z" }),
	];

	it("folds visible projects to top 5 in stable pinned-then-alphabetical order, excluding hidden", () => {
		const topFive = selectVisibleSidebarProjects(sampleProjects, false);
		expect(topFive.map((p) => p.id)).toEqual([
			"p-pin-1",
			"p-pin-2",
			"p-active",
			"p-old",
			"p-recent-1",
		]);
		expect(topFive.some((p) => p.hidden)).toBe(false);
	});

	it("keeps an active project beyond the fold limit visible without shuffling earlier items", () => {
		const folded = selectVisibleSidebarProjects(
			sampleProjects.map((p) => ({
				...p,
				isActive: p.id === "p-recent-3",
			})),
			false,
		);
		expect(folded.map((p) => p.id)).toEqual([
			"p-pin-1",
			"p-pin-2",
			"p-active",
			"p-old",
			"p-recent-3",
		]);
	});

	it("reveals all visible projects when showAllProjects is true in stable order while excluding hidden", () => {
		const allVisible = selectVisibleSidebarProjects(sampleProjects, true);
		expect(allVisible.map((p) => p.id)).toEqual([
			"p-pin-1",
			"p-pin-2",
			"p-active",
			"p-old",
			"p-recent-1",
			"p-recent-3",
			"p-recent-2",
		]);
	});

	it("calculates visible, hidden, and overflow counts accurately", () => {
		expect(countVisibleProjects(sampleProjects)).toBe(7);
		expect(countHiddenProjects(sampleProjects)).toBe(2);
		expect(hasOverflowProjects(sampleProjects)).toBe(true);
		expect(hasOverflowProjects(sampleProjects.slice(0, 4))).toBe(false);
		expect(selectHiddenProjects(sampleProjects).map((p) => p.id)).toEqual([
			"p-hidden-2",
			"p-hidden",
		]);
	});
});

describe("hubHelpers activeTasksPreview formatting", () => {
	it("caps previews at 3 items and normalizes whitespace and status labels", () => {
		const formatted = formatActiveTasksPreview([
			{ id: "KN-1", title: "  Build   Hub   Rail  ", status: "in-progress", priority: "high", assignee: "@dev" },
			{ id: "KN-2", title: "Review API contract", status: "in-review", priority: "medium" },
			{ id: "KN-3", title: "", status: "blocked", priority: "high" },
			{ id: "KN-4", title: "Fourth task should be capped", status: "in-progress", priority: "low" },
		]);

		expect(formatted).toHaveLength(3);
		expect(formatted[0]).toEqual({
			id: "KN-1",
			title: "Build Hub Rail",
			status: "in-progress",
			statusLabel: "In progress",
			priority: "high",
			assignee: "@dev",
		});
		expect(formatted[1]?.statusLabel).toBe("In review");
		expect(formatted[2]?.title).toBe("KN-3");
		expect(formatted[2]?.statusLabel).toBe("Blocked");
	});

	it("returns empty array when previews are missing or empty", () => {
		expect(formatActiveTasksPreview(undefined)).toEqual([]);
		expect(formatActiveTasksPreview([])).toEqual([]);
	});
});

describe("hubHelpers optimistic summary updates", () => {
	it("pins, unpins, hides, and unhides projects while recomputing totals and preserving global memories", () => {
		const base = makeSummary([
			makeProject({ id: "a", name: "Alpha", isActive: true, counts: { openTasks: 3, inProgressTasks: 1, totalTasks: 5, docs: 4, specs: 1, decisions: 2, memories: 3 } }),
			makeProject({ id: "b", name: "Beta", counts: { openTasks: 5, inProgressTasks: 2, totalTasks: 8, docs: 6, specs: 2, decisions: 1, memories: 1 } }),
			makeProject({ id: "c", name: "Gamma", hidden: true, counts: { openTasks: 9, inProgressTasks: 0, totalTasks: 9, docs: 2, specs: 0, decisions: 0, memories: 5 } }),
		]);

		// Hide Beta -> removes Beta's counts from totals, preserves global memories (4) + Alpha's local (3) = 7
		const afterHide = applyHubPreferencesToSummary(base, { hideProjectId: "b" });
		expect(afterHide.preferences.hiddenProjectIds).toEqual(["c", "b"]);
		expect(afterHide.totals.visibleProjects).toBe(1);
		expect(afterHide.totals.openTasks).toBe(3);
		expect(afterHide.totals.docs).toBe(4);
		expect(afterHide.totals.memories).toBe(7);

		// Pin Gamma -> automatically unhides Gamma and puts it first
		const afterPin = applyHubPreferencesToSummary(afterHide, { pinProjectId: "c" });
		expect(afterPin.preferences.pinnedProjectIds).toEqual(["c"]);
		expect(afterPin.preferences.hiddenProjectIds).toEqual(["b"]);
		expect(afterPin.projects[0]?.id).toBe("c");
		expect(afterPin.projects[0]?.pinned).toBe(true);
		expect(afterPin.projects[0]?.hidden).toBe(false);
		expect(afterPin.totals.visibleProjects).toBe(2);
		expect(afterPin.totals.openTasks).toBe(12);
		expect(afterPin.totals.memories).toBe(12);

		// Unhide Beta -> restores all 3 visible projects
		const afterUnhide = applyHubPreferencesToSummary(afterPin, { unhideProjectId: "b" });
		expect(afterUnhide.preferences.hiddenProjectIds).toEqual([]);
		expect(afterUnhide.totals.visibleProjects).toBe(3);
		expect(afterUnhide.totals.openTasks).toBe(17);

		// Unpin Gamma -> clears pinned flag
		const afterUnpin = applyHubPreferencesToSummary(afterUnhide, { unpinProjectId: "c" });
		expect(afterUnpin.preferences.pinnedProjectIds).toEqual([]);
		expect(afterUnpin.projects.find((p) => p.id === "c")?.pinned).toBe(false);
	});

	it("marks switched project as active optimistically without reordering projects", () => {
		const base = makeSummary([
			makeProject({ id: "a", name: "Alpha", isActive: true }),
			makeProject({ id: "b", name: "Beta", isActive: false }),
		]);
		const switched = applyActiveProjectToSummary(base, "b");
		expect(switched.activeProjectId).toBe("b");
		expect(switched.projects.map((p) => p.id)).toEqual(["a", "b"]);
		expect(switched.projects[1]?.isActive).toBe(true);
		expect(switched.projects[0]?.isActive).toBe(false);
	});
});

describe("hubHelpers rail and sidebar routing", () => {
	it("maps pages to rail sections and contextual sidebar modes", () => {
		expect(resolveRailSection("tasks")).toBe("work");
		expect(resolveRailSection("kanban")).toBe("work");
		expect(resolveRailSection("dashboard")).toBe("work");
		expect(resolveRailSection("docs")).toBe("knowledge");
		expect(resolveRailSection("memory")).toBe("knowledge");
		expect(resolveRailSection("graph")).toBe("knowledge");
		expect(resolveRailSection("integrations")).toBe("tools");
		expect(resolveRailSection("config")).toBe("config");

		expect(resolveSidebarMode("docs")).toBe("knowledge");
		expect(resolveSidebarMode("graph")).toBe("knowledge");
		expect(resolveSidebarMode("tasks")).toBe("work");
		expect(resolveSidebarMode("integrations")).toBe("work");
	});

	it("formats Local Workspace tooltip with repo counts", () => {
		expect(formatWorkspaceTooltip(0)).toBe("Local Workspace");
		expect(formatWorkspaceTooltip(1)).toBe("Local Workspace (1 repo)");
		expect(formatWorkspaceTooltip(4)).toBe("Local Workspace (4 repos)");
	});
});

describe("hubHelpers default scope resolution", () => {
	it("defaults workScope to all when no project is active and to project when activeProjectId is set", () => {
		expect(resolveDefaultWorkScope(null)).toEqual({ kind: "all" });
		expect(resolveDefaultWorkScope(undefined)).toEqual({ kind: "all" });
		expect(resolveDefaultWorkScope("")).toEqual({ kind: "all" });
		expect(resolveDefaultWorkScope("   ")).toEqual({ kind: "all" });
		expect(resolveDefaultWorkScope("p1")).toEqual({ kind: "project", projectId: "p1" });
		expect(resolveDefaultWorkScope("p1", null)).toEqual({ kind: "project", projectId: "p1" });
	});

	it("preserves explicit workScope overrides and guards empty project overrides", () => {
		expect(resolveDefaultWorkScope(null, { kind: "mine" })).toEqual({ kind: "mine" });
		expect(resolveDefaultWorkScope("p1", { kind: "mine" })).toEqual({ kind: "mine" });
		expect(resolveDefaultWorkScope("p1", { kind: "all" })).toEqual({ kind: "all" });
		expect(resolveDefaultWorkScope(null, { kind: "project", projectId: "" })).toEqual({ kind: "all" });
		expect(resolveDefaultWorkScope("p1", { kind: "project", projectId: "" })).toEqual({ kind: "project", projectId: "p1" });
		expect(resolveDefaultWorkScope(null, { kind: "project", projectId: "p2" })).toEqual({ kind: "project", projectId: "p2" });
	});

	it("defaults knowledgeScope to all when no project is active and preserves overrides", () => {
		expect(resolveDefaultKnowledgeScope(null)).toEqual({ kind: "all" });
		expect(resolveDefaultKnowledgeScope("")).toEqual({ kind: "all" });
		expect(resolveDefaultKnowledgeScope("p1")).toEqual({ kind: "project", projectId: "p1" });
		expect(resolveDefaultKnowledgeScope(null, { kind: "specs" })).toEqual({ kind: "specs" });
		expect(resolveDefaultKnowledgeScope("p1", { kind: "memory" })).toEqual({ kind: "memory" });
		expect(resolveDefaultKnowledgeScope(null, { kind: "project", projectId: "" })).toEqual({ kind: "all" });
		expect(resolveDefaultKnowledgeScope("p1", { kind: "project", projectId: "" })).toEqual({ kind: "project", projectId: "p1" });
	});
});

describe("hubApi and projectId request scoping", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("calls hubApi endpoints with expected query strings and parses HubTask dates", async () => {
		const calls: Array<{ url: string; method?: string; body?: string }> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
			if (url.includes("/api/hub/summary")) {
				return new Response(JSON.stringify(makeSummary([makeProject({ id: "p1", name: "Repo 1", isActive: true })])), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.includes("/api/hub/tasks")) {
				return new Response(
					JSON.stringify({
						tasks: [
							{
								id: "KN-1",
								title: "Task One",
								status: "in-progress",
								priority: "high",
								labels: [],
								subtasks: [],
								acceptanceCriteria: [],
								timeSpent: 0,
								timeEntries: [],
								archived: false,
								createdAt: "2026-12-01T00:00:00Z",
								updatedAt: "2026-12-02T00:00:00Z",
								projectId: "p1",
								projectName: "Repo 1",
							},
						],
						total: 1,
						projects: [{ id: "p1", name: "Repo 1" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.includes("/api/hub/knowledge")) {
				return new Response(
					JSON.stringify({
						items: [],
						total: 0,
						counts: { all: 0, docs: 0, specs: 0, decisions: 0, memory: 0 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ pinnedProjectIds: ["p1"], hiddenProjectIds: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;

		const summary = await hubApi.getSummary();
		expect(summary.activeProjectId).toBe("p1");

		const tasksRes = await hubApi.getTasks({ view: "mine", project: "p1", status: "in-progress", q: "hub" });
		expect(tasksRes.tasks[0]?.projectId).toBe("p1");
		expect(tasksRes.tasks[0]?.createdAt).toBeInstanceOf(Date);
		expect(calls[1]?.url).toContain("view=mine");
		expect(calls[1]?.url).toContain("project=p1");

		await hubApi.getKnowledge({ kind: "specs", q: "multi" });
		expect(calls[2]?.url).toContain("kind=specs");
		expect(calls[2]?.url).toContain("q=multi");

		const prefs = await hubApi.updatePreferences({ pinProjectId: "p1" });
		expect(prefs.pinnedProjectIds).toEqual(["p1"]);
		expect(calls[3]?.method).toBe("PATCH");
		expect(calls[3]?.body).toBe(JSON.stringify({ pinProjectId: "p1" }));
	});

	it("attaches X-Knowns-Project header when projectId is passed and omits it when absent", async () => {
		const seenHeaders: Array<{ url: string; project: string | null }> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			seenHeaders.push({ url, project: headers.get("X-Knowns-Project") });

			if (url.includes("/api/docs/guides")) {
				return new Response(JSON.stringify({ path: "guides/intro.md", title: "Intro" }), { status: 200 });
			}
			if (url.includes("/api/docs")) {
				return new Response(JSON.stringify({ docs: [] }), { status: 200 });
			}
			if (url.includes("/api/config")) {
				return new Response(JSON.stringify({ config: { name: "Scoped" } }), { status: 200 });
			}
			if (url.includes("/api/tasks") && init?.method === "POST") {
				return new Response(
					JSON.stringify({
						id: "KN-9",
						title: "Scoped Task",
						status: "todo",
						priority: "medium",
						labels: [],
						subtasks: [],
						acceptanceCriteria: [],
						timeSpent: 0,
						timeEntries: [],
						archived: false,
						createdAt: "2026-12-01T00:00:00Z",
						updatedAt: "2026-12-01T00:00:00Z",
					}),
					{ status: 201 },
				);
			}
			return new Response(JSON.stringify([]), { status: 200 });
		}) as typeof fetch;

		await api.getTasks();
		await api.getTasks("proj-2");
		await api.createTask({ title: "Scoped Task" }, "proj-2");
		await getDocs("proj-2");
		await getDoc("guides/intro.md", "proj-2");
		await createDoc({ title: "New" }, "proj-2");
		await decisionApi.list("proj-2");
		await memoryApi.list("project", "proj-2");
		await getConfig("proj-2");

		expect(seenHeaders[0]?.project).toBeNull();
		for (const entry of seenHeaders.slice(1)) {
			expect(entry.project).toBe("proj-2");
		}
	});
});

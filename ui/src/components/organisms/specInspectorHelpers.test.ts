import { describe, expect, test } from "bun:test";
import type { DecisionEntry, HubProjectSummary, HubTask } from "@/ui/api/client";
import {
	extractReferencedDecisions,
	filterCrossProjectTasks,
	filterLinkedSpecTasks,
	filterRelatedSpecDecisions,
	formatCrossProjectSubtitle,
	isSpecDocument,
	normalizeSpecPath,
	parseSpecAcceptanceCriteria,
	resolveDefaultTargetProjectId,
	sortCrossProjectTasks,
	toggleSpecAcceptanceCriterion,
} from "./specInspectorHelpers";

function makeHubTask(overrides: Partial<HubTask> & { id: string; projectId: string; projectName: string }): HubTask {
	return {
		title: `Task ${overrides.id}`,
		status: "todo",
		priority: "medium",
		labels: [],
		subtasks: [],
		createdAt: new Date("2026-12-01T10:00:00Z"),
		updatedAt: new Date("2026-12-05T10:00:00Z"),
		archived: false,
		lifecycleState: "active",
		acceptanceCriteria: [],
		timeSpent: 0,
		timeEntries: [],
		...overrides,
	};
}

function makeDecision(overrides: Partial<DecisionEntry> & { id: string; title: string; status: DecisionEntry["status"] }): DecisionEntry {
	return {
		createdAt: "2026-12-01T00:00:00Z",
		updatedAt: "2026-12-05T00:00:00Z",
		...overrides,
	};
}

describe("specInspectorHelpers", () => {
	describe("isSpecDocument", () => {
		test("detects specs by path, tag, or frontmatter type", () => {
			expect(isSpecDocument({ path: "specs/2026-12-07/multi-project-hub.md" })).toBe(true);
			expect(isSpecDocument({ path: "specs\\auth\\oauth.md" })).toBe(true);
			expect(isSpecDocument({ path: "guides/overview.md", tags: ["spec", "hub"] })).toBe(true);
			expect(isSpecDocument({ path: "guides/overview.md", metadata: { tags: ["Spec"] } })).toBe(true);
			expect(isSpecDocument({ path: "guides/overview.md", metadata: { type: "spec" } })).toBe(true);
			expect(isSpecDocument({ path: "guides/overview.md", metadata: { tags: ["guide"] } })).toBe(false);
			expect(isSpecDocument(null)).toBe(false);
			expect(isSpecDocument(undefined)).toBe(false);
		});
	});

	describe("parseSpecAcceptanceCriteria", () => {
		test("parses AC checklist in Acceptance Criteria section and ignores Open Questions and code fences", () => {
			const markdown = [
				"## Overview",
				"Multi-project hub spec.",
				"",
				"## Acceptance Criteria",
				"- [x] AC-1: Lazy StorePool resolves project stores",
				"- [X] AC-2: Hub summary endpoint skips stale paths",
				"- [ ] AC-3: Cross-project task creation shows target picker",
				"- [ ] AC-4: Spec inspector displays coverage",
				"```md",
				"- [x] AC-99: Inside code fence should be ignored",
				"```",
				"",
				"## Open Questions",
				"- [ ] None",
			].join("\n");

			const result = parseSpecAcceptanceCriteria(markdown);
			expect(result.total).toBe(4);
			expect(result.checked).toBe(2);
			expect(result.percent).toBe(50);
			expect(result.items).toEqual([
				{ id: "AC-1", text: "AC-1: Lazy StorePool resolves project stores", checked: true },
				{ id: "AC-2", text: "AC-2: Hub summary endpoint skips stale paths", checked: true },
				{ id: "AC-3", text: "AC-3: Cross-project task creation shows target picker", checked: false },
				{ id: "AC-4", text: "AC-4: Spec inspector displays coverage", checked: false },
			]);
		});

		test("falls back to scanning checklist items when no Acceptance Criteria heading exists", () => {
			const result = parseSpecAcceptanceCriteria("- [x] First check\n- [x] Second check\n- [ ] Third check");
			expect(result.total).toBe(3);
			expect(result.checked).toBe(2);
			expect(result.percent).toBe(67);
		});

		test("returns zeroed summary for empty content", () => {
			expect(parseSpecAcceptanceCriteria("")).toEqual({ total: 0, checked: 0, percent: 0, items: [] });
			expect(parseSpecAcceptanceCriteria(undefined)).toEqual({ total: 0, checked: 0, percent: 0, items: [] });
		});

		test("toggles individual acceptance criteria without disturbing fenced blocks or other sections", () => {
			const markdown = [
				"## Acceptance Criteria",
				"- [x] AC-1: First",
				"- [ ] AC-2: Second",
				"```md",
				"- [ ] AC-99: Inside fence",
				"```",
				"## Open Questions",
				"- [ ] Q1",
			].join("\n");

			const checked = toggleSpecAcceptanceCriterion(markdown, 1, true);
			expect(parseSpecAcceptanceCriteria(checked).percent).toBe(100);
			expect(checked).toContain("- [x] AC-2: Second");
			expect(checked).toContain("- [ ] AC-99: Inside fence");
			expect(checked).toContain("- [ ] Q1");

			const unchecked = toggleSpecAcceptanceCriterion(checked, 0, false);
			expect(parseSpecAcceptanceCriteria(unchecked).checked).toBe(1);
			expect(unchecked).toContain("- [ ] AC-1: First");
		});
	});

	describe("extractReferencedDecisions", () => {
		test("extracts deduplicated @decision/<id> references in appearance order", () => {
			const markdown = [
				"Follows @decision/store-pool-lazy and @decision/hub-sidebar-order.",
				"Also see (@decision/store-pool-lazy) and `@decision/DEC-42`!",
			].join("\n");
			expect(extractReferencedDecisions(markdown)).toEqual([
				"store-pool-lazy",
				"hub-sidebar-order",
				"DEC-42",
			]);
			expect(extractReferencedDecisions("")).toEqual([]);
		});
	});

	describe("normalizeSpecPath & filterLinkedSpecTasks", () => {
		test("matches linked tasks regardless of @doc/ prefix, leading slash, or .md extension", () => {
			expect(normalizeSpecPath("@doc/specs/2026-12-07/multi-project-hub.md")).toBe(
				"specs/2026-12-07/multi-project-hub",
			);

			const tasks = [
				{ id: "KN-1", spec: "specs/2026-12-07/multi-project-hub" },
				{ id: "KN-2", spec: "@doc/specs/2026-12-07/multi-project-hub.md" },
				{ id: "KN-3", spec: "/specs/2026-12-07/multi-project-hub.md" },
				{ id: "KN-4", spec: "specs/other-spec" },
				{ id: "KN-5", spec: undefined },
			];

			const linked = filterLinkedSpecTasks(tasks, "specs/2026-12-07/multi-project-hub.md");
			expect(linked.map((t) => t.id)).toEqual(["KN-1", "KN-2", "KN-3"]);
		});
	});

	describe("filterRelatedSpecDecisions", () => {
		test("matches accepted and draft decisions by @decision ref or relatedDocs and excludes rejected/superseded", () => {
			const decisions: DecisionEntry[] = [
				makeDecision({
					id: "decision-draft-1",
					title: "Draft guidance",
					status: "draft",
					relatedDocs: ["specs/2026-12-07/multi-project-hub"],
					updatedAt: "2026-12-07T09:00:00Z",
				}),
				makeDecision({
					id: "decision-acc-1",
					title: "Accepted referenced decision",
					status: "accepted",
					updatedAt: "2026-12-06T09:00:00Z",
				}),
				makeDecision({
					id: "decision-rej-1",
					title: "Rejected decision",
					status: "rejected",
					relatedDocs: ["specs/2026-12-07/multi-project-hub"],
				}),
				makeDecision({
					id: "decision-other",
					title: "Unrelated accepted decision",
					status: "accepted",
					relatedDocs: ["specs/other"],
				}),
			];

			const content = "This spec complies with @decision/acc-1.";
			const related = filterRelatedSpecDecisions(
				decisions,
				"specs/2026-12-07/multi-project-hub.md",
				content,
			);
			expect(related.map((d) => d.id)).toEqual(["decision-acc-1", "decision-draft-1"]);
		});
	});
});

describe("cross-project view helpers", () => {
	const sampleTasks: HubTask[] = [
		makeHubTask({
			id: "KN-1",
			title: "Wire hub sidebar",
			projectId: "proj-knowns",
			projectName: "Knowns",
			status: "in-progress",
			priority: "high",
			assignee: "@alice",
			labels: ["hub", "ui"],
			updatedAt: new Date("2026-12-07T12:00:00Z"),
		}),
		makeHubTask({
			id: "SP-2",
			title: "Add spec export",
			projectId: "proj-specly",
			projectName: "Specly",
			status: "done",
			lifecycleState: "done",
			priority: "low",
			assignee: "",
			labels: ["export"],
			updatedAt: new Date("2026-12-06T12:00:00Z"),
		}),
		makeHubTask({
			id: "SP-3",
			title: "Old archived work",
			projectId: "proj-specly",
			projectName: "Specly",
			status: "done",
			archived: true,
			lifecycleState: "archived",
			priority: "medium",
			assignee: "@bob",
			updatedAt: new Date("2026-12-01T12:00:00Z"),
		}),
	];

	test("filterCrossProjectTasks applies lifecycle, assignee, project, and search filters", () => {
		const current = filterCrossProjectTasks(sampleTasks, {
			lifecycleFilter: "current",
			assigneeFilter: "__all__",
			allAssigneesValue: "__all__",
			unassignedValue: "__unassigned__",
		});
		expect(current.map((t) => t.id)).toEqual(["KN-1", "SP-2"]);

		const activeOnly = filterCrossProjectTasks(sampleTasks, {
			lifecycleFilter: "active",
			assigneeFilter: "__all__",
			allAssigneesValue: "__all__",
			unassignedValue: "__unassigned__",
		});
		expect(activeOnly.map((t) => t.id)).toEqual(["KN-1"]);

		const archivedOnly = filterCrossProjectTasks(sampleTasks, {
			lifecycleFilter: "archived",
			assigneeFilter: "__all__",
			allAssigneesValue: "__all__",
			unassignedValue: "__unassigned__",
		});
		expect(archivedOnly.map((t) => t.id)).toEqual(["SP-3"]);

		const byProjectAndSearch = filterCrossProjectTasks(sampleTasks, {
			lifecycleFilter: "all",
			assigneeFilter: "__unassigned__",
			allAssigneesValue: "__all__",
			unassignedValue: "__unassigned__",
			projectFilter: "proj-specly",
			searchQuery: "specly",
		});
		expect(byProjectAndSearch.map((t) => t.id)).toEqual(["SP-2"]);
	});

	test("sortCrossProjectTasks sorts by priority, project, and updated date deterministically", () => {
		const statuses = ["todo", "in-progress", "in-review", "done", "blocked"];
		expect(sortCrossProjectTasks(sampleTasks, "priority", false, statuses).map((t) => t.id)).toEqual([
			"KN-1",
			"SP-3",
			"SP-2",
		]);
		expect(sortCrossProjectTasks(sampleTasks, "updated", true, statuses).map((t) => t.id)).toEqual([
			"KN-1",
			"SP-2",
			"SP-3",
		]);
		expect(sortCrossProjectTasks(sampleTasks, "project", false, statuses).map((t) => t.id)).toEqual([
			"KN-1",
			"SP-2",
			"SP-3",
		]);
	});

	test("formatCrossProjectSubtitle handles singular/plural counts cleanly", () => {
		expect(formatCrossProjectSubtitle(33, 4)).toBe("33 tasks across 4 projects");
		expect(formatCrossProjectSubtitle(1, 1)).toBe("1 task across 1 project");
		expect(formatCrossProjectSubtitle(5, 0, "item", "items")).toBe("5 items");
	});

	test("resolveDefaultTargetProjectId defaults to activeProjectId and skips hidden projects", () => {
		const projects: Array<Pick<HubProjectSummary, "id" | "hidden" | "isActive">> = [
			{ id: "p-1", hidden: false, isActive: false },
			{ id: "p-2", hidden: false, isActive: true },
			{ id: "p-3", hidden: true, isActive: false },
		];
		expect(resolveDefaultTargetProjectId(projects, "p-1")).toBe("p-1");
		expect(resolveDefaultTargetProjectId(projects, "p-3")).toBe("p-2");
		expect(resolveDefaultTargetProjectId(projects, null)).toBe("p-2");
		expect(resolveDefaultTargetProjectId([], "p-1")).toBe("p-1");
	});
});

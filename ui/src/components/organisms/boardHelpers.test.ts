import { describe, expect, test } from "bun:test";
import {
	CANONICAL_BOARD_STATUSES,
	columnLabel,
	computeMinimalBoardOrders,
	filterCardLabels,
	formatRelativeCardTime,
	formatSpecSlug,
	isBoilerplateCardLabel,
	resolveBoardColumns,
	resolveCardContext,
	toggleBoardColumn,
} from "./boardHelpers";

describe("canonical Board columns", () => {
	test("defaults to the 5 canonical workflow statuses even when config has extra statuses", () => {
		const resolved = resolveBoardColumns({
			configStatuses: ["todo", "in-progress", "in-review", "done", "blocked", "on-hold", "urgent"],
			savedVisibleColumns: undefined,
			statusCounts: { todo: 8, "in-progress": 4, "in-review": 13, done: 0, blocked: 0, "on-hold": 1, urgent: 0 },
		});

		expect(resolved.visibleStatuses).toEqual(["todo", "in-progress", "in-review", "done", "blocked"]);
		expect(resolved.canonicalStatuses).toEqual([...CANONICAL_BOARD_STATUSES]);
		expect(resolved.extraStatuses).toEqual(["on-hold", "urgent"]);
		expect(resolved.isDefaultColumns).toBe(true);
		expect(resolved.hiddenExtraWithTasks).toEqual([
			{ status: "on-hold", label: "On Hold", count: 1 },
		]);
	});

	test("surfaces non-empty custom or legacy statuses from counts even if absent from config.statuses", () => {
		const resolved = resolveBoardColumns({
			configStatuses: ["todo", "in-progress", "in-review", "done", "blocked"],
			statusCounts: { todo: 2, "qa-review": 3, "on-hold": 0 },
		});

		expect(resolved.visibleStatuses).toEqual(["todo", "in-progress", "in-review", "done", "blocked"]);
		expect(resolved.extraStatuses).toEqual(["qa-review"]);
		expect(resolved.hiddenExtraWithTasks).toEqual([
			{ status: "qa-review", label: "Qa Review", count: 3 },
		]);
	});

	test("honors saved visibleColumns and removes revealed extra statuses from hiddenExtraWithTasks", () => {
		const resolved = resolveBoardColumns({
			configStatuses: ["todo", "in-progress", "in-review", "done", "blocked", "on-hold"],
			savedVisibleColumns: ["todo", "in-progress", "in-review", "done", "blocked", "on-hold"],
			statusCounts: { "on-hold": 2 },
		});

		expect(resolved.visibleStatuses).toEqual(["todo", "in-progress", "in-review", "done", "blocked", "on-hold"]);
		expect(resolved.hiddenExtraWithTasks).toEqual([]);
		expect(resolved.isDefaultColumns).toBe(false);
	});

	test("falls back to canonical 5 when saved visibleColumns is empty or stale", () => {
		const resolved = resolveBoardColumns({
			configStatuses: ["todo", "in-progress", "in-review", "done", "blocked"],
			savedVisibleColumns: ["removed-status"],
		});

		expect(resolved.visibleStatuses).toEqual(["todo", "in-progress", "in-review", "done", "blocked"]);
		expect(resolved.isDefaultColumns).toBe(true);
	});

	test("toggleBoardColumn preserves canonical ordering and prevents hiding the last visible column", () => {
		const all = ["todo", "in-progress", "in-review", "done", "blocked", "on-hold"];

		expect(
			toggleBoardColumn({
				currentVisible: ["todo", "in-progress", "in-review", "done", "blocked"],
				status: "on-hold",
				allStatuses: all,
			}),
		).toEqual(["todo", "in-progress", "in-review", "done", "blocked", "on-hold"]);

		expect(
			toggleBoardColumn({
				currentVisible: ["todo"],
				status: "todo",
				allStatuses: all,
			}),
		).toBeNull();
	});

	test("formats column labels cleanly", () => {
		expect(columnLabel("in-review")).toBe("In Review");
		expect(columnLabel("on-hold")).toBe("On Hold");
		expect(columnLabel("needs-triage")).toBe("Needs Triage");
	});
});

describe("Board card label filtering and context resolution", () => {
	test("filters out from-spec, spec-date:*, and spec:* boilerplate labels", () => {
		expect(isBoilerplateCardLabel("from-spec")).toBe(true);
		expect(isBoilerplateCardLabel("FROM-SPEC")).toBe(true);
		expect(isBoilerplateCardLabel("spec-date:2026-12-07")).toBe(true);
		expect(isBoilerplateCardLabel("spec:lawdesk-phase-4")).toBe(true);
		expect(isBoilerplateCardLabel("   ")).toBe(true);
		expect(isBoilerplateCardLabel("backend")).toBe(false);

		expect(
			filterCardLabels([
				"from-spec",
				"spec:lawdesk-phase-4",
				"spec-date:2026-12-07",
				"backend",
				"Backend",
				"ui",
			]),
		).toEqual(["backend", "ui"]);
	});

	test("prefers assignee, then active agent, then first non-boilerplate label, then spec slug", () => {
		expect(
			resolveCardContext({
				assignee: "@alice",
				labels: ["backend"],
				spec: "specs/auth-flow",
			}),
		).toEqual({ kind: "assignee", label: "alice" });

		expect(
			resolveCardContext({
				labels: ["from-spec", "spec:phase-4", "backend", "api"],
				spec: "specs/phase-4",
			}),
		).toEqual({ kind: "label", label: "backend" });

		expect(
			resolveCardContext({
				labels: ["from-spec", "spec:lawdesk-phase-4", "spec-date:2026-12-07"],
				spec: "specs/lawdesk-phase-4.md",
			}),
		).toEqual({ kind: "spec", label: "lawdesk-phase-4" });

		expect(
			resolveCardContext({
				labels: ["from-spec"],
			}),
		).toEqual({ kind: "none" });
	});

	test("formats spec slugs and relative card timestamps", () => {
		expect(formatSpecSlug("specs/auth-login.md")).toBe("auth-login");
		expect(formatSpecSlug("specs/board-polish")).toBe("board-polish");

		const now = Date.UTC(2026, 11, 7, 12, 0, 0);
		expect(formatRelativeCardTime(new Date(now - 20_000), now)).toBe("just now");
		expect(formatRelativeCardTime(new Date(now - 12 * 60_000), now)).toBe("12m ago");
		expect(formatRelativeCardTime(new Date(now - 2 * 3_600_000), now)).toBe("2h ago");
		expect(formatRelativeCardTime(new Date(now - 5 * 86_400_000), now)).toBe("5d ago");
		expect(formatRelativeCardTime(undefined, now)).toBe("");
	});
});

describe("computeMinimalBoardOrders", () => {
	test("dropping at top of a 600-card dense done column writes ONLY 1 task", () => {
		const dense = Array.from({ length: 600 }, (_, i) => ({ id: `D-${i}`, order: i }));
		const target = [{ id: "MOVED", order: undefined }, ...dense];
		const updates = computeMinimalBoardOrders(target, 0);
		expect(updates).toEqual([{ id: "MOVED", order: -100 }]);
	});

	test("dropping at top of an unordered column writes ONLY 1 task with order 0", () => {
		const target = [{ id: "MOVED", order: undefined }, { id: "A", order: undefined }, { id: "B", order: undefined }];
		expect(computeMinimalBoardOrders(target, 0)).toEqual([{ id: "MOVED", order: 0 }]);
	});

	test("dropping between two spaced cards picks midpoint with 1 write", () => {
		const target = [
			{ id: "A", order: 0 },
			{ id: "MOVED", order: undefined },
			{ id: "B", order: 100 },
		];
		expect(computeMinimalBoardOrders(target, 1)).toEqual([{ id: "MOVED", order: 50 }]);
	});

	test("dropping between dense legacy neighbors (0, 1) near top shifts only the minimal prefix, not 600 cards", () => {
		const dense = Array.from({ length: 600 }, (_, i) => ({ id: `D-${i}`, order: i }));
		const target = [dense[0]!, dense[1]!, { id: "MOVED", order: undefined }, ...dense.slice(2)];
		const updates = computeMinimalBoardOrders(target, 2);
		// Should only touch D-0, D-1, MOVED — NEVER D-2..D-599!
		expect(updates.length).toBeLessThanOrEqual(3);
		expect(updates.every((u) => ["D-0", "D-1", "MOVED"].includes(u.id))).toBe(true);
		const orderOf = new Map(target.map((t) => [t.id, t.order]));
		for (const u of updates) orderOf.set(u.id, u.order);
		expect((orderOf.get("D-0") as number)).toBeLessThan(orderOf.get("D-1") as number);
		expect((orderOf.get("D-1") as number)).toBeLessThan(orderOf.get("MOVED") as number);
		expect((orderOf.get("MOVED") as number)).toBeLessThan(orderOf.get("D-2") as number);
	});

	test("dropping at boundary between ordered and unordered writes ONLY 1 task", () => {
		const target = [
			{ id: "A", order: 0 },
			{ id: "MOVED", order: undefined },
			{ id: "U1", order: undefined },
			{ id: "U2", order: undefined },
		];
		expect(computeMinimalBoardOrders(target, 1)).toEqual([{ id: "MOVED", order: 100 }]);
	});

	test("dropping inside unordered cards only orders the prefix up to drop index", () => {
		const target = [
			{ id: "U0", order: undefined },
			{ id: "U1", order: undefined },
			{ id: "MOVED", order: undefined },
			{ id: "U2", order: undefined },
			{ id: "U3", order: undefined },
		];
		expect(computeMinimalBoardOrders(target, 2)).toEqual([
			{ id: "U0", order: 0 },
			{ id: "U1", order: 100 },
			{ id: "MOVED", order: 200 },
		]);
	});
});

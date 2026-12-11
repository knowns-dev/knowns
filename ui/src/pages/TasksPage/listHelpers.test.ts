import { describe, expect, test } from "bun:test";
import {
	countActiveTaskFilters,
	DEFAULT_LIST_HIDDEN_COLUMNS,
	DEFAULT_LIST_VISIBLE_COLUMNS,
	isFixedLayoutColumnSet,
	shouldShowInlineLifecycleBadge,
} from "./listHelpers";

describe("TaskListView helpers", () => {
	test("default visible columns are ID, Title, Status, Priority, Updated (with optional columns hidden)", () => {
		expect([...DEFAULT_LIST_VISIBLE_COLUMNS]).toEqual([
			"id",
			"title",
			"status",
			"priority",
			"updated",
		]);
		expect([...DEFAULT_LIST_HIDDEN_COLUMNS]).toEqual([
			"assignee",
			"labels",
			"spec",
			"progress",
		]);
		expect(isFixedLayoutColumnSet(DEFAULT_LIST_VISIBLE_COLUMNS)).toBe(true);
		expect(isFixedLayoutColumnSet([...DEFAULT_LIST_VISIBLE_COLUMNS, "assignee", "labels"])).toBe(false);
	});

	test("suppresses duplicate inline Done pill when Status column is visible, keeps Archived badge", () => {
		expect(shouldShowInlineLifecycleBadge("done", true)).toBe(false);
		expect(shouldShowInlineLifecycleBadge("done", false)).toBe(true);
		expect(shouldShowInlineLifecycleBadge("archived", true)).toBe(true);
		expect(shouldShowInlineLifecycleBadge("archived", false)).toBe(true);
		expect(shouldShowInlineLifecycleBadge("active", true)).toBe(false);
		expect(shouldShowInlineLifecycleBadge("active", false)).toBe(false);
	});

	test("counts active non-default page filters for the compact Filter popover badge", () => {
		expect(
			countActiveTaskFilters({
				lifecycleFilter: "current",
				assigneeFilter: "__all__",
				allAssigneesValue: "__all__",
			}),
		).toBe(0);

		expect(
			countActiveTaskFilters({
				lifecycleFilter: "archived",
				assigneeFilter: "__all__",
				allAssigneesValue: "__all__",
			}),
		).toBe(1);

		expect(
			countActiveTaskFilters({
				lifecycleFilter: "active",
				assigneeFilter: "@alice",
				allAssigneesValue: "__all__",
			}),
		).toBe(2);
	});
});

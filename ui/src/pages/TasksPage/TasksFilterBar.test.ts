import { describe, expect, test } from "bun:test";
import {
	cleanQuery,
	newCondition,
	toLegacy,
	toQuery,
	type FilterFieldLike,
	type FilterValue,
} from "@/ui/components/ui/knowns/filter-chips-utils";

const TASK_ENUM_FIELDS: FilterFieldLike[] = [
	{
		id: "status",
		label: "Status",
		type: "enum",
		ops: ["any_of"],
		options: [
			{ value: "todo", label: "To Do" },
			{ value: "in-progress", label: "In Progress" },
		],
	},
	{
		id: "priority",
		label: "Priority",
		type: "enum",
		ops: ["any_of"],
		options: [
			{ value: "high", label: "High" },
			{ value: "medium", label: "Medium" },
			{ value: "low", label: "Low" },
		],
	},
	{
		id: "assignee",
		label: "Assignee",
		type: "enum",
		ops: ["any_of"],
		options: [
			{ value: "@howznguyen", label: "howznguyen (5)" },
			{ value: "__unassigned__", label: "Unassigned (2)" },
		],
	},
	{
		id: "label",
		label: "Label",
		type: "enum",
		ops: ["any_of"],
		options: [{ value: "ui", label: "ui" }],
	},
	{
		id: "lifecycle",
		label: "Lifecycle",
		type: "enum",
		ops: ["any_of"],
		options: [
			{ value: "active", label: "Active (not done)" },
			{ value: "done", label: "Done only" },
			{ value: "archived", label: "Archived" },
			{ value: "all", label: "All states" },
		],
	},
	{
		id: "hierarchy",
		label: "Hierarchy",
		type: "enum",
		ops: ["any_of"],
		options: [{ value: "top-level", label: "Top-level only" }],
	},
];

describe("TasksFilterBar FilterChips round-trip", () => {
	test("preserves selected enum values through toQuery -> cleanQuery -> toLegacy", () => {
		const value: FilterValue = {
			status: ["in-progress"],
			priority: ["high"],
			assignee: ["@howznguyen"],
			label: ["ui"],
			lifecycle: ["active"],
			hierarchy: ["top-level"],
		};
		const query = toQuery(TASK_ENUM_FIELDS, value);
		expect(query.conditions).toHaveLength(6);
		expect(query.conditions.every((c) => c.op === "any_of")).toBe(true);

		const cleaned = cleanQuery(TASK_ENUM_FIELDS, query);
		expect(toLegacy(cleaned)).toEqual(value);
	});

	test("newCondition starts each enum field with any_of and survives picking a single option", () => {
		for (const field of TASK_ENUM_FIELDS) {
			const cond = newCondition(field);
			expect(cond.op).toBe("any_of");
			const picked = { ...cond, values: [field.options![0]!.value] };
			const cleaned = cleanQuery(TASK_ENUM_FIELDS, { match: "all", conditions: [picked] });
			const legacy = toLegacy(cleaned);
			expect(legacy).toEqual({ [field.id]: [field.options![0]!.value] });
			expect(toQuery(TASK_ENUM_FIELDS, legacy!).conditions).toHaveLength(1);
		}
	});
});

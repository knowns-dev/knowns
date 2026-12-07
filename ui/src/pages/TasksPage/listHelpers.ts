import type { TaskLifecycleState } from "@/ui/models/task";

/** Default visible data columns in TaskListView (plus the leading Checkbox column). */
export const DEFAULT_LIST_VISIBLE_COLUMNS = [
	"id",
	"title",
	"status",
	"priority",
	"updated",
] as const;

/** Optional columns hidden by default so 1024px-1440px viewports never clip horizontally. */
export const DEFAULT_LIST_HIDDEN_COLUMNS = [
	"assignee",
	"labels",
	"spec",
	"progress",
] as const;

/**
 * One Signal, One Place:
 * - Never render an inline "Done" badge next to the title when the Status column is visible.
 * - Always render the "Archived" badge so archived tasks stay clearly distinguished.
 */
export function shouldShowInlineLifecycleBadge(
	lifecycleState: TaskLifecycleState | undefined,
	statusColumnVisible: boolean,
): boolean {
	if (lifecycleState === "archived") return true;
	if (lifecycleState === "done") return !statusColumnVisible;
	return false;
}

/** Counts non-default page-level filters for the compact Filters popover badge. */
export function countActiveTaskFilters(params: {
	lifecycleFilter: string;
	assigneeFilter: string;
	allAssigneesValue: string;
}): number {
	let count = 0;
	if (params.lifecycleFilter !== "current") count += 1;
	if (params.assigneeFilter !== params.allAssigneesValue) count += 1;
	return count;
}

/** Uses table-fixed for standard column counts so Title takes remaining width with zero right-edge clipping. */
export function isFixedLayoutColumnSet(visibleColumnIds: readonly string[]): boolean {
	return visibleColumnIds.length <= 6;
}

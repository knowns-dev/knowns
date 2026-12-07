import type { Task, TaskStatus } from "@/ui/models/task";
import { agentName } from "@/ui/lib/agent";

/** Canonical 5 workflow statuses shown on the Board by default. */
export const CANONICAL_BOARD_STATUSES: readonly TaskStatus[] = [
	"todo",
	"in-progress",
	"in-review",
	"done",
	"blocked",
];

const CANONICAL_SET = new Set<string>(CANONICAL_BOARD_STATUSES);

const DEFAULT_COLUMN_LABELS: Record<string, string> = {
	todo: "To Do",
	"in-progress": "In Progress",
	"in-review": "In Review",
	done: "Done",
	blocked: "Blocked",
	"on-hold": "On Hold",
	urgent: "Urgent",
};

export function columnLabel(status: string): string {
	return (
		DEFAULT_COLUMN_LABELS[status] ??
		status
			.split("-")
			.filter(Boolean)
			.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
			.join(" ")
	);
}

export interface HiddenExtraStatus {
	status: TaskStatus;
	label: string;
	count: number;
}

export interface ResolvedBoardColumns {
	canonicalStatuses: TaskStatus[];
	extraStatuses: TaskStatus[];
	allStatuses: TaskStatus[];
	visibleStatuses: TaskStatus[];
	hiddenExtraWithTasks: HiddenExtraStatus[];
	isDefaultColumns: boolean;
}

export function resolveBoardColumns(params: {
	configStatuses?: readonly string[];
	savedVisibleColumns?: readonly string[];
	statusCounts?: Record<string, number>;
}): ResolvedBoardColumns {
	const { configStatuses = [], savedVisibleColumns, statusCounts = {} } = params;
	const canonicalStatuses: TaskStatus[] = [...CANONICAL_BOARD_STATUSES];

	const extraSet = new Set<string>();
	for (const status of configStatuses) {
		if (status && !CANONICAL_SET.has(status)) extraSet.add(status);
	}
	for (const [status, count] of Object.entries(statusCounts)) {
		if (status && count > 0 && !CANONICAL_SET.has(status)) extraSet.add(status);
	}
	const extraStatuses: TaskStatus[] = [...extraSet];
	const allStatuses: TaskStatus[] = [...canonicalStatuses, ...extraStatuses];
	const allSet = new Set<string>(allStatuses);

	const validSaved = (savedVisibleColumns ?? []).filter((status) => allSet.has(status));
	const visibleSet = new Set<string>(validSaved.length > 0 ? validSaved : canonicalStatuses);
	const visibleStatuses = allStatuses.filter((status) => visibleSet.has(status));

	const hiddenExtraWithTasks: HiddenExtraStatus[] = extraStatuses
		.filter((status) => !visibleSet.has(status) && (statusCounts[status] ?? 0) > 0)
		.map((status) => ({
			status,
			label: columnLabel(status),
			count: statusCounts[status] ?? 0,
		}));

	const isDefaultColumns =
		visibleStatuses.length === canonicalStatuses.length &&
		visibleStatuses.every((status, index) => status === canonicalStatuses[index]);

	return {
		canonicalStatuses,
		extraStatuses,
		allStatuses,
		visibleStatuses,
		hiddenExtraWithTasks,
		isDefaultColumns,
	};
}

/** Toggle one column while preserving allStatuses order and keeping at least one column visible. */
export function toggleBoardColumn(params: {
	currentVisible: readonly TaskStatus[];
	status: TaskStatus;
	allStatuses: readonly TaskStatus[];
}): TaskStatus[] | null {
	const next = new Set<string>(params.currentVisible);
	if (next.has(params.status)) {
		next.delete(params.status);
	} else {
		next.add(params.status);
	}
	if (next.size === 0) return null;
	return params.allStatuses.filter((status) => next.has(status));
}

const BOILERPLATE_LABEL_RE = /^(from-spec|spec-date:.*|spec:.*)$/i;

/** Returns true for auto-generated spec metadata labels that clutter Board cards. */
export function isBoilerplateCardLabel(label: string): boolean {
	const trimmed = label.trim();
	if (!trimmed) return true;
	return BOILERPLATE_LABEL_RE.test(trimmed);
}

/** Filters noisy boilerplate labels out for Board task cards. */
export function filterCardLabels(labels?: readonly string[]): string[] {
	if (!labels || labels.length === 0) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of labels) {
		const trimmed = raw.trim();
		if (isBoilerplateCardLabel(trimmed)) continue;
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

export function formatSpecSlug(spec: string): string {
	return spec.trim().replace(/^specs\//, "").replace(/\.md$/i, "");
}

export type CardContext =
	| { kind: "assignee"; label: string; activeAgent?: string }
	| { kind: "agent"; client: string; label: string; active: boolean }
	| { kind: "label"; label: string }
	| { kind: "spec"; label: string }
	| { kind: "none" };

/**
 * Picks at most one compact footer context token for a Board card:
 * 1. Assignee (preferred; carries active agent name if an agent is currently working on it)
 * 2. Active working agent (when unassigned)
 * 3. First non-boilerplate label
 * 4. Truncated spec slug in muted ink
 */
export function resolveCardContext(
	task: Pick<Task, "assignee" | "labels" | "spec" | "workedBy">,
): CardContext {
	const assignee = task.assignee?.trim();
	if (assignee) {
		return {
			kind: "assignee",
			label: assignee.replace(/^@/, ""),
			...(task.workedBy?.active ? { activeAgent: agentName(task.workedBy.client) } : {}),
		};
	}

	if (task.workedBy) {
		return {
			kind: "agent",
			client: task.workedBy.client,
			label: agentName(task.workedBy.client),
			active: task.workedBy.active,
		};
	}

	const cleanLabels = filterCardLabels(task.labels);
	const firstLabel = cleanLabels[0];
	if (firstLabel) {
		return { kind: "label", label: firstLabel };
	}

	const specSlug = task.spec ? formatSpecSlug(task.spec) : "";
	if (specSlug) {
		return { kind: "spec", label: specSlug };
	}

	return { kind: "none" };
}

/** Compact relative timestamp for Board cards ("just now", "12m ago", "2h ago", "3d ago", or "Nov 12"). */
export function formatRelativeCardTime(
	value: Date | string | undefined,
	now: number = Date.now(),
): string {
	if (!value) return "";
	const date = value instanceof Date ? value : new Date(value);
	const ts = date.getTime();
	if (Number.isNaN(ts)) return "";

	const diffSeconds = Math.max(0, Math.floor((now - ts) / 1000));
	if (diffSeconds < 60) return "just now";
	const diffMinutes = Math.floor(diffSeconds / 60);
	if (diffMinutes < 60) return `${diffMinutes}m ago`;
	const diffHours = Math.floor(diffMinutes / 60);
	if (diffHours < 24) return `${diffHours}h ago`;
	const diffDays = Math.floor(diffHours / 24);
	if (diffDays < 30) return `${diffDays}d ago`;

	return new Intl.DateTimeFormat("en-US", {
		month: "short",
		day: "numeric",
	}).format(date);
}

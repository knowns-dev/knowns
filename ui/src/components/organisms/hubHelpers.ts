import type {
	HubPreferences,
	HubPreferencesPatch,
	HubProjectSummary,
	HubSummaryResponse,
	HubTaskPreview,
} from "@/ui/api/client";

export const DEFAULT_SIDEBAR_PROJECT_LIMIT = 5;
export const MAX_ACTIVE_TASK_PREVIEWS = 3;

export type HubRailSection = "work" | "knowledge" | "tools" | "config";

export type HubWorkScope =
	| { kind: "project"; projectId: string }
	| { kind: "all" }
	| { kind: "mine" };

export type HubKnowledgeScope =
	| { kind: "project"; projectId: string }
	| { kind: "all" | "docs" | "specs" | "memory" };

/**
 * Resolves the effective Work scope from the active project and any explicit override.
 * When no project is active, defaults to cross-project `{ kind: "all" }` (and guards
 * empty project-scoped overrides) so project-scoped `/api/tasks` never 503s.
 */
export function resolveDefaultWorkScope(
	activeProjectId: string | null | undefined,
	override?: HubWorkScope | null,
): HubWorkScope {
	const normalizedActive = activeProjectId?.trim() || "";
	if (override) {
		if (override.kind === "project") {
			const targetId = override.projectId.trim() || normalizedActive;
			return targetId ? { kind: "project", projectId: targetId } : { kind: "all" };
		}
		return override;
	}
	return normalizedActive ? { kind: "project", projectId: normalizedActive } : { kind: "all" };
}

/**
 * Resolves the effective Knowledge scope from the active project and any explicit override.
 * When no project is active, defaults to cross-project `{ kind: "all" }` (and guards
 * empty project-scoped overrides) so project-scoped `/api/docs` never 503s.
 */
export function resolveDefaultKnowledgeScope(
	activeProjectId: string | null | undefined,
	override?: HubKnowledgeScope | null,
): HubKnowledgeScope {
	const normalizedActive = activeProjectId?.trim() || "";
	if (override) {
		if (override.kind === "project") {
			const targetId = override.projectId.trim() || normalizedActive;
			return targetId ? { kind: "project", projectId: targetId } : { kind: "all" };
		}
		return override;
	}
	return normalizedActive ? { kind: "project", projectId: normalizedActive } : { kind: "all" };
}

export interface FormattedTaskPreview {
	id: string;
	title: string;
	status: string;
	statusLabel: string;
	priority: string;
	assignee?: string;
}

const STATUS_LABELS: Record<string, string> = {
	"in-progress": "In progress",
	"in-review": "In review",
	todo: "To do",
	blocked: "Blocked",
	"on-hold": "On hold",
	urgent: "Urgent",
	done: "Done",
};

/**
 * Stable deterministic ordering for hub projects so clicking a project never jumps its row:
 * 1. Pinned projects first (respecting pinnedProjectIds order when supplied)
 * 2. Alphabetical by name (case-insensitive), tie-break by id
 */
export function sortHubProjects(
	projects: readonly HubProjectSummary[],
	pinnedOrderIds?: readonly string[],
): HubProjectSummary[] {
	const pinOrder = new Map<string, number>();
	if (pinnedOrderIds && pinnedOrderIds.length > 0) {
		pinnedOrderIds.forEach((id, idx) => pinOrder.set(id, idx));
	} else {
		let idx = 0;
		for (const p of projects) {
			if (p.pinned) pinOrder.set(p.id, idx++);
		}
	}

	return [...projects].sort((a, b) => {
		const aPinned = a.pinned ? (pinOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) : undefined;
		const bPinned = b.pinned ? (pinOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER) : undefined;
		if (aPinned !== undefined && bPinned !== undefined) {
			if (aPinned !== bPinned) return aPinned - bPinned;
		} else if (aPinned !== undefined) {
			return -1;
		} else if (bPinned !== undefined) {
			return 1;
		}

		const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
		if (byName !== 0) return byName;
		return a.id.localeCompare(b.id);
	});
}

/**
 * Returns visible (non-hidden) projects for the contextual sidebar in stable order
 * (pinned first, then alphabetical) so clicking a project never shuffles the list.
 * When `showAllProjects` is false and the active project sits beyond `limit`, it is
 * kept visible in the final slot without reordering the earlier items.
 */
export function selectVisibleSidebarProjects(
	projects: readonly HubProjectSummary[],
	showAllProjects: boolean,
	limit = DEFAULT_SIDEBAR_PROJECT_LIMIT,
): HubProjectSummary[] {
	const visible = sortHubProjects(projects.filter((project) => !project.hidden));
	const cap = Math.max(0, limit);
	if (showAllProjects || visible.length <= cap || cap === 0) return showAllProjects ? visible : visible.slice(0, cap);
	const slice = visible.slice(0, cap);
	if (slice.some((project) => project.isActive)) return slice;
	const active = visible.find((project) => project.isActive);
	if (!active) return slice;
	return [...slice.slice(0, cap - 1), active];
}

/**
 * Returns all hidden projects sorted alphabetically for the unhide reveal list.
 */
export function selectHiddenProjects(
	projects: readonly HubProjectSummary[],
): HubProjectSummary[] {
	return projects
		.filter((project) => project.hidden)
		.slice()
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function countVisibleProjects(projects: readonly HubProjectSummary[]): number {
	let count = 0;
	for (const project of projects) {
		if (!project.hidden) count++;
	}
	return count;
}

export function countHiddenProjects(projects: readonly HubProjectSummary[]): number {
	let count = 0;
	for (const project of projects) {
		if (project.hidden) count++;
	}
	return count;
}

export function hasOverflowProjects(
	projects: readonly HubProjectSummary[],
	limit = DEFAULT_SIDEBAR_PROJECT_LIMIT,
): boolean {
	return countVisibleProjects(projects) > limit;
}

/**
 * Caps and formats a project's inline active task previews (max 3 by default).
 */
export function formatActiveTasksPreview(
	previews: readonly HubTaskPreview[] | undefined,
	limit = MAX_ACTIVE_TASK_PREVIEWS,
): FormattedTaskPreview[] {
	if (!previews || previews.length === 0 || limit <= 0) return [];
	return previews.slice(0, limit).map((task) => {
		const status = (task.status || "in-progress").trim().toLowerCase();
		const title = (task.title || "").replace(/\s+/g, " ").trim() || task.id;
		return {
			id: task.id,
			title,
			status,
			statusLabel: STATUS_LABELS[status] ?? status.replace(/-/g, " "),
			priority: task.priority || "medium",
			...(task.assignee ? { assignee: task.assignee } : {}),
		};
	});
}

/**
 * Applies a preference patch optimistically to a HubSummaryResponse so Pin / Unpin / Hide / Unhide
 * reflect immediately in the sidebar before the network round-trip finishes.
 */
export function applyHubPreferencesToSummary(
	summary: HubSummaryResponse,
	patch: HubPreferencesPatch,
): HubSummaryResponse {
	let pinned = [...summary.preferences.pinnedProjectIds];
	let hidden = [...summary.preferences.hiddenProjectIds];

	if (patch.pinnedProjectIds) {
		pinned = Array.from(new Set(patch.pinnedProjectIds.map((id) => id.trim()).filter(Boolean)));
	}
	if (patch.hiddenProjectIds) {
		hidden = Array.from(new Set(patch.hiddenProjectIds.map((id) => id.trim()).filter(Boolean)));
	}
	if (patch.pinProjectId) {
		const id = patch.pinProjectId.trim();
		if (id) {
			if (!pinned.includes(id)) pinned.push(id);
			hidden = hidden.filter((entry) => entry !== id);
		}
	}
	if (patch.unpinProjectId) {
		const id = patch.unpinProjectId.trim();
		if (id) pinned = pinned.filter((entry) => entry !== id);
	}
	if (patch.hideProjectId) {
		const id = patch.hideProjectId.trim();
		if (id) {
			if (!hidden.includes(id)) hidden.push(id);
			pinned = pinned.filter((entry) => entry !== id);
		}
	}
	if (patch.unhideProjectId) {
		const id = patch.unhideProjectId.trim();
		if (id) hidden = hidden.filter((entry) => entry !== id);
	}

	const pinnedSet = new Set(pinned);
	const hiddenSet = new Set(hidden);

	const previousLocalMemories = summary.projects.reduce(
		(acc, project) => acc + (project.hidden ? 0 : project.counts.memories),
		0,
	);
	const globalMemories = Math.max(0, summary.totals.memories - previousLocalMemories);

	const updatedProjects = sortHubProjects(
		summary.projects.map((project) => ({
			...project,
			pinned: pinnedSet.has(project.id),
			hidden: hiddenSet.has(project.id),
		})),
		pinned,
	);

	const totals = {
		projects: updatedProjects.length,
		visibleProjects: 0,
		openTasks: 0,
		inProgressTasks: 0,
		totalTasks: 0,
		docs: 0,
		specs: 0,
		decisions: 0,
		memories: globalMemories,
	};

	for (const project of updatedProjects) {
		if (project.hidden) continue;
		totals.visibleProjects++;
		totals.openTasks += project.counts.openTasks;
		totals.inProgressTasks += project.counts.inProgressTasks;
		totals.totalTasks += project.counts.totalTasks;
		totals.docs += project.counts.docs;
		totals.specs += project.counts.specs;
		totals.decisions += project.counts.decisions;
		totals.memories += project.counts.memories;
	}

	const preferences: HubPreferences = {
		pinnedProjectIds: pinned,
		hiddenProjectIds: hidden,
	};

	return {
		...summary,
		preferences,
		totals,
		projects: updatedProjects,
	};
}

/**
 * Optimistically marks a project as active in the cached HubSummaryResponse.
 */
export function applyActiveProjectToSummary(
	summary: HubSummaryResponse,
	projectId: string,
): HubSummaryResponse {
	const projects = sortHubProjects(
		summary.projects.map((project) => ({
			...project,
			isActive: project.id === projectId,
		})),
		summary.preferences.pinnedProjectIds,
	);
	return {
		...summary,
		activeProjectId: projectId,
		projects,
	};
}

/**
 * Maps the current page slug to its primary rail section.
 */
export function resolveRailSection(currentPage: string): HubRailSection {
	switch (currentPage) {
		case "docs":
		case "memory":
		case "graph":
		case "context":
			return "knowledge";
		case "integrations":
			return "tools";
		case "config":
			return "config";
		default:
			return "work";
	}
}

/**
 * Maps the current page slug to which contextual sidebar mode to show ("work" vs "knowledge").
 */
export function resolveSidebarMode(currentPage: string): "work" | "knowledge" {
	return resolveRailSection(currentPage) === "knowledge" ? "knowledge" : "work";
}

/**
 * Formats the tooltip text for the top-left Local Workspace badge.
 */
export function formatWorkspaceTooltip(projectCount: number): string {
	if (projectCount <= 0) return "Local Workspace";
	return `Local Workspace (${projectCount} ${projectCount === 1 ? "repo" : "repos"})`;
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LayoutList, LayoutGrid, ListTodo, Archive, Columns3, Plus } from "lucide-react";
import type { Task } from "@/ui/models/task";
import { cn } from "../lib/utils";
import { navigateTo } from "../lib/navigation";
import { Board } from "../components/organisms";
import { TaskDetailSheet } from "../components/organisms/TaskDetail/TaskDetailSheet";
import {
	filterCrossProjectTasks,
	formatCrossProjectSubtitle,
} from "../components/organisms/specInspectorHelpers";
import { TaskGroupedView } from "./TasksPage/TaskGroupedView";
import { TaskListView } from "./TasksPage/TaskListView";
import { TasksFilterBar, type AssigneeFilterOption, type TasksFilterState } from "./TasksPage/TasksFilterBar";
import { ALL_ASSIGNEES, assigneeLabel, UNASSIGNED } from "./TasksPage/assignees";
import { Button } from "../components/ui/button";
import { api, hubApi, LifecycleAPIError, type HubTask, type TaskFilters } from "../api/client";
import { useConfig } from "../contexts/ConfigContext";
import { useHubOptional } from "../contexts/HubContext";
import { useSSEEvent } from "../contexts/SSEContext";
import { useTaskCounts } from "../hooks/useTaskCounts";
import { DEFAULT_STATUSES } from "./config/useConfigDraft";
import type { TaskLifecycleResponse } from "../models/taskLifecycle";
import { TaskLifecycleDialog, eligibleTaskIds } from "../components/organisms/TaskLifecycleDialog";
import { toast } from "../components/ui/sonner";
import {
	PageContent,
	PageError,
	PageLoading,
	PageShell,
} from "../components/templates/PageShell";
import { FeatureHeader } from "../components/templates";
import { NoRuns } from "@/ui/components/ui/knowns/illustrations/empty-states";

// Label used when the archive preview comes from selected rows.
const SELECTED_ARCHIVE_LABEL = "the selected rows";

interface TasksPageProps {
	/** Called after a change made here that the rest of the app may want to refresh. */
	onTasksUpdate: () => void;
	selectedTask?: Task | null;
	onTaskClose?: () => void;
	onNewTask: () => void;
	/** Forces a view on mount, e.g. the /kanban route pins the Board. */
	initialView?: ViewMode;
	/** Route the detail URL is nested under, so /kanban keeps its own path. */
	detailBasePath?: "/tasks" | "/kanban";
	/** Incremented by AppShell after task creation so cross-project views refresh immediately. */
	refreshTrigger?: number;
}

type ViewMode = "board" | "list" | "grouped";

const VIEW_STORAGE_KEY = "knowns.tasks.view";

const VIEW_OPTIONS: { value: ViewMode; label: string; icon: typeof LayoutList }[] = [
	{ value: "board", label: "Board", icon: Columns3 },
	{ value: "list", label: "List", icon: LayoutList },
	{ value: "grouped", label: "Grouped", icon: LayoutGrid },
];

function isViewMode(value: unknown): value is ViewMode {
	return VIEW_OPTIONS.some((option) => option.value === value);
}

const ALL_PROJECTS = "__all_projects__";

// Lightweight SWR cache so switching back to All tasks / My tasks renders immediately.
const hubTasksCache = new Map<string, { tasks: HubTask[]; projects: Array<{ id: string; name: string }> }>();

export default function TasksPage({
	onTasksUpdate,
	selectedTask: externalSelectedTask,
	onTaskClose,
	onNewTask,
	initialView,
	detailBasePath = "/tasks",
	refreshTrigger = 0,
}: TasksPageProps) {
	const hub = useHubOptional();
	const { config } = useConfig();
	const workScope = hub?.workScope ?? { kind: "project" as const, projectId: "" };
	const hasActiveProject = !hub || Boolean(hub.activeProjectId);
	const isCrossProject =
		workScope.kind === "all" ||
		workScope.kind === "mine" ||
		(Boolean(hub) && workScope.kind === "project" && !workScope.projectId && !hub?.activeProjectId);
	const crossViewKind = workScope.kind === "mine" ? "mine" : "all";

	const [viewMode, setViewMode] = useState<ViewMode>(() => {
		if (initialView) return initialView;
		const stored = typeof localStorage === "undefined" ? null : localStorage.getItem(VIEW_STORAGE_KEY);
		return isViewMode(stored) ? stored : "list";
	});

	const selectView = useCallback((next: ViewMode) => {
		setViewMode(next);
		try {
			localStorage.setItem(VIEW_STORAGE_KEY, next);
		} catch {
			// Private mode or storage disabled: the choice just won't persist.
		}
	}, []);
	const [selectedTask, setSelectedTask] = useState<Task | null>(null);
	const [crossSelected, setCrossSelected] = useState<{ task: Task; projectId: string; projectName: string } | null>(null);
	const crossDetailGenRef = useRef(0);
	const [filterEndSlot, setFilterEndSlot] = useState<HTMLDivElement | null>(null);
	const [filterState, setFilterState] = useState<TasksFilterState>({
		query: "",
		status: "",
		priority: "",
		assignee: ALL_ASSIGNEES,
		label: "",
		lifecycle: "current",
		topLevelOnly: false,
		project: ALL_PROJECTS,
	});
	const updateFilterState = useCallback((patch: Partial<TasksFilterState>) => {
		setFilterState((prev) => ({ ...prev, ...patch }));
	}, []);
	const {
		query: queryFilter,
		status: statusFilter,
		priority: priorityFilter,
		assignee: assigneeFilter,
		label: labelFilter,
		lifecycle: lifecycleFilter,
		topLevelOnly,
		project: projectFilter,
	} = filterState;

	// Cross-project aggregated task list
	const hubScopeKey = isCrossProject ? `${crossViewKind}:${lifecycleFilter}` : "";
	const initialHubCache = hubScopeKey ? hubTasksCache.get(hubScopeKey) : undefined;
	const [hubTasks, setHubTasks] = useState<HubTask[]>(() => initialHubCache?.tasks ?? []);
	const [hubProjects, setHubProjects] = useState<Array<{ id: string; name: string }>>(
		() => initialHubCache?.projects ?? [],
	);
	const [hubLoading, setHubLoading] = useState(false);
	const [hubLoadedKey, setHubLoadedKey] = useState(() => (initialHubCache ? hubScopeKey : ""));
	const [hubError, setHubError] = useState<string | null>(null);
	const [hubRefreshTick, setHubRefreshTick] = useState(0);
	const hubFetchGenRef = useRef(0);
	const hubEffectiveLoading = isCrossProject && (hubLoading || hubLoadedKey !== hubScopeKey);

	const triggerHubRefresh = useCallback(() => {
		setHubRefreshTick((tick) => tick + 1);
	}, []);

	useEffect(() => {
		if (!isCrossProject) {
			setCrossSelected(null);
			setFilterState((prev) => (prev.project === ALL_PROJECTS ? prev : { ...prev, project: ALL_PROJECTS }));
			setHubLoadedKey("");
			return;
		}
		const controller = new AbortController();
		const gen = ++hubFetchGenRef.current;
		const requestKey = `${crossViewKind}:${lifecycleFilter}`;
		const cached = hubTasksCache.get(requestKey);
		if (cached) {
			setHubTasks(cached.tasks);
			setHubProjects(cached.projects);
			setHubLoadedKey(requestKey);
			setHubLoading(false);
		} else {
			setHubLoading(true);
		}
		setHubError(null);
		hubApi
			.getTasks({
				view: crossViewKind,
				includeArchived: lifecycleFilter === "archived" || lifecycleFilter === "all",
				summary: true,
				signal: controller.signal,
			})
			.then((res) => {
				if (hubFetchGenRef.current !== gen) return;
				hubTasksCache.set(requestKey, { tasks: res.tasks, projects: res.projects });
				setHubTasks(res.tasks);
				setHubProjects(res.projects);
				setHubLoadedKey(requestKey);
				setHubError(null);
			})
			.catch((err) => {
				if (err instanceof DOMException && err.name === "AbortError") return;
				if (hubFetchGenRef.current !== gen) return;
				setHubLoadedKey(requestKey);
				setHubError(err instanceof Error ? err.message : "Failed to load tasks across projects");
			})
			.finally(() => {
				if (hubFetchGenRef.current === gen) setHubLoading(false);
			});
		return () => controller.abort();
	}, [isCrossProject, crossViewKind, lifecycleFilter, hubRefreshTick, refreshTrigger]);

	useSSEEvent("tasks:updated", () => {
		if (isCrossProject) triggerHubRefresh();
	}, [isCrossProject, triggerHubRefresh]);
	useSSEEvent("tasks:refresh", () => {
		if (isCrossProject) triggerHubRefresh();
	}, [isCrossProject, triggerHubRefresh]);
	useSSEEvent("tasks:lifecycle", () => {
		if (isCrossProject) triggerHubRefresh();
	}, [isCrossProject, triggerHubRefresh]);
	useSSEEvent("hub:refresh", () => {
		if (isCrossProject) triggerHubRefresh();
	}, [isCrossProject, triggerHubRefresh]);
	const [restoreOpen, setRestoreOpen] = useState(false);
	const [restoreResponse, setRestoreResponse] = useState<TaskLifecycleResponse | null>(null);
	const [restoreError, setRestoreError] = useState<string | null>(null);
	const [restoreLoading, setRestoreLoading] = useState(false);
	const restoreGenerationRef = useRef(0);
	const restoreInFlightRef = useRef(false);
	const [restoreScope, setRestoreScope] = useState<{ generation: number; ids: readonly string[] } | null>(null);
	const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
	const [archiveResponse, setArchiveResponse] = useState<TaskLifecycleResponse | null>(null);
	const [archiveError, setArchiveError] = useState<string | null>(null);
	const [archiveLoading, setArchiveLoading] = useState(false);
	const [archiveRequest, setArchiveRequest] = useState<{ generation: number; minimumAgeMs: number; label: string; ids?: readonly string[] } | null>(null);
	const archiveGenerationRef = useRef(0);
	const archiveInFlightRef = useRef(false);

	// Server-side filters; views page their own data from them. On the Board, columns represent status.
	const effectiveStatusFilter = viewMode === "board" ? "" : statusFilter;
	const filters = useMemo<TaskFilters>(
		() => ({
			...(lifecycleFilter !== "current" ? { lifecycle: lifecycleFilter } : {}),
			...(effectiveStatusFilter ? { status: effectiveStatusFilter } : {}),
			...(priorityFilter ? { priority: priorityFilter } : {}),
			...(labelFilter ? { label: labelFilter } : {}),
			...(queryFilter ? { query: queryFilter } : {}),
			...(topLevelOnly ? { parent: "none" } : {}),
			...(assigneeFilter === UNASSIGNED
				? { unassigned: true }
				: assigneeFilter !== ALL_ASSIGNEES
					? { assignee: assigneeFilter }
					: {}),
		}),
		[
			lifecycleFilter,
			effectiveStatusFilter,
			priorityFilter,
			labelFilter,
			queryFilter,
			topLevelOnly,
			assigneeFilter,
		],
	);
	// People for the picker come from the server's counts under the lifecycle filter alone.
	const lifecycleOnly = useMemo<TaskFilters>(
		() => (lifecycleFilter !== "current" ? { lifecycle: lifecycleFilter } : {}),
		[lifecycleFilter],
	);
	const hasExtraFilter =
		assigneeFilter !== ALL_ASSIGNEES ||
		Boolean(effectiveStatusFilter) ||
		Boolean(priorityFilter) ||
		Boolean(labelFilter) ||
		Boolean(queryFilter) ||
		topLevelOnly;
	const projectScopedEnabled = !isCrossProject && hasActiveProject;
	const { counts: peopleCounts } = useTaskCounts(lifecycleOnly, projectScopedEnabled);
	const { counts: filteredCounts } = useTaskCounts(filters, projectScopedEnabled && hasExtraFilter);
	const shownCounts = hasExtraFilter ? filteredCounts : peopleCounts;
	const shownTotal = shownCounts?.total ?? null;
	const [viewTotal, setViewTotal] = useState<number | null>(null);
	useEffect(() => {
		setViewTotal(null);
	}, [isCrossProject, workScope.kind, viewMode]);

	// Lightweight label catalog for single-project Label filter chip.
	const [projectLabels, setProjectLabels] = useState<string[]>([]);
	useEffect(() => {
		if (!projectScopedEnabled) {
			setProjectLabels([]);
			return;
		}
		let active = true;
		api
			.getTasksPage({ limit: 200, lifecycle: lifecycleFilter })
			.then((page) => {
				if (!active) return;
				const set = new Set<string>(config?.defaultLabels ?? []);
				for (const t of page.tasks) {
					for (const lbl of t.labels ?? []) {
						const trimmed = lbl.trim();
						if (trimmed) set.add(trimmed);
					}
				}
				setProjectLabels([...set].sort((a, b) => a.localeCompare(b)));
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [projectScopedEnabled, lifecycleFilter, refreshTrigger, config?.defaultLabels]);

	const filteredCrossTasks = useMemo<HubTask[]>(() => {
		if (!isCrossProject) return [];
		const base = filterCrossProjectTasks(hubTasks, {
			lifecycleFilter,
			assigneeFilter,
			allAssigneesValue: ALL_ASSIGNEES,
			unassignedValue: UNASSIGNED,
			projectFilter: projectFilter === ALL_PROJECTS ? undefined : projectFilter,
		});
		const qLower = queryFilter.trim().toLowerCase();
		return base.filter((task) => {
			if (effectiveStatusFilter && task.status !== effectiveStatusFilter) return false;
			if (priorityFilter && task.priority.toLowerCase() !== priorityFilter.toLowerCase()) return false;
			if (labelFilter && !(task.labels ?? []).includes(labelFilter)) return false;
			if (topLevelOnly && task.parent) return false;
			if (qLower) {
				const haystack = `${task.id} ${task.title} ${task.description ?? ""} ${(task.labels ?? []).join(" ")}`.toLowerCase();
				if (!haystack.includes(qLower)) return false;
			}
			return true;
		});
	}, [
		isCrossProject,
		hubTasks,
		lifecycleFilter,
		assigneeFilter,
		projectFilter,
		effectiveStatusFilter,
		priorityFilter,
		labelFilter,
		topLevelOnly,
		queryFilter,
	]);

	const crossProjectCount = useMemo(() => {
		if (!isCrossProject) return 0;
		if (projectFilter !== ALL_PROJECTS) return 1;
		if (hubProjects.length > 0) return hubProjects.length;
		return hub?.summary?.totals.visibleProjects ?? 0;
	}, [isCrossProject, projectFilter, hubProjects.length, hub?.summary?.totals.visibleProjects]);

	const projectFilterList = useMemo(() => {
		return hubProjects.length > 0
			? hubProjects
			: (hub?.summary?.projects ?? []).filter((p) => !p.hidden).map((p) => ({ id: p.id, name: p.name }));
	}, [hubProjects, hub?.summary?.projects]);

	const availableLabels = useMemo(() => {
		if (!isCrossProject) return projectLabels;
		const set = new Set<string>();
		for (const t of hubTasks) {
			for (const lbl of t.labels ?? []) {
				const trimmed = lbl.trim();
				if (trimmed) set.add(trimmed);
			}
		}
		return [...set].sort((a, b) => a.localeCompare(b));
	}, [isCrossProject, projectLabels, hubTasks]);

	const availableStatuses = useMemo(() => {
		const extra = (config?.statuses ?? []).filter((s) => !DEFAULT_STATUSES.includes(s));
		return [...DEFAULT_STATUSES, ...extra];
	}, [config?.statuses]);

	const assigneeChipOptions = useMemo<AssigneeFilterOption[]>(() => {
		const count = (n: number) => ` (${n})`;
		if (isCrossProject) {
			const by: Record<string, number> = {};
			for (const task of hubTasks) {
				const key = task.assignee?.trim() ?? "";
				by[key] = (by[key] ?? 0) + 1;
			}
			const people = Object.entries(by)
				.filter(([a, n]) => a !== "" && n > 0)
				.sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
			return [
				...(assigneeFilter !== ALL_ASSIGNEES &&
				assigneeFilter !== UNASSIGNED &&
				!people.some(([a]) => a === assigneeFilter)
					? [{ value: assigneeFilter, name: assigneeLabel(assigneeFilter), label: `${assigneeLabel(assigneeFilter)}${count(0)}` }]
					: []),
				...people.map(([a, n]) => ({
					value: a,
					name: assigneeLabel(a),
					label: `${assigneeLabel(a)}${count(n)}`,
				})),
				...((by[""] ?? 0) > 0 || assigneeFilter === UNASSIGNED
					? [{ value: UNASSIGNED, name: "Unassigned", label: `${assigneeLabel(UNASSIGNED)}${count(by[""] ?? 0)}` }]
					: []),
			];
		}
		const by = peopleCounts?.byAssignee ?? {};
		const people = Object.entries(by)
			.filter(([a, n]) => a !== "" && n > 0)
			.sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
		return [
			...(assigneeFilter !== ALL_ASSIGNEES &&
			assigneeFilter !== UNASSIGNED &&
			!people.some(([a]) => a === assigneeFilter)
				? [{ value: assigneeFilter, name: assigneeLabel(assigneeFilter), label: `${assigneeLabel(assigneeFilter)}${count(0)}` }]
				: []),
			...people.map(([a, n]) => ({
				value: a,
				name: assigneeLabel(a),
				label: `${assigneeLabel(a)}${count(n)}`,
			})),
			...((by[""] ?? 0) > 0 || assigneeFilter === UNASSIGNED
				? [{ value: UNASSIGNED, name: "Unassigned", label: `${assigneeLabel(UNASSIGNED)}${count(by[""] ?? 0)}` }]
				: []),
		];
	}, [isCrossProject, hubTasks, peopleCounts, assigneeFilter]);

	// The archived tasks (for "Restore archived…"): every id, paged through the server's list.
	const archivedCount = peopleCounts?.archived.total ?? 0;
	const fetchArchivedIds = async (): Promise<string[]> => {
		const ids: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await api.getTasksPage({ lifecycle: "archived", limit: 200, sort: "id", ...(cursor ? { cursor } : {}) });
			for (const t of page.tasks) ids.push(t.id);
			cursor = page.nextCursor;
		} while (cursor);
		return ids;
	};

	const previewRestore = async () => {
		const generation = ++restoreGenerationRef.current;
		setRestoreOpen(true);
		setRestoreScope(null);
		setRestoreResponse(null);
		setRestoreError(null);
		setRestoreLoading(true);
		let requestedIDs: string[] = [];
		try {
			requestedIDs = await fetchArchivedIds();
			const response = await api.batchUnarchiveTasks(requestedIDs, false);
			if (restoreGenerationRef.current !== generation) return;
			setRestoreScope({ generation, ids: Object.freeze(requestedIDs) });
			setRestoreResponse(response);
		} catch (error) {
			if (restoreGenerationRef.current !== generation) return;
			const response = error instanceof LifecycleAPIError ? error.response || null : null;
			if (response) setRestoreScope({ generation, ids: Object.freeze(requestedIDs) });
			setRestoreResponse(response);
			setRestoreError(error instanceof Error ? error.message : "Failed to preview restore");
		} finally {
			if (restoreGenerationRef.current === generation) setRestoreLoading(false);
		}
	};

	const executeRestore = async () => {
		if (!restoreScope || restoreInFlightRef.current) return;
		const { ids, generation } = restoreScope;
		restoreInFlightRef.current = true;
		setRestoreLoading(true);
		setRestoreError(null);
		try {
			// The batch runs on the server as a tray operation: the dialog closes now and the tray
			// shows progress, cancel and the outcome. The Task lists refresh from the lifecycle events.
			await api.startBatchInBackground("unarchive", [...ids]);
			if (restoreGenerationRef.current !== generation) return;
			closeRestore(false);
		} catch (error) {
			if (restoreGenerationRef.current === generation) {
				if (error instanceof LifecycleAPIError) setRestoreResponse(error.response || null);
				setRestoreError(error instanceof Error ? error.message : "Failed to restore Tasks");
			}
			onTasksUpdate();
		} finally {
			restoreInFlightRef.current = false;
			if (restoreGenerationRef.current === generation) setRestoreLoading(false);
		}
	};

	const closeRestore = (open: boolean) => {
		if (open) return setRestoreOpen(true);
		++restoreGenerationRef.current;
		setRestoreOpen(false);
		setRestoreScope(null);
		setRestoreResponse(null);
		setRestoreError(null);
	};

	const handleBatchArchivePreview = async (minimumAgeMs: number, label: string, selectedIds?: readonly string[]) => {
		const generation = ++archiveGenerationRef.current;
		setArchiveRequest({ generation, minimumAgeMs, label });
		setArchiveDialogOpen(true);
		setArchiveResponse(null);
		setArchiveError(null);
		setArchiveLoading(true);
		try {
			const response = await api.batchArchiveTasks({ minimumAgeMs, ids: selectedIds ? [...selectedIds] : undefined });
			if (archiveGenerationRef.current !== generation) return;
			setArchiveRequest({ generation, minimumAgeMs, label, ids: Object.freeze(eligibleTaskIds(response)) });
			setArchiveResponse(response);
		} catch (error) {
			if (archiveGenerationRef.current !== generation) return;
			const response = error instanceof LifecycleAPIError ? error.response || null : null;
			if (response) {
				setArchiveRequest({ generation, minimumAgeMs, label, ids: Object.freeze(eligibleTaskIds(response)) });
			}
			setArchiveResponse(response);
			// A preview in which nothing can be archived is an answer, not a failure: the dialog says so.
			setArchiveError(response && response.items.length > 0 && eligibleTaskIds(response).length === 0 ? null : error instanceof Error ? error.message : "Failed to preview archive");
		} finally {
			if (archiveGenerationRef.current === generation) setArchiveLoading(false);
		}
	};

	const handleBatchArchiveExecute = async () => {
		if (!archiveRequest?.ids || archiveRequest.ids.length === 0 || archiveInFlightRef.current) return;
		const { generation, minimumAgeMs, ids } = archiveRequest;
		archiveInFlightRef.current = true;
		setArchiveLoading(true);
		setArchiveError(null);
		try {
			// Runs on the server as a tray operation: close the dialog and let the tray show it.
			await api.startBatchInBackground("archive", [...ids], { minimumAgeMs });
			if (archiveGenerationRef.current !== generation) return;
			closeArchiveDialog(false);
		} catch (error) {
			if (archiveGenerationRef.current === generation) {
				if (error instanceof LifecycleAPIError && error.response) setArchiveResponse(error.response);
				setArchiveError(error instanceof Error ? error.message : "Failed to archive Tasks");
			}
			onTasksUpdate();
		} finally {
			archiveInFlightRef.current = false;
			if (archiveGenerationRef.current === generation) setArchiveLoading(false);
		}
	};

	const closeArchiveDialog = (open: boolean) => {
		if (open) return setArchiveDialogOpen(true);
		++archiveGenerationRef.current;
		setArchiveDialogOpen(false);
		setArchiveRequest(null);
		setArchiveResponse(null);
		setArchiveError(null);
	};

	// Handle external selected task from search
	useEffect(() => {
		setSelectedTask(externalSelectedTask || null);
	}, [externalSelectedTask]);

	const openCrossProjectTask = useCallback((taskId: string, projectId: string, projectName: string, fallback?: Task) => {
		const gen = ++crossDetailGenRef.current;
		if (fallback) {
			setCrossSelected({ task: fallback, projectId, projectName });
		}
		api
			.getTask(taskId, { projectId })
			.then((fullTask) => {
				if (crossDetailGenRef.current !== gen) return;
				setCrossSelected({ task: fullTask, projectId, projectName });
			})
			.catch((err) => {
				if (crossDetailGenRef.current !== gen) return;
				toast.error("Failed to open task", {
					description: err instanceof Error ? err.message : String(err),
				});
			});
	}, []);

	const handleTaskClick = (task: Task | HubTask) => {
		if (isCrossProject && "projectId" in task && task.projectId) {
			openCrossProjectTask(task.id, task.projectId, task.projectName, task);
			return;
		}
		navigateTo(`${detailBasePath}/${task.id}`);
	};

	const handleNavigateToTask = (taskId: string) => {
		if (isCrossProject && crossSelected) {
			openCrossProjectTask(taskId, crossSelected.projectId, crossSelected.projectName);
			return;
		}
		navigateTo(`${detailBasePath}/${taskId}`);
	};

	const refreshVisibleData = useCallback(() => {
		onTasksUpdate();
		if (isCrossProject) {
			triggerHubRefresh();
			void hub?.refreshSummary();
		}
	}, [onTasksUpdate, isCrossProject, triggerHubRefresh, hub]);

	const headerTitle = isCrossProject
		? workScope.kind === "mine"
			? "My tasks"
			: "All tasks"
		: "Tasks";

	const headerStatus = isCrossProject ? (
		<span className="tabular-nums">
			{hubLoading && hubTasks.length === 0
				? "Loading tasks..."
				: formatCrossProjectSubtitle(filteredCrossTasks.length, crossProjectCount)}
		</span>
	) : (
		<span className="tabular-nums">
			{shownTotal ?? "..."} {shownTotal === 1 ? "task" : "tasks"}
		</span>
	);

	const activeSheetTask = isCrossProject ? (crossSelected?.task ?? null) : selectedTask;
	const activeSheetProjectId = isCrossProject ? crossSelected?.projectId : undefined;
	const activeSheetProjectName = isCrossProject ? crossSelected?.projectName : undefined;

	return (
		<PageShell>
			<FeatureHeader
				icon={ListTodo}
				title={headerTitle}
				className="border-border/60 pt-3 [&>div]:pb-3"
				status={headerStatus}
				actions={
					<div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap sm:flex-nowrap">
						{/* Single-click Archive button (opens compact 1-message confirmation dialog) */}
						{!isCrossProject && (
							<Button
								type="button"
								variant="outline"
								size="sm"
								aria-label="Archive completed tasks"
								title="Archive completed tasks"
								onClick={() => void handleBatchArchivePreview(0, "completed tasks")}
								className="h-8 shrink-0 gap-1.5 px-2.5 text-[13px] font-medium text-muted-foreground hover:text-foreground"
							>
								<Archive className="h-3.5 w-3.5" />
								<span className="hidden xl:inline">Archive</span>
							</Button>
						)}

						{/* View Toggle */}
						<div className="flex shrink-0 items-center rounded-lg border border-border/60 bg-muted/50 p-0.5" aria-label="Task view">
							{VIEW_OPTIONS.map((option) => {
								const Icon = option.icon;
								const active = viewMode === option.value;
								return (
									<Button
										key={option.value}
										type="button"
										variant="ghost"
										size="sm"
										aria-label={`${option.label} view`}
										aria-pressed={active}
										onClick={() => selectView(option.value)}
										className={cn(
											"h-7 gap-1.5 rounded-md px-2 text-[12.5px] font-medium",
											active
												? "bg-background text-foreground shadow-xs hover:bg-background"
												: "text-muted-foreground hover:text-foreground",
										)}
									>
										<Icon className="h-3.5 w-3.5" />
										<span className="hidden sm:inline">{option.label}</span>
									</Button>
								);
							})}
						</div>

						{/* Primary CTA stays pinned on the same row */}
						<Button size="sm" onClick={onNewTask} className="h-8 shrink-0 gap-1.5 px-3 text-[13px] font-medium">
							<Plus className="h-3.5 w-3.5" /> New Task
						</Button>
					</div>
				}
			/>

			<TasksFilterBar
				state={filterState}
				onChange={updateFilterState}
				withStatus={viewMode !== "board"}
				isCrossProject={isCrossProject}
				statuses={availableStatuses}
				assignees={assigneeChipOptions}
				labels={availableLabels}
				projects={projectFilterList}
				allProjectsValue={ALL_PROJECTS}
				archivedCount={archivedCount}
				onRestoreArchived={() => void previewRestore()}
				endSlotRef={setFilterEndSlot}
			/>

			<PageContent
				size="full"
				className={cn(
					"flex h-full min-h-0 flex-1 flex-col overflow-hidden",
					viewMode === "board" ? "pt-3 pb-0" : "py-3",
				)}
			>
				{viewMode !== "board" &&
				lifecycleFilter === "current" &&
				!hasExtraFilter &&
				(isCrossProject
					? projectFilter === ALL_PROJECTS && !hubEffectiveLoading && !hubError && filteredCrossTasks.length === 0
					: viewTotal === 0) ? (
					// The board keeps its empty columns (they are drop targets); the header owns "New Task".
					<div className="flex flex-1 items-center justify-center" data-testid="tasks-empty">
						<NoRuns
							title={isCrossProject && workScope.kind === "mine" ? "No assigned tasks yet" : "No Tasks yet"}
							description="Create the first Task with New Task, or let an agent create one over MCP."
						/>
					</div>
				) : viewMode === "board" ? (
					<Board
						filters={filters}
						onTaskClick={handleTaskClick}
						onChanged={refreshVisibleData}
						crossProjectTasks={isCrossProject ? filteredCrossTasks : undefined}
						crossProjectLoading={hubEffectiveLoading}
						crossProjectError={hubError}
						onCrossProjectRetry={triggerHubRefresh}
						controlsSlot={filterEndSlot}
					/>
				) : viewMode === "list" ? (
					<TaskListView
						filters={filters}
						onTotal={setViewTotal}
						onTaskClick={handleTaskClick}
						onArchiveSelected={(ids) => void handleBatchArchivePreview(0, SELECTED_ARCHIVE_LABEL, ids)}
						crossProjectTasks={isCrossProject ? filteredCrossTasks : undefined}
						crossProjectLoading={hubEffectiveLoading}
						crossProjectError={hubError}
						onCrossProjectRetry={triggerHubRefresh}
						controlsSlot={filterEndSlot}
					/>
				) : (
					<TaskGroupedView
						filters={filters}
						onTotal={setViewTotal}
						onTaskClick={handleTaskClick}
						onNewTask={onNewTask}
						crossProjectTasks={isCrossProject ? filteredCrossTasks : undefined}
						crossProjectLoading={hubEffectiveLoading}
						crossProjectError={hubError}
						onCrossProjectRetry={triggerHubRefresh}
						controlsSlot={filterEndSlot}
					/>
				)}
			</PageContent>

			{/* Task Detail Sheet */}
			<TaskDetailSheet
				task={activeSheetTask}
				projectId={activeSheetProjectId}
				projectName={activeSheetProjectName}
				onClose={() => {
					if (isCrossProject) {
						setCrossSelected(null);
						return;
					}
					setSelectedTask(null);
					if (onTaskClose) onTaskClose();
				}}
				onUpdate={(updatedTask) => {
					if (isCrossProject) {
						setCrossSelected((prev) => (prev ? { ...prev, task: updatedTask } : prev));
					}
					refreshVisibleData();
				}}
				onLifecycleChange={refreshVisibleData}
				onNavigateToTask={handleNavigateToTask}
			/>

			<TaskLifecycleDialog
				open={restoreOpen}
				onOpenChange={closeRestore}
				title="Restore archived tasks"
				response={restoreResponse}
				loading={restoreLoading}
				error={restoreError}
				confirmLabel="Restore"
				onConfirm={executeRestore}
			/>

			<TaskLifecycleDialog
				open={archiveDialogOpen}
				onOpenChange={closeArchiveDialog}
				title="Archive completed tasks"
				response={archiveResponse}
				loading={archiveLoading}
				error={archiveError}
				confirmLabel="Archive"
				onConfirm={handleBatchArchiveExecute}
			/>
		</PageShell>
	);
}

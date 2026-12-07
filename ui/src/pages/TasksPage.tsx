import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LayoutList, LayoutGrid, ListTodo, ArchiveRestore, Archive, Columns3, Layers, Plus, SlidersHorizontal, Users } from "lucide-react";
import { Popover } from "@/ui/components/ui/knowns/popover";
import { Select as KnSelect } from "@/ui/components/ui/knowns/select";
import type { Task } from "@/ui/models/task";
import { cn } from "../lib/utils";
import { navigateTo } from "../lib/navigation";
import { Board } from "../components/organisms";
import { TaskDetailSheet } from "../components/organisms/TaskDetail/TaskDetailSheet";
import { TaskGroupedView } from "./TasksPage/TaskGroupedView";
import { TaskListView } from "./TasksPage/TaskListView";
import { ALL_ASSIGNEES, assigneeLabel, UNASSIGNED } from "./TasksPage/assignees";
import { countActiveTaskFilters } from "./TasksPage/listHelpers";
import { Button } from "../components/ui/button";
import { Menu } from "@/ui/components/ui/knowns/menu";
import { api, LifecycleAPIError, type TaskFilters } from "../api/client";
import { useTaskCounts } from "../hooks/useTaskCounts";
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

// Time duration options for batch archive (in milliseconds)
// Label used when the archive preview comes from selected rows, not an age window.
const SELECTED_ARCHIVE_LABEL = "the selected rows";

const BATCH_ARCHIVE_OPTIONS = [
	{ label: "now", value: 0 },
	{ label: "1 hour ago", value: 1 * 60 * 60 * 1000 },
	{ label: "1 day ago", value: 24 * 60 * 60 * 1000 },
	{ label: "1 week ago", value: 7 * 24 * 60 * 60 * 1000 },
	{ label: "1 month ago", value: 30 * 24 * 60 * 60 * 1000 },
	{ label: "3 months ago", value: 90 * 24 * 60 * 60 * 1000 },
];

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
}

type ViewMode = "board" | "list" | "grouped";

const VIEW_STORAGE_KEY = "knowns.tasks.view";

const LIFECYCLE_OPTIONS = [
	{ value: "current", label: "Current" },
	{ value: "active", label: "Active" },
	{ value: "done", label: "Done" },
	{ value: "archived", label: "Archived" },
	{ value: "all", label: "All states" },
];

const VIEW_OPTIONS: { value: ViewMode; label: string; icon: typeof LayoutList }[] = [
	{ value: "board", label: "Board", icon: Columns3 },
	{ value: "list", label: "List", icon: LayoutList },
	{ value: "grouped", label: "Grouped", icon: LayoutGrid },
];

function isViewMode(value: unknown): value is ViewMode {
	return VIEW_OPTIONS.some((option) => option.value === value);
}

export default function TasksPage({
	onTasksUpdate,
	selectedTask: externalSelectedTask,
	onTaskClose,
	onNewTask,
	initialView,
	detailBasePath = "/tasks",
}: TasksPageProps) {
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
	const [lifecycleFilter, setLifecycleFilter] = useState<"current" | "active" | "done" | "archived" | "all">("current");
	const [assigneeFilter, setAssigneeFilter] = useState<string>(ALL_ASSIGNEES);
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

	// Lifecycle and assignee are server-side filters; the views page their own data from them.
	const filters = useMemo<TaskFilters>(
		() => ({
			...(lifecycleFilter !== "current" ? { lifecycle: lifecycleFilter } : {}),
			...(assigneeFilter === UNASSIGNED ? { unassigned: true } : assigneeFilter !== ALL_ASSIGNEES ? { assignee: assigneeFilter } : {}),
		}),
		[lifecycleFilter, assigneeFilter],
	);
	// People for the picker come from the server's counts under the lifecycle filter alone.
	const lifecycleOnly = useMemo<TaskFilters>(() => (lifecycleFilter !== "current" ? { lifecycle: lifecycleFilter } : {}), [lifecycleFilter]);
	const { counts: peopleCounts } = useTaskCounts(lifecycleOnly);
	const { counts: shownCounts } = useTaskCounts(filters);
	const shownTotal = shownCounts?.total ?? null;
	const [viewTotal, setViewTotal] = useState<number | null>(null);

	const [filtersOpen, setFiltersOpen] = useState(false);
	const activeFilterCount = countActiveTaskFilters({
		lifecycleFilter,
		assigneeFilter,
		allAssigneesValue: ALL_ASSIGNEES,
	});

	const assigneeSelectOptions = useMemo(() => {
		const count = (n: number) => ` (${n})`;
		const by = peopleCounts?.byAssignee ?? {};
		const people = Object.entries(by)
			.filter(([a, n]) => a !== "" && n > 0)
			.sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
		return [
			{
				value: ALL_ASSIGNEES,
				label: peopleCounts ? `All assignees${count(peopleCounts.total)}` : "All assignees",
			},
			// Keep a picked person listed at 0 when the lifecycle filter empties them.
			...(assigneeFilter !== ALL_ASSIGNEES &&
			assigneeFilter !== UNASSIGNED &&
			!people.some(([a]) => a === assigneeFilter)
				? [{ value: assigneeFilter, label: `${assigneeLabel(assigneeFilter)}${count(0)}` }]
				: []),
			...people.map(([a, n]) => ({ value: a, label: `${assigneeLabel(a)}${count(n)}` })),
			...((by[""] ?? 0) > 0 || assigneeFilter === UNASSIGNED
				? [{ value: UNASSIGNED, label: `${assigneeLabel(UNASSIGNED)}${count(by[""] ?? 0)}` }]
				: []),
		];
	}, [peopleCounts, assigneeFilter]);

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

	const handleTaskClick = (task: Task) => {
		navigateTo(`${detailBasePath}/${task.id}`);
	};

	const handleNavigateToTask = (taskId: string) => {
		navigateTo(`${detailBasePath}/${taskId}`);
	};

	const refreshVisibleData = () => {
		onTasksUpdate();
	};

	return (
		<PageShell>
			<FeatureHeader
				icon={ListTodo}
				title="Tasks"
				className="border-border/60 pt-3 [&>div]:pb-3"
				status={
					<span className="tabular-nums">
						{shownTotal ?? "..."} {shownTotal === 1 ? "task" : "tasks"}
					</span>
				}
				actions={
					<div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap sm:flex-nowrap">
						{/* Compact Filters popover: holds Lifecycle, Assignee, and Restore so the header stays on one crisp row */}
						<Popover
							open={filtersOpen}
							onOpenChange={setFiltersOpen}
							align="end"
							aria-label="Filter tasks"
							className="w-72 p-3.5"
							trigger={
								<Button
									type="button"
									variant="outline"
									size="sm"
									aria-label="Filter tasks"
									className={cn(
										"h-8 shrink-0 gap-1.5 px-2.5 text-[13px] font-medium",
										activeFilterCount > 0
											? "border-border text-foreground"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									<SlidersHorizontal className="h-3.5 w-3.5" />
									<span>Filter</span>
									{activeFilterCount > 0 && (
										<span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[11px] font-medium tabular-nums text-foreground">
											{activeFilterCount}
										</span>
									)}
								</Button>
							}
						>
							<div className="flex flex-col gap-3">
								<div className="flex items-center justify-between">
									<span className="text-[12px] font-medium text-foreground">Filters</span>
									{activeFilterCount > 0 && (
										<button
											type="button"
											onClick={() => {
												setLifecycleFilter("current");
												setAssigneeFilter(ALL_ASSIGNEES);
											}}
											className="text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground"
										>
											Reset
										</button>
									)}
								</div>
								<div className="flex flex-col gap-1.5">
									<label htmlFor="task-lifecycle-filter" className="text-[11.5px] font-medium text-muted-foreground">
										Lifecycle
									</label>
									<KnSelect
										id="task-lifecycle-filter"
										aria-label="Show tasks"
										size="sm"
										icon={<Layers className="h-3.5 w-3.5" />}
										value={lifecycleFilter}
										onChange={(event) => setLifecycleFilter(event.target.value as typeof lifecycleFilter)}
										options={LIFECYCLE_OPTIONS}
										className="w-full"
									/>
								</div>
								<div className="flex flex-col gap-1.5">
									<label htmlFor="task-assignee-filter" className="text-[11.5px] font-medium text-muted-foreground">
										Assignee
									</label>
									<KnSelect
										id="task-assignee-filter"
										aria-label="Assignee"
										size="sm"
										icon={<Users className="h-3.5 w-3.5" />}
										value={assigneeFilter}
										onChange={(event) => setAssigneeFilter(event.target.value)}
										options={assigneeSelectOptions}
										className="w-full"
									/>
								</div>
								{archivedCount > 0 && (lifecycleFilter === "archived" || lifecycleFilter === "all") && (
									<div className="border-t border-border/60 pt-2.5">
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => {
												setFiltersOpen(false);
												void previewRestore();
											}}
											className="h-8 w-full justify-center gap-1.5 text-[12.5px] font-medium"
										>
											<ArchiveRestore className="h-3.5 w-3.5" /> Restore archived ({archivedCount})
										</Button>
									</div>
								)}
							</div>
						</Popover>

						{/* Compact Batch Archive Menu */}
						<Menu
							aria-label="Archive completed Tasks"
							align="end"
							items={BATCH_ARCHIVE_OPTIONS.map((option) => ({ id: String(option.value), label: `Done before ${option.label}` }))}
							onSelect={(item) => {
								const option = BATCH_ARCHIVE_OPTIONS.find((o) => String(o.value) === item.id);
								if (option) handleBatchArchivePreview(option.value, option.label);
							}}
							trigger={
								<Button
									type="button"
									variant="outline"
									size="sm"
									aria-label="Archive completed Tasks"
									title="Archive completed tasks"
									className="h-8 shrink-0 gap-1 px-2 text-[13px] font-medium text-muted-foreground hover:text-foreground"
								>
									<Archive className="h-3.5 w-3.5" />
									<span className="hidden xl:inline">Archive</span>
								</Button>
							}
						/>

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

			<PageContent
				size="full"
				className={cn(
					"flex h-full min-h-0 flex-1 flex-col overflow-hidden",
					viewMode === "board" ? "pt-3 pb-0" : "py-3",
				)}
			>
				{viewMode !== "board" && lifecycleFilter === "current" && assigneeFilter === ALL_ASSIGNEES && viewTotal === 0 ? (
					// The board keeps its empty columns (they are drop targets); the header owns "New Task".
					<div className="flex flex-1 items-center justify-center" data-testid="tasks-empty">
						<NoRuns title="No Tasks yet" description="Create the first Task with New Task, or let an agent create one over MCP." />
					</div>
				) : viewMode === "board" ? (
					<Board filters={filters} onTaskClick={handleTaskClick} onChanged={onTasksUpdate} />
				) : viewMode === "list" ? (
					<TaskListView
						filters={filters}
						onTotal={setViewTotal}
						onTaskClick={handleTaskClick}
						onArchiveSelected={(ids) => void handleBatchArchivePreview(0, SELECTED_ARCHIVE_LABEL, ids)}
					/>
				) : (
					<TaskGroupedView filters={filters} onTotal={setViewTotal} onTaskClick={handleTaskClick} onNewTask={onNewTask} />
				)}
			</PageContent>

			{/* Task Detail Sheet */}
			<TaskDetailSheet
				task={selectedTask}
				onClose={() => {
					setSelectedTask(null);
					if (onTaskClose) onTaskClose();
				}}
				onUpdate={refreshVisibleData}
				onLifecycleChange={refreshVisibleData}
				onNavigateToTask={handleNavigateToTask}
			/>

			<TaskLifecycleDialog
				open={restoreOpen}
				onOpenChange={closeRestore}
				title="Restore archived Tasks"
				description="This preview includes every selected archived Task, backend skip reason, warning, and retention timestamp before any mutation."
				response={restoreResponse}
				loading={restoreLoading}
				error={restoreError}
				confirmLabel="Restore eligible Tasks"
				onConfirm={executeRestore}
			/>

			<TaskLifecycleDialog
				open={archiveDialogOpen}
				onOpenChange={closeArchiveDialog}
				title="Archive completed Tasks"
				description={archiveRequest?.label === SELECTED_ARCHIVE_LABEL ? "Preview for the Tasks you selected. Eligibility and warnings come from the backend." : `Preview for Tasks completed before ${archiveRequest?.label || "the selected retention window"}. Eligibility and warnings come from the backend.`}
				response={archiveResponse}
				loading={archiveLoading}
				error={archiveError}
				confirmLabel="Archive eligible Tasks"
				onConfirm={handleBatchArchiveExecute}
			/>
		</PageShell>
	);
}

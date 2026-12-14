import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ClipboardList } from "lucide-react";
import type { Task } from "@/ui/models/task";
import { Combobox } from "@/ui/components/ui/knowns/combobox";
import { Skeleton } from "@/ui/components/ui/knowns/skeleton";
import { StatusBadge, PriorityBadge, LabelList } from "@/ui/components/molecules";
import { PageError } from "@/ui/components/templates/PageShell";
import { ListTail } from "@/ui/components/molecules/ListTail";
import { useConfig } from "@/ui/contexts/ConfigContext";
import { useHubTaskColumns, type HubColumnQuery } from "@/ui/hooks/useHubTaskColumns";
import { useTaskColumns } from "@/ui/hooks/useTaskColumns";
import { useTaskCounts } from "@/ui/hooks/useTaskCounts";
import { getStatusLabel } from "@/ui/utils/colors";
import { TaskLifecycleBadge } from "@/ui/components/molecules/TaskLifecycleBadge";
import { TaskContextMenu, type TaskContextMenuState } from "@/ui/components/organisms/TaskContextMenu";
import type { HubTask, HubTaskCountsResponse, TaskFilters } from "@/ui/api/client";
import { assigneeLabel, UNASSIGNED } from "./assignees";

interface TaskGroupedViewProps {
	/** Server-side filters from the page (status, priority, assignee, label, query, lifecycle, parent). */
	filters: TaskFilters;
	onTotal?: (total: number | null) => void;
	onTaskClick: (task: Task | HubTask) => void;
	onNewTask?: () => void;
	crossProjectTasks?: HubTask[];
	crossProjectLoading?: boolean;
	crossProjectError?: string | null;
	onCrossProjectRetry?: () => void;
	crossProjectQuery?: HubColumnQuery;
	crossProjectCounts?: HubTaskCountsResponse;
	crossProjectRefreshTrigger?: number;
	/** Optional portal container in the shared filter bar so view controls sit on the same row. */
	controlsSlot?: HTMLDivElement | null;
}

const PAGE = 30;

function TaskRowSkeleton() {
	return (
		<div className="flex flex-col gap-2 px-2 py-2.5">
			<Skeleton className="h-4 w-2/3" />
			<Skeleton className="h-3 w-1/3" />
		</div>
	);
}

export function TaskGroupedView({
	filters,
	onTotal,
	onTaskClick,
	crossProjectTasks,
	crossProjectLoading = false,
	crossProjectError = null,
	onCrossProjectRetry,
	crossProjectQuery,
	crossProjectCounts,
	crossProjectRefreshTrigger = 0,
	controlsSlot,
}: TaskGroupedViewProps) {
	const { config } = useConfig();
	const isPagedCrossProject = crossProjectQuery !== undefined;
	const isLegacyCrossProject = !isPagedCrossProject && crossProjectTasks !== undefined;
	const isCrossProject = isPagedCrossProject || isLegacyCrossProject;
	const [groupBy, setGroupBy] = useState<"status" | "assignee" | "project">("status");
	const [parentFilter, setParentFilter] = useState<string>("all");
	const [expandedTasks, setExpandedTasks] = useState<Set<string>>(new Set());

	const availableStatuses = useMemo(
		() => (config?.statuses as string[]) || ["todo", "in-progress", "in-review", "done", "blocked"],
		[config?.statuses],
	);
	const statusFilter = filters.status || "all";

	// Parent and page-level filters all run on the server; groups are server-paged lists like Kanban columns.
	const baseFilters = useMemo<TaskFilters>(
		() => ({ ...filters, ...(parentFilter !== "all" ? { parent: parentFilter } : {}) }),
		[filters, parentFilter],
	);
	// Counts ignore the status filter (the server does), so group headers stay honest.
	const { counts, refresh: refreshCounts } = useTaskCounts(baseFilters, !isCrossProject);
	const [contextMenu, setContextMenu] = useState<TaskContextMenuState | null>(null);

	const filteredCrossTasks = useMemo<HubTask[]>(() => {
		if (!isLegacyCrossProject || !crossProjectTasks) return [];
		return crossProjectTasks.filter((task) => {
			if (statusFilter !== "all" && task.status !== statusFilter) return false;
			if (parentFilter !== "all" && task.parent !== parentFilter) return false;
			return true;
		});
	}, [isLegacyCrossProject, crossProjectTasks, statusFilter, parentFilter]);

	const effectiveGroupBy = !isCrossProject && groupBy === "project" ? "status" : groupBy;

	const crossGroups = useMemo(() => {
		if (!isLegacyCrossProject) return [];
		if (effectiveGroupBy === "project") {
			const byProject = new Map<string, { label: string; items: HubTask[] }>();
			for (const task of filteredCrossTasks) {
				const entry = byProject.get(task.projectId) ?? { label: task.projectName, items: [] };
				entry.items.push(task);
				byProject.set(task.projectId, entry);
			}
			return [...byProject.entries()]
				.sort((a, b) => a[1].label.localeCompare(b[1].label))
				.map(([key, value]) => ({ key, label: value.label, items: value.items }));
		}
		if (effectiveGroupBy === "assignee") {
			const byAssignee = new Map<string, HubTask[]>();
			for (const task of filteredCrossTasks) {
				const key = task.assignee?.trim() || UNASSIGNED;
				const list = byAssignee.get(key) ?? [];
				list.push(task);
				byAssignee.set(key, list);
			}
			return [...byAssignee.entries()]
				.sort((a, b) => {
					if (a[0] === UNASSIGNED) return 1;
					if (b[0] === UNASSIGNED) return -1;
					return b[1].length - a[1].length || a[0].localeCompare(b[0]);
				})
				.map(([key, items]) => ({ key, label: assigneeLabel(key), items }));
		}
		const statusesToShow = availableStatuses.filter((s) => statusFilter === "all" || s === statusFilter);
		return statusesToShow
			.map((status) => ({
				key: status,
				label: getStatusLabel(status),
				items: filteredCrossTasks.filter((task) => task.status === status),
			}))
			.filter((group) => group.items.length > 0);
	}, [isLegacyCrossProject, effectiveGroupBy, filteredCrossTasks, availableStatuses, statusFilter]);

	const groups = useMemo(() => {
		if (isPagedCrossProject) {
			const base: HubColumnQuery = {
				...(crossProjectQuery ?? {}),
				...(parentFilter !== "all" ? { parent: parentFilter } : {}),
			};
			if (effectiveGroupBy === "project") {
				const projList = crossProjectCounts?.projects ?? [];
				const byProj = crossProjectCounts?.byProject ?? {};
				return [...projList]
					.sort((a, b) => a.name.localeCompare(b.name))
					.map((p) => ({
						key: p.id,
						label: p.name,
						filters: baseFilters,
						hubQuery: { ...base, project: p.id } as HubColumnQuery,
						count: byProj[p.id],
					}));
			}
			if (effectiveGroupBy === "assignee") {
				const byAssignee = crossProjectCounts?.byAssignee ?? {};
				const people = Object.entries(byAssignee)
					.filter(([a]) => a !== "")
					.sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
					.map(([a, n]) => ({
						key: a,
						label: assigneeLabel(a),
						filters: baseFilters,
						hubQuery: { ...base, assignee: a, ...(statusFilter !== "all" ? { status: statusFilter } : {}) } as HubColumnQuery,
						count: n,
					}));
				if ((byAssignee[""] ?? 0) > 0) {
					people.push({
						key: UNASSIGNED,
						label: assigneeLabel(UNASSIGNED),
						filters: baseFilters,
						hubQuery: { ...base, unassigned: true, ...(statusFilter !== "all" ? { status: statusFilter } : {}) } as HubColumnQuery,
						count: byAssignee[""] as number,
					});
				}
				return people;
			}
			return availableStatuses
				.filter((s) => statusFilter === "all" || s === statusFilter)
				.map((s) => ({
					key: s,
					label: getStatusLabel(s),
					filters: baseFilters,
					hubQuery: { ...base, status: s } as HubColumnQuery,
					count: crossProjectCounts?.byStatus[s],
				}));
		}
		if (effectiveGroupBy === "status") {
			return availableStatuses
				.filter((s) => statusFilter === "all" || s === statusFilter)
				.map((s) => ({ key: s, label: getStatusLabel(s), filters: { ...baseFilters, status: s } as TaskFilters, hubQuery: undefined as HubColumnQuery | undefined, count: counts?.byStatus[s] }));
		}
		// By person: the people come from the counts (most tasks first, Unassigned last).
		const byAssignee = counts?.byAssignee ?? {};
		const people = Object.entries(byAssignee)
			.filter(([a]) => a !== "")
			.sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
			.map(([a, n]) => ({ key: a, label: assigneeLabel(a), filters: { ...baseFilters, assignee: a, ...(statusFilter !== "all" ? { status: statusFilter } : {}) } as TaskFilters, hubQuery: undefined as HubColumnQuery | undefined, count: n }));
		if ((byAssignee[""] ?? 0) > 0) {
			people.push({ key: UNASSIGNED, label: assigneeLabel(UNASSIGNED), filters: { ...baseFilters, unassigned: true, ...(statusFilter !== "all" ? { status: statusFilter } : {}) } as TaskFilters, hubQuery: undefined as HubColumnQuery | undefined, count: byAssignee[""] as number });
		}
		return people;
	}, [isPagedCrossProject, crossProjectQuery, crossProjectCounts, parentFilter, effectiveGroupBy, availableStatuses, statusFilter, baseFilters, counts]);

	const keys = useMemo(() => groups.map((g) => g.key), [groups]);
	const filtersByKey = useMemo(() => new Map(groups.map((g) => [g.key, g.filters])), [groups]);
	const hubQueryByKey = useMemo(() => new Map(groups.map((g) => [g.key, g.hubQuery])), [groups]);
	const filtersFor = useCallback((key: string): TaskFilters => filtersByKey.get(key) ?? baseFilters, [filtersByKey, baseFilters]);
	const hubQueryFor = useCallback(
		(key: string): HubColumnQuery => hubQueryByKey.get(key) ?? crossProjectQuery ?? {},
		[hubQueryByKey, crossProjectQuery],
	);
	const feeds = useTaskColumns({
		keys,
		filtersFor,
		sort: "board",
		pageSize: PAGE,
		enabled: !isCrossProject && (effectiveGroupBy === "status" || counts !== null),
	});
	const hubFeeds = useHubTaskColumns({
		keys,
		queryFor: hubQueryFor,
		sort: "board",
		pageSize: PAGE,
		enabled: isPagedCrossProject && (effectiveGroupBy === "status" || crossProjectCounts !== undefined),
		refreshTrigger: crossProjectRefreshTrigger,
	});
	const activeFeeds = isPagedCrossProject ? hubFeeds : feeds;

	const total = useMemo(() => {
		if (isLegacyCrossProject) return filteredCrossTasks.length;
		if (isPagedCrossProject) {
			if (!crossProjectCounts) return null;
			return statusFilter === "all" ? crossProjectCounts.total : (crossProjectCounts.byStatus[statusFilter] ?? 0);
		}
		if (!counts) return null;
		return statusFilter === "all" ? counts.total : (counts.byStatus[statusFilter] ?? 0);
	}, [isLegacyCrossProject, isPagedCrossProject, filteredCrossTasks.length, crossProjectCounts, counts, statusFilter]);
	const answered = isLegacyCrossProject ? !crossProjectLoading : keys.every((k) => activeFeeds.column(k).status === "ready");
	const allItems: Array<Task | HubTask> = isLegacyCrossProject ? filteredCrossTasks : activeFeeds.all;
	const emptyTotal = allItems.length > 0 ? allItems.length : answered ? total : null;
	const failed = isLegacyCrossProject
		? Boolean(crossProjectError && filteredCrossTasks.length === 0)
		: keys.some((k) => activeFeeds.column(k).status === "error" && activeFeeds.column(k).items.length === 0);
	useEffect(() => onTotal?.(failed ? null : emptyTotal), [emptyTotal, failed, onTotal]);

	// Parents to filter by: those among the Tasks loaded so far that have subtasks.
	const parentTasks = allItems.filter((t) => t.subtasks && t.subtasks.length > 0);
	const byId = useMemo(() => new Map(allItems.map((t) => [t.id, t])), [allItems]);
	const byRowKey = useMemo(
		() =>
			new Map<string, Task | HubTask>(
				allItems.map((t) => ["projectId" in t && t.projectId ? `${t.projectId}::${t.id}` : t.id, t]),
			),
		[allItems],
	);
	const assigneeList = useMemo(() => {
		const by = isCrossProject ? (crossProjectCounts?.byAssignee ?? {}) : (counts?.byAssignee ?? {});
		return Object.keys(by).filter(Boolean);
	}, [isCrossProject, crossProjectCounts?.byAssignee, counts?.byAssignee]);
	const handleGroupedContextMenu = useCallback(
		(e: React.MouseEvent<HTMLDivElement>) => {
			const rowEl = (e.target as HTMLElement).closest<HTMLElement>("[data-task-context-id]");
			const rowKey = rowEl?.dataset.taskContextId;
			if (!rowKey) return;
			const task = byRowKey.get(rowKey);
			if (!task) return;
			e.preventDefault();
			setContextMenu({ task, x: e.clientX, y: e.clientY });
		},
		[byRowKey],
	);

	const groupByOptions = useMemo(
		() => [
			{ value: "status", label: "Group by Status" },
			{ value: "assignee", label: "Group by Assignee" },
			...(isCrossProject ? [{ value: "project", label: "Group by Project" }] : []),
		],
		[isCrossProject],
	);

	const viewControls = (
		<>
			<Combobox
				aria-label="Group by"
				value={effectiveGroupBy}
				onValueChange={(value) => setGroupBy(value as typeof groupBy)}
				options={groupByOptions}
				className="w-[155px] text-xs"
			/>
			{(parentTasks.length > 0 || parentFilter !== "all") && (
				<Combobox
					aria-label="Parent"
					searchable
					value={parentFilter}
					onValueChange={setParentFilter}
					options={[
						{ value: "all", label: "All parents" },
						...(parentFilter !== "all" && !parentTasks.some((p) => p.id === parentFilter)
							? [{ value: parentFilter, label: `Subtasks of #${parentFilter}`, supportingText: `#${parentFilter}` }]
							: []),
						...parentTasks.map((parent) => ({
							value: parent.id,
							label: `Subtasks of ${parent.title}`,
							supportingText: `#${parent.id}`,
						})),
					]}
					className="w-[165px] text-xs"
				/>
			)}
		</>
	);

	return (
		<div className="h-full flex flex-col">
			{controlsSlot ? (
				createPortal(viewControls, controlsSlot)
			) : (
				<div className="mb-4 flex flex-wrap items-center justify-end gap-2">{viewControls}</div>
			)}

			{/* Task Groups: the container scrolls, each group pages as its end comes near */}
			{isLegacyCrossProject && crossProjectError && filteredCrossTasks.length === 0 && (
				<PageError
					description={crossProjectError}
					onRetry={() => onCrossProjectRetry?.()}
					className="flex-1"
				/>
			)}
			{!isLegacyCrossProject && keys.some((k) => activeFeeds.column(k).status === "error" && activeFeeds.column(k).items.length === 0) && (
				<PageError
					description={keys.map((k) => activeFeeds.column(k).error).find(Boolean) ?? undefined}
					onRetry={() => keys.forEach((k) => activeFeeds.retry(k))}
					className="flex-1"
				/>
			)}
			<div className="flex-1 min-h-0 overflow-y-auto" onContextMenu={handleGroupedContextMenu}>
				<div className="space-y-8 pr-4">
					{isLegacyCrossProject ? (
						crossProjectLoading && filteredCrossTasks.length === 0 ? (
							<div className="space-y-2">
								<TaskRowSkeleton />
								<TaskRowSkeleton />
								<TaskRowSkeleton />
							</div>
						) : (
							crossGroups.map((group) => (
								<div key={group.key}>
									<h2 className="flex items-baseline gap-2 text-lg font-semibold mb-1">
										<span>{group.label}</span>
										<span className="text-sm font-normal tabular-nums text-muted-foreground">
											{group.items.length}
										</span>
									</h2>
									<div className="border-t border-border/40 pt-2">
										{group.items.map((task) => {
											const rowKey = `${task.projectId}::${task.id}`;
											const isExpanded = expandedTasks.has(rowKey);
											const parentTask = task.parent ? byId.get(task.parent) : null;
											const text = task.description ?? task.descriptionPreview;
											return (
												<div key={rowKey} data-task-context-id={rowKey} className="py-2.5 px-2 -mx-2 rounded-md transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/50">
													<div className="flex items-start gap-3">
														<div className="flex-1 min-w-0">
															<div className="flex items-center gap-2 mb-1 flex-wrap">
																<span className="inline-flex max-w-[120px] shrink-0 items-center truncate rounded-md border border-border/60 bg-muted/45 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
																	{task.projectName}
																</span>
																<button type="button" onClick={() => onTaskClick(task)} className="font-medium text-sm hover:underline text-left">
																	{task.title}
																</button>
																<span className="text-xs text-muted-foreground font-mono tabular-nums">#{task.id}</span>
																<TaskLifecycleBadge state={task.lifecycleState} />
															</div>
															<div className="flex items-center gap-2 flex-wrap">
																<StatusBadge status={task.status} />
																<PriorityBadge priority={task.priority} />
																{task.parent && (
																	<span className="text-xs px-1.5 py-0.5 rounded bg-purple-100/60 text-purple-700 dark:bg-purple-900/20 dark:text-purple-400">
																		↑ #{parentTask?.id ?? task.parent}
																	</span>
																)}
																{(task.acceptanceCriteria ?? []).length > 0 && (
																	<span className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
																		<ClipboardList className="w-3 h-3" />
																		{(task.acceptanceCriteria ?? []).filter((ac) => ac.completed).length}/{(task.acceptanceCriteria ?? []).length}
																	</span>
																)}
															</div>
															{text && (
																<div className="text-sm text-muted-foreground mt-2">
																	<p className={isExpanded ? "" : "line-clamp-2"}>{text}</p>
																	{text.length > 100 && (
																		<button
																			type="button"
																			onClick={(e) => {
																				e.stopPropagation();
																				const next = new Set(expandedTasks);
																				if (isExpanded) next.delete(rowKey);
																				else next.add(rowKey);
																				setExpandedTasks(next);
																			}}
																			className="text-xs text-muted-foreground hover:text-foreground mt-1 font-medium"
																		>
																			{isExpanded ? "Show less" : "Show more"}
																		</button>
																	)}
																</div>
															)}
															{(task.labels ?? []).length > 0 && (
																<div className="mt-2">
																	<LabelList labels={task.labels} maxVisible={3} />
																</div>
															)}
														</div>
														{task.assignee && <span className="text-xs text-muted-foreground font-mono shrink-0 mt-1">{task.assignee}</span>}
													</div>
												</div>
											);
										})}
									</div>
								</div>
							))
						)
					) : groups.map((group) => {
						const col = activeFeeds.column(group.key);
						const n = group.count ?? col.total;
						if (col.status === "ready" && col.items.length === 0 && n === 0) return null;
						return (
							<div key={group.key}>
								<h2 className="flex items-baseline gap-2 text-lg font-semibold mb-1">
									<span>{group.label}</span>
									<span className="text-sm font-normal tabular-nums text-muted-foreground">{n}</span>
								</h2>
								<div className="border-t border-border/40 pt-2">
									{col.items.map((task) => {
										const hubTask = "projectId" in task ? (task as HubTask) : undefined;
										const rowKey = hubTask ? `${hubTask.projectId}::${hubTask.id}` : task.id;
										const isExpanded = expandedTasks.has(rowKey);
										const parentTask = task.parent ? byId.get(task.parent) : null;
										const text = task.description ?? task.descriptionPreview;
										return (
											<div key={rowKey} data-task-context-id={rowKey} className="py-2.5 px-2 -mx-2 rounded-md transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/50">
												<div className="flex items-start gap-3">
													<div className="flex-1 min-w-0">
														<div className="flex items-center gap-2 mb-1 flex-wrap">
															{hubTask?.projectName && (
																<span className="inline-flex max-w-[120px] shrink-0 items-center truncate rounded-md border border-border/60 bg-muted/45 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
																	{hubTask.projectName}
																</span>
															)}
															<button type="button" onClick={() => onTaskClick(task)} className="font-medium text-sm hover:underline text-left">
																{task.title}
															</button>
															<span className="text-xs text-muted-foreground font-mono">#{task.id}</span>
															<TaskLifecycleBadge state={task.lifecycleState} />
														</div>
														<div className="flex items-center gap-2 flex-wrap">
															<StatusBadge status={task.status} />
															<PriorityBadge priority={task.priority} />
															{task.parent && (
																<span className="text-xs px-1.5 py-0.5 rounded bg-purple-100/60 text-purple-700 dark:bg-purple-900/20 dark:text-purple-400">
																	↑ #{parentTask?.id ?? task.parent}
																</span>
															)}
															{task.subtasks && task.subtasks.length > 0 && (
																<span className="text-xs text-muted-foreground">
																	{task.subtasks.length} subtask{task.subtasks.length > 1 ? "s" : ""}
																</span>
															)}
															{(task.acceptanceCriteria ?? []).length > 0 && (
																<span className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
																	<ClipboardList className="w-3 h-3" />
																	{(task.acceptanceCriteria ?? []).filter((ac) => ac.completed).length}/{(task.acceptanceCriteria ?? []).length}
																</span>
															)}
														</div>
														{text && (
															<div className="text-sm text-muted-foreground mt-2">
																<p className={isExpanded ? "" : "line-clamp-2"}>{text}</p>
																{text.length > 100 && (
																	<button
																		type="button"
																		onClick={(e) => {
																			e.stopPropagation();
																			const next = new Set(expandedTasks);
																			if (isExpanded) next.delete(rowKey);
																			else next.add(rowKey);
																			setExpandedTasks(next);
																		}}
																		className="text-xs text-muted-foreground hover:text-foreground mt-1 font-medium"
																	>
																		{isExpanded ? "Show less" : "Show more"}
																	</button>
																)}
															</div>
														)}
														{(task.labels ?? []).length > 0 && (
															<div className="mt-2">
																<LabelList labels={task.labels} maxVisible={3} />
															</div>
														)}
													</div>
													{task.assignee && <span className="text-xs text-muted-foreground font-mono shrink-0 mt-1">{task.assignee}</span>}
												</div>
											</div>
										);
									})}
									<ListTail
										hasMore={col.hasMore}
										busy={col.status === "loadingMore" || col.status === "loading"}
										error={col.error}
										count={col.items.length}
										onMore={() => activeFeeds.loadMore(group.key)}
										onRetry={() => activeFeeds.retry(group.key)}
										skeleton={<TaskRowSkeleton />}
										skeletonCount={col.items.length === 0 ? 3 : 2}
									/>
								</div>
							</div>
						);
					})}
					{total === 0 && (
						<div className="text-center py-12">
							<p className="text-sm text-muted-foreground">No tasks found</p>
						</div>
					)}
				</div>
			</div>
			<TaskContextMenu
				state={contextMenu}
				onClose={() => setContextMenu(null)}
				statuses={availableStatuses}
				assignees={assigneeList}
				onOpen={onTaskClick}
				onPatched={isCrossProject ? undefined : (updated) => feeds.patch(updated)}
				onRemoved={isCrossProject ? undefined : (taskId) => feeds.remove(taskId)}
				onMutated={() => {
					if (isPagedCrossProject) hubFeeds.refresh();
					else if (!isCrossProject) {
						feeds.refresh();
						refreshCounts();
					}
				}}
			/>
		</div>
	);
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Archive, Columns3, FileText } from "lucide-react";
import type { Task } from "@/ui/models/task";
import type { SortRule } from "@/ui/components/ui/knowns/data-table/table-utils";
import { Button } from "@/ui/components/ui/knowns/button";
import { Menu, type MenuItem, type MenuSection } from "@/ui/components/ui/knowns/menu";
import { SegmentedControl } from "@/ui/components/ui/knowns/segmented-control";
import {
	DataTable,
	type DataColumn,
	type Density,
} from "@/ui/components/ui/knowns/data-table/data-table";
import { LabelList, PriorityBadge, TaskStatusIcon } from "@/ui/components/molecules";
import { PageError } from "@/ui/components/templates/PageShell";
import { ListTail } from "@/ui/components/molecules/ListTail";
import { Skeleton } from "@/ui/components/ui/knowns/skeleton";
import { useHubTaskColumns, type HubColumnQuery } from "@/ui/hooks/useHubTaskColumns";
import { useTaskColumns } from "@/ui/hooks/useTaskColumns";
import { useTaskCounts } from "@/ui/hooks/useTaskCounts";
import type { HubTask, HubTaskCountsResponse, TaskFilters } from "@/ui/api/client";
import { sortCrossProjectTasks } from "@/ui/components/organisms/specInspectorHelpers";
import { TaskContextMenu, type TaskContextMenuState } from "@/ui/components/organisms/TaskContextMenu";
import { TaskLifecycleBadge } from "@/ui/components/molecules/TaskLifecycleBadge";
import { useConfig } from "@/ui/contexts/ConfigContext";
import { cn } from "@/ui/lib/utils";
import { getStatusLabel } from "@/ui/utils/colors";
import { navigateTo } from "../../lib/navigation";
import {
	DEFAULT_LIST_HIDDEN_COLUMNS,
	isFixedLayoutColumnSet,
	shouldShowInlineLifecycleBadge,
} from "./listHelpers";

interface TaskListViewProps {
	/** Server-side filters from the page (assignee, lifecycle); search, sort and status are the list's own. */
	filters: TaskFilters;
	/** Reports how many tasks the current filters match, for the page header. */
	onTotal?: (total: number | null) => void;
	onTaskClick: (task: Task | HubTask) => void;
	/** Opens the archive preview for these ids. */
	onArchiveSelected: (ids: string[]) => void;
	/** When supplied, renders aggregated cross-project tasks (legacy unpaged prop). */
	crossProjectTasks?: HubTask[];
	crossProjectLoading?: boolean;
	crossProjectError?: string | null;
	onCrossProjectRetry?: () => void;
	/** Preferred server-paged cross-project query backed by GET /api/hub/tasks?limit=...&cursor=... */
	crossProjectQuery?: HubColumnQuery;
	crossProjectCounts?: HubTaskCountsResponse;
	crossProjectRefreshTrigger?: number;
	/** Optional portal container in the shared filter bar so view controls sit on the same row. */
	controlsSlot?: HTMLDivElement | null;
}

type Grouping = "flat" | "status";

const GROUP_STORAGE_KEY = "knowns.tasks.list.group";
const DENSITY_STORAGE_KEY = "knowns.tasks.list.density";
const DENSITY_PREFIX = "__density__:";
const PRIORITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

const GROUP_OPTIONS = [
	{ value: "flat", label: "Flat" },
	{ value: "status", label: "By status" },
];

const DENSITY_OPTIONS: { value: Density; label: string }[] = [
	{ value: "compact", label: "Compact" },
	{ value: "default", label: "Default" },
	{ value: "comfortable", label: "Roomy" },
];

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
	try {
		const value = localStorage.getItem(key);
		return allowed.includes(value as T) ? (value as T) : fallback;
	} catch {
		return fallback;
	}
}

function writeStored(key: string, value: string) {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Storage disabled: the choice just won't persist.
	}
}

function formatUpdatedAt(value: Date | string) {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return "-";
	return new Intl.DateTimeFormat(undefined, {
		month: "short",
		day: "numeric",
		year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
	}).format(date);
}

function progressOf(task: Task) {
	const criteria = task.acceptanceCriteria ?? [];
	const done = criteria.filter((c) => c.completed).length;
	return { done, total: criteria.length };
}

/** DataTable column id -> the server sort key; columns not listed cannot be sorted server-side. */
const SERVER_SORT: Record<string, string> = {
	id: "id",
	status: "status",
	priority: "priority",
	assignee: "assignee",
	spec: "spec",
	progress: "progress",
	updated: "updated",
};

const DEFAULT_SORT: SortRule[] = [{ id: "updated", desc: true }];
const PAGE = 50;
/** Enough that the table never scrolls inside itself: the list's own container scrolls and pages. */
const NO_INNER_SCROLL = 1_000_000;

function serverSort(rule: SortRule | undefined): string {
	const key = rule ? SERVER_SORT[rule.id] : undefined;
	if (!rule || !key) return "updated-desc";
	return rule.desc ? `${key}-desc` : key;
}

function RowSkeleton() {
	return (
		<div className="flex items-center gap-3 px-4 py-2.5">
			<Skeleton className="h-3 w-24" />
			<Skeleton className="h-4 flex-1" />
			<Skeleton className="h-4 w-20" />
		</div>
	);
}

export function TaskListView({
	filters,
	onTotal,
	onTaskClick,
	onArchiveSelected,
	crossProjectTasks,
	crossProjectLoading = false,
	crossProjectError = null,
	onCrossProjectRetry,
	crossProjectQuery,
	crossProjectCounts,
	crossProjectRefreshTrigger = 0,
	controlsSlot,
}: TaskListViewProps) {
	const { config } = useConfig();
	const isPagedCrossProject = crossProjectQuery !== undefined;
	const isLegacyCrossProject = !isPagedCrossProject && crossProjectTasks !== undefined;
	const isCrossProject = isPagedCrossProject || isLegacyCrossProject;
	const [grouping, setGrouping] = useState<Grouping>(() =>
		readStored(GROUP_STORAGE_KEY, ["flat", "status"] as const, "flat"),
	);
	const [density, setDensity] = useState<Density>(() =>
		readStored(DENSITY_STORAGE_KEY, ["compact", "default", "comfortable"] as const, "default"),
	);
	const [sort, setSort] = useState<SortRule[]>(DEFAULT_SORT);
	const [hidden, setHidden] = useState<Set<string>>(() => new Set(DEFAULT_LIST_HIDDEN_COLUMNS));
	const [selected, setSelected] = useState<string[]>([]);

	const statuses = useMemo(
		() => (config.statuses as string[] | undefined) || ["todo", "in-progress", "in-review", "done", "blocked"],
		[config.statuses],
	);

	// Search, sort, grouping and the page's filters all run on the server; this view only holds the
	// pages it has fetched so far and asks for the next one as the scroll nears the end.
	const baseFilters = filters;
	const visibleStatuses = useMemo(
		() => (baseFilters.status ? statuses.filter((s) => s === baseFilters.status) : statuses),
		[statuses, baseFilters.status],
	);
	const keys = useMemo(() => (grouping === "status" ? visibleStatuses : [""]), [grouping, visibleStatuses]);
	const filtersFor = useCallback(
		(key: string): TaskFilters => (key ? { ...baseFilters, status: key } : baseFilters),
		[baseFilters],
	);
	const sortKey = serverSort(sort[0]);
	const feeds = useTaskColumns({ keys, filtersFor, sort: sortKey, pageSize: PAGE, enabled: !isCrossProject });
	const hubQueryFor = useCallback(
		(key: string): HubColumnQuery => {
			const base = crossProjectQuery ?? {};
			return key ? { ...base, status: key } : base;
		},
		[crossProjectQuery],
	);
	const hubFeeds = useHubTaskColumns({
		keys,
		queryFor: hubQueryFor,
		sort: sortKey,
		pageSize: PAGE,
		enabled: isPagedCrossProject,
		refreshTrigger: crossProjectRefreshTrigger,
	});
	const { counts, refresh: refreshCounts } = useTaskCounts(baseFilters, !isCrossProject);
	const [contextMenu, setContextMenu] = useState<TaskContextMenuState | null>(null);

	const filteredSortedCrossTasks = useMemo<HubTask[]>(() => {
		if (!isLegacyCrossProject || !crossProjectTasks) return [];
		const rule = sort[0] ?? DEFAULT_SORT[0];
		return sortCrossProjectTasks(crossProjectTasks, rule?.id ?? "updated", rule?.desc ?? true, statuses);
	}, [isLegacyCrossProject, crossProjectTasks, sort, statuses]);

	const statusColumnVisible = !hidden.has("status");

	const columns = useMemo<DataColumn<Task & { projectId?: string; projectName?: string }>[]>(
		() => [
			{
				id: "id",
				label: "ID",
				header: "ID",
				accessor: (t) => t.id,
				sortable: true,
				hideable: false,
				width: 120,
				cell: (t) => (
					<span className="inline-block whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
						{t.id}
					</span>
				),
			},
			{
				id: "title",
				label: "Title",
				header: "Title",
				accessor: (t) => t.title,
				hideable: false,
				cell: (t) => (
					<button
						type="button"
						className="flex h-full w-full min-w-0 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
						onClick={(event) => {
							event.stopPropagation();
							onTaskClick(t);
						}}
					>
						{isCrossProject && t.projectName && (
							<span
								data-testid="task-list-project"
								title={t.projectName}
								className="inline-flex max-w-[104px] shrink-0 items-center truncate rounded-md border border-border/60 bg-muted/45 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
							>
								{t.projectName}
							</span>
						)}
						<span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
							{t.title}
						</span>
						{shouldShowInlineLifecycleBadge(t.lifecycleState, statusColumnVisible) && (
							<TaskLifecycleBadge state={t.lifecycleState} />
						)}
					</button>
				),
			},
			{
				id: "status",
				header: "Status",
				accessor: (t) => getStatusLabel(t.status),
				sortable: true,
				width: 124,
				compare: (a, b) => {
					const ia = statuses.indexOf(a.status);
					const ib = statuses.indexOf(b.status);
					return (ia < 0 ? statuses.length : ia) - (ib < 0 ? statuses.length : ib);
				},
				cell: (t) => <TaskStatusIcon status={t.status} showLabel />,
			},
			{
				id: "priority",
				header: "Priority",
				accessor: "priority",
				sortable: true,
				width: 96,
				compare: (a, b) => (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1),
				cell: (t) => <PriorityBadge priority={t.priority} />,
			},
			{
				id: "assignee",
				header: "Assignee",
				accessor: (t) => t.assignee ?? "",
				sortable: true,
				width: 128,
				cell: (t) =>
					t.assignee ? (
						<span className="block truncate text-xs">{t.assignee}</span>
					) : (
						<span className="text-xs text-muted-foreground">Unassigned</span>
					),
			},
			{
				id: "labels",
				header: "Labels",
				accessor: (t) => (t.labels ?? []).join(" "),
				width: 160,
				cell: (t) =>
					(t.labels ?? []).length > 0 ? (
						<LabelList labels={t.labels} maxVisible={2} />
					) : (
						<span className="text-xs text-muted-foreground">-</span>
					),
			},
			{
				id: "spec",
				header: "Spec",
				accessor: (t) => t.spec ?? "",
				sortable: true,
				width: 148,
				cell: (t) =>
					t.spec ? (
						<button
							type="button"
							aria-label={`Open specification ${t.spec.split("/").pop()}`}
							onClick={(event) => {
								event.stopPropagation();
								navigateTo(`/docs/${t.spec}.md`);
							}}
							className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
							title={`@doc/${t.spec}`}
						>
							<FileText className="size-3 shrink-0" />
							<span className="truncate">{t.spec.split("/").pop()}</span>
						</button>
					) : (
						<span className="text-xs text-muted-foreground">-</span>
					),
			},
			{
				id: "progress",
				header: "Progress",
				accessor: (t) => {
					const { done, total } = progressOf(t);
					return total === 0 ? -1 : done / total;
				},
				sortable: true,
				filterable: false,
				searchable: false,
				width: 108,
				cell: (t) => {
					const { done, total } = progressOf(t);
					if (total === 0) return <span className="text-xs text-muted-foreground">-</span>;
					return (
						<div className="flex min-w-[84px] items-center gap-2">
							<div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
								<div className="h-full bg-primary" style={{ width: `${Math.round((done / total) * 100)}%` }} />
							</div>
							<span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
								{done}/{total}
							</span>
						</div>
					);
				},
			},
			{
				id: "updated",
				header: "Updated",
				accessor: (t) => new Date(t.updatedAt).getTime() || 0,
				sortable: true,
				filterable: false,
				searchable: false,
				align: "end",
				width: 96,
				cell: (t) => (
					<span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
						{formatUpdatedAt(t.updatedAt)}
					</span>
				),
			},
		],
		[isCrossProject, onTaskClick, statuses, statusColumnVisible],
	);

	// One shared Display menu (columns + row density) keeps chrome minimal above the table.
	const visibleColumns = useMemo(() => columns.filter((c) => !hidden.has(c.id)), [columns, hidden]);
	const fixedLayout = isFixedLayoutColumnSet(visibleColumns.map((c) => c.id));

	const displayMenuSections = useMemo<MenuSection[]>(() => {
		const columnItems: MenuItem[] = columns
			.filter((c) => c.hideable !== false)
			.map((c) => ({
				id: c.id,
				label: c.label ?? String(c.header),
				kind: "switch" as const,
				checked: !hidden.has(c.id),
				textValue: c.label ?? String(c.header),
			}));

		const densityItems: MenuItem[] = DENSITY_OPTIONS.map((opt) => ({
			id: `${DENSITY_PREFIX}${opt.value}`,
			label: opt.label,
			kind: "radio" as const,
			checked: density === opt.value,
			keepOpen: true,
		}));

		return [
			{ id: "columns", label: "Columns", items: columnItems },
			{ id: "density", label: "Row density", items: densityItems },
		];
	}, [columns, hidden, density]);

	const activeFeeds = isPagedCrossProject ? hubFeeds : feeds;
	const all = isLegacyCrossProject ? filteredSortedCrossTasks : activeFeeds.all;
	const total = isLegacyCrossProject
		? filteredSortedCrossTasks.length
		: isPagedCrossProject
			? (crossProjectCounts?.total ?? null)
			: (counts?.total ?? null);
	// "Empty" is only claimed when the lists themselves answered and hold nothing: a lagging count or a
	// loading list must never replace rows with the empty state.
	const answered = isLegacyCrossProject
		? !crossProjectLoading
		: keys.every((k) => activeFeeds.column(k).status === "ready");
	const emptyTotal = all.length > 0 ? all.length : answered ? (total ?? null) : null;
	const failed = isLegacyCrossProject
		? Boolean(crossProjectError && all.length === 0)
		: keys.some((k) => activeFeeds.column(k).status === "error" && activeFeeds.column(k).items.length === 0);
	// A failed first page is not an empty project: report "unknown" so the page shows the error, not "No Tasks yet".
	useEffect(() => onTotal?.(failed || filters.query ? null : emptyTotal), [emptyTotal, failed, filters.query, onTotal]);

	// Keep the selection to Tasks that still exist (archived rows leave the list).
	const settled = isCrossProject ? true : keys.every((k) => feeds.column(k).status === "ready");
	useEffect(() => {
		if (!settled || isCrossProject) return;
		const ids = new Set(all.map((t) => t.id));
		setSelected((current) => {
			const next = current.filter((id) => ids.has(id));
			return next.length === current.length ? current : next;
		});
	}, [all, settled, isCrossProject]);

	const onSortChange = useCallback((rules: SortRule[]) => {
		// One server sort at a time: the newest rule wins, and an unsupported column is ignored.
		const last = rules[rules.length - 1];
		if (!last) setSort(DEFAULT_SORT);
		else if (SERVER_SORT[last.id]) setSort([last]);
	}, []);

	const changeGrouping = useCallback((value: string) => {
		const next = value === "status" ? "status" : "flat";
		setGrouping(next);
		writeStored(GROUP_STORAGE_KEY, next);
	}, []);

	const changeDensity = useCallback((value: Density) => {
		setDensity(value);
		writeStored(DENSITY_STORAGE_KEY, value);
	}, []);

	const getRowId = useCallback(
		(t: Task & { projectId?: string }) => (isCrossProject && t.projectId ? `${t.projectId}::${t.id}` : t.id),
		[isCrossProject],
	);
	const rowById = useMemo(() => {
		const list: Array<Task | HubTask> = isLegacyCrossProject
			? filteredSortedCrossTasks
			: isPagedCrossProject
				? hubFeeds.all
				: feeds.all;
		return new Map<string, Task | HubTask>(list.map((t) => [getRowId(t), t]));
	}, [isLegacyCrossProject, filteredSortedCrossTasks, isPagedCrossProject, hubFeeds.all, feeds.all, getRowId]);
	const assigneeList = useMemo(() => {
		const by = isCrossProject ? (crossProjectCounts?.byAssignee ?? {}) : (counts?.byAssignee ?? {});
		return Object.keys(by).filter(Boolean);
	}, [isCrossProject, crossProjectCounts?.byAssignee, counts?.byAssignee]);
	const handleListContextMenu = useCallback(
		(e: React.MouseEvent<HTMLDivElement>) => {
			const rowEl = (e.target as HTMLElement).closest<HTMLElement>("tr[data-row-id]");
			const rowId = rowEl?.dataset.rowId;
			if (!rowId) return;
			const task = rowById.get(rowId);
			if (!task) return;
			e.preventDefault();
			setContextMenu({ task, x: e.clientX, y: e.clientY });
		},
		[rowById],
	);
	const empty = (
		<span>
			{Object.keys(filters).length > 0
				? "No Tasks match the current filters."
				: "No Tasks yet."}
		</span>
	);

	// Crisp table geometry:
	// - Flat view hides DataTable's redundant "N rows" bar so there is no stacked header chrome.
	// - Default column set uses table-fixed so Title flexes cleanly and Priority/Updated never clip.
	// - Row cells get calm px-3 padding and crisp py-2.5 rhythm.
	const rowPadClass =
		density === "compact"
			? "[&_tbody_td]:py-1.5"
			: density === "comfortable"
				? "[&_tbody_td]:py-3"
				: "[&_tbody_td]:py-2.5";
	const sharedTableClass = cn(
		"[&_thead_th]:h-9! [&_thead_th]:px-3 [&_tbody_td]:px-3",
		rowPadClass,
		fixedLayout
			? "[&_table]:w-full [&_table]:table-fixed [&_td]:overflow-hidden [&_th]:overflow-hidden"
			: "[&_table]:min-w-[920px]",
	);
	const flatTableClass = cn(
		sharedTableClass,
		"[&>div:first-child]:hidden [&>div:nth-child(2)]:rounded-2xl [&>div:nth-child(2)]:border-t-0",
	);
	const groupedTableClass = cn(
		sharedTableClass,
		"[&>div:first-child]:px-3.5 [&>div:first-child]:py-2.5",
	);

	const viewControls = (
		<>
			{!isCrossProject && selected.length > 0 && (
				<Button
					size="sm"
					variant="secondary"
					icon={<Archive className="size-3.5" />}
					onClick={() => onArchiveSelected(selected)}
				>
					Archive {selected.length} selected
				</Button>
			)}
			<SegmentedControl
				size="sm"
				aria-label="Group Tasks"
				options={GROUP_OPTIONS}
				value={grouping}
				onValueChange={changeGrouping}
			/>
			<Menu
				aria-label="Columns and display"
				align="end"
				items={displayMenuSections}
				onSelect={(item) => {
					if (item.id.startsWith(DENSITY_PREFIX)) {
						changeDensity(item.id.slice(DENSITY_PREFIX.length) as Density);
						return;
					}
					setHidden((current) => {
						const next = new Set(current);
						if (next.has(item.id)) next.delete(item.id);
						else next.add(item.id);
						return next;
					});
				}}
				trigger={
					<Button size="sm" variant="secondary" icon={<Columns3 className="size-3.5" />}>
						Columns
					</Button>
				}
			/>
		</>
	);

	return (
		<div className="flex h-full min-h-0 flex-col gap-2.5" data-testid="task-list-view">
			{controlsSlot ? (
				createPortal(viewControls, controlsSlot)
			) : (
				<div className="flex flex-wrap items-center justify-end gap-2">{viewControls}</div>
			)}

			<div
				className="min-h-0 flex-1 overflow-auto"
				onContextMenu={handleListContextMenu}
				aria-busy={
					isLegacyCrossProject
						? crossProjectLoading
						: keys.some((k) => activeFeeds.column(k).status === "loading" || activeFeeds.column(k).status === "loadingMore")
				}
			>
				{isLegacyCrossProject ? (
					crossProjectError && filteredSortedCrossTasks.length === 0 ? (
						<PageError
							description={crossProjectError}
							onRetry={() => onCrossProjectRetry?.()}
							className="flex-1"
						/>
					) : grouping === "flat" ? (
						<DataTable
							aria-label="Tasks"
							rows={filteredSortedCrossTasks}
							columns={visibleColumns}
							getRowId={getRowId}
							sort={sort}
							onSortChange={onSortChange}
							selectable={false}
							search={false}
							controls={false}
							pageSize={false}
							maxHeight={filteredSortedCrossTasks.length > 200 ? 640 : NO_INNER_SCROLL}
							density={density}
							onRowClick={onTaskClick}
							loading={crossProjectLoading && filteredSortedCrossTasks.length === 0}
							empty={crossProjectLoading ? <span>Loading Tasks</span> : empty}
							className={flatTableClass}
						/>
					) : (
						<div className="flex flex-col gap-3">
							{statuses.map((status) => {
								const rows = filteredSortedCrossTasks.filter((t) => t.status === status);
								if (!crossProjectLoading && rows.length === 0) return null;
								return (
									<div key={status} className="max-h-[420px] overflow-y-auto rounded-2xl">
										<DataTable
											title={`${getStatusLabel(status)} (${rows.length})`}
											titleAs="h3"
											rows={rows}
											columns={visibleColumns}
											getRowId={getRowId}
											sort={sort}
											onSortChange={onSortChange}
											selectable={false}
											search={false}
											controls={false}
											pageSize={false}
											maxHeight={rows.length > 200 ? 380 : NO_INNER_SCROLL}
											density={density}
											onRowClick={onTaskClick}
											className={groupedTableClass}
										/>
									</div>
								);
							})}
						</div>
					)
				) : grouping === "flat" ? (
					(() => {
						const col = activeFeeds.column("");
						if (col.status === "error" && col.items.length === 0) {
							return (
								<PageError
									description={col.error ?? undefined}
									onRetry={() => activeFeeds.retry("")}
									className="flex-1"
								/>
							);
						}
						return (
							<>
								<DataTable
									aria-label="Tasks"
									rows={col.items}
									columns={visibleColumns}
									getRowId={getRowId}
									sort={sort}
									onSortChange={onSortChange}
									selectable={!isPagedCrossProject}
									selected={isPagedCrossProject ? undefined : selected}
									onSelectedChange={isPagedCrossProject ? undefined : setSelected}
									search={false}
									controls={false}
									pageSize={false}
									maxHeight={NO_INNER_SCROLL}
									density={density}
									onRowClick={onTaskClick}
									loading={col.status === "loading" && col.items.length === 0}
									empty={col.status === "loading" ? <span>Loading Tasks</span> : empty}
									className={flatTableClass}
								/>
								<ListTail
									hasMore={col.hasMore}
									busy={col.status === "loadingMore" || (col.status === "loading" && col.items.length > 0)}
									error={col.error}
									count={col.items.length}
									onMore={() => activeFeeds.loadMore("")}
									onRetry={() => activeFeeds.retry("")}
									skeleton={<RowSkeleton />}
									skeletonCount={3}
								/>
							</>
						);
					})()
				) : keys.some((k) => activeFeeds.column(k).status === "error" && activeFeeds.column(k).items.length === 0) ? (
					<PageError
						description={keys.map((k) => activeFeeds.column(k).error).find(Boolean) ?? undefined}
						onRetry={() => keys.forEach((k) => activeFeeds.retry(k))}
						className="flex-1"
					/>
				) : (
					<div className="flex flex-col gap-3">
						{keys.map((status) => {
							const col = activeFeeds.column(status);
							const n = isPagedCrossProject
								? (crossProjectCounts?.byStatus[status] ?? col.total)
								: (counts?.byStatus[status] ?? col.total);
							// An empty status stays out of the way once it has answered.
							if (col.status === "ready" && col.items.length === 0 && n === 0) return null;
							return (
								<div key={status} className="max-h-[420px] overflow-y-auto rounded-2xl">
									<DataTable
										title={`${getStatusLabel(status)} (${n})`}
										titleAs="h3"
										rows={col.items}
										columns={visibleColumns}
										getRowId={getRowId}
										sort={sort}
										onSortChange={onSortChange}
										selectable={!isPagedCrossProject}
										selected={isPagedCrossProject ? undefined : selected}
										onSelectedChange={isPagedCrossProject ? undefined : setSelected}
										search={false}
										controls={false}
										pageSize={false}
										maxHeight={NO_INNER_SCROLL}
										density={density}
										onRowClick={onTaskClick}
										className={groupedTableClass}
									/>
									<ListTail
										hasMore={col.hasMore}
										busy={col.status === "loadingMore" || col.status === "loading"}
										error={col.error}
										count={col.items.length}
										onMore={() => activeFeeds.loadMore(status)}
										onRetry={() => activeFeeds.retry(status)}
										skeleton={<RowSkeleton />}
										skeletonCount={col.items.length === 0 ? 4 : 2}
									/>
								</div>
							);
						})}
					</div>
				)}
			</div>
			<TaskContextMenu
				state={contextMenu}
				onClose={() => setContextMenu(null)}
				statuses={statuses}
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

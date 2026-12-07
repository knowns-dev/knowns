import { useCallback, useEffect, useMemo, useState } from "react";
import { Archive, Columns3, FileText, Search } from "lucide-react";
import type { Task } from "@/ui/models/task";
import type { SortRule } from "@/ui/components/ui/knowns/data-table/table-utils";
import { Button } from "@/ui/components/ui/knowns/button";
import { Input } from "@/ui/components/ui/knowns/input";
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
import { useTaskColumns } from "@/ui/hooks/useTaskColumns";
import { useTaskCounts } from "@/ui/hooks/useTaskCounts";
import { useDebouncedValue } from "@/ui/hooks/useDebouncedValue";
import type { HubTask, TaskFilters } from "@/ui/api/client";
import { sortCrossProjectTasks } from "@/ui/components/organisms/specInspectorHelpers";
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
	/** When supplied, renders aggregated cross-project tasks with subtle project badges. */
	crossProjectTasks?: HubTask[];
	crossProjectLoading?: boolean;
	crossProjectError?: string | null;
	onCrossProjectRetry?: () => void;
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
}: TaskListViewProps) {
	const { config } = useConfig();
	const isCrossProject = crossProjectTasks !== undefined;
	const [grouping, setGrouping] = useState<Grouping>(() =>
		readStored(GROUP_STORAGE_KEY, ["flat", "status"] as const, "flat"),
	);
	const [density, setDensity] = useState<Density>(() =>
		readStored(DENSITY_STORAGE_KEY, ["compact", "default", "comfortable"] as const, "default"),
	);
	const [query, setQuery] = useState("");
	const searchTerm = useDebouncedValue(query.trim(), 250);
	const [sort, setSort] = useState<SortRule[]>(DEFAULT_SORT);
	const [hidden, setHidden] = useState<Set<string>>(() => new Set(DEFAULT_LIST_HIDDEN_COLUMNS));
	const [selected, setSelected] = useState<string[]>([]);

	const statuses = useMemo(
		() => (config.statuses as string[] | undefined) || ["todo", "in-progress", "in-review", "done", "blocked"],
		[config.statuses],
	);

	// Search, sort, grouping and the page's filters all run on the server; this view only holds the
	// pages it has fetched so far and asks for the next one as the scroll nears the end.
	const baseFilters = useMemo<TaskFilters>(
		() => ({ ...filters, ...(searchTerm ? { query: searchTerm } : {}) }),
		[filters, searchTerm],
	);
	const keys = useMemo(() => (grouping === "status" ? statuses : [""]), [grouping, statuses]);
	const filtersFor = useCallback(
		(key: string): TaskFilters => (key ? { ...baseFilters, status: key } : baseFilters),
		[baseFilters],
	);
	const sortKey = serverSort(sort[0]);
	const feeds = useTaskColumns({ keys, filtersFor, sort: sortKey, pageSize: PAGE, enabled: !isCrossProject });
	const { counts } = useTaskCounts(baseFilters, !isCrossProject);

	const filteredSortedCrossTasks = useMemo<HubTask[]>(() => {
		if (!crossProjectTasks) return [];
		const needle = searchTerm.toLowerCase();
		const matching = needle
			? crossProjectTasks.filter(
					(t) =>
						t.id.toLowerCase().includes(needle) ||
						t.title.toLowerCase().includes(needle) ||
						t.projectName.toLowerCase().includes(needle) ||
						(t.assignee ?? "").toLowerCase().includes(needle) ||
						(t.labels ?? []).some((label) => label.toLowerCase().includes(needle)),
				)
			: crossProjectTasks;
		const rule = sort[0] ?? DEFAULT_SORT[0];
		return sortCrossProjectTasks(matching, rule?.id ?? "updated", rule?.desc ?? true, statuses);
	}, [crossProjectTasks, searchTerm, sort, statuses]);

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

	const all = isCrossProject ? filteredSortedCrossTasks : feeds.all;
	const total = isCrossProject ? filteredSortedCrossTasks.length : (counts?.total ?? null);
	// "Empty" is only claimed when the lists themselves answered and hold nothing: a lagging count or a
	// loading list must never replace rows with the empty state.
	const answered = isCrossProject ? !crossProjectLoading : keys.every((k) => feeds.column(k).status === "ready");
	const emptyTotal = all.length > 0 ? all.length : answered ? (total ?? null) : null;
	const failed = isCrossProject
		? Boolean(crossProjectError && all.length === 0)
		: keys.some((k) => feeds.column(k).status === "error" && feeds.column(k).items.length === 0);
	// A failed first page is not an empty project: report "unknown" so the page shows the error, not "No Tasks yet".
	useEffect(() => onTotal?.(failed || searchTerm ? null : emptyTotal), [emptyTotal, failed, searchTerm, onTotal]);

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
	const empty = (
		<span>
			{searchTerm || Object.keys(filters).length > 0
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

	return (
		<div className="flex h-full min-h-0 flex-col gap-2.5" data-testid="task-list-view">
			<div className="flex flex-wrap items-center gap-2">
				<span className="w-full max-w-full sm:w-64">
					<Input
						size="sm"
						type="search"
						icon={<Search className="size-3.5" />}
						placeholder="Search Tasks"
						aria-label="Search Tasks"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</span>
				<span className="flex-1" />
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
			</div>

			<div
				className="min-h-0 flex-1 overflow-auto"
				aria-busy={
					isCrossProject
						? crossProjectLoading
						: keys.some((k) => feeds.column(k).status === "loading" || feeds.column(k).status === "loadingMore")
				}
			>
				{isCrossProject ? (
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
							maxHeight={NO_INNER_SCROLL}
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
											maxHeight={NO_INNER_SCROLL}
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
						const col = feeds.column("");
						if (col.status === "error" && col.items.length === 0) {
							return (
								<PageError
									description={col.error ?? undefined}
									onRetry={() => feeds.retry("")}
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
									selectable
									selected={selected}
									onSelectedChange={setSelected}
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
									onMore={() => feeds.loadMore("")}
									onRetry={() => feeds.retry("")}
									skeleton={<RowSkeleton />}
									skeletonCount={3}
								/>
							</>
						);
					})()
				) : keys.some((k) => feeds.column(k).status === "error" && feeds.column(k).items.length === 0) ? (
					<PageError
						description={keys.map((k) => feeds.column(k).error).find(Boolean) ?? undefined}
						onRetry={() => keys.forEach((k) => feeds.retry(k))}
						className="flex-1"
					/>
				) : (
					<div className="flex flex-col gap-3">
						{keys.map((status) => {
							const col = feeds.column(status);
							const n = counts?.byStatus[status] ?? col.total;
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
										selectable
										selected={selected}
										onSelectedChange={setSelected}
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
										onMore={() => feeds.loadMore(status)}
										onRetry={() => feeds.retry(status)}
										skeleton={<RowSkeleton />}
										skeletonCount={col.items.length === 0 ? 4 : 2}
									/>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

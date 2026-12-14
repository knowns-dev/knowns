// The Tasks board, on Knowns UI's KanbanBoard: keyboard and touch drag that saves status and order,
// swimlanes per assignee that reassign, quick add, canonical 5-status columns, and compact 3-row cards.
import { useCallback, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Columns3 } from "lucide-react";
import type { Task, TaskStatus } from "@/ui/models/task";
import { cn } from "@/ui/lib/utils";
import { PageError } from "@/ui/components/templates/PageShell";
import { CardSkeleton, ListTail } from "../molecules/ListTail";
import { useHubTaskColumns, type HubColumnQuery } from "../../hooks/useHubTaskColumns";
import { useTaskColumns } from "../../hooks/useTaskColumns";
import { useTaskCounts } from "../../hooks/useTaskCounts";
import type { HubTask, HubTaskCountsResponse, TaskFilters } from "../../api/client";
import { api } from "../../api/client";
import { useConfig } from "../../contexts/ConfigContext";
import { useHubOptional } from "../../contexts/HubContext";
import { DEFAULT_STATUS_COLORS, type ColorName } from "../../utils/colors";
import { toast } from "../ui/sonner";
import { useIsMobile } from "../../hooks/useMobile";
import { Button } from "../ui/button";
import { Menu, type MenuItem, type MenuSection } from "../ui/knowns/menu";
import { SegmentedControl } from "../ui/knowns/segmented-control";
import { KanbanBoard } from "../ui/knowns/kanban/kanban-board";
import type {
	KanbanCard,
	KanbanColumn,
	KanbanMove,
	KanbanPerson,
} from "../ui/knowns/kanban/types";
import {
	CANONICAL_BOARD_STATUSES,
	columnLabel,
	computeMinimalBoardOrders,
	resolveBoardColumns,
	toggleBoardColumn,
} from "./boardHelpers";
import { TaskCard } from "./TaskCard";
import { TaskContextMenu, type TaskContextMenuState } from "./TaskContextMenu";
import { TaskStatusIcon } from "../atoms/TaskStatusIcon";

type Tone = NonNullable<KanbanColumn["tone"]>;

const TONE_BY_COLOR: Partial<Record<ColorName, Tone>> = {
	gray: "neutral",
	blue: "info",
	green: "success",
	yellow: "warning",
	orange: "warning",
	red: "danger",
	purple: "accent",
};

function toKanbanCard(task: Task, cardId?: string): KanbanCard {
	return {
		id: cardId ?? task.id,
		column: task.status,
		title: task.title,
		key: task.id,
		...(task.assignee ? { assignee: task.assignee } : {}),
		...(task.status === "blocked"
			? { state: "blocked" as const }
			: task.workedBy?.active
				? { state: "busy" as const }
				: {}),
	};
}

function crossProjectCardId(task: HubTask): string {
	return `${task.projectId}::${task.id}`;
}

/**
 * Board canvas rules:
 * - Full-height single-lane board: stretches every column 100% down to the bottom padding rail
 *   (including empty columns) with each column's card list scrolling cleanly inside.
 * - Assignee swimlane mode (no [data-lane="__all"]) keeps standard vertical board scrolling.
 * - Empty column hover/focus create card (aligned with knowns-team KT-29):
 *   collapses empty list height so the dashed Add card button sits cleanly at the top on hover/focus.
 */
const BOARD_CANVAS_CLASS = cn(
	"flex h-full min-h-0 flex-1 flex-col overflow-hidden",
	"[&>section>header]:shrink-0 [&>section>header]:pb-2",
	// Single-lane [data-lane="__all"] height & per-column scroll rules live in index.css
	// so Tailwind never rewrites "__all" underscores into spaces.
	// Use O(1) data-empty / data-has-slot attributes instead of :has() so moving a drag slot
	// across columns with hundreds of cards triggers zero descendant selector scans.
	"[&_[data-kb-list]]:gap-2.5",
	"[&_[data-kb-list][data-empty]]:min-h-0",
	"[&_[data-kb-cell][data-empty]>[data-kb-list]+div]:mt-0",
	"[@media(hover:hover)]:[&_[data-kb-cell]>button]:opacity-0",
	"[&_[data-kb-cell]:not([data-has-slot]):hover>button]:opacity-100",
	"[&_[data-kb-cell]:not([data-has-slot]):focus-within>button]:opacity-100",
	"[&_[data-kb-cell]>button:focus-visible]:opacity-100",
	"[&_[data-kb-cell][data-has-slot]>button]:pointer-events-none",
	"[&_[data-kb-cell][data-has-slot]>button]:opacity-0",
	"[&_[data-kb-cell]>button]:transition-[opacity,background-color,border-color,color,box-shadow,scale]",
	"[&_[data-kb-cell]>button]:duration-(--kn-dur)",
	"[&_[data-kb-cell]>button]:ease-(--kn-ease-out)",
	"motion-reduce:[&_[data-kb-cell]>button]:transition-none",
	"[&_[data-kb-cell][data-empty]>button]:mt-0",
	"[&_[data-kb-cell][data-empty]>button]:h-20",
	"[&_[data-kb-cell][data-empty]>button]:justify-center!",
	"[&_[data-kb-cell][data-empty]>button]:px-3!",
	"[&_[data-kb-cell][data-empty]>button]:gap-1.5",
	"[&_[data-kb-cell][data-empty]>button]:rounded-lg",
	"[&_[data-kb-cell][data-empty]>button]:border",
	"[&_[data-kb-cell][data-empty]>button]:border-dashed",
	"[&_[data-kb-cell][data-empty]>button]:border-[color:color-mix(in_srgb,var(--foreground)_16%,transparent)]",
	"[&_[data-kb-cell][data-empty]>button]:bg-[color-mix(in_srgb,var(--card)_72%,transparent)]",
	"dark:[&_[data-kb-cell][data-empty]>button]:bg-[color-mix(in_srgb,var(--card)_55%,transparent)]",
	"[&_[data-kb-cell][data-empty]>button]:text-[13px]",
	"[&_[data-kb-cell][data-empty]>button]:font-medium",
	"[&_[data-kb-cell][data-empty]>button]:text-muted-foreground",
	"[&_[data-kb-cell][data-empty]>button_svg]:size-3.5",
	"[&_[data-kb-cell][data-empty]>button:hover]:border-[color:color-mix(in_srgb,var(--foreground)_28%,transparent)]",
	"[&_[data-kb-cell][data-empty]>button:hover]:bg-card",
	"dark:[&_[data-kb-cell][data-empty]>button:hover]:bg-[color-mix(in_srgb,var(--muted)_42%,var(--card))]",
	"[&_[data-kb-cell][data-empty]>button:hover]:text-foreground",
	"[&_[data-kb-cell][data-empty]>button:hover]:shadow-[0_1px_2px_rgb(0_0_0/0.05)]",
	"[&_[data-kb-cell][data-empty]>button:focus-visible]:border-[color:color-mix(in_srgb,var(--foreground)_28%,transparent)]",
	"[&_[data-kb-cell][data-empty]>button:focus-visible]:bg-card",
	"dark:[&_[data-kb-cell][data-empty]>button:focus-visible]:bg-[color-mix(in_srgb,var(--muted)_42%,var(--card))]",
	"[&_[data-kb-cell][data-empty]>button:focus-visible]:text-foreground",
);

/** Cards a column asks for per page; the next page loads as its scroll nears the end. */
const COLUMN_PAGE = 20;
const RESET_COLUMNS_ID = "__reset_canonical_columns__";

interface BoardProps {
	/** Server-side filters shared by every column (the assignee picker); status is the column's. */
	filters?: TaskFilters;
	onTaskClick: (task: Task | HubTask) => void;
	/** Called when a local change (a created card or cross-project move) makes the rest of the page worth refreshing. */
	onChanged?: () => void;
	/** When supplied, renders aggregated cross-project tasks (legacy unpaged prop). */
	crossProjectTasks?: HubTask[];
	crossProjectLoading?: boolean;
	crossProjectError?: string | null;
	onCrossProjectRetry?: () => void;
	/** Preferred server-paged cross-project query backed by GET /api/hub/tasks?limit=...&cursor=... */
	crossProjectQuery?: HubColumnQuery;
	crossProjectCounts?: HubTaskCountsResponse;
	crossProjectRefreshTrigger?: number;
	/** Optional portal container in the shared filter bar so board controls sit on the same row. */
	controlsSlot?: HTMLDivElement | null;
}

const NO_FILTERS: TaskFilters = {};

export default function Board({
	filters = NO_FILTERS,
	onTaskClick,
	onChanged,
	crossProjectTasks,
	crossProjectLoading = false,
	crossProjectError = null,
	onCrossProjectRetry,
	crossProjectQuery,
	crossProjectCounts,
	crossProjectRefreshTrigger = 0,
	controlsSlot,
}: BoardProps) {
	const { config, updateConfig } = useConfig();
	const hub = useHubOptional();
	const isMobile = useIsMobile();
	const [columnsMenuOpen, setColumnsMenuOpen] = useState(false);
	const [groupBy, setGroupBy] = useState<"status" | "assignee">("status");
	const [contextMenu, setContextMenu] = useState<TaskContextMenuState | null>(null);
	const isPagedCrossProject = crossProjectQuery !== undefined;
	const isLegacyCrossProject = !isPagedCrossProject && crossProjectTasks !== undefined;
	const isCrossProject = isPagedCrossProject || isLegacyCrossProject;
	const projectScopedEnabled = !isCrossProject && (!hub || Boolean(hub.activeProjectId));

	const { counts, refresh: refreshCounts } = useTaskCounts(filters, projectScopedEnabled);
	// Optimistic status/assignee overrides while cross-project updates are in flight.
	const [optimisticOverrides, setOptimisticOverrides] = useState<
		Record<string, { status?: TaskStatus; assignee?: string }>
	>({});

	const legacyStatusCounts = useMemo(() => {
		if (!isLegacyCrossProject || !crossProjectTasks) return undefined;
		const map: Record<string, number> = {};
		for (const task of crossProjectTasks) {
			const override = optimisticOverrides[crossProjectCardId(task)];
			const status = override?.status ?? task.status;
			map[status] = (map[status] ?? 0) + 1;
		}
		return map;
	}, [isLegacyCrossProject, crossProjectTasks, optimisticOverrides]);
	const crossProjectStatusCounts = isPagedCrossProject
		? crossProjectCounts?.byStatus
		: legacyStatusCounts;
	const resolved = useMemo(
		() =>
			resolveBoardColumns({
				configStatuses: config?.statuses,
				savedVisibleColumns: config?.visibleColumns,
				statusCounts: isCrossProject ? crossProjectStatusCounts : counts?.byStatus,
			}),
		[config?.statuses, config?.visibleColumns, isCrossProject, crossProjectStatusCounts, counts?.byStatus],
	);
	const {
		canonicalStatuses,
		extraStatuses,
		allStatuses,
		visibleStatuses,
		hiddenExtraWithTasks,
		isDefaultColumns,
	} = resolved;
	const visibleSet = useMemo(() => new Set<string>(visibleStatuses), [visibleStatuses]);

	// Each visible column is its own server-paged list in the user's manual order (sort=board).
	const filtersFor = useCallback((status: string): TaskFilters => ({ ...filters, status }), [filters]);
	const feeds = useTaskColumns({
		keys: visibleStatuses,
		filtersFor,
		sort: "board",
		pageSize: COLUMN_PAGE,
		enabled: projectScopedEnabled,
	});
	const hubQueryFor = useCallback(
		(status: string): HubColumnQuery => ({ ...(crossProjectQuery ?? {}), status }),
		[crossProjectQuery],
	);
	const hubFeeds = useHubTaskColumns({
		keys: visibleStatuses,
		queryFor: hubQueryFor,
		sort: "board",
		pageSize: COLUMN_PAGE,
		enabled: isPagedCrossProject,
		refreshTrigger: crossProjectRefreshTrigger,
	});

	const rawCrossTasks = isPagedCrossProject ? hubFeeds.all : (crossProjectTasks ?? []);
	const effectiveCrossTasks = useMemo<HubTask[]>(() => {
		if (!isCrossProject) return [];
		if (Object.keys(optimisticOverrides).length === 0) return rawCrossTasks;
		return rawCrossTasks.map((task) => {
			const override = optimisticOverrides[crossProjectCardId(task)];
			return override ? { ...task, ...override } : task;
		});
	}, [isCrossProject, rawCrossTasks, optimisticOverrides]);

	const persistVisibleColumns = useCallback(
		(next: TaskStatus[]) => {
			updateConfig({ visibleColumns: next }).catch((err: unknown) =>
				toast.error("Failed to save columns", {
					description: err instanceof Error ? err.message : String(err),
				}),
			);
		},
		[updateConfig],
	);

	const toggleColumn = useCallback(
		(status: TaskStatus) => {
			const next = toggleBoardColumn({
				currentVisible: visibleStatuses,
				status,
				allStatuses,
			});
			if (!next) return;
			persistVisibleColumns(next);
		},
		[visibleStatuses, allStatuses, persistVisibleColumns],
	);

	const countFor = useCallback(
		(status: string) =>
			isCrossProject
				? (crossProjectStatusCounts?.[status] ?? (isPagedCrossProject && visibleSet.has(status) ? hubFeeds.column(status).total : 0))
				: (counts?.byStatus[status] ?? (visibleSet.has(status) ? feeds.column(status).total : 0)),
		[isCrossProject, isPagedCrossProject, crossProjectStatusCounts, hubFeeds, counts, feeds, visibleSet],
	);

	const columnMenuSections = useMemo<MenuSection[]>(() => {
		const toItem = (status: TaskStatus): MenuItem => {
			const checked = visibleSet.has(status);
			return {
				id: status,
				label: columnLabel(status),
				kind: "checkbox",
				checked,
				disabled: checked && visibleStatuses.length === 1,
				trailing: (
					<span className="text-[11.5px] tabular-nums text-muted-foreground">
						{countFor(status)}
					</span>
				),
			};
		};

		const sections: MenuSection[] = [
			{
				id: "canonical",
				label: "Workflow columns",
				items: canonicalStatuses.map(toItem),
			},
		];

		if (extraStatuses.length > 0) {
			sections.push({
				id: "extra",
				label: "Other statuses",
				items: extraStatuses.map(toItem),
			});
		}

		if (!isDefaultColumns) {
			sections.push({
				id: "reset",
				items: [
					{
						id: RESET_COLUMNS_ID,
						label: "Reset to default 5",
						keepOpen: false,
					},
				],
			});
		}

		return sections;
	}, [canonicalStatuses, extraStatuses, visibleSet, visibleStatuses.length, countFor, isDefaultColumns]);

	const columnControls = (
		<div className="flex items-center gap-1.5">
			{hiddenExtraWithTasks.length > 0 && (
				<button
					type="button"
					onClick={() => setColumnsMenuOpen(true)}
					title={hiddenExtraWithTasks.map((entry) => `${entry.label} (${entry.count})`).join(", ")}
					className="inline-flex h-7 items-center rounded-md border border-border/70 bg-muted/40 px-2 text-[12px] font-medium tabular-nums text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
				>
					+{hiddenExtraWithTasks.length} more {hiddenExtraWithTasks.length === 1 ? "status" : "statuses"}
				</button>
			)}
			<Menu
				aria-label="Board columns"
				align="end"
				open={columnsMenuOpen}
				onOpenChange={setColumnsMenuOpen}
				items={columnMenuSections}
				onSelect={(item) => {
					if (item.id === RESET_COLUMNS_ID) {
						persistVisibleColumns([...CANONICAL_BOARD_STATUSES]);
						return;
					}
					toggleColumn(item.id);
				}}
				trigger={
					<Button
						type="button"
						variant="outline"
						size="sm"
						aria-label="Columns"
						className="h-7 gap-1.5 px-2.5 text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
					>
						<Columns3 className="size-3.5" aria-hidden="true" />
						<span>Columns</span>
					</Button>
				}
			/>
		</div>
	);

	const statusColors = (config?.statusColors as Record<string, ColorName>) || DEFAULT_STATUS_COLORS;

	const columns: KanbanColumn[] = useMemo(
		() =>
			visibleStatuses.map((status) => ({
				id: status,
				title: columnLabel(status),
				icon: <TaskStatusIcon status={status} className="size-3.5" />,
				tone: TONE_BY_COLOR[statusColors[status] ?? "gray"] ?? "neutral",
			})),
		[visibleStatuses, statusColors],
	);

	const loadedTasks: Array<Task | HubTask> = isCrossProject ? effectiveCrossTasks : feeds.all;
	const taskByCardId = useMemo(() => {
		if (isCrossProject) {
			return new Map<string, Task | HubTask>(
				effectiveCrossTasks.map((task) => [crossProjectCardId(task), task]),
			);
		}
		return new Map<string, Task | HubTask>(feeds.all.map((task) => [task.id, task]));
	}, [isCrossProject, effectiveCrossTasks, feeds.all]);

	const cards = useMemo(() => {
		if (isCrossProject) {
			return visibleStatuses.flatMap((status) =>
				effectiveCrossTasks
					.filter((task) => task.status === status)
					.map((task) => toKanbanCard(task, crossProjectCardId(task))),
			);
		}
		return visibleStatuses.flatMap((status) => feeds.column(status).items.map((task) => toKanbanCard(task)));
	}, [isCrossProject, visibleStatuses, effectiveCrossTasks, feeds]);

	const columnCounts = useMemo(
		() => Object.fromEntries(visibleStatuses.map((status) => [status, countFor(status)])),
		[visibleStatuses, countFor],
	);

	const handleMoveRef = useRef<(move: KanbanMove) => unknown>(() => {});
	const nextStatusMap = useMemo(() => {
		const flow = visibleStatuses.filter((s) => s !== "blocked");
		const map = new Map<string, string>();
		for (let i = 0; i < flow.length - 1; i += 1) {
			const cur = flow[i];
			const next = flow[i + 1];
			if (cur && next) map.set(cur, next);
		}
		return map;
	}, [visibleStatuses]);

	const nextStatusMapRef = useRef(nextStatusMap);
	nextStatusMapRef.current = nextStatusMap;
	const handleQuickAdvance = useCallback((taskId: string, fromStatus: string) => {
		const nextStatus = nextStatusMapRef.current.get(fromStatus);
		if (!nextStatus) return;
		handleMoveRef.current({ card: taskId, from: fromStatus, to: nextStatus, index: 0 });
	}, []);

	const renderCard = useCallback(
		(card: KanbanCard, { dragging }: { dragging: boolean; person?: KanbanPerson }) => {
			const task = taskByCardId.get(card.id);
			if (!task) return null;
			const nextStatus = nextStatusMap.get(card.column);
			return (
				<TaskCard
					task={task}
					dragging={dragging}
					showProject={isCrossProject}
					nextStatusLabel={nextStatus ? columnLabel(nextStatus) : undefined}
					onQuickAdvance={nextStatus ? handleQuickAdvance : undefined}
				/>
			);
		},
		[taskByCardId, isCrossProject, nextStatusMap, handleQuickAdvance],
	);

	// Skeleton cards where the next page lands, a sentinel a little before the end of the column's own
	// scroll, and a retry if the last page failed. A finished column renders nothing here.
	const renderColumnFooter = useCallback(
		(column: KanbanColumn) => {
			if (isLegacyCrossProject) {
				if (crossProjectLoading && effectiveCrossTasks.length === 0) {
					return (
						<ListTail
							hasMore
							busy
							error={null}
							count={0}
							onMore={() => {}}
							onRetry={() => onCrossProjectRetry?.()}
							skeleton={<CardSkeleton />}
							skeletonCount={2}
						/>
					);
				}
				return null;
			}
			const col = isPagedCrossProject ? hubFeeds.column(column.id) : feeds.column(column.id);
			const onMore = () => (isPagedCrossProject ? hubFeeds.loadMore(column.id) : feeds.loadMore(column.id));
			const onRetry = () => (isPagedCrossProject ? hubFeeds.retry(column.id) : feeds.retry(column.id));
			if (col.status === "loading" && col.items.length === 0) {
				return (
					<ListTail
						hasMore
						busy
						error={null}
						count={0}
						onMore={() => {}}
						onRetry={onRetry}
						skeleton={<CardSkeleton />}
						skeletonCount={3}
					/>
				);
			}
			return (
				<ListTail
					hasMore={col.hasMore}
					busy={col.status === "loadingMore" || col.status === "loading"}
					error={col.error}
					count={col.items.length}
					onMore={onMore}
					onRetry={onRetry}
					skeleton={<CardSkeleton />}
					skeletonCount={2}
				/>
			);
		},
		[isLegacyCrossProject, isPagedCrossProject, crossProjectLoading, effectiveCrossTasks.length, onCrossProjectRetry, hubFeeds, feeds],
	);

	const people: KanbanPerson[] = useMemo(() => {
		const ids = [...new Set(loadedTasks.map((task) => task.assignee).filter((assignee): assignee is string => !!assignee))];
		return ids.map((id) => ({ id, name: id.replace(/^@/, "") }));
	}, [loadedTasks]);

	const tasksRef = useRef(loadedTasks);
	tasksRef.current = loadedTasks;
	const taskByCardIdRef = useRef(taskByCardId);
	taskByCardIdRef.current = taskByCardId;
	const feedsRef = useRef(feeds);
	feedsRef.current = feeds;

	const reconcile = useCallback(() => {
		if (isCrossProject) {
			onChanged?.();
			return;
		}
		feedsRef.current.refresh();
		refreshCounts();
	}, [isCrossProject, onChanged, refreshCounts]);

	// Swimlane moves reassign: the board reports them only through onCardsChange.
	const handleCardsChange = useCallback(
		(next: KanbanCard[]) => {
			for (const card of next) {
				const task = taskByCardIdRef.current.get(card.id);
				if (!task || (task.assignee ?? undefined) === (card.assignee ?? undefined)) continue;
				if (isCrossProject && "projectId" in task) {
					const key = crossProjectCardId(task);
					setOptimisticOverrides((prev) => ({
						...prev,
						[key]: { ...prev[key], assignee: card.assignee },
					}));
					api
						.updateTask(task.id, { assignee: card.assignee ?? "" }, task.projectId)
						.then(() => {
							onChanged?.();
						})
						.catch((err: unknown) => {
							toast.error("Failed to reassign", {
								description: err instanceof Error ? err.message : String(err),
							});
							reconcile();
						})
						.finally(() => {
							setOptimisticOverrides((prev) => {
								const nextMap = { ...prev };
								delete nextMap[key];
								return nextMap;
							});
						});
					continue;
				}
				feedsRef.current.patch({ ...task, assignee: card.assignee });
				api
					.updateTask(task.id, { assignee: card.assignee ?? "" })
					.catch((err: unknown) => {
						toast.error("Failed to reassign", {
							description: err instanceof Error ? err.message : String(err),
						});
						reconcile();
					});
			}
		},
		[isCrossProject, onChanged, reconcile],
	);

	const handleMove = useCallback(
		(move: KanbanMove) => {
			const moved = taskByCardIdRef.current.get(move.card);
			if (!moved) return false;
			if (isCrossProject && "projectId" in moved) {
				if (move.from === move.to) return;
				const key = crossProjectCardId(moved);
				setOptimisticOverrides((prev) => ({
					...prev,
					[key]: { ...prev[key], status: move.to as TaskStatus },
				}));
				void (async () => {
					try {
						await api.updateTask(moved.id, { status: move.to as TaskStatus }, moved.projectId);
						toast.success("Status updated", {
							description: `${moved.id} (${moved.projectName}) moved to ${columnLabel(move.to)}`,
						});
						onChanged?.();
					} catch (err) {
						toast.error("Failed to update", {
							description: err instanceof Error ? err.message : String(err),
						});
						reconcile();
					} finally {
						setOptimisticOverrides((prev) => {
							const nextMap = { ...prev };
							delete nextMap[key];
							return nextMap;
						});
					}
				})();
				return;
			}
			const target = feedsRef.current.column(move.to).items.filter((task) => task.id !== moved.id);
			const at = Math.max(0, Math.min(move.index, target.length));
			const placed = { ...moved, status: move.to as TaskStatus };
			target.splice(at, 0, placed);
			// Minimal sparse ordering: common drops write 1 task instead of rewriting 20–600 files.
			const orders = computeMinimalBoardOrders(target, at);
			const movedOrderEntry = orders.find((entry) => entry.id === moved.id);
			const movedOrder = movedOrderEntry ? movedOrderEntry.order : placed.order;
			feedsRef.current.place({ ...placed, ...(movedOrder !== undefined ? { order: movedOrder } : {}) }, move.to, at);
			const otherOrders = orders.filter((entry) => entry.id !== moved.id);
			if (otherOrders.length > 0) {
				const byId = new Map(target.map((task) => [task.id, task]));
				for (const entry of otherOrders) {
					const neighbor = byId.get(entry.id);
					if (neighbor) feedsRef.current.patch({ ...neighbor, order: entry.order });
				}
			}
			void (async () => {
				try {
					const statusChanged = move.from !== move.to;
					if (otherOrders.length === 0) {
						// Fast path: 1 single PUT updates status + order atomically with zero full-board SSE reload.
						const patch: Partial<Task> = {};
						if (statusChanged) patch.status = move.to as TaskStatus;
						if (movedOrderEntry) patch.order = movedOrderEntry.order;
						if (Object.keys(patch).length > 0) {
							await api.updateTask(moved.id, patch);
						}
						if (statusChanged) {
							toast.success("Status updated", {
								description: `${moved.id} moved to ${columnLabel(move.to)}`,
							});
						}
					} else {
						if (statusChanged) {
							await api.updateTask(moved.id, { status: move.to as TaskStatus });
							toast.success("Status updated", {
								description: `${moved.id} moved to ${columnLabel(move.to)}`,
							});
						}
						if (orders.length > 0) {
							await api.reorderTasks(orders);
						}
					}
				} catch (err) {
					toast.error("Failed to update", {
						description: err instanceof Error ? err.message : String(err),
					});
					reconcile();
				}
			})();
		},
		[isCrossProject, onChanged, reconcile],
	);
	handleMoveRef.current = handleMove;

	const handleAddCard = useCallback(
		(column: string, title: string) => {
			api
				.createTask({ title, status: column as TaskStatus })
				// The server's task-created event can land before this response: patch replaces, never adds twice.
				.then((task) => {
					feedsRef.current.patch(task);
					refreshCounts();
					onChanged?.();
				})
				.catch((err: unknown) =>
					toast.error("Failed to create Task", {
						description: err instanceof Error ? err.message : String(err),
					}),
				);
		},
		[refreshCounts, onChanged],
	);

	if (isLegacyCrossProject && crossProjectError && effectiveCrossTasks.length === 0) {
		return (
			<PageError
				description={crossProjectError}
				onRetry={() => onCrossProjectRetry?.()}
				className="flex-1"
			/>
		);
	}

	const pagedFeeds = isPagedCrossProject ? hubFeeds : feeds;
	const allFailed =
		!isLegacyCrossProject &&
		visibleStatuses.length > 0 &&
		visibleStatuses.every(
			(status) => pagedFeeds.column(status).status === "error" && pagedFeeds.column(status).items.length === 0,
		);
	if (allFailed) {
		return (
			<PageError
				description={pagedFeeds.column(visibleStatuses[0] as string).error ?? undefined}
				onRetry={() => visibleStatuses.forEach((status) => pagedFeeds.retry(status))}
				className="flex-1"
			/>
		);
	}

	const boardToolbarControls = (
		<>
			{people.length > 0 && (
				<SegmentedControl
					aria-label="Group by"
					size="sm"
					value={groupBy}
					onValueChange={(v) => setGroupBy(v as "status" | "assignee")}
					options={[
						{ value: "status", label: "Status" },
						{ value: "assignee", label: "Assignee" },
					]}
				/>
			)}
			{columnControls}
		</>
	);

	const handleBoardContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
		const cardEl = (e.target as HTMLElement).closest<HTMLElement>("[data-kb-card]");
		const cardId = cardEl?.dataset.kbCard;
		if (!cardId) return;
		const task = taskByCardIdRef.current.get(cardId);
		if (!task) return;
		e.preventDefault();
		setContextMenu({ task, x: e.clientX, y: e.clientY });
	}, []);

	const assigneeList = useMemo(() => {
		const by = isCrossProject ? (crossProjectCounts?.byAssignee ?? {}) : (counts?.byAssignee ?? {});
		const fromCounts = Object.keys(by).filter(Boolean);
		if (fromCounts.length > 0) return fromCounts;
		return people.map((p) => p.id);
	}, [isCrossProject, crossProjectCounts?.byAssignee, counts?.byAssignee, people]);

	return (
		<div data-board-canvas className={BOARD_CANVAS_CLASS} onContextMenu={handleBoardContextMenu}>
			{controlsSlot && createPortal(boardToolbarControls, controlsSlot)}
			<KanbanBoard
				columns={columns}
				people={people}
				cards={cards}
				columnCounts={columnCounts}
				groupBy={groupBy}
				onGroupByChange={setGroupBy}
				renderCard={renderCard}
				renderColumnFooter={renderColumnFooter}
				onCardsChange={handleCardsChange}
				onMove={handleMove}
				onAddCard={isCrossProject ? undefined : handleAddCard}
				onCardOpen={(card) => {
					const task = taskByCardIdRef.current.get(card.id);
					if (task) onTaskClick(task);
				}}
				summary={null}
				actions={controlsSlot ? undefined : columnControls}
				hideHeader={Boolean(controlsSlot)}
				surface="none"
				// On phones a column takes most of the screen; on laptops 4 columns fit side-by-side cleanly.
				columnMinWidth={isMobile ? 280 : 244}
				className="h-full min-h-0 flex-1"
				aria-label="Task board"
			/>
			<TaskContextMenu
				state={contextMenu}
				onClose={() => setContextMenu(null)}
				statuses={allStatuses}
				assignees={assigneeList}
				onOpen={onTaskClick}
				onChangeStatus={(task, nextStatus) => {
					const cardId = isCrossProject && "projectId" in task ? crossProjectCardId(task) : task.id;
					handleMoveRef.current({ card: cardId, from: task.status, to: nextStatus, index: 0 });
				}}
				onPatched={isCrossProject ? undefined : (updated) => feedsRef.current.patch(updated)}
				onRemoved={isCrossProject ? undefined : (taskId) => feedsRef.current.remove(taskId)}
				onMutated={reconcile}
			/>
		</div>
	);
}

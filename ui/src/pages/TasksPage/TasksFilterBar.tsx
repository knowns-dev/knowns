import { useEffect, useMemo, useState, type RefCallback } from "react";
import {
	ArchiveRestore,
	CircleDot,
	Folder,
	GitBranch,
	Layers,
	Search,
	Tag,
	UserRound,
	UserRoundX,
} from "lucide-react";
import { TaskStatusIcon } from "@/ui/components/atoms/TaskStatusIcon";
import { Button } from "@/ui/components/ui/button";
import { Avatar as KnAvatar } from "@/ui/components/ui/knowns/avatar";
import { FilterChips, type FilterField, type FilterValue } from "@/ui/components/ui/knowns/filter-chips";
import { Input } from "@/ui/components/ui/knowns/input";
import { getStatusLabel } from "@/ui/utils/colors";
import { ALL_ASSIGNEES, UNASSIGNED } from "./assignees";

export type TaskLifecycleFilter = "current" | "active" | "done" | "archived" | "all";

export interface TasksFilterState {
	query: string;
	status: string;
	priority: string;
	assignee: string;
	label: string;
	lifecycle: TaskLifecycleFilter;
	topLevelOnly: boolean;
	project: string;
}

export interface AssigneeFilterOption {
	value: string;
	label: string;
	name: string;
}

interface TasksFilterBarProps {
	state: TasksFilterState;
	onChange: (patch: Partial<TasksFilterState>) => void;
	withStatus: boolean;
	isCrossProject: boolean;
	statuses: readonly string[];
	assignees: readonly AssigneeFilterOption[];
	labels: readonly string[];
	projects: readonly { id: string; name: string }[];
	allProjectsValue: string;
	archivedCount: number;
	onRestoreArchived?: () => void;
	/** Optional portal target on the trailing edge of the filter bar for view-specific controls. */
	endSlotRef?: RefCallback<HTMLDivElement>;
}

function PriorityBarsIcon({ level }: { level: "high" | "medium" | "low" }) {
	const bars = level === "high" ? 3 : level === "medium" ? 2 : 1;
	return (
		<span
			aria-hidden="true"
			className={
				level === "high"
					? "inline-flex items-end gap-[1.5px] text-red-500 dark:text-red-400"
					: level === "medium"
						? "inline-flex items-end gap-[1.5px] text-amber-500 dark:text-amber-400"
						: "inline-flex items-end gap-[1.5px] text-muted-foreground"
			}
		>
			<span className="h-[4.5px] w-[2px] rounded-full bg-current" />
			<span className={`h-[7px] w-[2px] rounded-full bg-current ${bars < 2 ? "opacity-30" : ""}`} />
			<span className={`h-[9.5px] w-[2px] rounded-full bg-current ${bars < 3 ? "opacity-30" : ""}`} />
		</span>
	);
}

const LIFECYCLE_CHIP_OPTIONS = [
	{ value: "active", label: "Active (not done)" },
	{ value: "done", label: "Done only" },
	{ value: "archived", label: "Archived" },
	{ value: "all", label: "All states" },
];

export function TasksFilterBar({
	state,
	onChange,
	withStatus,
	isCrossProject,
	statuses,
	assignees,
	labels,
	projects,
	allProjectsValue,
	archivedCount,
	onRestoreArchived,
	endSlotRef,
}: TasksFilterBarProps) {
	const [draftQuery, setDraftQuery] = useState(state.query);

	useEffect(() => {
		setDraftQuery(state.query);
	}, [state.query]);

	useEffect(() => {
		const trimmed = draftQuery.trim();
		if (trimmed === state.query) return;
		const timer = window.setTimeout(() => {
			onChange({ query: trimmed });
		}, 250);
		return () => window.clearTimeout(timer);
	}, [draftQuery, state.query, onChange]);

	const fields = useMemo<FilterField[]>(() => {
		const list: FilterField[] = [];

		if (withStatus) {
			list.push({
				id: "status",
				label: "Status",
				icon: <CircleDot />,
				type: "enum",
				ops: ["any_of"],
				multiple: false,
				options: statuses.map((status) => ({
					value: status,
					label: getStatusLabel(status),
					icon: <TaskStatusIcon status={status} className="size-3.5" />,
				})),
			});
		}

		list.push({
			id: "priority",
			label: "Priority",
			icon: <PriorityBarsIcon level="high" />,
			type: "enum",
			ops: ["any_of"],
			multiple: false,
			options: [
				{ value: "high", label: "High", icon: <PriorityBarsIcon level="high" /> },
				{ value: "medium", label: "Medium", icon: <PriorityBarsIcon level="medium" /> },
				{ value: "low", label: "Low", icon: <PriorityBarsIcon level="low" /> },
			],
		});

		list.push({
			id: "assignee",
			label: "Assignee",
			icon: <UserRound />,
			type: "enum",
			ops: ["any_of"],
			multiple: false,
			options: assignees.map((entry) =>
				entry.value === UNASSIGNED
					? {
							value: UNASSIGNED,
							label: entry.label,
							icon: <UserRoundX className="size-3.5 text-muted-foreground" />,
						}
					: {
							value: entry.value,
							label: entry.label,
							avatar: (
								<KnAvatar
									label={entry.name}
									size="xs"
									shape="circle"
									decorative
									className="size-4 text-[9px]"
								/>
							),
						},
			),
		});

		if (labels.length > 0 || state.label) {
			const merged = state.label && !labels.includes(state.label) ? [state.label, ...labels] : labels;
			list.push({
				id: "label",
				label: "Label",
				icon: <Tag />,
				type: "enum",
				ops: ["any_of"],
				multiple: false,
				options: merged.map((lbl) => ({ value: lbl, label: lbl })),
			});
		}

		if (isCrossProject && projects.length > 1) {
			list.push({
				id: "project",
				label: "Project",
				icon: <Folder />,
				type: "enum",
				ops: ["any_of"],
				multiple: false,
				options: projects.map((p) => ({ value: p.id, label: p.name })),
			});
		}

		list.push({
			id: "lifecycle",
			label: "Lifecycle",
			icon: <Layers />,
			type: "enum",
			ops: ["any_of"],
			multiple: false,
			options: LIFECYCLE_CHIP_OPTIONS,
		});

		list.push({
			id: "hierarchy",
			label: "Hierarchy",
			icon: <GitBranch />,
			type: "enum",
			ops: ["any_of"],
			multiple: false,
			options: [{ value: "top-level", label: "Top-level only" }],
		});

		return list;
	}, [withStatus, statuses, assignees, labels, state.label, isCrossProject, projects]);

	const chipValue = useMemo<FilterValue>(() => {
		const out: FilterValue = {};
		if (withStatus && state.status) out.status = [state.status];
		if (state.priority) out.priority = [state.priority];
		if (state.assignee && state.assignee !== ALL_ASSIGNEES) out.assignee = [state.assignee];
		if (state.label) out.label = [state.label];
		if (isCrossProject && state.project && state.project !== allProjectsValue) {
			out.project = [state.project];
		}
		if (state.lifecycle !== "current") out.lifecycle = [state.lifecycle];
		if (state.topLevelOnly) out.hierarchy = ["top-level"];
		return out;
	}, [withStatus, state, isCrossProject, allProjectsValue]);

	const handleChipChange = (next: FilterValue) => {
		onChange({
			status: withStatus ? (next.status?.[0] ?? "") : state.status,
			priority: next.priority?.[0] ?? "",
			assignee: next.assignee?.[0] ?? ALL_ASSIGNEES,
			label: next.label?.[0] ?? "",
			project: isCrossProject ? (next.project?.[0] ?? allProjectsValue) : state.project,
			lifecycle: (next.lifecycle?.[0] as TaskLifecycleFilter | undefined) ?? "current",
			topLevelOnly: next.hierarchy?.[0] === "top-level",
		});
	};

	const showRestore =
		!isCrossProject &&
		archivedCount > 0 &&
		(state.lifecycle === "archived" || state.lifecycle === "all") &&
		Boolean(onRestoreArchived);

	return (
		<div
			role="search"
			aria-label="Filter tasks"
			className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/50 px-4 py-2 sm:px-6"
		>
			<div className="w-full sm:w-52">
				<Input
					type="search"
					size="sm"
					icon={<Search className="size-3.5" />}
					aria-label="Search tasks"
					placeholder="Search tasks…"
					value={draftQuery}
					onChange={(e) => setDraftQuery(e.target.value)}
				/>
			</div>

			<FilterChips<FilterValue>
				aria-label="Filter tasks by field"
				className="min-w-[8rem] flex-1"
				collapsed
				matchToggle={false}
				fields={fields}
				value={chipValue}
				onChange={handleChipChange}
			/>

			{showRestore && (
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={onRestoreArchived}
					className="h-7 shrink-0 gap-1.5 px-2.5 text-[12px] font-medium"
				>
					<ArchiveRestore className="h-3.5 w-3.5" />
					Restore archived ({archivedCount})
				</Button>
			)}

			{endSlotRef && <div ref={endSlotRef} className="ml-auto flex shrink-0 items-center gap-2 empty:hidden" />}
		</div>
	);
}

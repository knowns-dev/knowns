import { memo } from "react";
import { ArrowRight, CornerDownRight, ListChecks, User } from "lucide-react";
import { TaskStatusIcon } from "@/ui/components/atoms/TaskStatusIcon";
import { Avatar as KnAvatar } from "@/ui/components/ui/knowns/avatar";
import { PriorityBars, type Priority as KnownsPriority } from "@/ui/components/ui/knowns/priority-bars";
import { StatusDot } from "@/ui/components/ui/knowns/status-dot";
import { useWorkersOptional } from "@/ui/contexts/WorkersContext";
import { agentIcon } from "@/ui/lib/agent";
import { navigateTo } from "@/ui/lib/navigation";
import { cn } from "@/ui/lib/utils";
import type { Task } from "@/ui/models/task";
import { getTaskLifecycleState } from "@/ui/models/taskLifecycle";
import { findLiveWorkerForTask, getAgentShortBadge } from "@/ui/pages/inboxHelpers";
import { resolveCardContext } from "./boardHelpers";
import { getAgentDisplayName } from "./workerHelpers";

interface TaskCardProps {
	task: Task & { projectId?: string; projectName?: string };
	dragging?: boolean;
	now?: number;
	showProject?: boolean;
	nextStatusLabel?: string;
	onQuickAdvance?: (taskId: string, fromStatus: string) => void;
}

function PriorityPill({ priority }: { priority: string }) {
	const level = priority.toLowerCase();
	const isHigh = level === "high" || level === "urgent";
	const isMedium = level === "medium";
	const knownsPriority: KnownsPriority =
		level === "urgent" ? "urgent" : level === "high" ? "high" : level === "medium" ? "medium" : level === "low" ? "low" : "none";
	const label = isHigh ? (level === "urgent" ? "Urgent" : "High") : isMedium ? "Medium" : "Low";

	return (
		<span
			aria-label={`Priority: ${label}`}
			title={`Priority: ${label}`}
			className={cn(
				"inline-flex h-[20px] shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium leading-none",
				isHigh
					? "bg-red-500/12 text-red-600 dark:bg-red-500/16 dark:text-red-400"
					: isMedium
						? "bg-amber-500/12 text-amber-700 dark:bg-amber-500/16 dark:text-amber-400"
						: "bg-muted/75 text-muted-foreground",
			)}
		>
			<PriorityBars priority={knownsPriority} label={false} className="size-3" />
			<span>{label}</span>
		</span>
	);
}

/**
 * Knowns Board task card:
 * - Optional subtle parent ref line for subtasks
 * - Top meta strip: status icon + mono ID + tinted priority pill + up to 2 compact labels
 * - Bold 2-line title with crisp vertical rhythm
 * - Compact footer: live worker / checklist progress on left, quick-advance arrow + circular avatar on right
 */
export const TaskCard = memo(function TaskCard({
	task,
	dragging = false,
	showProject = false,
	nextStatusLabel,
	onQuickAdvance,
}: TaskCardProps) {
	const workersCtx = useWorkersOptional();
	const liveWorker = workersCtx
		? findLiveWorkerForTask(workersCtx.workers, task.id, task.projectId)
		: undefined;
	const criteria = task.acceptanceCriteria ?? [];
	const doneCount = criteria.reduce((count, item) => count + (item.completed ? 1 : 0), 0);
	const allCriteriaDone = criteria.length > 0 && doneCount === criteria.length;
	const context = resolveCardContext(task);
	const lifecycle = getTaskLifecycleState(task);
	const projectBadge = showProject ? task.projectName?.trim() : undefined;
	const labels = (task.labels ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 2);

	return (
		<div
			data-testid="board-task-card"
			className={cn(
				"group/card relative flex flex-col rounded-xl border border-border/80 bg-card px-3.5 py-3 text-left shadow-[0_1px_2px_rgb(0_0_0/0.03)]",
				"transition-[border-color,background-color,box-shadow] duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
				"hover:border-foreground/20 hover:shadow-[0_2px_6px_rgb(0_0_0/0.05)]",
				dragging && "border-foreground/25 shadow-md",
			)}
		>
			{/* Optional subtask parent breadcrumb */}
			{task.parent && (
				<div className="mb-1.5 flex min-w-0 items-center gap-1 font-mono text-[11px] uppercase tracking-[0.02em] text-muted-foreground/75">
					<CornerDownRight className="size-3 shrink-0 opacity-70" aria-hidden="true" />
					<span className="truncate">{task.parent}</span>
				</div>
			)}

			{/* Row 1: Compact meta strip (Status icon · ID · Priority pill · Labels) */}
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="inline-flex min-w-0 items-center gap-1.5">
					<TaskStatusIcon status={task.status} className="size-3.5" />
					<span className="truncate font-mono text-[11.5px] font-medium tabular-nums text-muted-foreground">
						{task.id}
					</span>
				</span>

				<PriorityPill priority={task.priority} />

				{labels.map((label) => (
					<span
						key={label}
						className="inline-flex h-[20px] max-w-[104px] items-center truncate rounded-md bg-muted/75 px-1.5 text-[11px] font-medium leading-none text-muted-foreground"
					>
						{label}
					</span>
				))}

				{projectBadge && (
					<span
						data-testid="task-card-project"
						title={projectBadge}
						className="inline-flex h-[20px] max-w-[104px] items-center truncate rounded-md border border-border/60 bg-muted/40 px-1.5 text-[10.5px] font-medium leading-none text-muted-foreground"
					>
						{projectBadge}
					</span>
				)}
			</div>

			{/* Row 2: Crisp title */}
			<h4 className="mt-2 line-clamp-2 text-[13.5px] font-semibold leading-[1.38] tracking-[-0.01em] text-foreground">
				{task.title}
			</h4>

			{/* Row 3: Compact airy footer */}
			<div className="mt-3 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					{liveWorker && (
						<button
							type="button"
							data-testid="task-card-live-worker"
							title={`Watch live worker: ${getAgentDisplayName(liveWorker.agent, workersCtx?.agents)} (${liveWorker.state === "waiting_approval" ? "Waiting approval" : "Running"})`}
							onPointerDown={(e) => e.stopPropagation()}
							onClick={(e) => {
								e.stopPropagation();
								void navigateTo(`/agents?worker=${encodeURIComponent(liveWorker.id)}`);
							}}
							className={cn(
								"inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
								liveWorker.state === "waiting_approval"
									? "border-amber-500/35 bg-amber-500/12 text-amber-800 hover:bg-amber-500/20 dark:border-amber-400/30 dark:text-amber-300"
									: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:border-emerald-400/30 dark:text-emerald-300",
							)}
						>
							<StatusDot
								state={liveWorker.state === "waiting_approval" ? "blocked" : "busy"}
								tone={liveWorker.state === "waiting_approval" ? "warning" : "success"}
								pulse
								label={false}
								className="size-1.5"
							/>
							{getAgentShortBadge(liveWorker.agent)}
						</button>
					)}

					{criteria.length > 0 && (
						<span
							aria-label={`${doneCount} of ${criteria.length} acceptance criteria complete`}
							className={cn(
								"inline-flex items-center gap-1 font-mono text-[11px] tabular-nums",
								allCriteriaDone
									? "text-emerald-600 dark:text-emerald-400"
									: "text-muted-foreground/85",
							)}
						>
							<ListChecks className="size-3 shrink-0 opacity-80" aria-hidden="true" />
							{doneCount}/{criteria.length}
						</span>
					)}

					{lifecycle === "archived" && (
						<span className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
							Archived
						</span>
					)}
				</div>

				{/* Right: Hover quick-advance arrow + clean circular avatar */}
				<div className="ml-auto flex shrink-0 items-center gap-1.5">
					{onQuickAdvance && nextStatusLabel && (
						<button
							type="button"
							aria-label={`Move ${task.id} to ${nextStatusLabel}`}
							title={`Move to ${nextStatusLabel}`}
							onPointerDown={(e) => e.stopPropagation()}
							onClick={(e) => {
								e.stopPropagation();
								onQuickAdvance(task.id, task.status);
							}}
							className={cn(
								"grid size-5 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground",
								"opacity-0 transition-[opacity,background-color,color] duration-(--kn-dur-fast) ease-(--kn-ease-out)",
								"group-hover/card:opacity-100 focus-visible:opacity-100 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
							)}
						>
							<ArrowRight className="size-3" aria-hidden="true" />
						</button>
					)}
					{context.kind === "assignee" ? (
						<span
							title={context.label}
							className="relative inline-flex shrink-0 items-center"
						>
							<KnAvatar
								label={context.label}
								size="xs"
								shape="circle"
								decorative
								className="size-6 text-[10.5px]"
							/>
							{context.activeAgent && (
								<span
									aria-label={`Active agent: ${context.activeAgent}`}
									title={`Worked by ${context.activeAgent}`}
									className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border border-card bg-indigo-500"
								/>
							)}
						</span>
					) : context.kind === "agent" ? (
						<span
							data-testid="worked-by"
							title={`Worked by ${context.label}${context.active ? "" : " (timer not running)"}`}
							className="grid size-6 shrink-0 place-items-center rounded-full border border-border/70 bg-muted/50 [&>*]:size-3.5 [&_svg]:size-3.5"
						>
							{agentIcon(context.client)}
						</span>
					) : (
						<span
							aria-label="Unassigned"
							title="Unassigned"
							className="grid size-6 shrink-0 place-items-center rounded-full border border-dashed border-border/80 text-muted-foreground/45"
						>
							<User className="size-3.5" aria-hidden="true" />
						</span>
					)}
				</div>
			</div>
		</div>
	);
});

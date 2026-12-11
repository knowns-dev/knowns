import { FileText } from "lucide-react";
import { Avatar as KnAvatar } from "@/ui/components/ui/knowns/avatar";
import { useWorkersOptional } from "@/ui/contexts/WorkersContext";
import { agentIcon } from "@/ui/lib/agent";
import { cn } from "@/ui/lib/utils";
import type { Task } from "@/ui/models/task";
import { getTaskLifecycleState } from "@/ui/models/taskLifecycle";
import { findLiveWorkerForTask, getAgentShortBadge } from "@/ui/pages/inboxHelpers";
import { formatRelativeCardTime, resolveCardContext } from "./boardHelpers";
import { getAgentDisplayName } from "./workerHelpers";

interface TaskCardProps {
	task: Task & { projectId?: string; projectName?: string };
	dragging?: boolean;
	now?: number;
	showProject?: boolean;
}

function PriorityBars({ priority }: { priority: string }) {
	const level = priority.toLowerCase();
	const isHigh = level === "high" || level === "urgent";
	const bars = isHigh ? 3 : level === "medium" ? 2 : 1;
	const activeClass = isHigh
		? "text-rose-500/85 dark:text-rose-400/85"
		: "text-muted-foreground/75";
	const label = `Priority: ${priority}`;

	return (
		<span
			role="img"
			aria-label={label}
			title={label}
			className={cn("inline-flex shrink-0 items-end gap-[1.5px] self-center", activeClass)}
		>
			<span className="h-[5px] w-[2px] rounded-full bg-current" />
			<span className={cn("h-[7.5px] w-[2px] rounded-full bg-current", bars < 2 && "opacity-25")} />
			<span className={cn("h-[10px] w-[2px] rounded-full bg-current", bars < 3 && "opacity-25")} />
		</span>
	);
}

/**
 * Crisp 3-row Board task card:
 * - Row 1: subtle priority bars + monospace task ID (left), tabular AC progress (right)
 * - Row 2: 2-line clamped title (full description stays in TaskDetailSheet)
 * - Row 3: assignee or at most 1 clean context tag/spec slug (left), quiet relative time (right)
 */
export function TaskCard({ task, dragging = false, now, showProject = false }: TaskCardProps) {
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
	const timestamp = task.updatedAt ?? task.createdAt;
	const relativeTime = formatRelativeCardTime(timestamp, now);
	const isoDate =
		timestamp instanceof Date
			? Number.isNaN(timestamp.getTime())
				? undefined
				: timestamp.toISOString()
			: typeof timestamp === "string"
				? timestamp
				: undefined;

	return (
		<div
			data-testid="board-task-card"
			className={cn(
				"relative flex flex-col rounded-xl border border-border/70 bg-card px-3.5 py-3 text-left shadow-xs",
				"transition-[border-color,background-color] duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
				"hover:border-border",
				dragging && "border-border shadow-md",
			)}
		>
			{/* Row 1: Top meta rail */}
			<div className="flex items-baseline justify-between gap-2">
				<div className="flex min-w-0 items-baseline gap-1.5">
					<PriorityBars priority={task.priority} />
					<span className="truncate font-mono text-[11.5px] text-muted-foreground">
						{task.id}
					</span>
				</div>
				<div className="flex shrink-0 items-baseline gap-1.5">
					{lifecycle === "archived" && (
						<span className="text-[10.5px] font-medium text-muted-foreground">Archived</span>
					)}
					{criteria.length > 0 && (
						<span
							aria-label={`${doneCount} of ${criteria.length} acceptance criteria complete`}
							className={cn(
								"font-mono text-[11px] tabular-nums",
								allCriteriaDone
									? "text-emerald-600 dark:text-emerald-400"
									: "text-muted-foreground",
							)}
						>
							{doneCount}/{criteria.length}
						</span>
					)}
				</div>
			</div>

			{/* Row 2: Title */}
			<h4 className="mt-1.5 line-clamp-2 text-[13.5px] font-medium leading-snug text-foreground">
				{task.title}
			</h4>

			{/* Row 3: Footer rail */}
			<div className="mt-3 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					{liveWorker && (
						<span
							data-testid="task-card-live-worker"
							title={`Live worker: ${getAgentDisplayName(liveWorker.agent, workersCtx?.agents)} (${liveWorker.state === "waiting_approval" ? "Waiting approval" : "Running"})`}
							className={cn(
								"inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none",
								liveWorker.state === "waiting_approval"
									? "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
									: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300",
							)}
						>
							<span
								aria-hidden="true"
								className={cn(
									"size-1.5 rounded-full",
									liveWorker.state === "waiting_approval" ? "bg-amber-500" : "bg-emerald-500",
								)}
							/>
							{getAgentShortBadge(liveWorker.agent)}
						</span>
					)}
					{projectBadge && (
						<span
							data-testid="task-card-project"
							title={projectBadge}
							className="inline-flex max-w-[104px] shrink-0 items-center truncate rounded-md border border-border/60 bg-muted/45 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground"
						>
							{projectBadge}
						</span>
					)}
					{context.kind === "assignee" && (
						<span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[11.5px] text-muted-foreground">
							<KnAvatar
								label={context.label}
								size="xs"
								shape="circle"
								decorative
								className="size-4 text-[9px]"
							/>
							<span className="truncate">{context.label}</span>
							{context.activeAgent && (
								<span
									aria-label={`Active agent: ${context.activeAgent}`}
									title={`Worked by ${context.activeAgent}`}
									className="size-1.5 shrink-0 rounded-full bg-indigo-500"
								/>
							)}
						</span>
					)}
					{context.kind === "agent" && (
						<span
							data-testid="worked-by"
							title={`Worked by ${context.label}${context.active ? "" : " (timer not running)"}`}
							className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[11.5px] text-muted-foreground"
						>
							<span
								aria-hidden
								className="grid size-3.5 shrink-0 place-items-center [&>*]:size-full [&_svg]:size-full"
							>
								{agentIcon(context.client)}
							</span>
							<span className="truncate">{context.label}</span>
						</span>
					)}
					{context.kind === "label" && (
						<span className="inline-flex max-w-full items-center truncate rounded-md border border-border/60 bg-muted/45 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
							{context.label}
						</span>
					)}
					{context.kind === "spec" && (
						<span
							title={task.spec}
							className="inline-flex min-w-0 max-w-full items-center gap-1 text-[11.5px] text-muted-foreground"
						>
							<FileText className="size-3 shrink-0 opacity-75" aria-hidden="true" />
							<span className="truncate">{context.label}</span>
						</span>
					)}
				</div>
				{relativeTime && (
					<time
						dateTime={isoDate}
						className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
					>
						{relativeTime}
					</time>
				)}
			</div>
		</div>
	);
}

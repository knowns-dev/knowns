// The default Dashboard widgets. Each one answers one question a person opening Knowns has:
// what am I doing, what are my AI workers doing, what needs me, how is it going, what changed,
// and is anything broken. Built on Knowns UI primitives & blocks.
import { Link } from "@tanstack/react-router";
import {
	AlertCircle,
	ArrowRight,
	Bot,
	CheckCircle2,
	CircleDot,
	Eye,
	FolderGit2,
	OctagonAlert,
	Play,
	Timer,
	TrendingUp,
} from "lucide-react";
import { useMemo, type ReactNode } from "react";
import type { HubProjectSummary, WorkerRecord } from "@/ui/api/client";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import {
	formatWorkerTitle,
	getAgentDisplayName,
	isWorkerWaitingForReply,
} from "@/ui/components/organisms/workerHelpers";
import { AgentFleet } from "@/ui/components/ui/knowns/agent-fleet/agent-fleet";
import type { FleetAction, FleetAgent, FleetState } from "@/ui/components/ui/knowns/agent-fleet/fleet-utils";
import { AnimatedNumber } from "@/ui/components/ui/knowns/animated-number";
import { Avatar } from "@/ui/components/ui/knowns/avatar";
import { Badge, type BadgeTone } from "@/ui/components/ui/knowns/badge";
import { AgentInbox } from "@/ui/components/ui/knowns/blocks/agents/agent-inbox";
import type { InboxItem, InboxResolution } from "@/ui/components/ui/knowns/blocks/agents/agent-inbox-utils";
import { AreaTrendCard } from "@/ui/components/ui/knowns/blocks/analytics/area-trend-card";
import { GoalRings, type GoalRing } from "@/ui/components/ui/knowns/blocks/analytics/goal-rings";
import { Button } from "@/ui/components/ui/knowns/button";
import { Sparkline } from "@/ui/components/ui/knowns/chart/sparkline";
import { Empty } from "@/ui/components/ui/knowns/empty";
import { EmptyInbox } from "@/ui/components/ui/knowns/illustrations/empty-states";
import { PriorityBars, type Priority as KnownsPriority } from "@/ui/components/ui/knowns/priority-bars";
import { Progress } from "@/ui/components/ui/knowns/progress";
import { ShareBar } from "@/ui/components/ui/knowns/share-bar/share-bar";
import { Skeleton } from "@/ui/components/ui/knowns/skeleton";
import { StatusDot } from "@/ui/components/ui/knowns/status-dot";
import { navigateTo } from "@/ui/lib/navigation";
import { cn } from "@/ui/lib/utils";
import type { Task } from "@/ui/models/task";
import type { AttentionItem, ThroughputBucket } from "./analytics";

/* ----------------------------------------------------------------- shared */

export function Panel({
	title,
	hint,
	action,
	children,
	className,
}: {
	title: string;
	/** One plain sentence on why this panel is here. */
	hint?: string;
	action?: ReactNode;
	children: ReactNode;
	className?: string;
}) {
	return (
		<section
			className={cn(
				"min-w-0 rounded-xl bg-card",
				"shadow-[0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent),0_1px_2px_rgb(0_0_0/0.05)]",
				className,
			)}
			aria-label={title}
		>
			<header className="px-4 pb-2 pt-4">
				{/* Title and action share one line so the action sits on the title, not beside a wrapped hint. */}
				<div className="flex min-h-6 items-center justify-between gap-3">
					<h2 className="truncate text-sm font-semibold tracking-[-0.01em]">{title}</h2>
					{action}
				</div>
				{hint && <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{hint}</p>}
			</header>
			{children}
		</section>
	);
}

const isInProgress = (t: Task) => t.status.toLowerCase().includes("progress");
const isInReview = (t: Task) => t.status.toLowerCase().includes("review");
const isBlocked = (t: Task) => t.status.toLowerCase() === "blocked";
const isOpen = (t: Task) => !t.archived && t.lifecycleState !== "done" && !t.completedAt;

function acOf(t: Task) {
	const total = t.acceptanceCriteria?.length ?? 0;
	const done = t.acceptanceCriteria?.filter((a) => a.completed).length ?? 0;
	return { total, done };
}

function toKnownsPriority(priority: string | undefined): KnownsPriority {
	switch ((priority ?? "").toLowerCase()) {
		case "urgent":
			return "urgent";
		case "high":
			return "high";
		case "medium":
			return "medium";
		case "low":
			return "low";
		default:
			return "none";
	}
}

function isAgentAssignee(assignee: string | undefined): boolean {
	if (!assignee) return false;
	const clean = assignee.replace(/^@/, "").toLowerCase();
	return (
		clean.includes("claude") ||
		clean.includes("codex") ||
		clean.includes("antigravity") ||
		clean.includes("gemini") ||
		clean.includes("cursor") ||
		clean.includes("opencode") ||
		clean === "pi" ||
		clean.includes("kiro") ||
		clean.includes("grok") ||
		clean.includes("devin") ||
		clean.includes("agent") ||
		clean.includes("bot") ||
		clean.includes("ai") ||
		clean.startsWith("mcp:")
	);
}

function formatAssigneeLabel(assignee: string): string {
	return assignee.replace(/^@/, "");
}

/* ---------------------------------------------------------------- summary */

export type SummaryStatusTarget = "in-progress" | "in-review" | "blocked" | "done";

/** Four numbers a person can act on, each linking directly to the filtered tasks view. */
export function SummaryStrip({
	tasks,
	doneByDay,
	statusCounts,
	loading,
	isHubScope,
	onOpenStatus,
}: {
	tasks: Task[];
	doneByDay: number[];
	statusCounts?: Record<string, number>;
	loading?: boolean;
	isHubScope?: boolean;
	onOpenStatus?: (status: SummaryStatusTarget) => void;
}) {
	if (loading && !statusCounts && tasks.length === 0) {
		return (
			<div className="grid grid-cols-2 gap-3 md:grid-cols-4">
				{Array.from({ length: 4 }, (_, i) => (
					<div
						key={i}
						className="rounded-xl bg-card p-4 shadow-[0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)]"
					>
						<div className="flex items-center gap-2">
							<Skeleton className="h-5 w-5 rounded-md" />
							<Skeleton className="h-3.5 w-24" />
						</div>
						<Skeleton className="mt-3 h-7 w-14" />
						<Skeleton className="mt-2 h-3 w-32" />
					</div>
				))}
			</div>
		);
	}

	const open = tasks.filter(isOpen);
	// The server's counts cover every task; the loaded window only the recent ones.
	const countOf = (match: (t: Task) => boolean, fallback: number) => {
		if (!statusCounts) return fallback;
		let n = 0;
		for (const [status, c] of Object.entries(statusCounts)) {
			if (match({ status, archived: false, lifecycleState: "active", completedAt: undefined } as unknown as Task)) n += c;
		}
		return n;
	};
	const doneThisWeek = doneByDay.reduce((a, b) => a + b, 0);
	const doneTotal = statusCounts?.done ?? tasks.filter((t) => t.status === "done").length;

	const tiles: {
		label: string;
		status: SummaryStatusTarget;
		value: number;
		hint: string;
		tone: BadgeTone;
		icon: ReactNode;
		extra?: ReactNode;
	}[] = [
		{
			label: "In progress",
			status: "in-progress",
			value: countOf((t) => isOpen(t) && isInProgress(t), open.filter(isInProgress).length),
			hint: isHubScope ? "active across all projects" : "being worked on now",
			tone: "info",
			icon: <CircleDot className="h-3.5 w-3.5" />,
		},
		{
			label: "Waiting for review",
			status: "in-review",
			value: countOf((t) => isOpen(t) && isInReview(t), open.filter(isInReview).length),
			hint: "done, needs a check",
			tone: "accent",
			icon: <Eye className="h-3.5 w-3.5" />,
		},
		{
			label: "Blocked",
			status: "blocked",
			value: countOf((t) => isOpen(t) && isBlocked(t), open.filter(isBlocked).length),
			hint: "cannot move until unblocked",
			tone: "danger",
			icon: <OctagonAlert className="h-3.5 w-3.5" />,
		},
		{
			label: isHubScope ? "Completed" : "Done this week",
			status: "done",
			value: isHubScope ? doneTotal : doneThisWeek,
			hint: isHubScope ? "finished across all projects" : "completed in the last 7 days",
			tone: "success",
			icon: <CheckCircle2 className="h-3.5 w-3.5" />,
			extra: !isHubScope ? (
				<Sparkline values={doneByDay} label="Tasks completed per day, last 7 days" area width={72} height={24} />
			) : undefined,
		},
	];

	return (
		<div className="grid grid-cols-2 gap-3 md:grid-cols-4">
			{tiles.map((t) => {
				const href = `/tasks?status=${t.status}`;
				return (
					<button
						key={t.label}
						type="button"
						onClick={() => {
							if (onOpenStatus) {
								onOpenStatus(t.status);
							} else {
								navigateTo(href);
							}
						}}
						className="group rounded-xl bg-card p-4 text-left shadow-[0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)] transition-shadow duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:shadow-[0_0_0_1px_color-mix(in_srgb,var(--foreground)_22%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						<div className="flex items-center justify-between gap-1.5 text-xs text-muted-foreground">
							<span className="flex items-center gap-1.5 truncate">
								<Badge tone={t.tone} size="sm" className="h-5 w-5 justify-center p-0">
									{t.icon}
								</Badge>
								<span className="truncate">{t.label}</span>
							</span>
							<ArrowRight className="h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-60" />
						</div>
						<div className="mt-2 flex items-end justify-between gap-2">
							<AnimatedNumber value={t.value} className="text-2xl font-semibold tabular-nums" />
							{t.extra}
						</div>
						<p className="mt-1 truncate text-[11px] text-muted-foreground">{t.hint}</p>
					</button>
				);
			})}
		</div>
	);
}

/* --------------------------------------------------------------- continue */

/** The task with a running timer first, then in-progress work, most recently touched first. */
export function ContinueWorking({
	tasks,
	timedTaskId,
	trackedSeconds,
	loading,
	onOpenTask,
}: {
	tasks: Task[];
	timedTaskId?: string | null;
	trackedSeconds?: (task: Task) => number;
	loading?: boolean;
	onOpenTask?: () => void;
}) {
	const continueAll = tasks
		.filter((t) => isOpen(t) && (isInProgress(t) || t.id === timedTaskId))
		.sort((a, b) => {
			if (a.id === timedTaskId) return -1;
			if (b.id === timedTaskId) return 1;
			return b.updatedAt.getTime() - a.updatedAt.getTime();
		});
	const items = continueAll.slice(0, 3);

	return (
		<Panel
			title="Continue working"
			hint="Your tasks in progress. Pick up where you left off."
			action={
				<Link
					to="/kanban"
					className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
				>
					{continueAll.length > 3 ? `All ${continueAll.length}` : "Board"} <ArrowRight className="h-3 w-3" />
				</Link>
			}
		>
			{loading && tasks.length === 0 ? (
				<div className="divide-y divide-border/60 px-4 pb-3 pt-1">
					{Array.from({ length: 3 }, (_, i) => (
						<div key={i} className="flex items-center gap-3 py-3">
							<Skeleton className="h-4 w-4 rounded-sm" />
							<div className="min-w-0 flex-1 space-y-1.5">
								<Skeleton className="h-3.5 w-3/4" />
								<Skeleton className="h-3 w-1/3" />
							</div>
							<Skeleton className="h-5 w-16 rounded-full" />
						</div>
					))}
				</div>
			) : items.length === 0 ? (
				<Empty
					size="sm"
					icon={<CircleDot className="h-4 w-4" />}
					title="Nothing is in progress"
					description="Move a task to In progress on the board and it will show up here."
					actions={
						<Button size="sm" variant="secondary" onClick={() => navigateTo("/kanban")}>
							Open board
						</Button>
					}
					className="py-7"
				/>
			) : (
				<ul className="divide-y divide-border/60">
					{items.map((task) => {
						const ac = acOf(task);
						const timing = task.id === timedTaskId;
						const assigneeName = task.assignee ? formatAssigneeLabel(task.assignee) : null;
						const agentAssigned = isAgentAssignee(task.assignee);
						return (
							<li key={task.id}>
								<Link
									to="/tasks/$taskId"
									params={{ taskId: task.id }}
									onClick={onOpenTask}
									className="flex items-center gap-3 px-4 py-2.5 transition-colors duration-(--kn-dur-fast) hover:bg-muted/40"
								>
									<PriorityBars priority={toKnownsPriority(task.priority)} className="shrink-0" />
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-2">
											<span className="truncate text-sm font-medium">{task.title}</span>
											{timing && (
												<Badge tone="success" size="sm" dot>
													<Timer className="h-3 w-3" />
													{formatClock(Math.round(trackedSeconds?.(task) ?? 0))}
												</Badge>
											)}
										</div>
										<div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
											<span className="font-mono">#{task.id}</span>
											{assigneeName && (
												<span className="inline-flex items-center gap-1">
													{agentAssigned ? (
														<StatusDot state="busy" pulse label={false} />
													) : (
														<Avatar label={assigneeName} size="xs" decorative className="h-4 w-4 text-[9px]" />
													)}
													<span className="truncate">{task.assignee}</span>
												</span>
											)}
											<span>updated {age(task.updatedAt)}</span>
										</div>
									</div>
									{ac.total > 0 && (
										<div className="hidden w-24 shrink-0 sm:block">
											<div className="mb-1 flex justify-between text-[10px] tabular-nums text-muted-foreground">
												<span>criteria</span>
												<span>
													{ac.done}/{ac.total}
												</span>
											</div>
											<Progress
												value={ac.done}
												max={ac.total}
												size="sm"
												tone="success"
												aria-label={`Acceptance criteria: ${ac.done} of ${ac.total}`}
												valueLabel="none"
											/>
										</div>
									)}
									<ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
								</Link>
							</li>
						);
					})}
				</ul>
			)}
		</Panel>
	);
}

/* ----------------------------------------------------------- active workers */

function mapWorkerToFleetState(worker: WorkerRecord): FleetState {
	if (isWorkerWaitingForReply(worker) || worker.state === "waiting_approval") return "waiting";
	switch (worker.state) {
		case "running":
			return "running";
		case "error":
			return "failed";
		case "done":
			return "done";
		default:
			return "stopped";
	}
}

/** Live overview of local AI workers using Knowns UI AgentFleet. */
export function ActiveWorkersWidget({
	workers,
	projectId,
	loading,
	onLaunch,
	onResolveWorker,
}: {
	workers: WorkerRecord[];
	projectId?: string | null;
	loading?: boolean;
	onLaunch?: () => void;
	onResolveWorker?: (worker: WorkerRecord, action: FleetAction) => void;
}) {
	const scoped = useMemo(() => {
		const filtered = projectId ? workers.filter((w) => w.projectId === projectId) : workers;
		const rank = (w: WorkerRecord) => {
			if (isWorkerWaitingForReply(w) || w.state === "waiting_approval") return 0;
			if (w.state === "running") return 1;
			if (w.state === "error") return 2;
			if (w.state === "idle") return 3;
			return 4;
		};
		return [...filtered]
			.sort((a, b) => rank(a) - rank(b) || Date.parse(b.createdAt) - Date.parse(a.createdAt))
			.slice(0, 6);
	}, [workers, projectId]);

	const byId = useMemo(() => new Map(scoped.map((w) => [w.id, w])), [scoped]);

	const agents = useMemo<FleetAgent[]>(() => {
		return scoped.map((w) => {
			const state = mapWorkerToFleetState(w);
			const startedAt = Date.parse(w.createdAt);
			const endedAt = w.finishedAt ? Date.parse(w.finishedAt) : undefined;
			const taskLabel = w.taskId
				? `#${w.taskId}${w.statusMessage ? ` · ${w.statusMessage}` : ""}`
				: w.statusMessage || w.specPath || w.branch || (w.projectName ? `Project: ${w.projectName}` : undefined);

			return {
				id: w.id,
				name: formatWorkerTitle(w),
				model: w.model || getAgentDisplayName(w.agent),
				icon: <WorkerAgentIcon agent={w.agent} className="size-full" />,
				state,
				task: taskLabel,
				tools: w.branch ? [w.branch] : undefined,
				startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
				endedAt: endedAt && Number.isFinite(endedAt) ? endedAt : undefined,
				request:
					state === "waiting"
						? {
								id: `${w.id}-req`,
								title: w.statusMessage || "Worker is waiting for approval or reply",
							}
						: undefined,
				error: state === "failed" ? w.reason || w.statusMessage || "Worker exited with error" : undefined,
			};
		});
	}, [scoped]);

	if (loading && workers.length === 0) {
		return (
			<Panel title="Active AI workers" hint="Local coding agents working across your repository.">
				<div className="space-y-2.5 px-4 pb-4 pt-1">
					<Skeleton className="h-11 w-full rounded-lg" />
					<Skeleton className="h-11 w-full rounded-lg" />
				</div>
			</Panel>
		);
	}

	if (agents.length === 0) {
		return (
			<Panel
				title="Active AI workers"
				hint="Launch local AI coding agents in isolated worktrees."
				action={
					<Link
						to="/agents"
						className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					>
						Workers <ArrowRight className="h-3 w-3" />
					</Link>
				}
			>
				<Empty
					size="sm"
					icon={<Bot className="h-4 w-4" />}
					title="No workers running"
					description="Start a local worker on a task or spec and follow its live status right here."
					actions={
						onLaunch ? (
							<Button size="sm" variant="secondary" icon={<Play className="h-3.5 w-3.5" />} onClick={onLaunch}>
								Launch worker
							</Button>
						) : undefined
					}
					className="py-6"
				/>
			</Panel>
		);
	}

	return (
		<div className="space-y-2">
			<AgentFleet
				title="Active AI workers"
				aria-label="Active AI workers"
				agents={agents}
				layout="list"
				density="compact"
				onSelect={(agent) => navigateTo(`/agents?worker=${encodeURIComponent(agent.id)}`)}
				onResolve={(agent, action) => {
					const worker = byId.get(agent.id);
					if (worker && onResolveWorker) {
						onResolveWorker(worker, action);
					} else {
						navigateTo(`/agents?worker=${encodeURIComponent(agent.id)}`);
					}
				}}
			/>
		</div>
	);
}

/* -------------------------------------------------------------- attention */

/** Blocked, waiting for review, or high-priority work that has gone quiet. */
export function NeedsAttention({ items, loading }: { items: AttentionItem[]; loading?: boolean }) {
	const top = items.slice(0, 6);
	return (
		<Panel title="Needs your attention" hint="Blocked, waiting for review, or important work that has gone quiet.">
			{loading && items.length === 0 ? (
				<div className="divide-y divide-border/60 px-4 pb-3 pt-1">
					{Array.from({ length: 3 }, (_, i) => (
						<div key={i} className="flex items-center gap-3 py-3">
							<Skeleton className="h-4 w-4 rounded-sm" />
							<Skeleton className="h-3.5 flex-1" />
							<Skeleton className="h-5 w-20 rounded-full" />
						</div>
					))}
				</div>
			) : top.length === 0 ? (
				<EmptyInbox
					compact
					title="Nothing needs you right now"
					description="No blocked, review-bound, or stale high-priority tasks."
					className="py-6"
				/>
			) : (
				<ul className="divide-y divide-border/60">
					{top.map(({ task, reason }) => (
						<li key={task.id}>
							<Link
								to="/tasks/$taskId"
								params={{ taskId: task.id }}
								className="flex items-center gap-3 px-4 py-2.5 transition-colors duration-(--kn-dur-fast) hover:bg-muted/40"
							>
								<PriorityBars priority={toKnownsPriority(task.priority)} className="shrink-0" />
								<span className="min-w-0 flex-1 truncate text-sm">{task.title}</span>
								<Badge
									tone={reason.startsWith("Blocked") ? "danger" : reason.startsWith("Waiting") ? "accent" : "warning"}
									size="sm"
									className="shrink-0"
								>
									{reason}
								</Badge>
							</Link>
						</li>
					))}
				</ul>
			)}
		</Panel>
	);
}

/* --------------------------------------------------------------- progress */

export type ProgressPeriod = 7 | 30 | 90;

const PERIOD_OPTIONS = [
	{ id: "7", label: "Last 7 days" },
	{ id: "30", label: "Last 30 days" },
	{ id: "90", label: "Last 90 days" },
];

/** Finished vs added tasks over time, powered by Knowns UI AreaTrendCard with period delta. */
export function ProgressChart({
	buckets,
	period,
	delta,
	onPeriodChange,
}: {
	buckets: ThroughputBucket[];
	period: ProgressPeriod;
	delta?: number;
	onPeriodChange: (p: ProgressPeriod) => void;
}) {
	const data = useMemo(
		() =>
			buckets.map((b) => ({
				date: b.label,
				finished: b.completed,
				added: b.created,
			})),
		[buckets],
	);

	return (
		<AreaTrendCard
			title="Task flow"
			icon={<TrendingUp className="h-4 w-4 text-muted-foreground" />}
			data={data}
			x="date"
			series={[
				{ key: "finished", label: "Finished", color: "#10b981" },
				{ key: "added", label: "Added", color: "#3b82f6" },
			]}
			mode="overlap"
			curve="smooth"
			periods={PERIOD_OPTIONS}
			period={String(period)}
			onPeriodChange={(id) => {
				const parsed = Number(id);
				if (parsed === 7 || parsed === 30 || parsed === 90) {
					onPeriodChange(parsed);
				}
			}}
			delta={delta}
			unit="tasks"
			height={144}
			chartLabel={`Tasks finished and added over the last ${period} days`}
		/>
	);
}

/* ----------------------------------------------------------- review inbox */

interface DashboardInboxMeta {
	kind: "worker" | "review-task" | "blocked-task" | "memory";
	workerId?: string;
	taskId?: string;
	href: string;
	status?: string;
}

/**
 * Unified "Waiting for you" queue powered by Knowns UI AgentInbox (Pro).
 * Combines workers waiting for reply/approval, tasks in review, blocked tasks,
 * and proposed memories — with direct one-click resolution and undo.
 */
export function ReviewInbox({
	tasks,
	workers,
	memoriesToReview,
	onResolveTask,
	onReplyWorker,
}: {
	tasks: Task[];
	workers: WorkerRecord[];
	memoriesToReview: number;
	onResolveTask?: (taskId: string, nextStatus: "done" | "in-progress") => Promise<void>;
	onReplyWorker?: (workerId: string, answer: string) => Promise<void>;
}) {
	const items = useMemo<InboxItem[]>(() => {
		const list: InboxItem[] = [];

		// 1. Workers waiting for human reply or approval (highest urgency)
		for (const w of workers) {
			if (!isWorkerWaitingForReply(w) && w.state !== "waiting_approval") continue;
			const createdAt = Date.parse(w.createdAt);
			list.push({
				id: `worker:${w.id}`,
				kind: "question",
				agent: getAgentDisplayName(w.agent),
				title: formatWorkerTitle(w),
				summary: w.statusMessage || "Waiting for your reply or approval in terminal",
				prompt: w.statusMessage || `${formatWorkerTitle(w)} is paused and waiting for your input.`,
				allowText: true,
				choices: ["Continue", "Approve"],
				urgency: "high",
				unread: true,
				task: w.taskId ? `#${w.taskId}` : w.projectName,
				createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
			});
		}

		// 2. Tasks in review (approve → done)
		const reviewTasks = tasks
			.filter((t) => isOpen(t) && isInReview(t))
			.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
			.slice(0, 3);
		for (const t of reviewTasks) {
			list.push({
				id: `review:${t.id}`,
				kind: "custom",
				agent: t.assignee ? formatAssigneeLabel(t.assignee) : "Review",
				title: t.title,
				summary: `#${t.id} · Waiting for review`,
				urgency: t.priority === "high" ? "high" : "normal",
				unread: true,
				task: `#${t.id}`,
				createdAt: t.updatedAt.getTime(),
				actions: ["approve", "done"],
				data: {
					kind: "review-task",
					taskId: t.id,
					href: `/tasks/${t.id}`,
					status: t.status,
				} satisfies DashboardInboxMeta,
			});
		}

		// 3. Blocked tasks (approve → unblock to in-progress)
		const blockedTasks = tasks
			.filter((t) => isOpen(t) && isBlocked(t))
			.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
			.slice(0, 2);
		for (const t of blockedTasks) {
			list.push({
				id: `blocked:${t.id}`,
				kind: "custom",
				agent: t.assignee ? formatAssigneeLabel(t.assignee) : "Blocked",
				title: t.title,
				summary: `#${t.id} · Blocked`,
				urgency: "high",
				unread: true,
				task: `#${t.id}`,
				createdAt: t.updatedAt.getTime(),
				actions: ["approve", "done"],
				data: {
					kind: "blocked-task",
					taskId: t.id,
					href: `/tasks/${t.id}`,
					status: t.status,
				} satisfies DashboardInboxMeta,
			});
		}

		// 4. Memories proposed for review
		if (memoriesToReview > 0) {
			list.push({
				id: "memories:review",
				kind: "custom",
				agent: "Memory",
				title: `${memoriesToReview} ${memoriesToReview === 1 ? "memory" : "memories"} waiting for review`,
				summary: "Confirm or dismiss candidate memories before they become durable",
				urgency: "low",
				unread: true,
				createdAt: Date.now(),
				actions: ["done"],
				data: {
					kind: "memory",
					href: "/memory/review",
				} satisfies DashboardInboxMeta,
			});
		}

		return list;
	}, [tasks, workers, memoriesToReview]);

	const handleResolve = async (item: InboxItem, resolution: InboxResolution) => {
		if (item.id.startsWith("worker:")) {
			const workerId = item.id.slice("worker:".length);
			if (resolution.action === "approve" && onReplyWorker) {
				const text = resolution.answer?.trim() || "y";
				await onReplyWorker(workerId, text);
			} else {
				navigateTo(`/agents?worker=${encodeURIComponent(workerId)}`);
			}
			return;
		}
		if (item.id.startsWith("review:")) {
			const taskId = item.id.slice("review:".length);
			if ((resolution.action === "approve" || resolution.action === "done") && onResolveTask) {
				await onResolveTask(taskId, "done");
			}
			return;
		}
		if (item.id.startsWith("blocked:")) {
			const taskId = item.id.slice("blocked:".length);
			if (resolution.action === "approve" && onResolveTask) {
				await onResolveTask(taskId, "in-progress");
			} else if (resolution.action === "done" && onResolveTask) {
				await onResolveTask(taskId, "done");
			}
			return;
		}
		if (item.id === "memories:review") {
			navigateTo("/memory/review");
		}
	};

	return (
		<AgentInbox
			items={items}
			undoMs={4000}
			onResolve={handleResolve}
			className={items.length > 0 ? "h-[248px]" : "h-auto"}
			renderItem={(item, { resolve }) => {
				const meta = item.kind === "custom" ? (item.data as DashboardInboxMeta | undefined) : undefined;
				if (!meta) return null;
				return (
					<div className="space-y-3">
						<p className="text-sm text-muted-foreground">{item.summary}</p>
						<div className="flex flex-wrap items-center gap-2">
							{meta.kind === "review-task" && (
								<Button size="sm" onClick={() => resolve({ action: "approve" })}>
									Mark done
								</Button>
							)}
							{meta.kind === "blocked-task" && (
								<Button size="sm" onClick={() => resolve({ action: "approve" })}>
									Unblock to In progress
								</Button>
							)}
							<Button size="sm" variant="secondary" onClick={() => navigateTo(meta.href)}>
								{meta.kind === "memory" ? "Review memories" : "Open task"}
							</Button>
						</div>
					</div>
				);
			}}
			empty={
				<EmptyInbox
					compact
					title="All caught up"
					description="No workers, review tasks, blockers, or memories waiting on you."
					className="py-5"
				/>
			}
		/>
	);
}

/* ---------------------------------------------------------- project goals */

/** Compact progress rings for real project completion, criteria pass rate, and spec coverage. */
export function ProjectGoalsWidget({
	tasks,
	statusCounts,
	docsCount,
	specLinked,
	specTotal,
	isHubScope,
}: {
	tasks: Task[];
	statusCounts?: Record<string, number>;
	docsCount: number | null;
	specLinked?: number;
	specTotal?: number;
	isHubScope?: boolean;
}) {
	const goals = useMemo<GoalRing[]>(() => {
		const list: GoalRing[] = [];

		// Ring 1: Task completion
		const totalFromCounts = statusCounts
			? Object.values(statusCounts).reduce((a, b) => a + b, 0)
			: tasks.length;
		const doneFromCounts = statusCounts?.done ?? tasks.filter((t) => t.status === "done").length;
		if (totalFromCounts > 0) {
			list.push({
				label: "Tasks done",
				value: doneFromCounts,
				goal: totalFromCounts,
				unit: "tasks",
			});
		}

		// Ring 2: Acceptance criteria pass rate (from loaded tasks)
		let acTotal = 0;
		let acDone = 0;
		for (const t of tasks) {
			for (const ac of t.acceptanceCriteria ?? []) {
				acTotal += 1;
				if (ac.completed) acDone += 1;
			}
		}
		if (acTotal > 0) {
			list.push({
				label: "Criteria passed",
				value: acDone,
				goal: acTotal,
				unit: "ACs",
			});
		}

		// Ring 3: Spec coverage (tasks linked to a spec)
		const linked = specLinked ?? tasks.filter((t) => Boolean(t.spec)).length;
		const totalSpecBase = specTotal ?? tasks.length;
		if (totalSpecBase > 0 && linked > 0) {
			list.push({
				label: "Linked to specs",
				value: linked,
				goal: totalSpecBase,
				unit: "tasks",
			});
		} else if (!isHubScope && docsCount !== null && docsCount > 0 && list.length < 3) {
			list.push({
				label: "Knowledge docs",
				value: docsCount,
				goal: Math.max(docsCount, 10),
				unit: "docs",
			});
		}

		return list;
	}, [tasks, statusCounts, docsCount, specLinked, specTotal, isHubScope]);

	if (goals.length === 0) return null;

	return (
		<GoalRings
			title={isHubScope ? "Workspace health" : "Project health"}
			description={isHubScope ? "Completion across registered projects" : "Live completion and spec alignment"}
			goals={goals}
			size={124}
			centerLabel="Overall"
			onSelect={(_index, goal) => {
				if (goal.label === "Linked to specs" || goal.label === "Knowledge docs") {
					navigateTo("/docs");
				} else {
					navigateTo("/tasks");
				}
			}}
		/>
	);
}

/* ----------------------------------------------------------- hub projects */

/** Cross-project breakdown using Knowns UI ShareBar (Pro) when viewing All Projects (Hub). */
export function HubProjectsWidget({
	projects,
	activeProjectId,
	onSwitchProject,
}: {
	projects: HubProjectSummary[];
	activeProjectId: string | null;
	onSwitchProject: (projectId: string) => void;
}) {
	const items = useMemo(
		() =>
			projects
				.filter((p) => p.counts.totalTasks > 0)
				.map((p) => ({
					key: p.id,
					label: p.name,
					value: p.counts.totalTasks,
				})),
		[projects],
	);

	return (
		<div className="space-y-4">
			{items.length > 0 && (
				<ShareBar
					title="Tasks by project"
					caption={`Across ${projects.length} ${projects.length === 1 ? "project" : "projects"}`}
					items={items}
					format={(n) => `${Math.round(n)} tasks`}
				/>
			)}
			<Panel
				title="Registered projects"
				hint="Jump straight into any repository in your Hub."
				action={
					<Badge tone="neutral" size="sm" className="tabular-nums">
						{projects.length}
					</Badge>
				}
			>
				<div className="flex flex-wrap gap-2 px-4 pb-4 pt-1">
					{projects.map((p) => {
						const isActive = p.id === activeProjectId;
						return (
							<button
								key={p.id}
								type="button"
								onClick={() => onSwitchProject(p.id)}
								className={cn(
									"inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
									isActive
										? "border-primary/40 bg-primary/10 font-medium text-foreground"
										: "border-border/70 bg-muted/30 text-muted-foreground hover:border-border hover:bg-muted/60 hover:text-foreground",
								)}
							>
								<FolderGit2 className="h-3.5 w-3.5 shrink-0" />
								<span className="max-w-44 truncate">{p.name}</span>
								<span className="font-mono text-[10px] opacity-75">
									{p.counts.openTasks} open / {p.counts.totalTasks}
								</span>
							</button>
						);
					})}
				</div>
			</Panel>
		</div>
	);
}

/* --------------------------------------------------------------- problems */

export interface FailureRow {
	key: string;
	title: string;
	detail: string;
}

/** Only shown when something has actually failed. Zero means this widget stays out of the way. */
export function ProblemsWidget({ failures }: { failures: FailureRow[] | null }) {
	if (!failures || failures.length === 0) return null;
	return (
		<Panel
			title="Problems"
			hint="Things that failed recently."
			action={
				<Link
					to="/audit"
					className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
				>
					Details <ArrowRight className="h-3 w-3" />
				</Link>
			}
		>
			<div className="px-4 pb-4 pt-1">
				<div className="mb-2 flex items-center gap-2 text-xs">
					<Badge tone="danger" size="sm" className="h-5 w-5 justify-center p-0">
						<AlertCircle className="h-3.5 w-3.5" />
					</Badge>
					<span className="font-medium">
						<AnimatedNumber value={failures.length} className="tabular-nums" />{" "}
						{failures.length === 1 ? "issue" : "issues"} recorded
					</span>
				</div>
				<ul className="divide-y divide-border/60">
					{failures.map((f) => (
						<li key={f.key} className="py-2 text-xs">
							<p className="truncate font-medium text-foreground">{f.title}</p>
							<p className="mt-0.5 truncate text-[11px] text-muted-foreground">{f.detail}</p>
						</li>
					))}
				</ul>
			</div>
		</Panel>
	);
}

/* ---------------------------------------------------------------- helpers */

function age(date: Date): string {
	const mins = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000));
	if (mins < 1) return "just now";
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

function formatClock(seconds: number): string {
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	return h > 0
		? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
		: `${m}:${String(s).padStart(2, "0")}`;
}

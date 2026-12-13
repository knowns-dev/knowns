import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	CheckCircle2,
	Circle,
	Folder,
	ListChecks,
	ListTodo,
	ScrollText,
	X,
} from "lucide-react";
import { api, type DecisionEntry } from "@/ui/api/client";
import { AnimatedNumber } from "@/ui/components/ui/knowns/animated-number";
import { Badge, type BadgeTone } from "@/ui/components/ui/knowns/badge";
import { Progress } from "@/ui/components/ui/knowns/progress";
import { Skeleton } from "@/ui/components/ui/knowns/skeleton";
import { useSSEEvent } from "@/ui/contexts/SSEContext";
import { cn, type Doc } from "@/ui/lib/utils";
import type { Task } from "@/ui/models/task";
import { getStatusLabel } from "@/ui/utils/colors";
import {
	filterLinkedSpecTasks,
	filterRelatedSpecDecisions,
	isSpecDocument,
	parseSpecAcceptanceCriteria,
} from "./specInspectorHelpers";

export interface SpecContextInspectorProps {
	doc: Doc;
	projectId?: string;
	projectName?: string;
	open: boolean;
	onClose: () => void;
	onTaskClick: (taskId: string, projectId?: string) => void;
	onDecisionClick?: (decisionId: string, projectId?: string) => void;
	onToggleCriterion?: (index: number, nextChecked: boolean) => void | Promise<void>;
}

const TASK_STATUS_DOT: Record<string, string> = {
	done: "bg-emerald-500",
	"in-progress": "bg-amber-500",
	"in-review": "bg-violet-500",
	blocked: "bg-rose-500",
	urgent: "bg-rose-500",
};

const DECISION_TONE: Record<string, BadgeTone> = {
	accepted: "success",
	draft: "warning",
};

export function SpecContextInspector({
	doc,
	projectId,
	projectName,
	open,
	onClose,
	onTaskClick,
	onDecisionClick,
	onToggleCriterion,
}: SpecContextInspectorProps) {
	const specDoc = isSpecDocument(doc);
	const [tasks, setTasks] = useState<Task[]>([]);
	const [decisions, setDecisions] = useState<DecisionEntry[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [refreshTick, setRefreshTick] = useState(0);
	const fetchGenRef = useRef(0);

	const triggerRefresh = useCallback(() => {
		setRefreshTick((tick) => tick + 1);
	}, []);

	useEffect(() => {
		if (!open || !specDoc) return;
		const controller = new AbortController();
		const gen = ++fetchGenRef.current;
		setLoading(true);
		setError(null);

		Promise.all([
			api.getTasks({ summary: true, signal: controller.signal, ...(projectId ? { projectId } : {}) }),
			api.getDecisions({ includeAll: true, ...(projectId ? { projectId } : {}) }).catch(() => [] as DecisionEntry[]),
		])
			.then(([fetchedTasks, fetchedDecisions]) => {
				if (fetchGenRef.current !== gen) return;
				setTasks(fetchedTasks);
				setDecisions(fetchedDecisions);
			})
			.catch((err) => {
				if (err instanceof DOMException && err.name === "AbortError") return;
				if (fetchGenRef.current !== gen) return;
				setError(err instanceof Error ? err.message : "Failed to load spec context");
			})
			.finally(() => {
				if (fetchGenRef.current === gen) setLoading(false);
			});

		return () => controller.abort();
	}, [open, specDoc, doc.path, projectId, refreshTick]);

	useSSEEvent("tasks:updated", () => {
		if (open && specDoc) triggerRefresh();
	}, [open, specDoc, triggerRefresh]);
	useSSEEvent("tasks:refresh", () => {
		if (open && specDoc) triggerRefresh();
	}, [open, specDoc, triggerRefresh]);
	useSSEEvent("docs:updated", () => {
		if (open && specDoc) triggerRefresh();
	}, [open, specDoc, triggerRefresh]);

	const coverage = useMemo(() => parseSpecAcceptanceCriteria(doc.content), [doc.content]);
	const linkedTasks = useMemo(() => filterLinkedSpecTasks(tasks, doc.path), [tasks, doc.path]);
	const relatedDecisions = useMemo(
		() => filterRelatedSpecDecisions(decisions, doc.path, doc.content),
		[decisions, doc.path, doc.content],
	);

	if (!open || !specDoc) return null;

	const isFullyVerified = coverage.total > 0 && coverage.checked === coverage.total;

	return (
		<aside
			aria-label="Spec context inspector"
			data-testid="spec-context-inspector"
			className="flex h-full w-[300px] shrink-0 flex-col border-l border-border/60 bg-background"
		>
			{/* Inspector header */}
			<div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3.5">
				<div className="flex min-w-0 items-center gap-2">
					<span className="truncate text-[13px] font-semibold text-foreground">Spec context</span>
					{projectName && (
						<span
							title={projectName}
							className="inline-flex max-w-[110px] shrink-0 items-center gap-1 truncate rounded-md border border-border/60 bg-muted/45 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
						>
							<Folder className="size-2.5 shrink-0" aria-hidden="true" />
							<span className="truncate">{projectName}</span>
						</span>
					)}
				</div>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close spec inspector"
					className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
				>
					<X className="size-3.5" />
				</button>
			</div>

			{/* Scrollable sections */}
			<div className="kn-scroll-auto flex min-h-0 flex-1 flex-col divide-y divide-border/60 overflow-y-auto">
				{/* 1. Spec Coverage */}
				<section className="flex flex-col gap-3 p-4" aria-label="Spec coverage">
					<div className="flex items-center justify-between gap-2">
						<span className="flex items-center gap-1.5 text-[11.5px] font-medium uppercase tracking-wider text-muted-foreground">
							<ListChecks className="size-3.5" aria-hidden="true" />
							Spec coverage
						</span>
						<span
							data-testid="spec-coverage-percent"
							className={cn(
								"inline-flex items-baseline gap-0.5 text-[12px] font-semibold tabular-nums",
								isFullyVerified ? "text-emerald-600 dark:text-emerald-400" : "text-foreground",
							)}
						>
							<AnimatedNumber value={coverage.percent} suffix="% verified" />
						</span>
					</div>

					<div className="flex flex-col gap-1.5">
						<div className="flex items-center justify-between text-[12px] text-muted-foreground">
							<span>Acceptance criteria</span>
							<span data-testid="spec-coverage-ratio" className="font-mono tabular-nums text-foreground">
								<AnimatedNumber value={coverage.checked} /> / {coverage.total} ACs
							</span>
						</div>
						<Progress
							value={coverage.checked}
							max={Math.max(coverage.total, 1)}
							size="sm"
							tone={isFullyVerified ? "success" : "neutral"}
							aria-label="Spec acceptance criteria verified"
							valueLabel="none"
						/>
					</div>

					{coverage.items.length > 0 ? (
						<ul className="flex flex-col gap-1 pt-0.5">
							{coverage.items.map((item, idx) => {
								const canToggle = Boolean(onToggleCriterion && !doc.isImported);
								const inner = (
									<>
										{item.checked ? (
											<CheckCircle2
												className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
												aria-hidden="true"
											/>
										) : (
											<Circle
												className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover/ac:text-foreground"
												aria-hidden="true"
											/>
										)}
										<span
											className={cn(
												"line-clamp-2 min-w-0 flex-1",
												item.checked ? "text-muted-foreground line-through decoration-muted-foreground/40" : "text-foreground",
											)}
											title={item.text}
										>
											{item.text}
										</span>
									</>
								);
								return (
									<li key={`${item.id ?? idx}-${item.text.slice(0, 24)}`}>
										{canToggle ? (
											<button
												type="button"
												aria-pressed={item.checked}
												onClick={() => void onToggleCriterion?.(idx, !item.checked)}
												className="group/ac -mx-1.5 flex w-[calc(100%+0.75rem)] cursor-pointer items-start gap-2 rounded-lg px-1.5 py-1 text-left text-[12px] leading-snug transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
											>
												{inner}
											</button>
										) : (
											<div className="flex items-start gap-2 py-0.5 text-[12px] leading-snug">{inner}</div>
										)}
									</li>
								);
							})}
						</ul>
					) : (
						<p className="text-[12px] text-muted-foreground">
							No acceptance criteria checklist found in this spec.
						</p>
					)}
				</section>

				{/* 2. Linked Tasks */}
				<section className="flex flex-col gap-2.5 p-4" aria-label="Linked tasks">
					<div className="flex items-center justify-between gap-2">
						<span className="flex items-center gap-1.5 text-[11.5px] font-medium uppercase tracking-wider text-muted-foreground">
							<ListTodo className="size-3.5" aria-hidden="true" />
							Linked tasks
						</span>
						<span className="text-[11.5px] font-medium tabular-nums text-muted-foreground">
							{loading && linkedTasks.length === 0 ? "..." : linkedTasks.length}
						</span>
					</div>

					{error ? (
						<p className="text-[12px] text-destructive">{error}</p>
					) : loading && linkedTasks.length === 0 ? (
						<div className="flex flex-col gap-2">
							<Skeleton className="h-9 w-full rounded-md" />
							<Skeleton className="h-9 w-full rounded-md" />
						</div>
					) : linkedTasks.length === 0 ? (
						<p className="text-[12px] text-muted-foreground">
							No tasks are linked to this spec yet.
						</p>
					) : (
						<div className="flex flex-col gap-1">
							{linkedTasks.map((task) => (
								<button
									key={task.id}
									type="button"
									onClick={() => onTaskClick(task.id, projectId)}
									className="group flex w-full cursor-pointer flex-col gap-1 rounded-lg px-2 py-1.5 text-left outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="flex min-w-0 items-center gap-1.5">
											<span
												aria-hidden="true"
												className={cn(
													"size-1.5 shrink-0 rounded-full",
													TASK_STATUS_DOT[task.status] ?? "bg-muted-foreground/60",
												)}
											/>
											<span className="truncate font-mono text-[11px] tabular-nums text-muted-foreground">
												{task.id}
											</span>
										</span>
										<span className="shrink-0 text-[11px] text-muted-foreground">
											{getStatusLabel(task.status)}
										</span>
									</div>
									<span className="line-clamp-2 text-[12.5px] font-medium leading-snug text-foreground">
										{task.title}
									</span>
								</button>
							))}
						</div>
					)}
				</section>

				{/* 3. Related System Decisions (only shown when related decisions exist) */}
				{relatedDecisions.length > 0 && (
					<section className="flex flex-col gap-2.5 p-4" aria-label="Related system decisions">
						<div className="flex items-center justify-between gap-2">
							<span className="flex items-center gap-1.5 text-[11.5px] font-medium uppercase tracking-wider text-muted-foreground">
								<ScrollText className="size-3.5" aria-hidden="true" />
								Related decisions
							</span>
							<span className="text-[11.5px] font-medium tabular-nums text-muted-foreground">
								{relatedDecisions.length}
							</span>
						</div>
						<div className="flex flex-col gap-1">
							{relatedDecisions.map((decision) => (
								<button
									key={decision.id}
									type="button"
									onClick={() => onDecisionClick?.(decision.id, projectId)}
									className="flex w-full cursor-pointer items-start justify-between gap-2 rounded-lg px-2 py-1.5 text-left outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50"
								>
									<div className="min-w-0 flex-1">
										<div className="line-clamp-2 text-[12.5px] font-medium leading-snug text-foreground">
											{decision.title}
										</div>
										<div className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-muted-foreground">
											{decision.id}
										</div>
									</div>
									<Badge
										tone={DECISION_TONE[decision.status] ?? "neutral"}
										size="sm"
										className="mt-0.5 shrink-0 capitalize"
									>
										{decision.status}
									</Badge>
								</button>
							))}
						</div>
					</section>
				)}
			</div>
		</aside>
	);
}

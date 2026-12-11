import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type FocusEvent,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, FolderGit2, Plus, Terminal, X } from "lucide-react";
import { integrationsApi } from "@/ui/api/client";
import { IntegrationIcon } from "@/ui/components/atoms/IntegrationIcon";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import { Badge } from "@/ui/components/ui/knowns/badge";
import { changeBlocks } from "@/ui/components/ui/knowns/diff/diff-utils";
import { ChangeCounts } from "@/ui/components/ui/knowns/diff/inline-diff";
import { StatusDot } from "@/ui/components/ui/knowns/status-dot";
import { useHubOptional } from "@/ui/contexts/HubContext";
import { useWorkersOptional } from "@/ui/contexts/WorkersContext";
import { navigateTo } from "@/ui/lib/navigation";
import { cn } from "@/ui/lib/utils";

export const SIDEBAR_ONBOARDING_DISMISSED_KEY = "knowns.sidebar_onboarding.dismissed";
export const SIDEBAR_ONBOARDING_COLLAPSED_KEY = "knowns.sidebar_onboarding.collapsed";
export const ONBOARDING_SKIPPED_SESSION_KEY = "knowns_onboarding_skipped";

const PREVIEW_WIDTH = 252;
const PREVIEW_GAP = 10;
const PREVIEW_VIEWPORT_MARGIN = 12;
const ESTIMATED_PREVIEW_HEIGHT = 176;
const HOVER_CLOSE_DELAY_MS = 120;

export type SidebarOnboardingStepId = "project" | "tools" | "profiles" | "task" | "worker";

export interface OnboardingStepsInput {
	projectCount: number;
	connectedToolsCount: number;
	workerOnboardingCompleted: boolean;
	hasAnyTask: boolean;
	workerCount: number;
	onboardingSkipped?: boolean;
}

export interface SidebarOnboardingStep {
	id: SidebarOnboardingStepId;
	label: string;
	done: boolean;
	skipped: boolean;
}

export interface SidebarOnboardingCardProps {
	onAddProject: () => void;
	onCreateTask?: () => void;
	onNavigate?: () => void;
	className?: string;
}

/**
 * Pure helper: computes the vertical `top` coordinate of the floating preview card
 * centered on `rowCenterY` and clamped within `[margin, viewportHeight - previewHeight - margin]`.
 */
export function computeClampedPreviewTop(
	rowCenterY: number,
	previewHeight: number,
	viewportHeight: number,
	margin = PREVIEW_VIEWPORT_MARGIN,
): number {
	const safeMargin = Math.max(0, margin);
	const idealTop = rowCenterY - previewHeight / 2;
	const maxTop = Math.max(safeMargin, viewportHeight - previewHeight - safeMargin);
	return Math.min(Math.max(idealTop, safeMargin), maxTop);
}

/**
 * Pure helper: derives the 5 live Knowns workspace onboarding steps from app state.
 */
export function computeOnboardingSteps(input: OnboardingStepsInput): SidebarOnboardingStep[] {
	const projectDone = input.projectCount > 0;
	return [
		{
			id: "project",
			label: "Add a project",
			done: projectDone,
			skipped: !projectDone && Boolean(input.onboardingSkipped),
		},
		{
			id: "tools",
			label: "Connect AI tools",
			done: input.connectedToolsCount > 0,
			skipped: false,
		},
		{
			id: "profiles",
			label: "Worker profiles",
			done: input.workerOnboardingCompleted === true,
			skipped: false,
		},
		{
			id: "task",
			label: "Create a task",
			done: input.hasAnyTask === true,
			skipped: false,
		},
		{
			id: "worker",
			label: "Run a worker",
			done: input.workerCount > 0,
			skipped: false,
		},
	];
}

// Module-level lazy cache for integrationsApi.list() so switching views never re-fetches.
let cachedConnectedToolsCount: number | null = null;
let integrationsFetchPromise: Promise<number> | null = null;

function fetchConnectedToolsCountOnce(): Promise<number> {
	if (cachedConnectedToolsCount !== null) {
		return Promise.resolve(cachedConnectedToolsCount);
	}
	if (!integrationsFetchPromise) {
		integrationsFetchPromise = integrationsApi
			.list()
			.then((res) => {
				const count = (res.integrations ?? []).filter((tool) => tool.connected).length;
				cachedConnectedToolsCount = count;
				return count;
			})
			.catch(() => {
				integrationsFetchPromise = null;
				return 0;
			});
	}
	return integrationsFetchPromise;
}

function readStoredDismissed(): boolean {
	try {
		if (typeof localStorage === "undefined") return false;
		const value = localStorage.getItem(SIDEBAR_ONBOARDING_DISMISSED_KEY);
		return value === "1" || value === "true";
	} catch {
		return false;
	}
}

function writeStoredDismissed(): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(SIDEBAR_ONBOARDING_DISMISSED_KEY, "1");
		}
	} catch {
		// Ignore storage restrictions
	}
}

function readStoredCollapsed(): boolean | null {
	try {
		if (typeof localStorage === "undefined") return null;
		const value = localStorage.getItem(SIDEBAR_ONBOARDING_COLLAPSED_KEY);
		if (value === "true" || value === "1") return true;
		if (value === "false" || value === "0") return false;
		return null;
	} catch {
		return null;
	}
}

function writeStoredCollapsed(collapsed: boolean): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(SIDEBAR_ONBOARDING_COLLAPSED_KEY, collapsed ? "true" : "false");
		}
	} catch {
		// Ignore storage restrictions
	}
}

function readOnboardingSkipped(): boolean {
	try {
		return (
			typeof sessionStorage !== "undefined" &&
			sessionStorage.getItem(ONBOARDING_SKIPPED_SESSION_KEY) === "1"
		);
	} catch {
		return false;
	}
}

function ProgressPieIcon({
	completed,
	total,
}: {
	completed: number;
	total: number;
}) {
	const allDone = total > 0 && completed >= total;
	if (allDone) {
		return (
			<span
				aria-hidden="true"
				className="flex size-4 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white"
			>
				<Check className="size-2.5 stroke-[3]" />
			</span>
		);
	}

	const radius = 5.5;
	const circumference = 2 * Math.PI * radius;
	const ratio = total > 0 ? Math.min(Math.max(completed / total, 0), 1) : 0;
	const dashOffset = circumference * (1 - ratio);

	return (
		<svg
			viewBox="0 0 16 16"
			aria-hidden="true"
			className="size-4 shrink-0 -rotate-90 text-amber-500 dark:text-amber-400"
		>
			<circle
				cx="8"
				cy="8"
				r={radius}
				fill="none"
				stroke="currentColor"
				strokeOpacity="0.22"
				strokeWidth="2.2"
			/>
			<circle
				cx="8"
				cy="8"
				r={radius}
				fill="none"
				stroke="currentColor"
				strokeWidth="2.2"
				strokeLinecap="round"
				strokeDasharray={circumference}
				strokeDashoffset={dashOffset}
				className="transition-[stroke-dashoffset] duration-[var(--kn-dur-base,var(--kn-dur,180ms))] ease-(--kn-ease-out) motion-reduce:transition-none"
			/>
		</svg>
	);
}

interface PreviewContentProps {
	stepId: SidebarOnboardingStepId;
	done: boolean;
	onAction: (stepId: SidebarOnboardingStepId) => void;
}

function StepPreviewContent({ stepId, done, onAction }: PreviewContentProps) {
	switch (stepId) {
		case "project": {
			const [addedBlocks, removedBlocks, emptyBlocks] = changeBlocks(28, 4, 5);
			return (
				<div className="flex flex-col gap-2.5">
					<div className="rounded-xl border border-border/75 bg-muted/40 p-2.5">
						<div className="flex items-center justify-between gap-2">
							<div className="flex min-w-0 items-center gap-1.5">
								<span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-background text-foreground shadow-[inset_0_0_0_1px_var(--border)]">
									<FolderGit2 className="size-3.5 text-muted-foreground" />
								</span>
								<div className="min-w-0">
									<div className="truncate text-[12px] font-medium leading-tight text-foreground">
										my-repo
									</div>
									<div className="truncate font-mono text-[10px] text-muted-foreground">
										.knowns/
									</div>
								</div>
							</div>
							<button
								type="button"
								onClick={() => onAction("project")}
								className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-foreground px-2 text-[11px] font-medium text-background outline-none transition-opacity duration-(--kn-dur-fast) hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50"
							>
								<Plus className="size-3" />
								{done ? "Open" : "Add"}
							</button>
						</div>
						<div className="mt-2.5 flex items-center justify-between gap-1.5">
							<div className="flex flex-wrap items-center gap-1">
								<Badge size="sm" tone="neutral" variant="outline" shape="pill">
									Git-tracked
								</Badge>
								<Badge
									size="sm"
									tone="neutral"
									variant="soft"
									shape="pill"
									className="font-mono text-[10px]"
								>
									KNOWNS.md
								</Badge>
							</div>
							<span className="inline-flex items-center gap-0.5" aria-hidden="true">
								{Array.from({ length: addedBlocks }).map((_, i) => (
									<span key={`a-${i}`} className="size-1.5 rounded-[1.5px] bg-emerald-500" />
								))}
								{Array.from({ length: removedBlocks }).map((_, i) => (
									<span key={`r-${i}`} className="size-1.5 rounded-[1.5px] bg-red-500" />
								))}
								{Array.from({ length: emptyBlocks }).map((_, i) => (
									<span key={`e-${i}`} className="size-1.5 rounded-[1.5px] bg-border" />
								))}
							</span>
						</div>
					</div>
					<p className="px-0.5 text-[11.5px] leading-snug text-muted-foreground">
						Store tasks &amp; specs inside your repo.
					</p>
				</div>
			);
		}

		case "tools": {
			const tools = [
				{ id: "claude-code" as const, name: "Claude Code" },
				{ id: "cursor" as const, name: "Cursor" },
				{ id: "antigravity" as const, name: "Antigravity" },
			];
			return (
				<div className="flex flex-col gap-2.5">
					<div className="overflow-hidden rounded-xl border border-border/75 bg-muted/40 divide-y divide-border/60">
						{tools.map((tool) => (
							<div
								key={tool.id}
								className="flex items-center justify-between gap-2 px-2.5 py-1.5"
							>
								<div className="flex min-w-0 items-center gap-2">
									<IntegrationIcon id={tool.id} className="size-3.5 shrink-0" />
									<span className="truncate text-[11.5px] font-medium text-foreground">
										{tool.name}
									</span>
								</div>
								<button
									type="button"
									onClick={() => onAction("tools")}
									className="inline-flex h-5 shrink-0 cursor-pointer items-center rounded-full border border-border/80 bg-background px-2 text-[10.5px] font-medium text-foreground outline-none transition-colors duration-(--kn-dur-fast) hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50"
								>
									Connect
								</button>
							</div>
						))}
					</div>
					<p className="px-0.5 text-[11.5px] leading-snug text-muted-foreground">
						Share tasks &amp; memory over MCP.
					</p>
				</div>
			);
		}

		case "profiles": {
			const profiles = [
				{ agent: "antigravity", handle: "@antigravity", model: "Neon High", auto: true },
				{ agent: "claude-code", handle: "@claude-code", model: "Sonnet", auto: true },
				{ agent: "codex", handle: "@codex", model: "GPT-5.4", auto: false },
			];
			return (
				<div className="flex flex-col gap-2.5">
					<button
						type="button"
						onClick={() => onAction("profiles")}
						className="flex w-full cursor-pointer flex-col gap-1.5 rounded-xl border border-border/75 bg-muted/40 p-2 text-left outline-none transition-colors duration-(--kn-dur-fast) hover:bg-muted/65 focus-visible:ring-2 focus-visible:ring-ring/50"
					>
						{profiles.map((profile) => (
							<div
								key={profile.handle}
								className="flex items-center gap-1.5 text-[11px]"
							>
								<span
									aria-hidden="true"
									className="flex size-3.5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
								>
									<Check className="size-2.5 stroke-[2.6]" />
								</span>
								<WorkerAgentIcon agent={profile.agent} className="size-3 shrink-0" />
								<span className="shrink-0 font-medium text-foreground">
									{profile.handle}
								</span>
								<span className="min-w-0 flex-1 truncate text-[10.5px] text-muted-foreground">
									· {profile.model}
								</span>
								{profile.auto && (
									<Badge
										size="sm"
										tone="success"
										variant="soft"
										shape="pill"
										className="ml-auto h-4 px-1.5 text-[9.5px]"
									>
										Auto
									</Badge>
								)}
							</div>
						))}
					</button>
					<p className="px-0.5 text-[11.5px] leading-snug text-muted-foreground">
						Drag to In Progress to auto-run.
					</p>
				</div>
			);
		}

		case "task": {
			return (
				<div className="flex flex-col gap-2.5">
					<div className="rounded-xl border border-border/75 bg-muted/40 p-2.5">
						<div className="flex items-center gap-1.5">
							<StatusDot state="busy" pulse={false} label={false} className="size-1.5" />
							<span className="font-mono text-[10.5px] font-medium text-muted-foreground">
								KN-42
							</span>
							<span className="text-muted-foreground/60">·</span>
							<span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground">
								OAuth login
							</span>
						</div>
						<div className="mt-2.5 flex items-center justify-between gap-2">
							<Badge
								size="sm"
								tone="neutral"
								variant="outline"
								shape="pill"
								icon={<WorkerAgentIcon agent="antigravity" className="size-3" />}
								className="bg-background text-foreground"
							>
								@antigravity
							</Badge>
							<button
								type="button"
								onClick={() => onAction("task")}
								className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-foreground px-2 text-[11px] font-medium text-background outline-none transition-opacity duration-(--kn-dur-fast) hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50"
							>
								<Plus className="size-3" />
								Add
							</button>
						</div>
					</div>
					<p className="px-0.5 text-[11.5px] leading-snug text-muted-foreground">
						Assign a profile and track progress.
					</p>
				</div>
			);
		}

		case "worker": {
			return (
				<div className="flex flex-col gap-2.5">
					<div className="dark rounded-xl border border-zinc-800 bg-[#151517] p-2.5 text-zinc-100">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-1.5">
								<StatusDot
									state="finished"
									tone="success"
									pulse={false}
									label={false}
									className="size-1.5"
								/>
								<Badge
									size="sm"
									tone="neutral"
									variant="outline"
									shape="pill"
									className="h-4 border-zinc-700/90 bg-zinc-900/90 px-1.5 text-[9.5px] text-zinc-300"
								>
									Live · Read-only
								</Badge>
							</div>
							<button
								type="button"
								onClick={() => onAction("worker")}
								className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-zinc-100 px-1.5 text-[10px] font-medium text-zinc-950 outline-none transition-opacity duration-(--kn-dur-fast) hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50"
							>
								<Terminal className="size-2.5" />
								Run
							</button>
						</div>
						<div className="mt-2 space-y-0.5 font-mono text-[10.5px] leading-relaxed">
							<div className="truncate text-zinc-400">$ bun test src/auth</div>
							<div className="flex items-center justify-between gap-2">
								<span className="truncate font-medium text-emerald-400">
									✓ 14 tests pass
								</span>
								<ChangeCounts added={42} removed={8} className="text-[10px]" />
							</div>
						</div>
					</div>
					<p className="px-0.5 text-[11.5px] leading-snug text-muted-foreground">
						Watch live output; steer anytime.
					</p>
				</div>
			);
		}
	}
}

export function SidebarOnboardingCard({
	onAddProject,
	onCreateTask,
	onNavigate,
	className,
}: SidebarOnboardingCardProps) {
	const hub = useHubOptional();
	const workersCtx = useWorkersOptional();
	const listId = useId();

	const [dismissed, setDismissed] = useState<boolean>(readStoredDismissed);
	const [storedCollapsed, setStoredCollapsed] = useState<boolean | null>(readStoredCollapsed);
	const [expandedWhenComplete, setExpandedWhenComplete] = useState<boolean>(false);
	const [connectedToolsCount, setConnectedToolsCount] = useState<number>(
		() => cachedConnectedToolsCount ?? 0,
	);
	const [onboardingSkipped] = useState<boolean>(readOnboardingSkipped);

	const [activeStepId, setActiveStepId] = useState<SidebarOnboardingStepId | null>(null);
	const [previewCoords, setPreviewCoords] = useState<{ left: number; top: number } | null>(null);

	const cardRef = useRef<HTMLDivElement | null>(null);
	const previewRef = useRef<HTMLDivElement | null>(null);
	const activeRowRef = useRef<HTMLButtonElement | null>(null);
	const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	// Lazily fetch AI tool integrations once on mount (module-cached).
	useEffect(() => {
		if (dismissed) return;
		if (cachedConnectedToolsCount !== null) {
			setConnectedToolsCount(cachedConnectedToolsCount);
			return;
		}
		let cancelled = false;
		void fetchConnectedToolsCountOnce().then((count) => {
			if (!cancelled) setConnectedToolsCount(count);
		});
		return () => {
			cancelled = true;
		};
	}, [dismissed]);

	const hubSummary = hub?.summary ?? null;
	const projectCount = hubSummary?.totals.projects ?? hubSummary?.projects.length ?? 0;
	const hasAnyTask = Boolean(
		hubSummary?.projects.some((p) => p.counts.openTasks > 0 || p.counts.totalTasks > 0),
	);
	const workerOnboardingCompleted = workersCtx?.status?.preferences.onboardingCompleted === true;
	const workerCount = workersCtx?.workers.length ?? 0;
	const activeProjectId = hub?.activeProjectId ?? null;

	const steps = useMemo(
		() =>
			computeOnboardingSteps({
				projectCount,
				connectedToolsCount,
				workerOnboardingCompleted,
				hasAnyTask,
				workerCount,
				onboardingSkipped,
			}),
		[
			projectCount,
			connectedToolsCount,
			workerOnboardingCompleted,
			hasAnyTask,
			workerCount,
			onboardingSkipped,
		],
	);

	const totalSteps = steps.length;
	const completedCount = useMemo(
		() => steps.reduce((acc, step) => acc + (step.done ? 1 : 0), 0),
		[steps],
	);
	const allStepsComplete = totalSteps > 0 && completedCount === totalSteps;

	useEffect(() => {
		if (!allStepsComplete) {
			setExpandedWhenComplete(false);
		}
	}, [allStepsComplete]);

	// When all steps are complete (5/5), default to collapsed unless the user explicitly clicked to expand.
	// When incomplete, default to expanded unless the user explicitly toggled collapse.
	const isCollapsed = allStepsComplete
		? !expandedWhenComplete
		: (storedCollapsed ?? false);

	const cancelCloseTimer = useCallback(() => {
		if (closeTimerRef.current !== null) {
			clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
	}, []);

	const closePreviewNow = useCallback(() => {
		cancelCloseTimer();
		activeRowRef.current = null;
		setActiveStepId(null);
		setPreviewCoords(null);
	}, [cancelCloseTimer]);

	const scheduleClose = useCallback(() => {
		cancelCloseTimer();
		closeTimerRef.current = setTimeout(() => {
			closeTimerRef.current = null;
			activeRowRef.current = null;
			setActiveStepId(null);
			setPreviewCoords(null);
		}, HOVER_CLOSE_DELAY_MS);
	}, [cancelCloseTimer]);

	const updatePreviewPosition = useCallback((rowEl: HTMLButtonElement | null) => {
		if (typeof window === "undefined" || !rowEl || !cardRef.current) return;
		const rowRect = rowEl.getBoundingClientRect();
		const cardRect = cardRef.current.getBoundingClientRect();
		const measuredHeight =
			previewRef.current?.getBoundingClientRect().height || ESTIMATED_PREVIEW_HEIGHT;
		const rowCenterY = rowRect.top + rowRect.height / 2;
		const top = computeClampedPreviewTop(
			rowCenterY,
			measuredHeight,
			window.innerHeight,
			PREVIEW_VIEWPORT_MARGIN,
		);
		const maxLeft = Math.max(
			PREVIEW_VIEWPORT_MARGIN,
			window.innerWidth - PREVIEW_WIDTH - PREVIEW_VIEWPORT_MARGIN,
		);
		const left = Math.min(cardRect.right + PREVIEW_GAP, maxLeft);
		setPreviewCoords({
			left: Math.round(left),
			top: Math.round(top),
		});
	}, []);

	const openPreviewForRow = useCallback(
		(stepId: SidebarOnboardingStepId, rowEl: HTMLButtonElement) => {
			cancelCloseTimer();
			activeRowRef.current = rowEl;
			updatePreviewPosition(rowEl);
			setActiveStepId(stepId);
		},
		[cancelCloseTimer, updatePreviewPosition],
	);

	// Re-measure with actual rendered height whenever the active step changes so bottom rows clamp cleanly.
	useLayoutEffect(() => {
		if (!activeStepId || !activeRowRef.current) return;
		updatePreviewPosition(activeRowRef.current);
	}, [activeStepId, updatePreviewPosition]);

	// Close preview on Escape or collapse, and clean up timers on unmount.
	useEffect(() => {
		if (isCollapsed) {
			closePreviewNow();
		}
	}, [isCollapsed, closePreviewNow]);

	useEffect(() => {
		if (!activeStepId) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				closePreviewNow();
			}
		};
		const handleResize = () => {
			updatePreviewPosition(activeRowRef.current);
		};
		window.addEventListener("keydown", handleKeyDown);
		window.addEventListener("resize", handleResize);
		return () => {
			window.removeEventListener("keydown", handleKeyDown);
			window.removeEventListener("resize", handleResize);
		};
	}, [activeStepId, closePreviewNow, updatePreviewPosition]);

	useEffect(() => {
		return () => cancelCloseTimer();
	}, [cancelCloseTimer]);

	const handleToggleCollapsed = () => {
		const next = !isCollapsed;
		if (allStepsComplete) {
			setExpandedWhenComplete(!next);
		} else {
			setStoredCollapsed(next);
			writeStoredCollapsed(next);
		}
		if (next) closePreviewNow();
	};

	const handleDismiss = () => {
		closePreviewNow();
		writeStoredDismissed();
		setDismissed(true);
	};

	const handleStepAction = useCallback(
		(stepId: SidebarOnboardingStepId) => {
			closePreviewNow();
			switch (stepId) {
				case "project":
					onAddProject();
					break;
				case "tools":
					onNavigate?.();
					void navigateTo("/integrations");
					break;
				case "profiles":
					onNavigate?.();
					workersCtx?.openProfilesDialog();
					break;
				case "task":
					if (onCreateTask) {
						onCreateTask();
					} else {
						onNavigate?.();
						void navigateTo("/tasks");
					}
					break;
				case "worker":
					onNavigate?.();
					workersCtx?.openLaunchDialog({ projectId: activeProjectId ?? undefined });
					break;
			}
		},
		[activeProjectId, closePreviewNow, onAddProject, onCreateTask, onNavigate, workersCtx],
	);

	const handlePreviewBlur = (event: FocusEvent<HTMLDivElement>) => {
		const nextFocused = event.relatedTarget as Node | null;
		if (nextFocused && previewRef.current?.contains(nextFocused)) {
			return;
		}
		scheduleClose();
	};

	if (dismissed) {
		return null;
	}

	const activeStep = activeStepId
		? steps.find((step) => step.id === activeStepId) ?? null
		: null;

	return (
		<>
			<div
				ref={cardRef}
				data-kn-m=""
				data-testid="sidebar-onboarding-card"
				className={cn(
					"rounded-[14px] border border-border/75 bg-card text-card-foreground shadow-[0_1px_2px_rgb(0_0_0/0.04)] dark:shadow-[0_1px_3px_rgb(0_0_0/0.28)]",
					isCollapsed ? "px-2 py-1.5" : "p-2",
					className,
				)}
			>
				{/* Header: fold/unfold toggle + sibling dismiss button */}
				<div className="flex items-center gap-1">
					<button
						type="button"
						onClick={handleToggleCollapsed}
						aria-expanded={!isCollapsed}
						aria-controls={listId}
						className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-1 py-1 text-left outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50"
					>
						<ProgressPieIcon completed={completedCount} total={totalSteps} />
						<span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground">
							Workspace setup
						</span>
						<span className="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground">
							{completedCount}/{totalSteps}
						</span>
						<ChevronDown
							aria-hidden="true"
							className={cn(
								"size-3.5 shrink-0 text-muted-foreground/80 transition-transform duration-[var(--kn-dur-base,var(--kn-dur,180ms))] ease-(--kn-ease-out) motion-reduce:transition-none",
								isCollapsed && "rotate-180",
							)}
						/>
					</button>
					<button
						type="button"
						onClick={handleDismiss}
						aria-label="Dismiss workspace setup"
						title="Dismiss"
						className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/70 outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
					>
						<X className="size-3" />
					</button>
				</div>

				{/* Collapsible step list */}
				<div
					id={listId}
					aria-hidden={isCollapsed || undefined}
					className={cn(
						"grid transition-[grid-template-rows,opacity] duration-[var(--kn-dur-base,var(--kn-dur,180ms))] ease-(--kn-ease-out) motion-reduce:transition-none",
						isCollapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
					)}
				>
					<div className="overflow-hidden">
						<div className="mt-1.5 flex flex-col gap-0.5 border-t border-border/55 pt-1.5">
							{steps.map((step) => {
								const isActive = activeStepId === step.id;
								return (
									<button
										key={step.id}
										type="button"
										tabIndex={isCollapsed ? -1 : 0}
										onClick={() => handleStepAction(step.id)}
										onMouseEnter={(e) => openPreviewForRow(step.id, e.currentTarget)}
										onMouseLeave={scheduleClose}
										onFocus={(e) => openPreviewForRow(step.id, e.currentTarget)}
										onBlur={scheduleClose}
										className={cn(
											"group/step flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 text-left text-[12px] outline-none",
											"transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
											"focus-visible:ring-2 focus-visible:ring-ring/50",
											isActive
												? "bg-muted/75 text-foreground"
												: "hover:bg-muted/60",
										)}
									>
										{step.done ? (
											<span
												aria-hidden="true"
												className="flex size-3.5 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white"
											>
												<Check className="size-2.5 stroke-[3]" />
											</span>
										) : (
											<span
												aria-hidden="true"
												className="size-3.5 shrink-0 rounded-full border border-dashed border-muted-foreground/55 transition-colors duration-(--kn-dur-fast) group-hover/step:border-foreground/50"
											/>
										)}
										<span
											className={cn(
												"min-w-0 flex-1 truncate",
												step.done
													? "text-muted-foreground/70 line-through"
													: "text-foreground/90",
											)}
										>
											{step.label}
										</span>
										{step.skipped && (
											<Badge
												size="sm"
												tone="neutral"
												variant="soft"
												shape="pill"
												className="h-4 shrink-0 px-1.5 text-[10px]"
											>
												Skipped
											</Badge>
										)}
									</button>
								);
							})}
						</div>
					</div>
				</div>
			</div>

			{/* Single gliding right-side contextual preview card (portaled to document.body) */}
			{activeStep &&
				previewCoords &&
				typeof document !== "undefined" &&
				createPortal(
					<div
						ref={previewRef}
						role="region"
						aria-label={`${activeStep.label} preview`}
						data-kn-m=""
						data-testid="sidebar-onboarding-preview"
						onMouseEnter={cancelCloseTimer}
						onMouseLeave={scheduleClose}
						onFocus={cancelCloseTimer}
						onBlur={handlePreviewBlur}
						style={{
							transform: `translate3d(${previewCoords.left}px, ${previewCoords.top}px, 0)`,
						}}
						className={cn(
							"fixed top-0 left-0 z-[60] w-[252px] rounded-[16px] border border-border/80 bg-popover p-3 text-popover-foreground",
							"ring-1 ring-black/[0.04] shadow-[0_14px_36px_-10px_rgb(0_0_0/0.16),0_4px_12px_-4px_rgb(0_0_0/0.08)]",
							"dark:ring-white/[0.06] dark:shadow-[0_16px_40px_-10px_rgb(0_0_0/0.55),0_4px_12px_-4px_rgb(0_0_0/0.35)]",
							"transition-transform duration-(--kn-dur-fast) ease-[var(--kn-ease-spring,cubic-bezier(0.22,1,0.36,1))] motion-reduce:transition-none",
							// Invisible left grace bridge spanning the gap between sidebar card and popover
							"before:absolute before:inset-y-0 before:-left-3 before:w-3 before:content-['']",
						)}
					>
						<div
							key={activeStep.id}
							className="animate-in fade-in-0 slide-in-from-bottom-1 duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:animate-none"
						>
							<StepPreviewContent
								stepId={activeStep.id}
								done={activeStep.done}
								onAction={handleStepAction}
							/>
						</div>
					</div>,
					document.body,
				)}
		</>
	);
}

export default SidebarOnboardingCard;

import { FolderOpen, LayoutDashboard, RefreshCw, SlidersHorizontal } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	api,
	auditApi,
	getDocs,
	getRuntimeServices,
	getSDDStats,
	memoryApi,
	type AuditEvent,
	type Doc,
	type MemoryEntry,
	type RuntimeService,
	type SDDResult,
	type WorkerRecord,
} from "../api/client";
import { selectVisibleSidebarProjects } from "../components/organisms/hubHelpers";
import { isWorkerWaitingForReply } from "../components/organisms/workerHelpers";
import { Button } from "../components/ui/button";
import { toast } from "../components/ui/sonner";
import type { FleetAction } from "@/ui/components/ui/knowns/agent-fleet/fleet-utils";
import { PageHeader } from "@/ui/components/ui/knowns/blocks/page-header";
import { Empty } from "@/ui/components/ui/knowns/empty";
import { SegmentedControl } from "@/ui/components/ui/knowns/segmented-control";
import { TabsContent } from "@/ui/components/ui/knowns/tabs";
import { useConfig } from "../contexts/ConfigContext";
import { useHubOptional } from "../contexts/HubContext";
import { useTimeTracker } from "../contexts/TimeTrackerContext";
import { useUiMode } from "../contexts/UiModeContext";
import { useWorkersOptional } from "../contexts/WorkersContext";
import { useDashboardTasks } from "../hooks/useDashboardTasks";
import { useHubTaskCounts } from "../hooks/useHubTaskCounts";
import { useTaskCounts } from "../hooks/useTaskCounts";
import { navigateTo } from "../lib/navigation";
import { isOptionalRuntimeService } from "../lib/onboardingFlow";
import { cn } from "../lib/utils";
import type { Task } from "@/ui/models/task";
import {
	buildThroughput,
	computePeriodDelta,
	getAttentionItems,
	getFlowSummary,
} from "./dashboard/analytics";
import { ALL, AnalyticsTab, UNASSIGNED } from "./dashboard/AnalyticsTab";
import { DashboardCustomize } from "./dashboard/DashboardCustomize";
import { type MainWidgetId, type SideWidgetId, useDashboardLayout } from "./dashboard/layout";
import { OnboardingCard } from "./dashboard/OnboardingCard";
import { RecentActivity } from "./dashboard/RecentActivity";
import {
	ActiveWorkersWidget,
	ContinueWorking,
	HubProjectsWidget,
	NeedsAttention,
	ProblemsWidget,
	ProgressChart,
	type ProgressPeriod,
	ProjectGoalsWidget,
	ReviewInbox,
	SummaryStrip,
	type SummaryStatusTarget,
} from "./dashboard/widgets";

interface RemoteData {
	loading: boolean;
	refreshedAt: Date | null;
	sdd: SDDResult | null;
	docs: Doc[] | null;
	memories: MemoryEntry[] | null;
	auditErrors: AuditEvent[] | null;
	services: RuntimeService[] | null;
	errors: string[];
}

const EMPTY_REMOTE_DATA: RemoteData = {
	loading: true,
	refreshedAt: null,
	sdd: null,
	docs: null,
	memories: null,
	auditErrors: null,
	services: null,
	errors: [],
};

function formatRelativeTime(value: Date | string): string {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return "Unknown time";
	const elapsed = Math.max(0, Date.now() - date.getTime());
	const minutes = Math.floor(elapsed / 60_000);
	const hours = Math.floor(elapsed / 3_600_000);
	const days = Math.floor(elapsed / 86_400_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	if (hours < 24) return `${hours}h ago`;
	if (days < 7) return `${days}d ago`;
	return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
}

interface DashboardPageProps {
	onAddProject?: () => void;
	onSelectProject?: () => void;
}

type DashboardScope = "project" | "hub";

export default function DashboardPage({ onAddProject, onSelectProject }: DashboardPageProps = {}) {
	const { config } = useConfig();
	const hub = useHubOptional();
	const workersCtx = useWorkersOptional();
	const { isSimpleMode } = useUiMode();
	const dashboardLayout = useDashboardLayout();

	const hasActiveProject = !hub || Boolean(hub.activeProjectId);
	const visibleProjects = useMemo(
		() => selectVisibleSidebarProjects(hub?.summary?.projects ?? [], false),
		[hub?.summary?.projects],
	);
	const canToggleHub = Boolean(hub && visibleProjects.length > 1);
	const [scopeChoice, setScopeChoice] = useState<DashboardScope>("project");
	// Automatically fall back to Hub view when no active project is selected but registered projects exist.
	const isHubView = (!hasActiveProject && visibleProjects.length > 0) || (canToggleHub && scopeChoice === "hub");

	const [tab, setTab] = useState("overview");
	const analyticsOpen = tab === "analytics" && !isHubView;

	// The Overview reads a bounded window of recent tasks and takes its headline numbers from the
	// server's counts; Analytics walks up to 25 pages (5,000 tasks) to keep client memory bounded.
	const feed = useDashboardTasks({
		enabled: hasActiveProject && !isHubView,
		windowDays: analyticsOpen ? 36_500 : 90,
		maxPages: analyticsOpen ? 25 : 2,
	});
	const tasks = feed.tasks;
	const loading = !isHubView && !feed.ready;

	const { counts: projectTaskCounts } = useTaskCounts(
		{ lifecycle: "current" },
		hasActiveProject && !isHubView,
	);
	const { counts: hubTaskCounts, loading: hubCountsLoading, refresh: refreshHubCounts } = useHubTaskCounts(
		{ lifecycle: "current" },
		isHubView,
	);

	const [customizeOpen, setCustomizeOpen] = useState(false);
	const scrollRef = useRef<HTMLDivElement>(null);
	const { activeTimers, getElapsedForTask } = useTimeTracker();
	const [period, setPeriod] = useState<ProgressPeriod>(30);
	const [assignee, setAssignee] = useState(ALL);
	const [label, setLabel] = useState(ALL);
	const [remote, setRemote] = useState<RemoteData>(EMPTY_REMOTE_DATA);

	const loadRemoteData = useCallback(async () => {
		if (!hasActiveProject || isHubView) {
			setRemote({ ...EMPTY_REMOTE_DATA, loading: false, refreshedAt: new Date() });
			return;
		}
		setRemote((current) => ({ ...current, loading: true, errors: [] }));
		const markError = (errLabel: string) => {
			setRemote((current) => ({
				...current,
				errors: current.errors.includes(errLabel) ? current.errors : [...current.errors, errLabel],
			}));
		};
		const markFresh = <K extends keyof RemoteData>(key: K, value: RemoteData[K]) => {
			setRemote((current) => ({ ...current, [key]: value, refreshedAt: new Date() }));
		};
		const requests: Promise<unknown>[] = [
			getSDDStats().then((value) => markFresh("sdd", value)).catch(() => markError("Spec coverage")),
			getDocs({ summary: true }).then((value) => markFresh("docs", value)).catch(() => markError("Document inventory")),
			memoryApi.list("project").then((value) => markFresh("memories", value)).catch(() => markError("Memory health")),
		];
		if (!isSimpleMode) {
			requests.push(
				auditApi
					.recent({ limit: 5, result: "error" })
					.then((value) => markFresh("auditErrors", value.events))
					.catch(() => markError("Recent failures")),
				getRuntimeServices()
					.then((value) => markFresh("services", Array.isArray(value.services) ? value.services : null))
					.catch(() => markError("Runtime services")),
			);
		}
		await Promise.all(requests);
		setRemote((current) => ({
			...current,
			loading: false,
			refreshedAt: current.refreshedAt ?? new Date(),
		}));
	}, [hasActiveProject, isHubView, isSimpleMode]);

	useEffect(() => {
		void loadRemoteData();
	}, [loadRemoteData]);

	const filteredTasks = useMemo(
		() =>
			tasks.filter((task) => {
				const assigneeMatches =
					assignee === ALL || (assignee === UNASSIGNED ? !task.assignee : task.assignee === assignee);
				const labelMatches = label === ALL || task.labels.includes(label);
				return assigneeMatches && labelMatches;
			}),
		[tasks, assignee, label],
	);

	const statuses = useMemo(
		() =>
			[
				...(config.statuses ?? []),
				...tasks
					.map((task) => task.status)
					.filter((status) => !(config.statuses ?? []).includes(status)),
			].filter((status, index, list) => list.indexOf(status) === index),
		[config.statuses, tasks],
	);

	const allWorkers = workersCtx?.workers ?? [];
	const scopedWorkers = useMemo(
		() => (isHubView || !hub?.activeProjectId ? allWorkers : allWorkers.filter((w) => w.projectId === hub.activeProjectId)),
		[allWorkers, isHubView, hub?.activeProjectId],
	);

	const handleResolveTask = useCallback(async (taskId: string, nextStatus: "done" | "in-progress") => {
		try {
			await api.updateTask(taskId, { status: nextStatus });
			toast.success(nextStatus === "done" ? `Marked #${taskId} done` : `Moved #${taskId} to In progress`);
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Failed to update task");
			throw err;
		}
	}, []);

	const handleReplyWorker = useCallback(
		async (workerId: string, answer: string) => {
			if (!workersCtx) {
				navigateTo(`/agents?worker=${encodeURIComponent(workerId)}`);
				return;
			}
			try {
				await workersCtx.sendToWorker(workerId, answer);
				toast.success("Sent reply to worker");
			} catch (err) {
				toast.error(err instanceof Error ? err.message : "Failed to message worker");
				throw err;
			}
		},
		[workersCtx],
	);

	const handleResolveFleetWorker = useCallback(
		(worker: WorkerRecord, action: FleetAction) => {
			if (action === "approve" && workersCtx) {
				void workersCtx
					.sendToWorker(worker.id, "y")
					.then(() => toast.success(`Approved ${worker.name || worker.agent}`))
					.catch(() => navigateTo(`/agents?worker=${encodeURIComponent(worker.id)}`));
				return;
			}
			if (action === "retry" && workersCtx) {
				workersCtx.openLaunchDialog({
					projectId: worker.projectId,
					taskId: worker.taskId,
					specPath: worker.specPath,
				});
				return;
			}
			navigateTo(`/agents?worker=${encodeURIComponent(worker.id)}`);
		},
		[workersCtx],
	);

	const handleOpenStatus = useCallback(
		(status: SummaryStatusTarget) => {
			if (hub) {
				if (isHubView) {
					hub.setWorkScope({ kind: "all" });
				} else if (hub.activeProjectId) {
					hub.setWorkScope({ kind: "project", projectId: hub.activeProjectId });
				}
			}
			navigateTo(`/tasks?status=${status}`);
		},
		[hub, isHubView],
	);

	// True empty workspace: Hub loaded, no active project, AND no registered projects at all.
	if (hub && !hub.activeProjectId && visibleProjects.length === 0) {
		if (hub.loading) {
			return (
				<div className="analysis-workbench flex h-full items-center justify-center bg-[var(--analysis-canvas)] text-muted-foreground">
					<span className="text-xs">Loading workspace…</span>
				</div>
			);
		}
		const handleOpenProject = () => {
			if (onAddProject) {
				onAddProject();
			} else if (onSelectProject) {
				onSelectProject();
			} else {
				void navigateTo("/welcome");
			}
		};
		return (
			<div className="analysis-workbench flex h-full flex-col overflow-auto bg-[var(--analysis-canvas)] text-foreground">
				<div className="w-full px-4 py-5 sm:px-6">
					<PageHeader
						title="Dashboard"
						description="Select a project to view its overview, throughput, and spec coverage."
						condense={false}
						className="bg-transparent"
					/>
					<div data-testid="dashboard-no-project" className="mx-auto mt-10 max-w-md">
						<Empty
							bordered
							icon={<FolderOpen className="h-5 w-5" aria-hidden="true" />}
							title="No active project"
							description="Open a Knowns project folder or pick a saved workspace to load dashboard metrics, recent activity, and analytics."
							actions={
								<>
									<Button size="sm" onClick={handleOpenProject}>
										Open project
									</Button>
									{onSelectProject && onAddProject && (
										<Button size="sm" variant="outline" onClick={onSelectProject}>
											Browse saved
										</Button>
									)}
								</>
							}
							className="bg-card"
						/>
					</div>
				</div>
			</div>
		);
	}

	const timedTask = activeTimers
		.map((timerEntry) => tasks.find((task) => task.id === timerEntry.taskId))
		.find((task): task is Task => Boolean(task));
	const runtimeFailures = Array.isArray(remote.services)
		? remote.services.filter(
				(service) => service.status === "error" && !(isSimpleMode && isOptionalRuntimeService(service.name)),
			)
		: [];

	// Overview data: exact counts from server endpoints so header & KPI tiles always agree.
	const effectiveStatusCounts = isHubView ? hubTaskCounts?.byStatus : projectTaskCounts?.byStatus;
	const overviewAttention = useMemo(() => (isHubView ? [] : getAttentionItems(tasks)), [isHubView, tasks]);
	const overviewThroughput = useMemo(() => (isHubView ? [] : buildThroughput(tasks, period)), [isHubView, tasks, period]);
	const overviewFlow = useMemo(() => (isHubView ? null : getFlowSummary(tasks, period)), [isHubView, tasks, period]);
	const progressDelta = overviewFlow ? computePeriodDelta(overviewFlow.completed, overviewFlow.previousCompleted) : undefined;

	const doneByDay = useMemo(
		() =>
			Array.from({ length: 7 }, (_, i) => {
				const day = new Date();
				day.setHours(0, 0, 0, 0);
				day.setDate(day.getDate() - (6 - i));
				const next = new Date(day);
				next.setDate(day.getDate() + 1);
				return tasks.filter((t) => t.completedAt && t.completedAt >= day && t.completedAt < next).length;
			}),
		[tasks],
	);

	const countByMatcher = (matcher: (status: string) => boolean, fallback: number) => {
		if (!effectiveStatusCounts) return fallback;
		let total = 0;
		for (const [status, count] of Object.entries(effectiveStatusCounts)) {
			if (matcher(status.toLowerCase())) total += count;
		}
		return total;
	};
	const openTasks = tasks.filter((t) => !t.archived && t.lifecycleState !== "done" && !t.completedAt);
	const inProgressCount = countByMatcher(
		(s) => s.includes("progress"),
		openTasks.filter((t) => t.status.toLowerCase().includes("progress")).length,
	);
	const blockedCount = countByMatcher(
		(s) => s === "blocked",
		openTasks.filter((t) => t.status.toLowerCase() === "blocked").length,
	);
	const runningWorkersCount = scopedWorkers.filter((w) => w.state === "running").length;
	const waitingWorkersCount = scopedWorkers.filter(
		(w) => isWorkerWaitingForReply(w) || w.state === "waiting_approval",
	).length;

	const summarySentence = isHubView
		? hubCountsLoading && !hubTaskCounts
			? "Loading workspace overview…"
			: [
					`${visibleProjects.length} ${visibleProjects.length === 1 ? "project" : "projects"}`,
					`${inProgressCount} in progress`,
					blockedCount > 0 ? `${blockedCount} blocked` : null,
					runningWorkersCount > 0 ? `${runningWorkersCount} ${runningWorkersCount === 1 ? "worker" : "workers"} running` : null,
					waitingWorkersCount > 0 ? `${waitingWorkersCount} waiting on you` : null,
				]
					.filter(Boolean)
					.join(" · ")
		: loading && !projectTaskCounts
			? "Loading your project…"
			: [
					`${inProgressCount} in progress`,
					blockedCount > 0 ? `${blockedCount} blocked` : null,
					runningWorkersCount > 0 ? `${runningWorkersCount} ${runningWorkersCount === 1 ? "worker" : "workers"} running` : null,
					waitingWorkersCount > 0
						? `${waitingWorkersCount} ${waitingWorkersCount === 1 ? "worker" : "workers"} waiting`
						: overviewAttention.length > 0
							? `${overviewAttention.length} need your attention`
							: "nothing needs your attention",
				]
					.filter(Boolean)
					.join(" · ");

	const problems =
		remote.auditErrors === null && remote.services === null
			? null
			: [
					...runtimeFailures.map((s) => ({
						key: `svc-${s.name}`,
						title: s.name,
						detail: "Runtime service reports an error",
					})),
					...(remote.auditErrors ?? []).slice(0, 4).map((e, i) => ({
						key: `audit-${e.timestamp}-${i}`,
						title: e.toolName,
						detail: `${e.errorMessage || e.action || e.actionClass} · ${formatRelativeTime(e.timestamp)}`,
					})),
				];

	const memoriesToReview = remote.memories?.filter((m) => m.status === "proposed").length ?? 0;

	const overviewBlocks: Record<MainWidgetId | SideWidgetId, ReactNode> = {
		continue: (
			<ContinueWorking
				tasks={tasks}
				loading={loading}
				timedTaskId={timedTask?.id}
				trackedSeconds={(t) =>
					(t.timeSpent ?? 0) + (activeTimers.some((a) => a.taskId === t.id) ? getElapsedForTask(t.id) / 1000 : 0)
				}
			/>
		),
		workers: (
			<ActiveWorkersWidget
				workers={scopedWorkers}
				projectId={isHubView ? null : hub?.activeProjectId}
				loading={workersCtx?.loading}
				onLaunch={
					workersCtx
						? () => workersCtx.openLaunchDialog({ projectId: hub?.activeProjectId ?? undefined })
						: undefined
				}
				onResolveWorker={handleResolveFleetWorker}
			/>
		),
		attention: <NeedsAttention items={overviewAttention} loading={loading} />,
		progress: (
			<ProgressChart
				buckets={overviewThroughput}
				period={period}
				delta={progressDelta}
				onPeriodChange={setPeriod}
			/>
		),
		review: (
			<ReviewInbox
				tasks={isHubView ? [] : tasks}
				workers={scopedWorkers}
				memoriesToReview={isHubView ? 0 : memoriesToReview}
				onResolveTask={handleResolveTask}
				onReplyWorker={handleReplyWorker}
			/>
		),
		goals: (
			<ProjectGoalsWidget
				tasks={isHubView ? [] : tasks}
				statusCounts={effectiveStatusCounts}
				docsCount={isHubView ? (hub?.summary?.totals.docs ?? null) : (remote.docs?.length ?? null)}
				specLinked={remote.sdd?.stats.coverage.linked}
				specTotal={remote.sdd?.stats.coverage.total}
				isHubScope={isHubView}
			/>
		),
		// Rendered directly without an outer <Panel> so ActivityFeed's own header is not duplicated.
		activity: <RecentActivity />,
		problems: <ProblemsWidget failures={problems} />,
	};

	const mainIds = dashboardLayout.layout.main.filter(dashboardLayout.isVisible);
	const sideIds = dashboardLayout.layout.side.filter(
		(id) => dashboardLayout.isVisible(id) && !(isSimpleMode && id === "problems"),
	);
	const nothingVisible = !dashboardLayout.isVisible("summary") && mainIds.length === 0 && sideIds.length === 0;

	const scopeSwitcher = canToggleHub ? (
		<SegmentedControl
			aria-label="Dashboard scope"
			size="sm"
			value={isHubView ? "hub" : "project"}
			onValueChange={(next) => {
				const nextScope = next === "hub" ? "hub" : "project";
				setScopeChoice(nextScope);
				if (nextScope === "hub" && tab === "analytics") {
					setTab("overview");
				}
			}}
			options={[
				{ value: "project", label: hub?.activeProject?.name || "This project" },
				{ value: "hub", label: `All projects (${visibleProjects.length})` },
			]}
		/>
	) : null;

	const updatedSuffix = remote.refreshedAt ? `Updated ${formatRelativeTime(remote.refreshedAt)}` : null;
	const headerDescription = updatedSuffix ? `${summarySentence} · ${updatedSuffix}` : summarySentence;

	return (
		<div ref={scrollRef} className="analysis-workbench h-full overflow-auto bg-[var(--analysis-canvas)] text-foreground">
			<div className="w-full px-4 py-4 sm:px-6">
				<PageHeader
					title="Dashboard"
					status={{
						label: remote.errors.length > 0 ? "Partial data" : remote.loading || hubCountsLoading ? "Refreshing" : "Up to date",
						tone: remote.errors.length > 0 ? "warning" : "success",
						dot: true,
					}}
					description={headerDescription}
					tabs={
						isHubView
							? [{ value: "overview", label: "Overview" }]
							: [
									{ value: "overview", label: "Overview" },
									{ value: "analytics", label: "Analytics" },
								]
					}
					tab={isHubView ? "overview" : tab}
					onTabChange={setTab}
					actions={[
						...(!isHubView
							? [
									{
										id: "customize",
										label: "Customize",
										icon: <SlidersHorizontal className="h-4 w-4" />,
										onSelect: () => {
											setTab("overview");
											setCustomizeOpen(true);
										},
									},
								]
							: []),
						{
							id: "refresh",
							label: "Refresh",
							icon: <RefreshCw className="h-4 w-4" />,
							disabled: remote.loading || hubCountsLoading,
							onSelect: () => {
								if (isHubView) {
									void hub?.refreshSummary();
									refreshHubCounts();
								} else {
									void loadRemoteData();
								}
								void workersCtx?.refresh();
								return "Refreshing dashboard";
							},
						},
					]}
					// The compact sticky bar overlaps this scroll container's padded content; the tabs are enough.
					condense={false}
					// The canvas is a shade off the card colour; a solid header would paint a band across it.
					className="bg-transparent"
				>
					<TabsContent value="overview" className="pt-4">
						{scopeSwitcher && (
							<div className="mb-3.5 flex items-center justify-end gap-3">{scopeSwitcher}</div>
						)}

						<div key={isHubView ? "hub" : "project"} className="kn-stage-enter">
						{!isHubView && (
							<OnboardingCard
								tasks={projectTaskCounts?.total ?? tasks.length}
								docs={remote.docs?.length ?? null}
								semanticSearch={!!config?.semanticSearch?.enabled}
							/>
						)}

						{(isHubView || dashboardLayout.isVisible("summary")) && (
							<div className="mb-4">
								<SummaryStrip
									tasks={isHubView ? [] : tasks}
									doneByDay={doneByDay}
									statusCounts={effectiveStatusCounts}
									loading={isHubView ? hubCountsLoading : loading}
									isHubScope={isHubView}
									onOpenStatus={handleOpenStatus}
								/>
							</div>
						)}

						{isHubView ? (
							<div className="grid items-start gap-5 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
								<div className="min-w-0 space-y-5">
									<HubProjectsWidget
										projects={visibleProjects}
										activeProjectId={hub?.activeProjectId ?? null}
										onSwitchProject={(projectId) => {
											setScopeChoice("project");
											void hub?.switchProject(projectId);
										}}
									/>
									{overviewBlocks.workers}
								</div>
								<div className="grid min-w-0 items-start gap-5 md:grid-cols-2 lg:grid-cols-1">
									{overviewBlocks.review}
									{overviewBlocks.goals}
								</div>
							</div>
						) : (
							<>
								{nothingVisible && (
									<Empty
										bordered
										icon={<LayoutDashboard className="h-5 w-5" />}
										title="Every widget is hidden"
										description="Use Customize to choose which widgets appear on your dashboard."
										actions={
											<Button size="sm" variant="outline" onClick={() => setCustomizeOpen(true)}>
												Customize overview
											</Button>
										}
										className="bg-card"
									/>
								)}
								{(mainIds.length > 0 || sideIds.length > 0) && (
									<div
										className={cn(
											"grid items-start gap-5",
											mainIds.length > 0 && sideIds.length > 0 && "lg:grid-cols-[minmax(0,1fr)_21rem] xl:grid-cols-[minmax(0,1fr)_24rem]",
										)}
									>
										{mainIds.length > 0 && (
											<div className="min-w-0 space-y-5">
												{mainIds.map((id) => (
													<div key={id} data-dashboard-widget={id}>
														{overviewBlocks[id]}
													</div>
												))}
											</div>
										)}
										{sideIds.length > 0 && (
											<div className="grid min-w-0 items-start gap-5 md:grid-cols-2 lg:grid-cols-1">
												{sideIds.map((id) => (
													<div key={id} data-dashboard-widget={id}>
														{overviewBlocks[id]}
													</div>
												))}
											</div>
										)}
									</div>
								)}
							</>
						)}
						</div>
					</TabsContent>

					{!isHubView && (
						<TabsContent value="analytics" className="kn-stage-enter pt-5">
							<AnalyticsTab
								tasks={filteredTasks}
								allTasks={tasks}
								statuses={statuses}
								loading={loading}
								truncated={feed.truncated}
								period={period}
								onPeriodChange={(p) => {
									if (p === 7 || p === 30 || p === 90) setPeriod(p);
								}}
								assignee={assignee}
								onAssigneeChange={setAssignee}
								label={label}
								onLabelChange={setLabel}
								knowledge={{
									loading: remote.loading,
									errors: remote.errors,
									spec: remote.sdd?.stats.coverage,
									docs: remote.docs?.length,
									memoriesActive: remote.memories?.filter((m) => m.status === "active").length,
									memoriesProposed: remote.memories?.filter((m) => m.status === "proposed").length,
								}}
							/>
						</TabsContent>
					)}
				</PageHeader>
			</div>
			<DashboardCustomize
				open={customizeOpen}
				onOpenChange={setCustomizeOpen}
				layout={dashboardLayout.layout}
				isVisible={dashboardLayout.isVisible}
				onToggle={dashboardLayout.toggle}
				onMove={dashboardLayout.move}
				onReset={dashboardLayout.reset}
			/>
		</div>
	);
}

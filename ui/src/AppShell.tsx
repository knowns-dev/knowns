import { useCallback, useDeferredValue, useEffect, useRef, useState, lazy, Suspense } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import type { Task } from "./models/task";
import {
	api,
	getProjectStatus,
	invalidateClientReadCaches,
	workspaceApi,
} from "./api/client";
import { useSSEEvent } from "./contexts/SSEContext";
import {
	HubSidebar,
	InitRepoDialog,
	TaskCreateForm,
	SearchCommandDialog,
	NotificationBell,
	TaskDetailSheet,
	WorkerLaunchDialog,
	WorkerOnboardingDialog,
	WorkerProfilesDialog,
} from "./components/organisms";
import { WorkspacePicker } from "./components/organisms/WorkspacePicker";
import { DesktopUpdateDialog } from "./components/organisms/DesktopUpdateDialog";
import { WelcomePage } from "./pages/WelcomePage";
import { ErrorBoundary } from "./components/atoms";
import { HeaderTimeTracker } from "./components/molecules";
import { AppBreadcrumb } from "./components/molecules/AppBreadcrumb";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "./components/ui/knowns/blocks/sidebar/sidebar";
import { SIDEBAR_STORAGE_KEY, rememberedSidebarCollapsed } from "./components/organisms/sidebarStorage";
import { Separator } from "./components/ui/separator";
import { Toaster, toast } from "./components/ui/sonner";
import { ActivityTray } from "./components/organisms/activityTray/ActivityTray";
import { useConfig } from "./contexts/ConfigContext";
import { useGlobalTask } from "./contexts/GlobalTaskContext";
import { useHub } from "./contexts/HubContext";
import { useUiMode } from "./contexts/UiModeContext";
import { useWorkersOptional } from "./contexts/WorkersContext";
import {
	checkForUpdates,
	getDesktopSettings,
	hasTauriIpc,
	listenOpenUpdateDialog,
	listenSwitchProject,
	listenTrayNavigate,
	listenUpdateCheckResult,
	pickProjectFolder,
	updateDesktopSettings,
	updateRecentProjects,
	updateTrayStatus,
	type UpdateCheckResult,
} from "./lib/desktop";
import {
	buildTrayRecentProjects,
	checkBlockedSystemFolder,
	isNotInitializedSwitchError,
} from "./lib/onboardingFlow";
import { ArrowUpRight, Loader2, X } from "lucide-react";
import { ThemeContext } from "./App";
import { cn } from "./lib/utils";
import { navigateTo } from "./lib/navigation";
import { EASE, MOTION } from "@/ui/lib/knowns/motion-utils";

// Retry wrapper for lazy imports — auto-reloads when chunks are stale after a deploy.
function lazyWithRetry(factory: () => Promise<{ default: React.ComponentType<any> }>) {
	return lazy(() =>
		factory().catch((err) => {
			// In development, surface the real error to the ErrorBoundary instead of
			// triggering a reload loop that hides the root cause.
			if (import.meta.env.DEV) {
				throw err;
			}

			window.location.reload();
			// Return a never-resolving promise so React doesn't render a broken component.
			return new Promise(() => {});
		}),
	);
}

const loadAgentsWorkPage = () => import("./pages/AgentsWorkPage");
const loadConfigPage = () => import("./pages/ConfigPage");
const loadDashboardPage = () => import("./pages/DashboardPage");
const loadDocsPage = () => import("./pages/DocsPage");
const loadImportsPage = () => import("./pages/ImportsPage");
const loadInboxPage = () => import("./pages/InboxPage");
const loadTasksPage = () => import("./pages/TasksPage");
const loadGraphPage = () => import("./pages/GraphPage");
const loadMemoryPage = () => import("./pages/MemoryPage");
const loadAuditPage = () => import("./pages/AuditPage");
const loadContextPage = () => import("./pages/ContextPage");
const loadRuntimePage = () => import("./pages/RuntimePage");
const loadIntegrationsPage = () => import("./pages/IntegrationsPage");

const AgentsWorkPage = lazyWithRetry(loadAgentsWorkPage);
const ConfigPage = lazyWithRetry(loadConfigPage);
const DashboardPage = lazyWithRetry(loadDashboardPage);
const DocsPage = lazyWithRetry(loadDocsPage);
const ImportsPage = lazyWithRetry(loadImportsPage);
const InboxPage = lazyWithRetry(loadInboxPage);
const TasksPage = lazyWithRetry(loadTasksPage);
const GraphPage = lazyWithRetry(loadGraphPage);
const MemoryPage = lazyWithRetry(loadMemoryPage);
const AuditPage = lazyWithRetry(loadAuditPage);
const ContextPage = lazyWithRetry(loadContextPage);
const RuntimePage = lazyWithRetry(loadRuntimePage);
const IntegrationsPage = lazyWithRetry(loadIntegrationsPage);

// Warm primary navigation chunks after initial paint so switching rail tabs never hits a 300ms Suspense spinner.
let primaryChunksPrefetched = false;
function prefetchPrimaryPageChunks(): void {
	if (primaryChunksPrefetched) return;
	primaryChunksPrefetched = true;
	const loaders = [
		loadTasksPage,
		loadDocsPage,
		loadInboxPage,
		loadAgentsWorkPage,
		loadIntegrationsPage,
		loadConfigPage,
		loadMemoryPage,
	];
	for (const load of loaders) {
		void load().catch(() => {});
	}
}

function PageLoading() {
	return (
		<div className="flex-1 flex items-center justify-center">
			<div className="flex items-center gap-2 text-muted-foreground">
				<Loader2 className="w-5 h-5 animate-spin" />
				<span>Loading...</span>
			</div>
		</div>
	);
}

function getCurrentPage(pathname: string) {
	if (pathname.startsWith("/agents")) return "agents";
	if (pathname.startsWith("/inbox")) return "inbox";
	if (pathname.startsWith("/dashboard")) return "dashboard";
	if (pathname.startsWith("/tasks")) return "tasks";
	if (pathname.startsWith("/docs")) return "docs";
	if (pathname.startsWith("/imports")) return "imports";
	if (pathname.startsWith("/graph")) return "graph";
	if (pathname.startsWith("/memory")) return "memory";
	if (pathname.startsWith("/decisions")) return "docs";
	if (pathname.startsWith("/audit")) return "audit";
	if (pathname.startsWith("/context")) return "context";
	if (pathname.startsWith("/runtime")) return "runtime";
	if (pathname.startsWith("/integrations")) return "integrations";
	if (pathname.startsWith("/config")) return "config";
	if (pathname.startsWith("/kanban")) return "kanban";
	if (pathname === "/" || pathname === "") return "tasks";
	return "tasks";
}

function getTaskIdFromLocation(pathname: string, searchStr: string, page?: string): string | null {
	const prefix = page || "(?:kanban|tasks)";
	const match =
		pathname.match(new RegExp(`^/${prefix}/([^?]+)`)) ||
		searchStr.match(/[?&]id=([^&]+)/);
	return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export default function AppShell() {
	const { config, refetch: refetchConfig } = useConfig();
	const { currentTaskId, closeTask } = useGlobalTask();
	const {
		summary: hubSummary,
		activeProject,
		activeProjectId,
		switchProject,
		refreshSummary,
		setWorkScope,
		setKnowledgeScope,
	} = useHub();
	const { isDesktop } = useUiMode();
	const isMacDesktop =
		isDesktop && typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
	const navigate = useNavigate();
	const location = useRouterState({ select: (state) => state.location });
	const [directTask, setDirectTask] = useState<Task | null>(null);
	const directRequestRef = useRef<{ generation: number; controller?: AbortController }>({ generation: 0 });
	const [projectActive, setProjectActive] = useState<boolean | null>(null);
	const [activeProjectPath, setActiveProjectPath] = useState<string>("");
	const [serverVersion, setServerVersion] = useState<string>("");
	const [desktopUpdate, setDesktopUpdate] = useState<UpdateCheckResult | null>(null);
	const [updateDismissed, setUpdateDismissed] = useState(false);
	const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
	const workersCtx = useWorkersOptional();
	const [showCreateForm, setShowCreateForm] = useState(false);
	const [tasksRefreshTrigger, setTasksRefreshTrigger] = useState(0);
	const [showCommandDialog, setShowCommandDialog] = useState(false);
	const [showWorkspacePicker, setShowWorkspacePicker] = useState(false);
	const [pendingInitPath, setPendingInitPath] = useState<string | null>(null);
	const [onboardingSkipped, setOnboardingSkipped] = useState(() => {
		try {
			return typeof sessionStorage !== "undefined" && sessionStorage.getItem("knowns_onboarding_skipped") === "1";
		} catch {
			return false;
		}
	});
	// Read once, so the sidebar mounts as the remembered rail instead of animating to it.
	const [sidebarStartsCollapsed] = useState(rememberedSidebarCollapsed);
	const [isDark, setIsDark] = useState(() => {
		if (typeof window !== "undefined") {
			const saved = localStorage.getItem("theme");
			if (saved) return saved === "dark";
			return window.matchMedia("(prefers-color-scheme: dark)").matches;
		}
		return false;
	});

	const currentPage = getCurrentPage(location.pathname);
	const deferredPage = useDeferredValue(currentPage);
	const routeTaskId = currentPage === "tasks" || currentPage === "kanban"
		? getTaskIdFromLocation(location.pathname, location.searchStr, currentPage)
		: null;
	const requestedDirectTaskId = currentTaskId || routeTaskId;

	// Redirect legacy /decisions bookmarks cleanly to /docs
	useEffect(() => {
		if (location.pathname.startsWith("/decisions")) {
			void navigate({ to: "/docs", replace: true });
		}
	}, [location.pathname, navigate]);

	// Update document title based on current page
	useEffect(() => {
		const titles: Record<string, string> = {
			agents: "Agents' work",
			inbox: "Inbox",
			dashboard: "Dashboard",
			kanban: "Tasks",
			tasks: "Tasks",
			docs: "Docs",
			graph: "Graph",
			memory: "Memories",
			audit: "Audit Trail",
			context: "Context pack",
			runtime: "Runtime",
			integrations: "AI Connect",
			imports: "Imports",
			config: "Settings",
		};
		const pageTitle = titles[currentPage] || "Tasks";
		const projectName = config.name || "Knowns";
		document.title = `${pageTitle} · ${projectName}`;
	}, [currentPage, config.name]);

	useEffect(() => {
		if (isDark) {
			document.documentElement.classList.add("dark");
			localStorage.setItem("theme", "dark");
		} else {
			document.documentElement.classList.remove("dark");
			localStorage.setItem("theme", "light");
		}
	}, [isDark]);

	useEffect(() => {
		if (projectActive === null && activeProject) {
			setProjectActive(true);
			if (activeProject.path) setActiveProjectPath(activeProject.path);
		}
	}, [projectActive, activeProject]);

	useEffect(() => {
		getProjectStatus()
			.then((s) => {
				setProjectActive(s.active);
				if (s.projectPath) setActiveProjectPath(s.projectPath);
				if (s.version) setServerVersion(s.version);
			})
			.catch(() => setProjectActive(true));
	}, []);

	// Once a project becomes active, clear the skipped-onboarding flag.
	useEffect(() => {
		if (projectActive !== true) return;
		try {
			sessionStorage.removeItem("knowns_onboarding_skipped");
		} catch {
			// Ignore storage errors
		}
		setOnboardingSkipped(false);
	}, [projectActive]);

	// Prefetch primary route chunks during idle time right after initial workspace load.
	useEffect(() => {
		if (projectActive !== true) return;
		const win = window as Window & {
			requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
			cancelIdleCallback?: (id: number) => void;
		};
		if (typeof win.requestIdleCallback === "function") {
			const id = win.requestIdleCallback(() => prefetchPrimaryPageChunks(), { timeout: 600 });
			return () => win.cancelIdleCallback?.(id);
		}
		const timer = window.setTimeout(() => prefetchPrimaryPageChunks(), 250);
		return () => window.clearTimeout(timer);
	}, [projectActive]);

	// Sync up to 5 recent projects to the Desktop Menu Bar / System Tray using HubContext data (0 extra API calls).
	useEffect(() => {
		if (!isDesktop || projectActive !== true) return;
		const projects = hubSummary?.projects;
		if (!projects || projects.length === 0) return;
		const currentPath = activeProject?.path || activeProjectPath;
		void updateRecentProjects(
			buildTrayRecentProjects(
				projects.map((p) => ({
					id: p.id,
					name: p.name,
					path: p.path,
					lastUsed: p.lastUsed || "",
				})),
				currentPath,
			),
		).catch(() => {});
	}, [isDesktop, projectActive, hubSummary?.projects, activeProject?.path, activeProjectPath]);

	const refreshProjectStatus = useCallback(async () => {
		try {
			const status = await getProjectStatus();
			setProjectActive(status.active);
			if (status.projectPath) setActiveProjectPath(status.projectPath);
			if (status.version) setServerVersion(status.version);
		} catch {
			// Keep existing active state on transient refresh failure.
		}
	}, []);

	const refreshAfterWorkspaceSwitch = useCallback(async () => {
		invalidateClientReadCaches();
		closeTask();
		await Promise.all([refreshProjectStatus(), refetchConfig(), refreshSummary()]);
	}, [closeTask, refetchConfig, refreshProjectStatus, refreshSummary]);

	// Listen for Recent Project clicks from the macOS Menu Bar / Windows System Tray.
	useEffect(() => {
		if (!isDesktop) return;
		let active = true;
		let unsubscribe: (() => void) | null = null;

		void listenSwitchProject(async ({ id, path }) => {
			try {
				if (id) {
					await switchProject(id);
					await refreshProjectStatus();
					return;
				}
				if (path) {
					await workspaceApi.switchByPath(path);
					await refreshAfterWorkspaceSwitch();
				}
			} catch {
				if (path) {
					try {
						await workspaceApi.switchByPath(path);
						await refreshAfterWorkspaceSwitch();
					} catch {
						// Ignore invalid tray target
					}
				}
			}
		}).then((unlisten) => {
			if (!active) {
				unlisten();
			} else {
				unsubscribe = unlisten;
			}
		});

		return () => {
			active = false;
			unsubscribe?.();
		};
	}, [isDesktop, switchProject, refreshProjectStatus, refreshAfterWorkspaceSwitch]);

	// Sync live worker counts & active project to the Desktop Menu Bar / System Tray.
	useEffect(() => {
		if (!isDesktop) return;
		const runningWorkers = workersCtx?.counts.running ?? 0;
		const attentionWorkers = workersCtx?.counts.waitingApproval ?? 0;
		const activeName = activeProject?.name || config.name || null;
		void updateTrayStatus({
			runningWorkers,
			attentionWorkers,
			activeProject: activeName,
		});
	}, [isDesktop, workersCtx?.counts.running, workersCtx?.counts.waitingApproval, activeProject?.name, config.name]);

	// Listen for Tray navigation & update check / dialog events.
	useEffect(() => {
		if (!isDesktop) return;
		let active = true;
		const unsubs: Array<() => void> = [];

		void Promise.all([
			listenTrayNavigate(({ path }) => {
				if (!active) return;
				void navigateTo(path);
			}),
			listenOpenUpdateDialog((payload) => {
				if (!active) return;
				if (payload?.hasUpdate) {
					setDesktopUpdate(payload);
					setUpdateDismissed(false);
				}
				setUpdateDialogOpen(true);
			}),
			listenUpdateCheckResult((result) => {
				if (!active) return;
				if (result.hasUpdate) {
					setDesktopUpdate(result);
					setUpdateDismissed(false);
					setUpdateDialogOpen(true);
				} else {
					toast.success("Knowns Desktop is up to date", {
						description: result.currentVersion ? `Running v${result.currentVersion}` : undefined,
					});
				}
			}),
		]).then((fns) => {
			if (!active) {
				for (const fn of fns) fn();
			} else {
				unsubs.push(...fns);
			}
		});

		return () => {
			active = false;
			for (const fn of unsubs) fn();
		};
	}, [isDesktop]);

	// Non-blocking startup & periodic (4h) update check in Desktop mode, honoring autoCheckUpdates & skippedVersion.
	useEffect(() => {
		if (!isDesktop) return;
		let cancelled = false;

		const runBackgroundCheck = async () => {
			try {
				const prefs = await getDesktopSettings();
				if (cancelled || !prefs.autoCheckUpdates) return;
				const result = await checkForUpdates();
				if (cancelled || !result.hasUpdate) return;
				const latestClean = (result.latestVersion ?? "").replace(/^v/, "");
				const skippedClean = (prefs.skippedVersion ?? "").replace(/^v/, "");
				if (skippedClean && latestClean && skippedClean === latestClean) return;
				setDesktopUpdate(result);
				// Automatically pop the update dialog once per version per app session (still respects Skip / Later).
				if (latestClean) {
					let alreadyPrompted = false;
					try {
						alreadyPrompted = sessionStorage.getItem("knowns_update_prompted_version") === latestClean;
						if (!alreadyPrompted) sessionStorage.setItem("knowns_update_prompted_version", latestClean);
					} catch {
						// Ignore storage errors
					}
					if (!alreadyPrompted) {
						setUpdateDialogOpen(true);
					}
				}
			} catch {
				// Silent on offline or error.
			}
		};

		void runBackgroundCheck();
		const intervalId = window.setInterval(() => {
			void runBackgroundCheck();
		}, 4 * 60 * 60 * 1000);

		return () => {
			cancelled = true;
			window.clearInterval(intervalId);
		};
	}, [isDesktop]);

	useEffect(() => {
		directRequestRef.current.controller?.abort();
		const generation = directRequestRef.current.generation + 1;
		// The list holds summaries (no description, notes or time entries): an open task always comes from its own request.
		if (!requestedDirectTaskId || (projectActive === false && !activeProjectId)) {
			directRequestRef.current = { generation };
			setDirectTask(null);
			return;
		}
		const controller = new AbortController();
		directRequestRef.current = { generation, controller };
		api.getTask(requestedDirectTaskId, {
			signal: controller.signal,
			...(activeProjectId ? { projectId: activeProjectId } : {}),
		})
			.then((task) => {
				if (directRequestRef.current.generation === generation) setDirectTask(task);
			})
			.catch((error) => {
				if (!(error instanceof DOMException && error.name === "AbortError")) setDirectTask(null);
			});
		return () => controller.abort();
	}, [requestedDirectTaskId, activeProjectId, projectActive]);

	// After the sheet or a form changed a task, reload the open one next to the list.
	const refreshDirectTask = useCallback(() => {
		if (!requestedDirectTaskId || (projectActive === false && !activeProjectId)) return;
		api
			.getTask(requestedDirectTaskId, activeProjectId ? { projectId: activeProjectId } : undefined)
			.then((task) => setDirectTask((cur) => (cur?.id === task.id ? task : cur)))
			.catch(() => {});
	}, [requestedDirectTaskId, activeProjectId, projectActive]);

	useSSEEvent("tasks:updated", ({ task }) => {
		invalidateClientReadCaches();
		setDirectTask((current) => (current?.id === task.id ? task : current));
	});

	useSSEEvent("docs:updated", () => {
		invalidateClientReadCaches();
	});

	// Handle workspace switch in-place without a full browser reload.
	// Skip while WelcomePage onboarding is open so Step 2 (AI Connect) can finish.
	useSSEEvent("refresh", (data) => {
		invalidateClientReadCaches();
		if (data?.reason === "workspace-switch" && projectActive === true) {
			void refreshProjectStatus();
		}
	}, [projectActive, refreshProjectStatus]);

	const handleAddProject = useCallback(async () => {
		if (isDesktop && hasTauriIpc()) {
			const picked = await pickProjectFolder();
			if (!picked) return;
			const precheck = checkBlockedSystemFolder(picked);
			if (precheck.blocked) {
				toast.error(
					precheck.message ||
						"System and top-level personal folders cannot be initialized as Knowns projects.",
				);
				return;
			}
			try {
				await workspaceApi.switchByPath(picked);
				await refreshAfterWorkspaceSwitch();
			} catch (err) {
				if (isNotInitializedSwitchError(err)) {
					setPendingInitPath(picked);
				} else {
					toast.error(err instanceof Error ? err.message : "Could not open folder.");
				}
			}
			return;
		}
		setShowWorkspacePicker(true);
	}, [isDesktop, refreshAfterWorkspaceSwitch]);

	const handleProjectInitialized = useCallback(async () => {
		setPendingInitPath(null);
		await refreshAfterWorkspaceSwitch();
	}, [refreshAfterWorkspaceSwitch]);

	const handleTaskCreated = () => {
		refreshDirectTask();
		setTasksRefreshTrigger((n) => n + 1);
		void refreshSummary();
	};

	const toggleTheme = async (event: React.MouseEvent<HTMLButtonElement>) => {
		const newIsDark = !isDark;

		if (
			!document.startViewTransition ||
			window.matchMedia("(prefers-reduced-motion: reduce)").matches
		) {
			setIsDark(newIsDark);
			return;
		}

		const x = event.clientX;
		const y = event.clientY;
		const endRadius = Math.hypot(
			Math.max(x, window.innerWidth - x),
			Math.max(y, window.innerHeight - y),
		);

		const transition = document.startViewTransition(() => {
			setIsDark(newIsDark);
		});

		await transition.ready;

		document.documentElement.animate(
			{
				clipPath: [
					`circle(0px at ${x}px ${y}px)`,
					`circle(${endRadius}px at ${x}px ${y}px)`,
				],
			},
			{
				duration: MOTION.slow,
				easing: EASE.out,
				pseudoElement: "::view-transition-new(root)",
			},
		);
	};

	// The command menu binds ⌘K itself; these keep its props stable between renders.
	const handleOpenCreateForm = useCallback(() => setShowCreateForm(true), []);
	const handleOpenWorkspacePicker = useCallback(() => setShowWorkspacePicker(true), []);
	const handleToggleThemeQuietly = useCallback(() => setIsDark((dark) => !dark), []);

	const handleSearchTaskSelect = useCallback((task: Task) => {
		navigate({ to: `/tasks/${task.id}` });
	}, [navigate]);

	const handleSearchDocSelect = useCallback((doc?: { path?: string; filename?: string }) => {
		if (doc?.path) {
			navigate({ to: `/docs/${doc.path}` });
		} else if (doc?.filename) {
			navigate({ to: `/docs/${doc.filename}` });
		} else {
			navigate({ to: "/docs" });
		}
	}, [navigate]);

	const renderPage = () => {
		switch (deferredPage) {
			case "agents":
				return <AgentsWorkPage />;
			case "inbox":
				return <InboxPage />;
			case "dashboard":
				return (
					<DashboardPage
						onAddProject={() => void handleAddProject()}
						onSelectProject={() => setShowWorkspacePicker(true)}
					/>
				);
			// Kanban is no longer its own page: /kanban renders the unified Tasks
			// page pinned to the Board view, so existing links keep working.
			case "kanban":
			case "tasks": {
				const selectedTask = routeTaskId
					? (directTask?.id === routeTaskId ? directTask : null)
					: null;
				const boardRoute = deferredPage === "kanban";

				return (
					<TasksPage
						onTasksUpdate={handleTaskCreated}
						selectedTask={selectedTask}
						initialView={boardRoute ? "board" : undefined}
						detailBasePath={boardRoute ? "/kanban" : "/tasks"}
						refreshTrigger={tasksRefreshTrigger}
						onTaskClose={() => {
							navigate({ to: boardRoute ? "/kanban" : "/tasks" });
						}}
						onNewTask={() => setShowCreateForm(true)}
					/>
				);
			}
			case "docs":
				return <DocsPage />;
			case "graph":
				return <GraphPage />;
			case "memory":
				return <MemoryPage />;
			case "audit":
				return <AuditPage />;
			case "context":
				return <ContextPage />;
			case "runtime":
				return <RuntimePage />;
			case "integrations":
				return <IntegrationsPage />;
			case "imports":
				return <ImportsPage />;
			case "config":
				return <ConfigPage />;
			default:
				return (
					<TasksPage
						onTasksUpdate={handleTaskCreated}
						selectedTask={null}
						detailBasePath="/tasks"
						refreshTrigger={tasksRefreshTrigger}
						onTaskClose={() => {
							navigate({ to: "/tasks" });
						}}
						onNewTask={() => setShowCreateForm(true)}
					/>
				);
		}
	};

	const updateBanner =
		desktopUpdate?.hasUpdate && !updateDismissed ? (
			<div
				role="status"
				data-testid="desktop-update-banner"
				className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-muted/40 px-4 py-2 text-xs text-foreground"
			>
				<div className="flex min-w-0 items-center gap-2">
					<span className="truncate font-medium">
						Update available: Knowns {desktopUpdate.latestVersion ? `v${desktopUpdate.latestVersion.replace(/^v/, "")}` : "new release"}
					</span>
					<button
						type="button"
						onClick={() => setUpdateDialogOpen(true)}
						className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
					>
						{desktopUpdate.canAutoInstall ? "Install update" : "View release"}
						<ArrowUpRight className="h-3 w-3" />
					</button>
				</div>
				<button
					type="button"
					onClick={() => setUpdateDismissed(true)}
					aria-label="Dismiss update notification"
					className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted hover:text-foreground"
				>
					<X className="h-3.5 w-3.5" />
				</button>
			</div>
		) : null;

	const isWelcomeRoute = location.pathname.startsWith("/welcome");
	const canShowHub = (projectActive === true || onboardingSkipped) && !isWelcomeRoute;
	const showWelcome = (!canShowHub && projectActive === false) || isWelcomeRoute;

	return (
		<ThemeContext.Provider value={{ isDark, toggle: toggleTheme }}>
			{projectActive === null && !onboardingSkipped && !isWelcomeRoute && (
				<div className="flex flex-1 items-center justify-center min-h-screen">
					<Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
				</div>
			)}
			{showWelcome && (
				<div className="flex h-dvh flex-col overflow-hidden">
					<WelcomePage
						updateAvailableVersion={
							desktopUpdate?.hasUpdate && !updateDismissed
								? (desktopUpdate.latestVersion ?? null)
								: null
						}
						onOpenUpdate={() => setUpdateDialogOpen(true)}
						onBack={
							(projectActive === true || onboardingSkipped) && isWelcomeRoute
								? () => {
										void navigate({ to: "/tasks" });
									}
								: undefined
						}
						onProjectSelected={(opts) => {
							if (opts?.skippedProject) {
								try {
									sessionStorage.setItem("knowns_onboarding_skipped", "1");
								} catch {
									// Ignore storage errors
								}
								setOnboardingSkipped(true);
								setWorkScope({ kind: "all" });
								setKnowledgeScope({ kind: "all" });
								void refreshSummary();
								if (isWelcomeRoute) {
									void navigate({ to: "/tasks" });
								}
								return;
							}
							try {
								sessionStorage.removeItem("knowns_onboarding_skipped");
							} catch {
								// Ignore storage errors
							}
							if (isWelcomeRoute) {
								void refreshAfterWorkspaceSwitch().then(() => navigate({ to: "/tasks" }));
							} else {
								window.location.reload();
							}
						}}
					/>
				</div>
			)}
			{canShowHub && (
			<SidebarProvider
				storageKey={SIDEBAR_STORAGE_KEY}
				defaultCollapsed={sidebarStartsCollapsed}
				className={cn("h-dvh overflow-hidden", isMacDesktop && "flex-col")}
			>
				{isMacDesktop && (
					<header
						data-tauri-drag-region=""
						className="flex h-10 w-full shrink-0 items-center gap-2 border-b border-border/50 bg-background pl-[78px] pr-3 select-none"
					>
						<SidebarTrigger labels={{ collapse: "Collapse sidebar", expand: "Expand sidebar" }} />
						<Separator orientation="vertical" className="mr-1 h-4" />
						<AppBreadcrumb
							currentPage={currentPage}
							projectName={config.name || "Knowns"}
						/>
						<div data-tauri-drag-region="" className="flex-1 self-stretch" />
						<HeaderTimeTracker
							onTaskClick={(taskId) => {
								navigate({ to: `/tasks/${taskId}` });
							}}
						/>
						<ActivityTray />
						<NotificationBell />
					</header>
				)}
				<div className={cn("flex min-h-0 flex-1 overflow-hidden", !isMacDesktop && "w-full")}>
				<HubSidebar
					currentPage={currentPage}
					onSearchClick={() => setShowCommandDialog(true)}
					onWorkspacePickerClick={() => setShowWorkspacePicker(true)}
					onAddProjectClick={() => void handleAddProject()}
					isDark={isDark}
					onThemeToggle={toggleTheme}
					serverVersion={serverVersion}
				/>
					<SidebarInset className="overflow-hidden bg-background">
					<main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
						{updateBanner}
						{!isMacDesktop && (
						<header
							data-tauri-drag-region={isDesktop ? "" : undefined}
							className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border/50 bg-background px-2 sm:gap-2 sm:px-4 select-none"
						>
							<SidebarTrigger className="-ml-1" labels={{ collapse: "Collapse sidebar", expand: "Expand sidebar" }} />
							<Separator orientation="vertical" className="mr-1 h-4 sm:mr-2" />
							<AppBreadcrumb
								currentPage={currentPage}
								projectName={config.name || "Knowns"}
							/>
							<div data-tauri-drag-region={isDesktop ? "" : undefined} className="flex-1 self-stretch" />
							<HeaderTimeTracker
								onTaskClick={(taskId) => {
									navigate({ to: `/tasks/${taskId}` });
								}}
							/>
							<ActivityTray />
							<NotificationBell />
						</header>
						)}

						<div className="flex-1 w-full overflow-x-hidden flex flex-col overflow-y-auto">
							<ErrorBoundary>
								<Suspense fallback={<PageLoading />}>
									<div
										key={`${deferredPage}:${activeProjectId ?? ""}`}
										className="animate-kn-page-in flex-1 flex flex-col min-h-0"
									>
										{renderPage()}
									</div>
								</Suspense>
						</ErrorBoundary>
					</div>
					</main>
					</SidebarInset>
				</div>

					<TaskCreateForm
					isOpen={showCreateForm}
					onClose={() => setShowCreateForm(false)}
					onCreated={handleTaskCreated}
				/>

				<SearchCommandDialog
					open={showCommandDialog}
					onOpenChange={setShowCommandDialog}
					onTaskSelect={handleSearchTaskSelect}
					onDocSelect={handleSearchDocSelect}
					onNewTask={handleOpenCreateForm}
					onSwitchWorkspace={handleOpenWorkspacePicker}
					isDark={isDark}
					onToggleTheme={handleToggleThemeQuietly}
				/>

				<WorkspacePicker
					open={showWorkspacePicker}
					onOpenChange={setShowWorkspacePicker}
					onSwitched={() => void refreshAfterWorkspaceSwitch()}
				/>

				<InitRepoDialog
					path={pendingInitPath}
					onOpenChange={(nextOpen) => {
						if (!nextOpen) setPendingInitPath(null);
					}}
					onInitialized={handleProjectInitialized}
				/>

				<TaskDetailSheet
					task={currentTaskId && directTask?.id === currentTaskId ? directTask : null}
					onClose={closeTask}
					onUpdate={(updatedTask) => {
						setDirectTask((cur) => (cur?.id === updatedTask.id ? updatedTask : cur));
					}}
					onLifecycleChange={handleTaskCreated}
				/>

				<WorkerOnboardingDialog />

				<WorkerLaunchDialog
					onLaunched={(worker) => {
						void navigateTo(`/agents?worker=${encodeURIComponent(worker.id)}`);
					}}
				/>

				<WorkerProfilesDialog />
			</SidebarProvider>
			)}
			<DesktopUpdateDialog
				open={updateDialogOpen}
				onOpenChange={setUpdateDialogOpen}
				update={desktopUpdate}
				onSkipVersion={(ver) => {
					setUpdateDismissed(true);
					void updateDesktopSettings({ skippedVersion: ver }).catch(() => {});
				}}
			/>
			<Toaster />
		</ThemeContext.Provider>
	);
}

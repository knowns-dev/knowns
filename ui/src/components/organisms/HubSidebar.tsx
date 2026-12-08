import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
	Activity,
	BookOpen,
	Bot,
	Brain,
	CheckSquare,
	ChevronDown,
	ChevronRight,
	Download,
	ExternalLink,
	Eye,
	EyeOff,
	FileText,
	Folder,
	FolderOpen,
	Github,
	Inbox,
	Layers,
	LayoutDashboard,
	ListTodo,
	Loader2,
	Monitor,
	Moon,
	MoreHorizontal,
	Network,
	Pin,
	PinOff,
	Plug,
	Plus,
	ScrollText,
	Search,
	Settings,
	Sparkles,
	Sun,
} from "lucide-react";
import {
	hubApi,
	type HubKnowledgeItem,
	type HubProjectSummary,
	type WorkerRecord,
} from "@/ui/api/client";
import { useSidebar } from "@/ui/components/ui/knowns/blocks/sidebar/sidebar";
import { Menu, type MenuItem } from "@/ui/components/ui/knowns/menu";
import { Sheet } from "@/ui/components/ui/knowns/sheet";
import { Tooltip } from "@/ui/components/ui/knowns/tooltip";
import { useConfig } from "@/ui/contexts/ConfigContext";
import { useHubOptional } from "@/ui/contexts/HubContext";
import { useSSEEvent } from "@/ui/contexts/SSEContext";
import { useUiMode } from "@/ui/contexts/UiModeContext";
import { useWorkersOptional } from "@/ui/contexts/WorkersContext";
import { openExternalUrl } from "@/ui/lib/desktop";
import { cn } from "@/ui/lib/utils";
import {
	buildInboxItems,
	countUnreadInboxItems,
	findLiveWorkerForTask,
	getAgentShortBadge,
	INBOX_DISMISSED_STORAGE_KEY,
	INBOX_READ_STORAGE_KEY,
	INBOX_STATE_CHANGED_EVENT,
	loadInboxKeySet,
} from "@/ui/pages/inboxHelpers";
import { ConnectionStatus } from "../atoms";
import {
	countHiddenProjects,
	countVisibleProjects,
	formatActiveTasksPreview,
	formatWorkspaceTooltip,
	hasOverflowProjects,
	resolveRailSection,
	resolveSidebarMode,
	selectHiddenProjects,
	selectVisibleSidebarProjects,
} from "./hubHelpers";

export interface HubSidebarProps {
	currentPage: string;
	onSearchClick: () => void;
	onWorkspacePickerClick: () => void;
	onAddProjectClick: () => void;
	isDark: boolean;
	onThemeToggle: (event: React.MouseEvent<HTMLButtonElement>) => void;
	serverVersion?: string;
}

const CONTEXTUAL_ROW = cn(
	"group relative flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-[13px] text-muted-foreground outline-none",
	"transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
	"hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
	"aria-[current=page]:bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] aria-[current=page]:font-medium aria-[current=page]:text-foreground",
);

const RAIL_BUTTON = cn(
	"relative flex size-9 cursor-pointer items-center justify-center rounded-lg text-muted-foreground outline-none",
	"transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
	"hover:bg-muted/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
);

const RAIL_BUTTON_ACTIVE =
	"bg-[color-mix(in_srgb,var(--foreground)_10%,transparent)] text-foreground shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_8%,transparent)]";

function statusDotClass(status: string): string {
	switch (status) {
		case "in-progress":
			return "bg-amber-500";
		case "in-review":
			return "bg-emerald-500";
		case "blocked":
		case "urgent":
			return "bg-destructive";
		default:
			return "bg-muted-foreground/60";
	}
}

function CountPill({ value }: { value: number }) {
	return (
		<span className="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground">
			{value}
		</span>
	);
}

function SectionHeading({
	label,
	action,
}: {
	label: string;
	action?: ReactNode;
}) {
	return (
		<div className="flex h-7 items-center justify-between gap-1 px-2.5">
			<span className="truncate text-[11px] font-medium uppercase tracking-wider text-muted-foreground/80">
				{label}
			</span>
			{action}
		</div>
	);
}

interface ProjectRowProps {
	project: HubProjectSummary;
	mode: "work" | "knowledge";
	workers: readonly WorkerRecord[];
	isSelected: boolean;
	isSwitching: boolean;
	expanded: boolean;
	onToggleExpand: () => void;
	onSelect: () => void;
	onTaskClick: (taskId: string) => void;
	onPinToggle: () => void;
	onHide: () => void;
}

function ProjectRow({
	project,
	mode,
	workers,
	isSelected,
	isSwitching,
	expanded,
	onToggleExpand,
	onSelect,
	onTaskClick,
	onPinToggle,
	onHide,
}: ProjectRowProps) {
	const previews = mode === "work" ? formatActiveTasksPreview(project.activeTasksPreview) : [];
	const canExpand = mode === "work" && previews.length > 0;
	const countValue = mode === "work" ? project.counts.openTasks : project.counts.docs;

	const menuItems: MenuItem[] = [
		{
			id: project.pinned ? "unpin" : "pin",
			label: project.pinned ? "Unpin" : "Pin to top",
			icon: project.pinned ? <PinOff /> : <Pin />,
		},
		{
			id: "hide",
			label: "Hide project",
			icon: <EyeOff />,
		},
	];

	return (
		<div className="flex flex-col">
			<div
				className={cn(
					"group/proj relative flex h-8 w-full min-w-0 items-center gap-1 rounded-lg px-1.5 text-[13px] transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
					isSelected
						? "bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] font-medium text-foreground"
						: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
				)}
			>
				{mode === "work" ? (
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							if (canExpand) onToggleExpand();
						}}
						disabled={!canExpand}
						aria-label={expanded ? `Collapse ${project.name} active tasks` : `Expand ${project.name} active tasks`}
						aria-expanded={canExpand ? expanded : undefined}
						className={cn(
							"flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
							canExpand
								? "cursor-pointer hover:bg-muted hover:text-foreground"
								: "pointer-events-none opacity-0",
						)}
					>
						<ChevronRight
							className={cn(
								"size-3.5 transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
								expanded && "rotate-90",
							)}
						/>
					</button>
				) : (
					<span aria-hidden="true" className="w-1 shrink-0" />
				)}

				<button
					type="button"
					onClick={onSelect}
					aria-current={isSelected ? "page" : undefined}
					className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
					title={project.path}
				>
					{project.isActive ? (
						<FolderOpen className="size-3.5 shrink-0 text-foreground/80" />
					) : (
						<Folder className="size-3.5 shrink-0 text-muted-foreground" />
					)}
					<span className="min-w-0 flex-1 truncate">{project.name}</span>
					{project.pinned && (
						<Pin
							aria-label="Pinned"
							className="size-2.5 shrink-0 text-muted-foreground/60"
						/>
					)}
				</button>

				<div className="flex shrink-0 items-center gap-0.5 pr-0.5">
					{isSwitching ? (
						<Loader2 className="size-3.5 animate-spin text-muted-foreground" />
					) : (
						<span className="px-1 text-[11px] font-medium tabular-nums text-muted-foreground group-hover/proj:hidden group-focus-within/proj:hidden">
							{countValue}
						</span>
					)}
					<Menu
						aria-label={`Actions for ${project.name}`}
						align="end"
						side="bottom"
						items={menuItems}
						onSelect={(item) => {
							if (item.id === "pin" || item.id === "unpin") onPinToggle();
							else if (item.id === "hide") onHide();
						}}
						trigger={
							<button
								type="button"
								onClick={(e) => e.stopPropagation()}
								aria-label={`Project options for ${project.name}`}
								className={cn(
									"hidden size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none",
									"hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
									"group-hover/proj:inline-flex group-focus-within/proj:inline-flex",
									isSwitching && "hidden!",
								)}
							>
								<MoreHorizontal className="size-3.5" />
							</button>
						}
					/>
				</div>
			</div>

			{canExpand && expanded && (
				<div className="my-0.5 ml-4 flex flex-col gap-0.5 border-l border-border/60 pl-2.5">
					{previews.map((task) => {
						const liveWorker = findLiveWorkerForTask(workers, task.id, project.id);
						const waitingApproval = liveWorker?.state === "waiting_approval";
						return (
							<button
								key={task.id}
								type="button"
								onClick={() => onTaskClick(task.id)}
								title={
									liveWorker
										? `${task.id} (${task.statusLabel}): ${task.title} · Live worker (${liveWorker.agent})`
										: `${task.id} (${task.statusLabel}): ${task.title}`
								}
								className="flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[12px] text-muted-foreground outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
							>
								<span
									aria-hidden="true"
									className={cn("size-1.5 shrink-0 rounded-full", statusDotClass(task.status))}
								/>
								<span className="min-w-0 flex-1 truncate">{task.title}</span>
								{liveWorker && (
									<span
										className={cn(
											"inline-flex shrink-0 items-center gap-1 rounded border px-1 py-0.5 font-mono text-[9.5px] font-medium leading-none",
											waitingApproval
												? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:text-amber-300"
												: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300",
										)}
									>
										<span
											className={cn(
												"size-1.5 rounded-full",
												waitingApproval ? "bg-amber-500" : "bg-emerald-500",
											)}
										/>
										{getAgentShortBadge(liveWorker.agent)}
									</span>
								)}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}

export function HubSidebar({
	currentPage,
	onSearchClick,
	onWorkspacePickerClick,
	onAddProjectClick,
	isDark,
	onThemeToggle,
	serverVersion,
}: HubSidebarProps) {
	const navigate = useNavigate();
	const { collapsed, setCollapsed, isMobile, mobileOpen, setMobileOpen, sheetId } = useSidebar();
	const { config } = useConfig();
	const { isSimpleMode, isDesktop } = useUiMode();
	const hub = useHubOptional();
	const workersCtx = useWorkersOptional();

	const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
	const [showHiddenProjects, setShowHiddenProjects] = useState(false);
	const [draftDecisions, setDraftDecisions] = useState<HubKnowledgeItem[]>([]);
	const [inboxReadKeys, setInboxReadKeys] = useState<Set<string>>(() =>
		loadInboxKeySet(INBOX_READ_STORAGE_KEY),
	);
	const [inboxDismissedKeys, setInboxDismissedKeys] = useState<Set<string>>(() =>
		loadInboxKeySet(INBOX_DISMISSED_STORAGE_KEY),
	);
	const decisionsGenRef = useRef(0);

	const loadDecisionsForBadge = useCallback(async (signal?: AbortSignal) => {
		const gen = ++decisionsGenRef.current;
		try {
			const res = await hubApi.getKnowledge({ kind: "decisions", signal });
			if (decisionsGenRef.current !== gen) return;
			setDraftDecisions(res.items ?? []);
		} catch {
			// Best-effort badge refresh
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void loadDecisionsForBadge(controller.signal);
		return () => controller.abort();
	}, [loadDecisionsForBadge]);

	useSSEEvent("refresh", () => void loadDecisionsForBadge(), [loadDecisionsForBadge]);
	useSSEEvent("hub:refresh", () => void loadDecisionsForBadge(), [loadDecisionsForBadge]);
	useSSEEvent("inbox:updated", () => void loadDecisionsForBadge(), [loadDecisionsForBadge]);

	useEffect(() => {
		const syncInboxKeys = () => {
			setInboxReadKeys(loadInboxKeySet(INBOX_READ_STORAGE_KEY));
			setInboxDismissedKeys(loadInboxKeySet(INBOX_DISMISSED_STORAGE_KEY));
		};
		window.addEventListener(INBOX_STATE_CHANGED_EVENT, syncInboxKeys);
		window.addEventListener("storage", syncInboxKeys);
		return () => {
			window.removeEventListener(INBOX_STATE_CHANGED_EVENT, syncInboxKeys);
			window.removeEventListener("storage", syncInboxKeys);
		};
	}, []);

	const workersList = workersCtx?.workers ?? [];
	const liveAgentCount =
		(workersCtx?.counts.running ?? 0) + (workersCtx?.counts.waitingApproval ?? 0);
	const inboxBadgeCount = useMemo(() => {
		const items = buildInboxItems(workersList, draftDecisions);
		return countUnreadInboxItems(items, inboxReadKeys, inboxDismissedKeys);
	}, [workersList, draftDecisions, inboxReadKeys, inboxDismissedKeys]);

	const isInboxPage = currentPage === "inbox";
	const railSection = isInboxPage ? "inbox" : resolveRailSection(currentPage);
	const sidebarMode = resolveSidebarMode(currentPage);

	const summary = hub?.summary ?? null;
	const projects = summary?.projects ?? [];
	const totals = summary?.totals;
	const activeProjectId = hub?.activeProjectId ?? null;
	const activeProject = hub?.activeProject ?? null;
	const switchingProjectId = hub?.switchingProjectId ?? null;
	const workScope = hub?.workScope ?? { kind: "project", projectId: activeProjectId ?? "" };
	const knowledgeScope = hub?.knowledgeScope ?? { kind: "project", projectId: activeProjectId ?? "" };
	const showAllProjects = hub?.showAllProjects ?? false;

	const visibleProjects = selectVisibleSidebarProjects(projects, showAllProjects);
	const totalVisibleCount = countVisibleProjects(projects);
	const hiddenProjects = selectHiddenProjects(projects);
	const hiddenCount = countHiddenProjects(projects);
	const hasOverflow = hasOverflowProjects(projects);
	const totalRepoCount = totals?.projects ?? projects.length;
	const workspaceTooltip = formatWorkspaceTooltip(totalRepoCount);
	const activeProjectName = activeProject?.name || config.name || "Knowns";
	const version = serverVersion || import.meta.env.APP_VERSION;

	const closeMobile = () => {
		if (isMobile) setMobileOpen(false);
	};

	const ensureExpandedOnDesktop = () => {
		if (!isMobile && collapsed) setCollapsed(false);
	};

	const toggleProjectExpand = (projectId: string) => {
		setExpandedProjects((prev) => {
			const next = new Set(prev);
			if (next.has(projectId)) next.delete(projectId);
			else next.add(projectId);
			return next;
		});
	};

	const handleRailWorkClick = () => {
		ensureExpandedOnDesktop();
		closeMobile();
		if (railSection !== "work") {
			navigate({ to: "/tasks" });
		}
	};

	const handleRailDocsClick = () => {
		ensureExpandedOnDesktop();
		closeMobile();
		if (railSection !== "knowledge") {
			navigate({ to: "/docs" });
		}
	};

	const handleSelectWorkView = (kind: "mine" | "all") => {
		hub?.setWorkScope({ kind });
		closeMobile();
		navigate({ to: "/tasks" });
	};

	const handleSelectWorkProject = async (projectId: string) => {
		closeMobile();
		if (hub) {
			try {
				await hub.switchProject(projectId);
				hub.setWorkScope({ kind: "project", projectId });
			} catch {
				return;
			}
		}
		navigate({ to: "/tasks" });
	};

	const handleSelectInlineTask = async (projectId: string, taskId: string) => {
		closeMobile();
		if (hub && projectId !== activeProjectId) {
			try {
				await hub.switchProject(projectId);
			} catch {
				return;
			}
		}
		hub?.setWorkScope({ kind: "project", projectId });
		navigate({ to: `/tasks/${encodeURIComponent(taskId)}` });
	};

	const handleSelectKnowledgeLibrary = (kind: "all" | "specs" | "decisions" | "memory") => {
		hub?.setKnowledgeScope({ kind });
		closeMobile();
		if (kind === "decisions") {
			navigate({ to: "/decisions" });
		} else if (kind === "memory") {
			navigate({ to: "/memory" });
		} else {
			navigate({ to: "/docs" });
		}
	};

	const handleSelectKnowledgeProject = async (projectId: string) => {
		closeMobile();
		if (hub) {
			try {
				await hub.switchProject(projectId);
				hub.setKnowledgeScope({ kind: "project", projectId });
			} catch {
				return;
			}
		}
		navigate({ to: "/docs" });
	};

	const proOverflowItems: MenuItem[] = [
		{ id: "dashboard", label: "Dashboard", icon: <LayoutDashboard /> },
		{ id: "graph", label: "Graph", icon: <Network /> },
		{ id: "decisions", label: "Decisions", icon: <ScrollText /> },
		{ id: "memory", label: "Memories", icon: <Brain /> },
		{ id: "context", label: "Context pack", icon: <Layers /> },
		{ id: "imports", label: "Imports", icon: <Download /> },
		{ id: "runtime", label: "Runtime", icon: <Monitor /> },
		{ id: "audit", label: "Audit Trail", icon: <Activity /> },
	];

	const handleProOverflowSelect = (item: MenuItem) => {
		closeMobile();
		switch (item.id) {
			case "dashboard":
				navigate({ to: "/dashboard" });
				break;
			case "graph":
				navigate({ to: "/graph" });
				break;
			case "decisions":
				hub?.setKnowledgeScope({ kind: "decisions" });
				navigate({ to: "/decisions" });
				break;
			case "memory":
				hub?.setKnowledgeScope({ kind: "memory" });
				navigate({ to: "/memory" });
				break;
			case "context":
				navigate({ to: "/context" });
				break;
			case "imports":
				navigate({ to: "/imports" });
				break;
			case "runtime":
				navigate({ to: "/runtime" });
				break;
			case "audit":
				navigate({ to: "/audit" });
				break;
		}
	};

	const isTasksRoute = currentPage === "tasks" || currentPage === "kanban";
	const isMyTasksActive = isTasksRoute && workScope.kind === "mine";
	const isAllTasksActive = isTasksRoute && workScope.kind === "all";

	const projectsListBlock = (
		<div className="flex flex-col gap-0.5">
			<SectionHeading
				label={sidebarMode === "work" ? "Projects" : "By Project"}
				action={
					<Tooltip content="Add or open project" side="right">
						<button
							type="button"
							onClick={() => {
								closeMobile();
								onAddProjectClick();
							}}
							aria-label="Add project"
							className="flex size-5 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
						>
							<Plus className="size-3.5" />
						</button>
					</Tooltip>
				}
			/>

			{hub?.loading && !summary ? (
				<div className="flex flex-col gap-1 px-2 py-1">
					{[0, 1, 2].map((idx) => (
						<div key={idx} className="h-7 animate-pulse rounded-md bg-muted/50" />
					))}
				</div>
			) : visibleProjects.length === 0 ? (
				<div className="px-2.5 py-2 text-xs text-muted-foreground">
					No visible projects yet.
				</div>
			) : (
				<div className="flex flex-col gap-0.5">
					{visibleProjects.map((project) => {
						const isSelected =
							sidebarMode === "work"
								? isTasksRoute &&
									workScope.kind === "project" &&
									(workScope.projectId === project.id || (!workScope.projectId && project.isActive))
								: currentPage === "docs" &&
									knowledgeScope.kind === "project" &&
									(knowledgeScope.projectId === project.id || (!knowledgeScope.projectId && project.isActive));

						return (
							<ProjectRow
								key={project.id}
								project={project}
								mode={sidebarMode}
								workers={workersList}
								isSelected={isSelected}
								isSwitching={switchingProjectId === project.id}
								expanded={expandedProjects.has(project.id)}
								onToggleExpand={() => toggleProjectExpand(project.id)}
								onSelect={() => {
									if (sidebarMode === "work") {
										void handleSelectWorkProject(project.id);
									} else {
										void handleSelectKnowledgeProject(project.id);
									}
								}}
								onTaskClick={(taskId) => {
									void handleSelectInlineTask(project.id, taskId);
								}}
								onPinToggle={() => {
									if (!hub) return;
									if (project.pinned) void hub.unpinProject(project.id);
									else void hub.pinProject(project.id);
								}}
								onHide={() => {
									if (!hub) return;
									void hub.hideProject(project.id);
								}}
							/>
						);
					})}
				</div>
			)}

			{hasOverflow && (
				<button
					type="button"
					onClick={() => hub?.setShowAllProjects(!showAllProjects)}
					className="mt-0.5 flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-left text-[12px] font-medium text-muted-foreground outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
				>
					<ChevronDown
						className={cn(
							"size-3.5 transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-out)",
							showAllProjects && "rotate-180",
						)}
					/>
					<span className="tabular-nums">
						{showAllProjects ? "Show fewer" : `All ${totalVisibleCount} projects`}
					</span>
				</button>
			)}

			{hiddenCount > 0 && (
				<div className="mt-1 flex flex-col gap-0.5">
					<button
						type="button"
						onClick={() => setShowHiddenProjects((v) => !v)}
						aria-expanded={showHiddenProjects}
						className="flex h-7 w-full cursor-pointer items-center justify-between rounded-lg px-2.5 text-left text-[12px] text-muted-foreground/80 outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
					>
						<span className="flex items-center gap-1.5">
							<EyeOff className="size-3" />
							<span className="tabular-nums">Hidden ({hiddenCount})</span>
						</span>
						<ChevronRight
							className={cn(
								"size-3 transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-out)",
								showHiddenProjects && "rotate-90",
							)}
						/>
					</button>
					{showHiddenProjects && (
						<div className="flex flex-col gap-0.5 pl-2">
							{hiddenProjects.map((project) => (
								<div
									key={project.id}
									className="flex h-7 items-center justify-between gap-2 rounded-md px-2 text-[12px] text-muted-foreground"
								>
									<span className="min-w-0 flex-1 truncate">{project.name}</span>
									<button
										type="button"
										onClick={() => void hub?.unhideProject(project.id)}
										className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
									>
										<Eye className="size-3" />
										Show
									</button>
								</div>
							))}
						</div>
					)}
				</div>
			)}
		</div>
	);

	const contextualBody = (
		<div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
			{/* Contextual panel header */}
			<div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
				<div className="min-w-0 flex-1">
					<div className="truncate text-[13px] font-semibold tracking-tight text-foreground">
						{sidebarMode === "work" ? "Work" : "Knowledge"}
					</div>
					<div className="truncate text-[11px] text-muted-foreground">
						{activeProjectName}
					</div>
				</div>
				<Tooltip content="Quick search (⌘K)" side="bottom">
					<button
						type="button"
						onClick={() => {
							closeMobile();
							onSearchClick();
						}}
						aria-label="Open quick search"
						className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
					>
						<Search className="size-3.5" />
					</button>
				</Tooltip>
			</div>

			{/* Scrollable contextual sections */}
			<div className="kn-scroll-auto flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overflow-x-hidden px-2 py-3">
				{sidebarMode === "work" ? (
					<>
						<div className="flex flex-col gap-0.5">
							<SectionHeading label="Views" />
							<button
								type="button"
								onClick={() => handleSelectWorkView("mine")}
								aria-current={isMyTasksActive ? "page" : undefined}
								className={CONTEXTUAL_ROW}
							>
								<CheckSquare className="size-4 shrink-0" />
								<span className="min-w-0 flex-1 truncate">My tasks</span>
							</button>
							<Link
								to="/agents"
								onClick={closeMobile}
								aria-current={currentPage === "agents" ? "page" : undefined}
								className={CONTEXTUAL_ROW}
							>
								<Bot className="size-4 shrink-0" />
								<span className="min-w-0 flex-1 truncate">Agents&apos; work</span>
								{liveAgentCount > 0 && (
									<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-emerald-700 dark:bg-emerald-400/12 dark:text-emerald-300">
										<span className="size-1.5 rounded-full bg-emerald-500" />
										{liveAgentCount}
									</span>
								)}
							</Link>
							<button
								type="button"
								onClick={() => handleSelectWorkView("all")}
								aria-current={isAllTasksActive ? "page" : undefined}
								className={CONTEXTUAL_ROW}
							>
								<ListTodo className="size-4 shrink-0" />
								<span className="min-w-0 flex-1 truncate">All tasks</span>
								{totals && <CountPill value={totals.openTasks} />}
							</button>
						</div>

						{projectsListBlock}

						{!isSimpleMode && (
							<div className="flex flex-col gap-0.5">
								<SectionHeading label="System" />
								<Link
									to="/dashboard"
									onClick={closeMobile}
									aria-current={currentPage === "dashboard" ? "page" : undefined}
									className={CONTEXTUAL_ROW}
								>
									<LayoutDashboard className="size-4 shrink-0" />
									<span className="min-w-0 flex-1 truncate">Dashboard</span>
								</Link>
								<Link
									to="/imports"
									onClick={closeMobile}
									aria-current={currentPage === "imports" ? "page" : undefined}
									className={CONTEXTUAL_ROW}
								>
									<Download className="size-4 shrink-0" />
									<span className="min-w-0 flex-1 truncate">Imports</span>
								</Link>
								<Link
									to="/runtime"
									onClick={closeMobile}
									aria-current={currentPage === "runtime" ? "page" : undefined}
									className={CONTEXTUAL_ROW}
								>
									<Monitor className="size-4 shrink-0" />
									<span className="min-w-0 flex-1 truncate">Runtime</span>
								</Link>
								<Link
									to="/audit"
									onClick={closeMobile}
									aria-current={currentPage === "audit" ? "page" : undefined}
									className={CONTEXTUAL_ROW}
								>
									<Activity className="size-4 shrink-0" />
									<span className="min-w-0 flex-1 truncate">Audit Trail</span>
								</Link>
								<div className="px-2 pt-1.5">
									<ConnectionStatus />
								</div>
							</div>
						)}
					</>
				) : (
					<>
						<div className="flex flex-col gap-0.5">
							<SectionHeading label="Library" />
							<button
								type="button"
								onClick={() => handleSelectKnowledgeLibrary("all")}
								aria-current={
									currentPage === "docs" &&
									(knowledgeScope.kind === "all" || knowledgeScope.kind === "docs")
										? "page"
										: undefined
								}
								className={CONTEXTUAL_ROW}
							>
								<FileText className="size-4 shrink-0" />
								<span className="min-w-0 flex-1 truncate">All docs</span>
								{totals && <CountPill value={totals.docs} />}
							</button>
							<button
								type="button"
								onClick={() => handleSelectKnowledgeLibrary("specs")}
								aria-current={
									currentPage === "docs" && knowledgeScope.kind === "specs"
										? "page"
										: undefined
								}
								className={CONTEXTUAL_ROW}
							>
								<BookOpen className="size-4 shrink-0" />
								<span className="min-w-0 flex-1 truncate">Specs</span>
								{totals && <CountPill value={totals.specs} />}
							</button>
							<button
								type="button"
								onClick={() => handleSelectKnowledgeLibrary("decisions")}
								aria-current={currentPage === "decisions" ? "page" : undefined}
								className={CONTEXTUAL_ROW}
							>
								<ScrollText className="size-4 shrink-0" />
								<span className="min-w-0 flex-1 truncate">Decisions</span>
								{totals && <CountPill value={totals.decisions} />}
							</button>
							<button
								type="button"
								onClick={() => handleSelectKnowledgeLibrary("memory")}
								aria-current={currentPage === "memory" ? "page" : undefined}
								className={CONTEXTUAL_ROW}
							>
								<Brain className="size-4 shrink-0" />
								<span className="min-w-0 flex-1 truncate">Memory</span>
								{totals && <CountPill value={totals.memories} />}
							</button>
						</div>

						{projectsListBlock}

						{!isSimpleMode && (
							<div className="flex flex-col gap-0.5">
								<SectionHeading label="Explore" />
								<Link
									to="/graph"
									onClick={closeMobile}
									aria-current={currentPage === "graph" ? "page" : undefined}
									className={CONTEXTUAL_ROW}
								>
									<Network className="size-4 shrink-0" />
									<span className="min-w-0 flex-1 truncate">Graph</span>
								</Link>
								<Link
									to="/context"
									onClick={closeMobile}
									aria-current={currentPage === "context" ? "page" : undefined}
									className={CONTEXTUAL_ROW}
								>
									<Layers className="size-4 shrink-0" />
									<span className="min-w-0 flex-1 truncate">Context pack</span>
								</Link>
							</div>
						)}
					</>
				)}
			</div>

			{/* Subtle web footer */}
			{!isDesktop && (
				<div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
					<a
						href="https://github.com/knowns-dev/knowns"
						target="_blank"
						rel="noopener noreferrer"
						onClick={(e) => {
							if (isDesktop) {
								e.preventDefault();
								void openExternalUrl("https://github.com/knowns-dev/knowns");
							}
						}}
						className="flex items-center gap-1 rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
					>
						<Github className="size-3" />
						GitHub
						<ExternalLink className="size-2.5" />
					</a>
					{version && (
						<a
							href="https://knowns.sh/changelog"
							target="_blank"
							rel="noopener noreferrer"
							onClick={(e) => {
								if (isDesktop) {
									e.preventDefault();
									void openExternalUrl("https://knowns.sh/changelog");
								}
							}}
							className="max-w-[110px] truncate rounded-sm font-mono outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
							title={version}
						>
							{version}
						</a>
					)}
				</div>
			)}
		</div>
	);

	const primaryRail = (
		<nav
			aria-label="Primary sections"
			className="flex h-full w-14 shrink-0 flex-col items-center border-r border-border/60 bg-muted/40 py-2.5 select-none"
		>
			{/* Top: Local Workspace badge */}
			<Tooltip content={workspaceTooltip} side="right">
				<button
					type="button"
					onClick={() => {
						closeMobile();
						onWorkspacePickerClick();
					}}
					aria-label={workspaceTooltip}
					className="mb-3 flex size-8 cursor-pointer items-center justify-center rounded-lg bg-foreground text-[13px] font-semibold text-background shadow-xs outline-none transition-opacity duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50"
				>
					L
				</button>
			</Tooltip>

			{/* Primary sections: Inbox -> Work -> Docs -> Tools -> Search */}
			<div className="flex flex-1 flex-col items-center gap-1.5">
				<Tooltip
					content={inboxBadgeCount > 0 ? `Inbox (${inboxBadgeCount} unread)` : "Inbox"}
					side="right"
				>
					<Link
						to="/inbox"
						onClick={closeMobile}
						aria-label={inboxBadgeCount > 0 ? `Inbox, ${inboxBadgeCount} unread` : "Inbox"}
						aria-current={railSection === "inbox" ? "page" : undefined}
						className={cn(RAIL_BUTTON, railSection === "inbox" && RAIL_BUTTON_ACTIVE)}
					>
						<Inbox className="size-4" />
						{inboxBadgeCount > 0 && (
							<span
								data-testid="inbox-rail-badge"
								className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[9.5px] font-semibold tabular-nums text-white shadow-xs"
							>
								{inboxBadgeCount > 99 ? "99+" : inboxBadgeCount}
							</span>
						)}
					</Link>
				</Tooltip>

				<Tooltip content="Work" side="right">
					<button
						type="button"
						onClick={handleRailWorkClick}
						aria-label="Work"
						aria-current={railSection === "work" ? "page" : undefined}
						className={cn(RAIL_BUTTON, railSection === "work" && RAIL_BUTTON_ACTIVE)}
					>
						<ListTodo className="size-4" />
					</button>
				</Tooltip>

				<Tooltip content="Docs" side="right">
					<button
						type="button"
						onClick={handleRailDocsClick}
						aria-label="Docs"
						aria-current={railSection === "knowledge" ? "page" : undefined}
						className={cn(RAIL_BUTTON, railSection === "knowledge" && RAIL_BUTTON_ACTIVE)}
					>
						<FileText className="size-4" />
					</button>
				</Tooltip>

				<Tooltip content="Tools" side="right">
					<Link
						to="/integrations"
						onClick={closeMobile}
						aria-label="Tools"
						aria-current={railSection === "tools" ? "page" : undefined}
						className={cn(RAIL_BUTTON, railSection === "tools" && RAIL_BUTTON_ACTIVE)}
					>
						<Plug className="size-4" />
					</Link>
				</Tooltip>

				<Tooltip content="Search" description="⌘K" side="right">
					<button
						type="button"
						onClick={() => {
							closeMobile();
							onSearchClick();
						}}
						aria-label="Search"
						className={RAIL_BUTTON}
					>
						<Search className="size-4" />
					</button>
				</Tooltip>

				{!isSimpleMode && (
					<>
						<div aria-hidden="true" className="my-1 h-px w-6 bg-border/60" />

						<Tooltip content="Graph" side="right">
							<Link
								to="/graph"
								onClick={closeMobile}
								aria-label="Graph"
								aria-current={currentPage === "graph" ? "page" : undefined}
								className={cn(RAIL_BUTTON, currentPage === "graph" && RAIL_BUTTON_ACTIVE)}
							>
								<Network className="size-4" />
							</Link>
						</Tooltip>

						<Menu
							aria-label="More workspace views"
							align="start"
							side="bottom"
							items={proOverflowItems}
							onSelect={handleProOverflowSelect}
							trigger={
								<button
									type="button"
									aria-label="More views"
									title="More views"
									className={RAIL_BUTTON}
								>
									<MoreHorizontal className="size-4" />
								</button>
							}
						/>
					</>
				)}
			</div>

			{/* Bottom utilities: Welcome guide + Settings + Theme toggle */}
			<div className="flex flex-col items-center gap-1.5 pt-2">
				<Tooltip content="Setup guide" side="right">
					<Link
						to="/welcome"
						onClick={closeMobile}
						aria-label="Setup guide"
						className={RAIL_BUTTON}
					>
						<Sparkles className="size-4" />
					</Link>
				</Tooltip>

				<Tooltip content="Settings" side="right">
					<Link
						to="/config"
						onClick={closeMobile}
						aria-label="Settings"
						aria-current={railSection === "config" ? "page" : undefined}
						className={cn(RAIL_BUTTON, railSection === "config" && RAIL_BUTTON_ACTIVE)}
					>
						<Settings className="size-4" />
					</Link>
				</Tooltip>

				<Tooltip content={isDark ? "Light mode" : "Dark mode"} side="right">
					<button
						type="button"
						onClick={onThemeToggle}
						aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
						className={RAIL_BUTTON}
					>
						{isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
					</button>
				</Tooltip>
			</div>
		</nav>
	);

	if (isMobile) {
		return (
			<Sheet
				bare
				side="left"
				open={mobileOpen}
				onOpenChange={setMobileOpen}
				label="Workspace navigation"
				id={sheetId}
				className="w-[min(19.5rem,calc(100vw-2.5rem))] bg-background text-foreground shadow-xl"
			>
				<div className="flex h-full min-h-0 flex-1 overflow-hidden">
					{primaryRail}
					<div className="flex min-w-0 flex-1 flex-col overflow-hidden">
						{contextualBody}
					</div>
				</div>
			</Sheet>
		);
	}

	return (
		<aside
			aria-label="Workspace navigation"
			className="flex h-full shrink-0 overflow-hidden"
		>
			{primaryRail}
			<div
				data-hub-secondary-sidebar=""
				data-collapsed={collapsed || undefined}
				inert={collapsed || undefined}
				style={{ width: collapsed ? 0 : 248 }}
				className={cn(
					"flex h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-(--kn-ease-out) motion-reduce:transition-none",
					!collapsed && "border-r border-border/60",
				)}
			>
				<div className="flex h-full w-[248px] shrink-0 flex-col overflow-hidden">
					{contextualBody}
				</div>
			</div>
		</aside>
	);
}

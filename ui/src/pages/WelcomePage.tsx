import { useState, useEffect, useCallback, useContext, useMemo, useRef } from "react";
import {
	AlertTriangle,
	ArrowLeft,
	ArrowRight,
	BookOpen,
	Check,
	ChevronRight,
	Folder,
	FolderOpen,
	FolderPlus,
	GitBranch,
	Github,
	Layers,
	Loader2,
	Plug,
	Plus,
	RefreshCw,
	Search,
	Sparkles,
	Terminal,
} from "lucide-react";
import {
	API_BASE,
	apiFetch,
	integrationsApi,
	workersApi,
	workspaceApi,
	WorkspaceInitError,
	type DirEntry,
	type IntegrationId,
	type IntegrationInfo,
	type IntegrationStatus,
	type WorkerAgentInfo,
	type WorkerExecutionMode,
	type WorkspaceProject,
} from "@/ui/api/client";
import { ThemeContext } from "@/ui/App";
import { IntegrationIcon } from "@/ui/components/atoms/IntegrationIcon";
import { ThemeToggle } from "@/ui/components/atoms/ThemeToggle";
import { Button } from "@/ui/components/ui/knowns/button";
import { Dialog } from "@/ui/components/ui/knowns/dialog";
import { useUiMode } from "@/ui/contexts/UiModeContext";
import { hasTauriIpc, openExternalUrl, pickProjectFolder } from "@/ui/lib/desktop";
import {
	checkBlockedSystemFolder,
	extractFolderName,
	formatFriendlyIntegrationError,
	isNotInitializedSwitchError,
	sortIntegrations,
} from "@/ui/lib/onboardingFlow";
import { cn } from "@/ui/lib/utils";
import logoImage from "../public/logo.png";

interface WelcomePageProps {
	onProjectSelected: () => void;
	onBack?: () => void;
}

type OnboardingStage = "intro" | "project" | "tools" | "workers" | "ready";
type PillPhase = "idle" | "working" | "done";

const STAGE_ORDER: OnboardingStage[] = ["intro", "project", "tools", "workers", "ready"];

const STATUS_TEXT: Record<IntegrationStatus, { label: string; className: string }> = {
	connected: { label: "Connected", className: "text-emerald-700 dark:text-emerald-400" },
	ready: { label: "Detected", className: "text-muted-foreground" },
	not_installed: { label: "Not installed", className: "text-muted-foreground/70" },
};

function formatDisplayPath(rawPath: string): string {
	const normalized = rawPath.replace(/\\/g, "/");
	return normalized
		.replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
		.replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

function isEphemeralTempPath(rawPath: string): boolean {
	const normalized = rawPath.replace(/\\/g, "/");
	return (
		normalized.startsWith("/private/tmp/") ||
		normalized.startsWith("/tmp/") ||
		normalized.startsWith("/private/var/folders/") ||
		normalized.startsWith("/var/folders/")
	);
}

function formatRelativeLastUsed(iso?: string): string {
	if (!iso) return "";
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return "";
	const diff = Math.max(0, Date.now() - ms);
	const mins = Math.floor(diff / 60_000);
	if (mins < 1) return "now";
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h`;
	const days = Math.floor(hrs / 24);
	if (days < 30) return `${days}d`;
	return `${Math.floor(days / 30)}mo`;
}

function projectMonogram(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) return "P";
	const parts = trimmed.split(/[\s._-]+/).filter(Boolean);
	if (parts.length >= 2) {
		return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
	}
	return trimmed.slice(0, 2).toUpperCase();
}

// ─── Morphing Obsidian Action Pill (spinner -> checkmark morph) ───────────────

function MorphActionPill({
	phase,
	idleLabel,
	workingLabel,
	doneLabel,
	idleIcon,
	disabled,
	onClick,
	className,
}: {
	phase: PillPhase;
	idleLabel: string;
	workingLabel: string;
	doneLabel: string;
	idleIcon?: React.ReactNode;
	disabled?: boolean;
	onClick: () => void;
	className?: string;
}) {
	const label = phase === "working" ? workingLabel : phase === "done" ? doneLabel : idleLabel;
	return (
		<button
			type="button"
			disabled={disabled || phase !== "idle"}
			onClick={onClick}
			className={cn(
				"relative inline-flex h-11 cursor-pointer items-center justify-center gap-2.5 rounded-full bg-[#141413] px-6 text-[13.5px] font-medium text-white shadow-[0_6px_20px_-8px_rgba(0,0,0,0.45)] transition-[transform,background-color,opacity,box-shadow] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#262624] active:scale-[0.985] disabled:cursor-default disabled:opacity-80 dark:bg-stone-100 dark:text-stone-950 dark:hover:bg-white motion-reduce:transition-none",
				phase === "done" && "bg-emerald-600 text-white hover:bg-emerald-600 dark:bg-emerald-500 dark:text-white",
				className,
			)}
		>
			<span className="relative flex size-4 items-center justify-center">
				<span
					className={cn(
						"absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
						phase === "idle" ? "scale-100 opacity-100" : "scale-50 opacity-0",
					)}
				>
					{idleIcon ?? <ArrowRight className="size-4" />}
				</span>
				<span
					className={cn(
						"absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
						phase === "working" ? "scale-100 opacity-100" : "scale-50 opacity-0",
					)}
				>
					<Loader2 className="size-4 animate-spin" />
				</span>
				<span
					className={cn(
						"absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
						phase === "done" ? "scale-100 rotate-0 opacity-100" : "scale-50 -rotate-45 opacity-0",
					)}
				>
					<Check className="size-4 stroke-[2.5]" />
				</span>
			</span>
			<span>{label}</span>
		</button>
	);
}

// ─── Browser Folder Tree (preserved for CLI `knowns browser`) ─────────────────

interface TreeNode {
	entry: DirEntry;
	children: TreeNode[] | null;
	loading: boolean;
	expanded: boolean;
}

function buildNodes(entries: DirEntry[]): TreeNode[] {
	return entries.map((e) => ({ entry: e, children: null, loading: false, expanded: false }));
}

function FolderTree({ onSelect }: { onSelect: (path: string) => Promise<void> }) {
	const [roots, setRoots] = useState<TreeNode[]>([]);
	const [loading, setLoading] = useState(true);
	const [switching, setSwitching] = useState<string | null>(null);

	useEffect(() => {
		workspaceApi
			.browse()
			.then((entries) => setRoots(buildNodes(entries)))
			.catch(() => {})
			.finally(() => setLoading(false));
	}, []);

	const toggle = useCallback(
		async (targetPath: string) => {
			const update = async (nodes: TreeNode[]): Promise<TreeNode[]> =>
				Promise.all(
					nodes.map(async (n) => {
						if (n.entry.path === targetPath) {
							if (n.expanded) return { ...n, expanded: false };
							if (n.children !== null) return { ...n, expanded: true };
							return { ...n, loading: true, expanded: true };
						}
						if (n.children) return { ...n, children: await update(n.children) };
						return n;
					}),
				);

			const withLoading = await update(roots);
			setRoots(withLoading);

			const loadChildren = async (nodes: TreeNode[]): Promise<TreeNode[]> =>
				Promise.all(
					nodes.map(async (n) => {
						if (n.entry.path === targetPath && n.loading) {
							try {
								const entries = await workspaceApi.browse(n.entry.path);
								return { ...n, loading: false, children: buildNodes(entries) };
							} catch {
								return { ...n, loading: false, children: [] };
							}
						}
						if (n.children) return { ...n, children: await loadChildren(n.children) };
						return n;
					}),
				);

			setRoots(await loadChildren(withLoading));
		},
		[roots],
	);

	const handleSelect = async (path: string) => {
		setSwitching(path);
		try {
			await onSelect(path);
		} finally {
			setSwitching(null);
		}
	};

	const renderNodes = (nodes: TreeNode[], depth: number): React.ReactNode =>
		nodes.map((n) => (
			<div key={n.entry.path}>
				<div
					className={cn(
						"group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors",
						n.entry.isProject ? "hover:bg-primary/5" : "hover:bg-muted/50",
					)}
					style={{ paddingLeft: `${10 + depth * 16}px` }}
				>
					<button
						type="button"
						className={cn(
							"flex h-4 w-4 shrink-0 items-center justify-center rounded",
							n.entry.hasChildren || n.entry.isProject
								? "cursor-pointer hover:bg-muted"
								: "pointer-events-none opacity-0",
						)}
						onClick={() => toggle(n.entry.path)}
					>
						{n.loading ? (
							<Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
						) : (
							<ChevronRight
								className={cn(
									"h-3 w-3 text-muted-foreground transition-transform duration-200",
									n.expanded && "rotate-90",
								)}
							/>
						)}
					</button>
					{n.entry.isProject ? (
						<FolderOpen className="h-4 w-4 shrink-0 text-primary" />
					) : (
						<Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
					)}
					<span
						className="flex-1 truncate"
						onClick={() => !n.entry.isProject && n.entry.hasChildren && toggle(n.entry.path)}
					>
						{n.entry.name}
					</span>
					{n.entry.isProject && (
						<Button
							size="xs"
							variant="primary"
							className="shrink-0 opacity-0 group-hover:opacity-100"
							disabled={switching === n.entry.path}
							onClick={() => void handleSelect(n.entry.path)}
						>
							{switching === n.entry.path ? <Loader2 className="h-3 w-3 animate-spin" /> : "Open"}
						</Button>
					)}
				</div>
				{n.expanded && n.children && n.children.length > 0 && (
					<div>{renderNodes(n.children, depth + 1)}</div>
				)}
			</div>
		));

	if (loading) {
		return (
			<div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
				<Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading folders...
			</div>
		);
	}

	return <div className="p-1.5">{renderNodes(roots, 0)}</div>;
}

// ─── Smooth Expandable Step Section (Matched-Geometry Accordion Feel) ─────────

function OnboardingStepRow({
	stepIndex,
	activeIndex,
	icon,
	accentClass,
	title,
	completedSummary,
	description,
	onJump,
	children,
}: {
	stepIndex: number;
	activeIndex: number;
	icon: React.ReactNode;
	accentClass: string;
	title: string;
	completedSummary?: string;
	description: string;
	onJump: () => void;
	children: React.ReactNode;
}) {
	const isCompleted = activeIndex > stepIndex;
	const isActive = activeIndex === stepIndex;
	const isUpcoming = activeIndex < stepIndex;

	return (
		<div
			className={cn(
				"transition-[opacity,transform] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
				isUpcoming && "opacity-40",
				isCompleted && "opacity-75 hover:opacity-100",
			)}
		>
			{/* Step Header */}
			<button
				type="button"
				disabled={isUpcoming}
				onClick={() => isCompleted && onJump()}
				className={cn(
					"flex w-full items-center gap-3 text-left transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
					isCompleted ? "cursor-pointer py-2" : isActive ? "cursor-default py-1" : "cursor-default py-2",
				)}
			>
				<span
					className={cn(
						"flex shrink-0 items-center justify-center rounded-xl transition-all duration-400 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
						isCompleted
							? "size-6 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
							: isActive
								? cn("size-9 border shadow-xs", accentClass)
								: "size-6 rounded-lg bg-muted/70 text-muted-foreground",
					)}
				>
					{isCompleted ? <Check className="size-3.5 stroke-[2.5]" /> : icon}
				</span>

				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2">
						<span
							className={cn(
								"transition-[font-size,color] duration-350 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
								isActive
									? "text-[22px] font-semibold tracking-[-0.025em] text-foreground"
									: "text-[13.5px] font-medium text-foreground/80",
							)}
						>
							{title}
						</span>
						{isCompleted && completedSummary && (
							<span className="truncate rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
								{completedSummary}
							</span>
						)}
					</div>
				</div>
			</button>

			{/* Smooth Grid-Row Expand Body */}
			<div
				className={cn(
					"grid transition-[grid-template-rows,opacity] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
					isActive ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0 pointer-events-none",
				)}
			>
				<div className="overflow-hidden">
					<div
						className={cn(
							"pt-2 pb-5 transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
							isActive ? "translate-y-0" : "translate-y-3",
						)}
					>
						<p className="mb-4 max-w-[500px] text-[13.5px] leading-relaxed text-muted-foreground">
							{description}
						</p>
						{children}
					</div>
				</div>
			</div>
		</div>
	);
}

// ─── Main Colour-Shifting Desktop Onboarding ──────────────────────────────────

export function WelcomePage({ onProjectSelected, onBack }: WelcomePageProps) {
	const { isDesktop } = useUiMode();
	const { isDark, toggle: toggleTheme } = useContext(ThemeContext);
	const [stage, setStage] = useState<OnboardingStage>("intro");
	const [projects, setProjects] = useState<WorkspaceProject[]>([]);
	const [scanning, setScanning] = useState(true);
	const [switchingId, setSwitchingId] = useState<string | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [showFolderTree, setShowFolderTree] = useState(false);

	// Step 1: Project state
	const [pickingFolder, setPickingFolder] = useState(false);
	const [pendingInitPath, setPendingInitPath] = useState<string | null>(null);
	const [initializing, setInitializing] = useState(false);
	const [folderWarning, setFolderWarning] = useState<string | null>(null);
	const [readyProject, setReadyProject] = useState<WorkspaceProject | null>(null);
	const [projectPillPhase, setProjectPillPhase] = useState<PillPhase>("idle");

	// Step 2: AI Tools state
	const [integrations, setIntegrations] = useState<IntegrationInfo[]>([]);
	const [loadingIntegrations, setLoadingIntegrations] = useState(false);
	const [busyIntegrationId, setBusyIntegrationId] = useState<IntegrationId | null>(null);
	const [integrationNotices, setIntegrationNotices] = useState<
		Partial<Record<IntegrationId, { kind: "restart" | "warning" | "error"; message: string }>>
	>({});
	const [toolsPillPhase, setToolsPillPhase] = useState<PillPhase>("idle");

	// Step 3: Local Workers setup state
	const [workerMode, setWorkerMode] = useState<WorkerExecutionMode>("worktree");
	const [workerAgents, setWorkerAgents] = useState<WorkerAgentInfo[]>([]);
	const [selectedAgent, setSelectedAgent] = useState<string>("claude");
	const [workerPillPhase, setWorkerPillPhase] = useState<PillPhase>("idle");

	// Ready step staggered checklist reveal
	const [readyTickCount, setReadyTickCount] = useState(0);
	const transitionTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

	const clearTimers = useCallback(() => {
		for (const t of transitionTimersRef.current) clearTimeout(t);
		transitionTimersRef.current = [];
	}, []);

	useEffect(() => clearTimers, [clearTimers]);

	const schedule = useCallback((fn: () => void, ms: number) => {
		const id = setTimeout(fn, ms);
		transitionTimersRef.current.push(id);
	}, []);

	const loadProjects = useCallback(async () => {
		try {
			setProjects((await workspaceApi.list()) || []);
		} catch {
			setProjects([]);
		}
	}, []);

	useEffect(() => {
		(async () => {
			setScanning(true);
			try {
				await workspaceApi.autoScan();
				await loadProjects();
			} catch {
				await loadProjects();
			} finally {
				setScanning(false);
			}
		})();
	}, [loadProjects]);

	// Load integrations & worker agents lazily when entering step 2/3
	const loadIntegrations = useCallback(async () => {
		setLoadingIntegrations(true);
		try {
			const data = await integrationsApi.list();
			setIntegrations(sortIntegrations(data.integrations ?? []));
		} catch {
			setIntegrations([]);
		} finally {
			setLoadingIntegrations(false);
		}
	}, []);

	const loadWorkerDefaults = useCallback(async () => {
		try {
			const [agentsRes, statusRes] = await Promise.all([
				workersApi.agents().catch(() => ({ agents: [] as WorkerAgentInfo[] })),
				workersApi.status().catch(() => null),
			]);
			const list = agentsRes.agents ?? [];
			setWorkerAgents(list);
			if (statusRes?.preferences?.defaultExecutionMode) {
				setWorkerMode(statusRes.preferences.defaultExecutionMode);
			}
			const savedAgent = statusRes?.preferences?.defaultAgent;
			const firstInstalled = list.find((a) => a.installed && a.id !== "custom")?.id;
			setSelectedAgent(savedAgent || firstInstalled || "claude");
		} catch {
			// Safe defaults remain active
		}
	}, []);

	useEffect(() => {
		if (stage === "tools" && integrations.length === 0) {
			void loadIntegrations();
		}
		if (stage === "workers" && workerAgents.length === 0) {
			void loadWorkerDefaults();
		}
		if (stage === "ready") {
			setReadyTickCount(0);
			schedule(() => setReadyTickCount(1), 160);
			schedule(() => setReadyTickCount(2), 360);
			schedule(() => setReadyTickCount(3), 560);
			schedule(() => setReadyTickCount(4), 780);
		}
	}, [stage, integrations.length, workerAgents.length, loadIntegrations, loadWorkerDefaults, schedule]);

	const goToStage = useCallback(
		(next: OnboardingStage) => {
			clearTimers();
			setProjectPillPhase("idle");
			setToolsPillPhase("idle");
			setWorkerPillPhase("idle");
			setStage(next);
		},
		[clearTimers],
	);

	const completeProjectStep = useCallback(
		(project: WorkspaceProject, instantOpen = false) => {
			setReadyProject(project);
			if (instantOpen) {
				onProjectSelected();
				return;
			}
			setProjectPillPhase("done");
			void loadIntegrations();
			schedule(() => {
				setProjectPillPhase("idle");
				setStage("tools");
			}, 520);
		},
		[loadIntegrations, onProjectSelected, schedule],
	);

	const handleSelectProject = async (project: WorkspaceProject, instantOpen = false) => {
		setSwitchingId(project.id);
		setFolderWarning(null);
		if (!instantOpen) setProjectPillPhase("working");
		try {
			const active = await workspaceApi.switchProject(project.id);
			completeProjectStep(active?.name ? active : project, instantOpen);
		} catch (err) {
			setProjectPillPhase("idle");
			setFolderWarning(err instanceof Error ? err.message : "Could not open this project.");
		} finally {
			setSwitchingId(null);
		}
	};

	const handleOpenSelectedPath = async (selectedPath: string) => {
		setFolderWarning(null);
		const precheck = checkBlockedSystemFolder(selectedPath);
		if (precheck.blocked) {
			setFolderWarning(
				precheck.message ||
					"System and top-level personal folders cannot be initialized as Knowns projects. Please pick a specific project subfolder.",
			);
			return;
		}

		setProjectPillPhase("working");
		try {
			const switched = await workspaceApi.switchByPath(selectedPath);
			completeProjectStep(
				switched?.name
					? switched
					: {
							id: selectedPath,
							name: extractFolderName(selectedPath),
							path: selectedPath,
							lastUsed: new Date().toISOString(),
						},
			);
		} catch (err) {
			setProjectPillPhase("idle");
			if (isNotInitializedSwitchError(err)) {
				setPendingInitPath(selectedPath);
				return;
			}
			setFolderWarning(err instanceof Error ? err.message : "Could not open the selected folder.");
		}
	};

	const handleNativePickFolder = useCallback(async () => {
		setFolderWarning(null);
		if (!hasTauriIpc()) {
			setShowFolderTree((open) => !open);
			return;
		}
		setPickingFolder(true);
		try {
			const picked = await pickProjectFolder();
			if (!picked) return;
			await handleOpenSelectedPath(picked);
		} finally {
			setPickingFolder(false);
		}
	}, []);

	const handleConfirmInit = async () => {
		if (!pendingInitPath) return;
		setInitializing(true);
		setFolderWarning(null);
		try {
			const result = await workspaceApi.init(pendingInitPath);
			setPendingInitPath(null);
			completeProjectStep(result.project);
		} catch (err) {
			setPendingInitPath(null);
			if (err instanceof WorkspaceInitError) {
				setFolderWarning(err.message);
			} else {
				setFolderWarning(err instanceof Error ? err.message : "Could not initialize this folder.");
			}
		} finally {
			setInitializing(false);
		}
	};

	const handleToggleIntegration = async (tool: IntegrationInfo) => {
		setBusyIntegrationId(tool.id);
		setIntegrationNotices((prev) => {
			const next = { ...prev };
			delete next[tool.id];
			return next;
		});

		try {
			if (tool.connected) {
				const res = await integrationsApi.disconnect(tool.id);
				setIntegrations((prev) =>
					sortIntegrations(prev.map((item) => (item.id === tool.id ? res.integration : item))),
				);
			} else {
				const res = await integrationsApi.connect(tool.id);
				setIntegrations((prev) =>
					sortIntegrations(prev.map((item) => (item.id === tool.id ? res.integration : item))),
				);
				if (res.warning) {
					setIntegrationNotices((prev) => ({
						...prev,
						[tool.id]: { kind: "warning", message: res.warning as string },
					}));
				} else if (res.restartHint || res.integration.restartHint) {
					setIntegrationNotices((prev) => ({
						...prev,
						[tool.id]: {
							kind: "restart",
							message:
								res.restartHint ||
								res.integration.restartHint ||
								`Restart ${tool.name} to activate Knowns.`,
						},
					}));
				}
			}
		} catch (err) {
			setIntegrationNotices((prev) => ({
				...prev,
				[tool.id]: { kind: "error", message: formatFriendlyIntegrationError(err, tool.name) },
			}));
		} finally {
			setBusyIntegrationId(null);
		}
	};

	const handleAdvanceFromTools = () => {
		setToolsPillPhase("done");
		void loadWorkerDefaults();
		schedule(() => {
			setToolsPillPhase("idle");
			setStage("workers");
		}, 460);
	};

	const handleSaveWorkers = async () => {
		setWorkerPillPhase("working");
		try {
			await workersApi.updatePreferences({
				onboardingCompleted: true,
				defaultExecutionMode: workerMode,
				defaultAgent: selectedAgent,
			});
		} catch {
			// Non-fatal: still let user finish onboarding smoothly
		}
		setWorkerPillPhase("done");
		schedule(() => {
			setWorkerPillPhase("idle");
			setStage("ready");
		}, 540);
	};

	const handleBrowserInitCurrent = async () => {
		try {
			const res = await apiFetch(`${API_BASE}/api/init`, { method: "POST" });
			if (!res.ok) throw new Error();
			await loadProjects();
		} catch {
			setFolderWarning("Run 'knowns init' in your terminal to initialize this folder.");
		}
	};

	const curatedProjects = useMemo(() => {
		const real = projects.filter((p) => !isEphemeralTempPath(p.path));
		const source = real.length > 0 ? real : projects;
		const sorted = [...source].sort((a, b) => {
			const ta = Date.parse(a.lastUsed || "") || 0;
			const tb = Date.parse(b.lastUsed || "") || 0;
			return tb - ta;
		});
		const q = searchQuery.trim().toLowerCase();
		if (!q) return sorted;
		return sorted.filter(
			(p) => p.name.toLowerCase().includes(q) || formatDisplayPath(p.path).toLowerCase().includes(q),
		);
	}, [projects, searchQuery]);

	const connectedCount = useMemo(
		() => integrations.filter((item) => item.connected).length,
		[integrations],
	);

	const firstProject = curatedProjects[0];

	const activeStageIndex = STAGE_ORDER.indexOf(stage);
	const version = import.meta.env.APP_VERSION;

	const handleRescan = async () => {
		setScanning(true);
		try {
			await workspaceApi.autoScan();
			await loadProjects();
		} finally {
			setScanning(false);
		}
	};

	return (
		<div className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-background px-6 py-14 text-foreground">
			{/* ── Full-bleed Colour-Shifting Top Gradient Layers (600ms GPU opacity crossfade) ── */}
			<div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
				{/* Intro: Subtle warm obsidian-slate mist */}
				<div
					className={cn(
						"absolute inset-x-0 top-0 h-[54vh] transition-opacity duration-600 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[opacity] motion-reduce:transition-none",
						"bg-[linear-gradient(180deg,rgba(120,113,108,0.16)_0%,rgba(168,162,158,0.07)_42%,transparent_100%)] dark:bg-[linear-gradient(180deg,rgba(255,255,255,0.08)_0%,rgba(255,255,255,0.02)_45%,transparent_100%)]",
						stage === "intro" ? "opacity-100" : "opacity-0",
					)}
				/>
				{/* Step 1 — Project: Luminous Cyan -> Sky -> White/Surface */}
				<div
					className={cn(
						"absolute inset-x-0 top-0 h-[56vh] transition-opacity duration-600 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[opacity] motion-reduce:transition-none",
						"bg-[linear-gradient(180deg,rgba(6,198,244,0.52)_0%,rgba(56,189,248,0.22)_40%,transparent_92%)] dark:bg-[linear-gradient(180deg,rgba(6,182,212,0.34)_0%,rgba(14,165,233,0.12)_42%,transparent_90%)]",
						stage === "project" ? "opacity-100" : "opacity-0",
					)}
				/>
				{/* Step 2 — AI Tools: Luminous Warm Amber -> Coral Pink -> Surface */}
				<div
					className={cn(
						"absolute inset-x-0 top-0 h-[56vh] transition-opacity duration-600 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[opacity] motion-reduce:transition-none",
						"bg-[linear-gradient(180deg,rgba(249,132,16,0.54)_0%,rgba(251,113,133,0.26)_42%,transparent_92%)] dark:bg-[linear-gradient(180deg,rgba(234,88,12,0.34)_0%,rgba(244,63,94,0.14)_44%,transparent_90%)]",
						stage === "tools" ? "opacity-100" : "opacity-0",
					)}
				/>
				{/* Step 3 — Local Workers: Luminous Soft Violet -> Lavender -> Surface */}
				<div
					className={cn(
						"absolute inset-x-0 top-0 h-[56vh] transition-opacity duration-600 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[opacity] motion-reduce:transition-none",
						"bg-[linear-gradient(180deg,rgba(139,92,246,0.50)_0%,rgba(192,132,252,0.22)_42%,transparent_92%)] dark:bg-[linear-gradient(180deg,rgba(124,58,237,0.34)_0%,rgba(168,85,247,0.14)_44%,transparent_90%)]",
						stage === "workers" ? "opacity-100" : "opacity-0",
					)}
				/>
				{/* Step 4 — Ready: all gradient layers fade out cleanly to pure crisp surface */}
			</div>

			{/* ── Native Draggable Titlebar Strip ── */}
			<div
				data-tauri-drag-region={isDesktop ? "" : undefined}
				className="fixed inset-x-0 top-0 z-20 flex h-12 items-center justify-between px-5 select-none"
			>
				<div className={cn("flex items-center gap-2.5", isDesktop && "pl-[68px]")}>
					{onBack && (
						<button
							type="button"
							onClick={onBack}
							className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-background/70 px-3 py-1 text-xs font-medium text-foreground/85 ring-1 ring-border/50 transition-colors hover:bg-background"
						>
							<ArrowLeft className="size-3.5" />
							<span>Back to workspace</span>
						</button>
					)}
					{stage !== "intro" && stage !== "ready" && (
						<button
							type="button"
							onClick={() => goToStage("intro")}
							className="inline-flex cursor-pointer items-center gap-2 rounded-full bg-background/70 px-3 py-1 text-xs font-medium text-foreground/85 ring-1 ring-border/50 transition-colors hover:bg-background"
						>
							<img src={logoImage} alt="Knowns" className="size-3.5 rounded-sm object-contain" />
							<span>Setup Knowns</span>
						</button>
					)}
				</div>

				<div className="flex items-center gap-2.5">
					{!isDesktop && (
						<>
							<button
								type="button"
								onClick={() => void openExternalUrl("https://github.com/knowns-dev/knowns")}
								className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
							>
								<Github className="h-3.5 w-3.5" />
								GitHub
							</button>
							{version && (
								<button
									type="button"
									onClick={() => void openExternalUrl("https://knowns.sh/changelog")}
									className="cursor-pointer font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
								>
									v{version}
								</button>
							)}
						</>
					)}
					<ThemeToggle isDark={isDark} onToggle={toggleTheme} size="sm" />
				</div>
			</div>

			{/* ── STAGE 0: INTRO ("What is Knowns?" + Fast Recent Launch) ── */}
			{stage === "intro" && (
				<div className="relative z-10 w-full max-w-[780px] animate-in fade-in slide-in-from-bottom-3 duration-500">
					<div className="mx-auto max-w-[560px] text-center">
						<div className="mx-auto mb-5 flex size-14 items-center justify-center rounded-2xl border border-border/70 bg-card p-2.5 shadow-[0_8px_24px_-12px_rgba(0,0,0,0.18)]">
							<img src={logoImage} alt="Knowns" className="h-full w-full object-contain" />
						</div>

						<h1 className="text-[34px] font-semibold leading-[1.12] tracking-[-0.035em] text-foreground sm:text-[38px]">
							One local hub for your repos, specs, and AI workers.
						</h1>
						<p className="mx-auto mt-3 max-w-[480px] text-[14.5px] leading-relaxed text-muted-foreground">
							Knowns keeps tasks, specs, and decisions as plain markdown inside your git repositories, and connects every AI coding tool on your machine in three quick steps.
						</p>

						<div className="mt-7 flex flex-wrap items-center justify-center gap-3">
							<MorphActionPill
								phase="idle"
								idleLabel="Start guided setup"
								workingLabel="Opening..."
								doneLabel="Ready"
								idleIcon={<Sparkles className="size-4" />}
								onClick={() => goToStage("project")}
							/>
							{firstProject && (
								<button
									type="button"
									onClick={() => void handleSelectProject(firstProject, true)}
									disabled={switchingId !== null}
									className="inline-flex h-11 cursor-pointer items-center gap-2 rounded-full border border-border/80 bg-card/90 px-5 text-[13.5px] font-medium text-foreground transition-colors hover:bg-muted/60 disabled:opacity-50"
								>
									{switchingId === firstProject.id ? (
										<Loader2 className="size-3.5 animate-spin" />
									) : (
										<FolderOpen className="size-3.5 text-muted-foreground" />
									)}
									<span>Jump to {firstProject.name}</span>
								</button>
							)}
						</div>
					</div>

					{/* 3 quiet capability columns (no card-in-card) */}
					<div className="mt-12 grid grid-cols-1 gap-6 border-t border-border/60 pt-8 sm:grid-cols-3">
						<div className="space-y-1.5">
							<div className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
								<Layers className="size-4 text-sky-600 dark:text-sky-400" />
								<span>Multi-Project Hub</span>
							</div>
							<p className="text-[12.5px] leading-relaxed text-muted-foreground">
								Switch across all local repositories instantly from one sidebar with cross-project task and doc views.
							</p>
						</div>
						<div className="space-y-1.5">
							<div className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
								<BookOpen className="size-4 text-amber-600 dark:text-amber-400" />
								<span>Specs &amp; Memory in Git</span>
							</div>
							<p className="text-[12.5px] leading-relaxed text-muted-foreground">
								Every task, spec, and decision lives in lightweight <code className="font-mono text-[11px]">.knowns/</code> files so your AI tools stay aligned.
							</p>
						</div>
						<div className="space-y-1.5">
							<div className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
								<Terminal className="size-4 text-violet-600 dark:text-violet-400" />
								<span>Isolated Local Workers</span>
							</div>
							<p className="text-[12.5px] leading-relaxed text-muted-foreground">
								Run Claude Code, Codex, or Antigravity in safe git worktrees with interactive terminal control when needed.
							</p>
						</div>
					</div>
				</div>
			)}

			{/* ── STAGES 1–3: COLOUR-SHIFTING GUIDED STEPS SPINE ── */}
			{(stage === "project" || stage === "tools" || stage === "workers") && (
				<div className="relative z-10 w-full max-w-[600px] pt-10">
					{/* Subtle progress pill bar */}
					<div className="mb-6 flex items-center gap-1.5">
						{(["project", "tools", "workers"] as const).map((s, idx) => {
							const sIdx = STAGE_ORDER.indexOf(s);
							const active = activeStageIndex === sIdx;
							const done = activeStageIndex > sIdx;
							return (
								<div
									key={s}
									className={cn(
										"h-1 rounded-full transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
										active ? "w-10 bg-foreground" : done ? "w-5 bg-emerald-500" : "w-5 bg-foreground/15",
									)}
									aria-label={`Step ${idx + 1}`}
								/>
							);
						})}
					</div>

					<div className="space-y-1">
						{/* STEP 1: Choose Project (Cyan) */}
						<OnboardingStepRow
							stepIndex={1}
							activeIndex={activeStageIndex}
							icon={<FolderOpen className="size-4" />}
							accentClass="border-sky-400/40 bg-sky-500/12 text-sky-700 dark:text-sky-300"
							title="Choose your project"
							completedSummary={readyProject?.name}
							description="Pick an existing repository or open any folder on your computer. Knowns stores tasks and docs locally without modifying your source code."
							onJump={() => goToStage("project")}
						>
							<div className="space-y-3.5">
								{folderWarning && (
									<div
										role="alert"
										data-testid="blocked-folder-warning"
										className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-[13px] text-amber-900 dark:text-amber-200"
									>
										<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
										<div className="min-w-0 flex-1 space-y-0.5">
											<p className="font-medium">Choose a specific project folder</p>
											<p className="text-xs opacity-90">{folderWarning}</p>
										</div>
									</div>
								)}

								<div className="overflow-hidden rounded-2xl border border-border/80 bg-card/95 shadow-[0_12px_36px_-18px_rgba(0,0,0,0.12)]">
									<div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
										<span className="text-xs font-medium text-muted-foreground">
											Recent repositories ({curatedProjects.length})
										</span>
										<div className="flex items-center gap-2">
											{projects.length > 4 && (
												<div className="relative flex items-center">
													<Search className="pointer-events-none absolute left-2 size-3 text-muted-foreground/70" />
													<input
														type="text"
														value={searchQuery}
														onChange={(e) => setSearchQuery(e.target.value)}
														placeholder="Filter..."
														className="h-7 w-36 rounded-md bg-muted/50 pl-6 pr-2 text-xs outline-none focus:bg-background focus:ring-1 focus:ring-border"
													/>
												</div>
											)}
											<button
												type="button"
												onClick={() => void handleRescan()}
												disabled={scanning}
												className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
											>
												<RefreshCw className={cn("size-3", scanning && "animate-spin")} />
												Rescan
											</button>
										</div>
									</div>

									{scanning ? (
										<div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
											<Loader2 className="size-3.5 animate-spin" /> Scanning local repositories...
										</div>
									) : curatedProjects.length === 0 ? (
										<div className="px-5 py-9 text-center text-xs text-muted-foreground">
											No Knowns projects detected yet. Open a folder below to initialize one in 1 click.
										</div>
									) : (
										<ul className="max-h-[240px] divide-y divide-border/50 overflow-y-auto">
											{curatedProjects.slice(0, 8).map((p) => {
												const isOpening = switchingId === p.id;
												const relTime = formatRelativeLastUsed(p.lastUsed);
												return (
													<li key={p.id}>
														<button
															type="button"
															disabled={switchingId !== null}
															onClick={() => void handleSelectProject(p, false)}
															className="group flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/45 disabled:opacity-50"
														>
															<span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/50 text-[11px] font-semibold text-foreground/80">
																{isOpening ? (
																	<Loader2 className="size-3.5 animate-spin" />
																) : (
																	projectMonogram(p.name)
																)}
															</span>
															<div className="min-w-0 flex-1">
																<div className="flex items-center justify-between gap-2">
																	<span className="truncate text-[13.5px] font-medium text-foreground">
																		{p.name}
																	</span>
																	{relTime && (
																		<span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/80">
																			{relTime}
																		</span>
																	)}
																</div>
																<div className="truncate font-mono text-[11px] text-muted-foreground" title={p.path}>
																	{formatDisplayPath(p.path)}
																</div>
															</div>
															<ChevronRight className="size-4 shrink-0 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground/80" />
														</button>
													</li>
												);
											})}
										</ul>
									)}
								</div>

								{showFolderTree && !hasTauriIpc() && (
									<div className="max-h-52 overflow-y-auto rounded-2xl border border-border/80 bg-card">
										<FolderTree onSelect={handleOpenSelectedPath} />
									</div>
								)}

								<div className="flex flex-wrap items-center gap-3 pt-1">
									<MorphActionPill
										phase={projectPillPhase}
										idleLabel={hasTauriIpc() ? "Open project folder" : "Browse local folders"}
										workingLabel="Opening project..."
										doneLabel="Project connected"
										idleIcon={<FolderPlus className="size-4" />}
										disabled={pickingFolder}
										onClick={() => void handleNativePickFolder()}
									/>
									{!isDesktop && (
										<button
											type="button"
											onClick={() => void handleBrowserInitCurrent()}
											className="inline-flex h-11 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card px-4 text-xs font-medium text-foreground transition-colors hover:bg-muted/60"
										>
											<Plus className="size-3.5" />
											Initialize current folder
										</button>
									)}
								</div>
							</div>
						</OnboardingStepRow>

						{/* STEP 2: Connect AI Tools (Warm Amber -> Coral) */}
						<OnboardingStepRow
							stepIndex={2}
							activeIndex={activeStageIndex}
							icon={<Plug className="size-4" />}
							accentClass="border-orange-400/40 bg-orange-500/12 text-orange-700 dark:text-orange-300"
							title="Connect your AI tools"
							completedSummary={connectedCount > 0 ? `${connectedCount} connected` : "Skipped for now"}
							description="Link Cursor, Claude Code, Codex, or Antigravity in one click so they automatically share your project tasks, specs, and memory via MCP."
							onJump={() => goToStage("tools")}
						>
							<div className="space-y-4">
								<div className="overflow-hidden rounded-2xl border border-border/80 bg-card/95 shadow-[0_12px_36px_-18px_rgba(0,0,0,0.12)]">
									{loadingIntegrations ? (
										<div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
											<Loader2 className="size-3.5 animate-spin" /> Detecting installed AI tools...
										</div>
									) : (
										<ul className="divide-y divide-border/50">
											{integrations.map((tool) => {
												const statusMeta = STATUS_TEXT[tool.status];
												const isBusy = busyIntegrationId === tool.id;
												const notice = integrationNotices[tool.id];
												return (
													<li key={tool.id} className="px-4 py-3">
														<div className="flex items-center justify-between gap-3">
															<div className="flex min-w-0 flex-1 items-center gap-3">
																<span className="inline-flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-muted/40">
																	<IntegrationIcon id={tool.id} className="size-4" />
																</span>
																<div className="min-w-0 flex-1">
																	<div className="flex items-baseline gap-2">
																		<span className="truncate text-[13.5px] font-medium text-foreground">
																			{tool.name}
																		</span>
																		<span className={cn("shrink-0 text-[11px]", statusMeta.className)}>
																			{statusMeta.label}
																		</span>
																	</div>
																	<p className="truncate text-xs text-muted-foreground">{tool.description}</p>
																</div>
															</div>
															<Button
																size="xs"
																variant={tool.connected ? "secondary" : tool.installed ? "primary" : "secondary"}
																loading={isBusy}
																disabled={busyIntegrationId !== null && !isBusy}
																onClick={() => void handleToggleIntegration(tool)}
																className="min-w-[88px] shrink-0"
															>
																{tool.connected ? "Connected" : "Connect"}
															</Button>
														</div>
														{notice && (
															<p
																className={cn(
																	"mt-1.5 pl-11 text-xs",
																	notice.kind === "restart"
																		? "text-muted-foreground"
																		: "text-amber-800 dark:text-amber-300",
																)}
															>
																{notice.message}
															</p>
														)}
													</li>
												);
											})}
										</ul>
									)}
								</div>

								<div className="flex items-center gap-3">
									<MorphActionPill
										phase={toolsPillPhase}
										idleLabel={connectedCount > 0 ? "Continue to worker setup" : "Skip & continue"}
										workingLabel="Saving..."
										doneLabel="Tools configured"
										onClick={handleAdvanceFromTools}
									/>
								</div>
							</div>
						</OnboardingStepRow>

						{/* STEP 3: Local Workers Setup (Violet -> Lavender) */}
						<OnboardingStepRow
							stepIndex={3}
							activeIndex={activeStageIndex}
							icon={<Terminal className="size-4" />}
							accentClass="border-violet-400/40 bg-violet-500/12 text-violet-700 dark:text-violet-300"
							title="Local worker mode"
							completedSummary={workerMode === "worktree" ? "Git worktree" : "Direct repo"}
							description="Choose how local AI workers execute tasks on your machine. You can always override this per task."
							onJump={() => goToStage("workers")}
						>
							<div className="space-y-4">
								<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
									<button
										type="button"
										onClick={() => setWorkerMode("worktree")}
										className={cn(
											"flex cursor-pointer flex-col items-start gap-2 rounded-2xl border p-4 text-left transition-all duration-200",
											workerMode === "worktree"
												? "border-violet-500/70 bg-violet-500/[0.06] ring-1 ring-violet-500/30"
												: "border-border/80 bg-card/90 hover:bg-muted/40",
										)}
									>
										<div className="flex w-full items-center justify-between gap-2">
											<span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-foreground">
												<GitBranch className="size-4 text-violet-600 dark:text-violet-400" />
												Isolated worktree
											</span>
											<span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-[10.5px] font-medium text-violet-700 dark:text-violet-300">
												Recommended
											</span>
										</div>
										<p className="text-xs leading-relaxed text-muted-foreground">
											Each worker gets its own clean branch and folder so parallel agents never touch your active edits.
										</p>
									</button>

									<button
										type="button"
										onClick={() => setWorkerMode("direct")}
										className={cn(
											"flex cursor-pointer flex-col items-start gap-2 rounded-2xl border p-4 text-left transition-all duration-200",
											workerMode === "direct"
												? "border-violet-500/70 bg-violet-500/[0.06] ring-1 ring-violet-500/30"
												: "border-border/80 bg-card/90 hover:bg-muted/40",
										)}
									>
										<span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-foreground">
											<Folder className="size-4 text-muted-foreground" />
											Direct in repository
										</span>
										<p className="text-xs leading-relaxed text-muted-foreground">
											Run workers directly in your current project folder for quick, single-task edits.
										</p>
									</button>
								</div>

								{workerAgents.length > 0 && (
									<div className="space-y-2">
										<span className="text-xs font-medium text-muted-foreground">Default CLI agent</span>
										<div className="flex flex-wrap gap-2">
											{workerAgents.map((agent) => {
												const active = selectedAgent === agent.id;
												return (
													<button
														key={agent.id}
														type="button"
														onClick={() => setSelectedAgent(agent.id)}
														className={cn(
															"inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors",
															active
																? "border-foreground bg-foreground text-background"
																: "border-border/80 bg-card text-foreground hover:bg-muted/50",
														)}
													>
														<span>{agent.name}</span>
														{agent.installed && agent.id !== "custom" && (
															<span
																className={cn(
																	"size-1.5 rounded-full",
																	active ? "bg-emerald-400" : "bg-emerald-500",
																)}
															/>
														)}
													</button>
												);
											})}
										</div>
									</div>
								)}

								<div className="pt-1">
									<MorphActionPill
										phase={workerPillPhase}
										idleLabel="Finish setup"
										workingLabel="Configuring workspace..."
										doneLabel="Setup complete"
										onClick={() => void handleSaveWorkers()}
									/>
								</div>
							</div>
						</OnboardingStepRow>
					</div>
				</div>
			)}

			{/* ── STAGE 4: READY (Pure Clean Surface + Staggered Checklist) ── */}
			{stage === "ready" && (
				<div className="relative z-10 w-full max-w-[440px] space-y-6">
					<ul className="space-y-3">
						{[
							{ label: `Project workspace · ${readyProject?.name ?? "Ready"}`, tick: 1 },
							{
								label: connectedCount > 0 ? `AI coding tools · ${connectedCount} connected` : "AI coding tools · Ready anytime",
								tick: 2,
							},
							{
								label: `Local workers · ${workerMode === "worktree" ? "Isolated git worktree" : "Direct repo"}`,
								tick: 3,
							},
						].map((item) => {
							const shown = readyTickCount >= item.tick;
							return (
								<li
									key={item.label}
									className={cn(
										"flex items-center gap-3 text-[14px] text-muted-foreground transition-[opacity,transform] duration-400 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
										shown ? "translate-y-0 opacity-100" : "translate-y-2 opacity-0",
									)}
								>
									<span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-foreground/75">
										<Check className="size-3 stroke-[2.5]" />
									</span>
									<span>{item.label}</span>
								</li>
							);
						})}
					</ul>

					<div
						className={cn(
							"flex items-start gap-3.5 border-t border-border/60 pt-5 transition-[opacity,transform] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
							readyTickCount >= 4 ? "translate-y-0 opacity-100" : "translate-y-2 opacity-0",
						)}
					>
						<span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white shadow-[0_6px_18px_-4px_rgba(16,185,129,0.55)]">
							<Check className="size-4 stroke-[2.75]" />
						</span>
						<div className="space-y-1">
							<h1 className="text-[22px] font-semibold tracking-[-0.025em] text-foreground">
								Your workspace is ready
							</h1>
							<p className="text-[13.5px] leading-relaxed text-muted-foreground">
								Everything is local, git-tracked, and ready for your tasks, specs, and AI workers.
							</p>
						</div>
					</div>

					<div
						className={cn(
							"pt-2 transition-[opacity,transform] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
							readyTickCount >= 4 ? "translate-y-0 opacity-100" : "translate-y-2 opacity-0",
						)}
					>
						<MorphActionPill
							phase="idle"
							idleLabel="Open Knowns"
							workingLabel="Opening..."
							doneLabel="Opened"
							onClick={onProjectSelected}
							className="w-full"
						/>
					</div>
				</div>
			)}

			{/* 1-click init confirmation modal */}
			<Dialog
				open={pendingInitPath !== null}
				onOpenChange={(open) => {
					if (!open && !initializing) setPendingInitPath(null);
				}}
				title={`Initialize Knowns in ${pendingInitPath ? extractFolderName(pendingInitPath) : "this folder"}?`}
				description="This creates a lightweight .knowns folder locally to store tasks, docs, and project memory. Your existing files and source code will not be touched."
				footer={
					<>
						<Button
							size="sm"
							variant="secondary"
							disabled={initializing}
							onClick={() => setPendingInitPath(null)}
						>
							Cancel
						</Button>
						<Button
							size="sm"
							variant="primary"
							loading={initializing}
							onClick={() => void handleConfirmInit()}
							className="min-w-[144px]"
						>
							{initializing ? "Initializing" : "Initialize project"}
						</Button>
					</>
				}
			>
				{pendingInitPath && (
					<div className="break-all rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs text-muted-foreground">
						{formatDisplayPath(pendingInitPath)}
					</div>
				)}
			</Dialog>
		</div>
	);
}

import { useState, useEffect, useCallback, useContext, useMemo, useRef } from "react";
import {
	AlertTriangle,
	ArrowLeft,
	Check,
	ChevronRight,
	Folder,
	FolderOpen,
	FolderPlus,
	GitBranch,
	Github,
	Loader2,
	Plus,
	RefreshCw,
	Search,
	Sparkles,
} from "lucide-react";
import {
	API_BASE,
	apiFetch,
	integrationsApi,
	workersApi,
	workspaceApi,
	type DirEntry,
	type IntegrationId,
	type IntegrationInfo,
	type IntegrationStatus,
	type WorkerAgentId,
	type WorkerAgentInfo,
	type WorkerExecutionMode,
	type WorkspaceProject,
} from "@/ui/api/client";
import { ThemeContext } from "@/ui/App";
import { IntegrationIcon } from "@/ui/components/atoms/IntegrationIcon";
import { ThemeToggle } from "@/ui/components/atoms/ThemeToggle";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import { InitRepoDialog } from "@/ui/components/organisms/InitRepoDialog";
import {
	OnboardingCompletionEmblem,
	OnboardingHeroVisual,
	OnboardingHowItWorksCards,
} from "@/ui/components/organisms/OnboardingWorkflowPreview";
import { Badge } from "@/ui/components/ui/knowns/badge";
import { Button } from "@/ui/components/ui/knowns/button";
import { Card } from "@/ui/components/ui/knowns/card";
import { StatusDot } from "@/ui/components/ui/knowns/status-dot";
import { Switch } from "@/ui/components/ui/knowns/switch";
import { Tag } from "@/ui/components/ui/knowns/tag";
import { useUiMode } from "@/ui/contexts/UiModeContext";
import { hasTauriIpc, openExternalUrl, pickProjectFolder } from "@/ui/lib/desktop";
import { MotionStyle, SwapText, prefersReducedMotion } from "@/ui/lib/knowns/motion";
import { focusRing } from "@/ui/lib/knowns/utils";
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
	onProjectSelected: (opts?: { skippedProject?: boolean }) => void;
	onBack?: () => void;
	updateAvailableVersion?: string | null;
	onOpenUpdate?: () => void;
}

type WizardStep = "hero" | "how" | "project" | "tools" | "workers" | "review" | "done";

const STEP_ORDER: readonly WizardStep[] = [
	"hero",
	"how",
	"project",
	"tools",
	"workers",
	"review",
	"done",
];

const HEADER_PROGRESS: Record<WizardStep, { show: boolean; pct: number; counter: string | null }> = {
	hero: { show: false, pct: 0, counter: null },
	how: { show: true, pct: 0.12, counter: null },
	project: { show: true, pct: 0.25, counter: "1/4" },
	tools: { show: true, pct: 0.5, counter: "2/4" },
	workers: { show: true, pct: 0.75, counter: "3/4" },
	review: { show: true, pct: 1, counter: "4/4" },
	done: { show: false, pct: 1, counter: null },
};

const CANONICAL_AGENTS: readonly { id: WorkerAgentId; name: string; handle: string }[] = [
	{ id: "agy", name: "Antigravity", handle: "@antigravity" },
	{ id: "claude", name: "Claude Code", handle: "@claude" },
	{ id: "codex", name: "Codex", handle: "@codex" },
	{ id: "opencode", name: "OpenCode", handle: "@opencode" },
	{ id: "pi", name: "Pi", handle: "@pi" },
	{ id: "kiro", name: "Kiro", handle: "@kiro" },
	{ id: "grok", name: "Grok Bot", handle: "@grok" },
	{ id: "devin", name: "Devin", handle: "@devin" },
	{ id: "custom", name: "Custom", handle: "@worker" },
];

const STATUS_META: Record<
	IntegrationStatus,
	{ label: string; dotState: "finished" | "idle"; tone?: "success" | "neutral" }
> = {
	connected: { label: "Connected", dotState: "finished", tone: "success" },
	ready: { label: "Detected", dotState: "idle", tone: "neutral" },
	not_installed: { label: "Not installed", dotState: "idle", tone: "neutral" },
};

const WIZARD_MOTION_CSS = `
@keyframes kn-wiz-enter-fwd {
	from {
		opacity: 0;
		transform: translateX(24px);
		filter: blur(4px);
	}
	to {
		opacity: 1;
		transform: translateX(0);
		filter: blur(0);
	}
}
@keyframes kn-wiz-enter-bwd {
	from {
		opacity: 0;
		transform: translateX(-24px);
		filter: blur(4px);
	}
	to {
		opacity: 1;
		transform: translateX(0);
		filter: blur(0);
	}
}
@keyframes kn-wiz-fade-reduced {
	from { opacity: 0; }
	to { opacity: 1; }
}
@keyframes kn-wiz-rise {
	from {
		opacity: 0;
		transform: translateY(10px);
	}
	to {
		opacity: 1;
		transform: translateY(0);
	}
}
.kn-wiz-step[data-dir="fwd"] {
	animation: kn-wiz-enter-fwd var(--kn-dur-base, var(--kn-dur-slow, 280ms)) var(--kn-ease-out, cubic-bezier(0.22, 1, 0.36, 1)) both;
}
.kn-wiz-step[data-dir="bwd"] {
	animation: kn-wiz-enter-bwd var(--kn-dur-base, var(--kn-dur-slow, 280ms)) var(--kn-ease-out, cubic-bezier(0.22, 1, 0.36, 1)) both;
}
.kn-wiz-stagger {
	animation: kn-wiz-rise var(--kn-dur-slow, 280ms) var(--kn-ease-out, cubic-bezier(0.22, 1, 0.36, 1)) both;
}
@media (prefers-reduced-motion: reduce) {
	.kn-wiz-step[data-dir="fwd"],
	.kn-wiz-step[data-dir="bwd"] {
		animation: kn-wiz-fade-reduced 150ms linear both !important;
		filter: none !important;
		transform: none !important;
	}
	.kn-wiz-stagger {
		animation: none !important;
	}
}
`;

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

function agentDisplayMeta(agentId: string, agents: readonly WorkerAgentInfo[]) {
	const canonical = CANONICAL_AGENTS.find((a) => a.id === agentId);
	const live = agents.find((a) => a.id === agentId);
	return {
		id: agentId,
		name: live?.name || canonical?.name || agentId,
		handle: canonical?.handle || `@${agentId}`,
		installed: live?.installed ?? false,
	};
}

// ─── Violet Circular Selection Indicator (matches wealth-onboarding-flow) ────

function SelectionCheckBadge({ selected }: { selected: boolean }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"flex size-5 shrink-0 items-center justify-center rounded-full border transition-[background-color,border-color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
				selected
					? "border-violet-600 bg-violet-600 text-white dark:border-violet-400 dark:bg-violet-500 dark:text-white"
					: "border-border/90 bg-transparent",
			)}
		>
			{selected && <Check className="size-3 stroke-[2.75]" />}
		</span>
	);
}

// ─── Browser Folder Tree (preserved for CLI `knowns browser`) ────────────────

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
						"group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
						n.entry.isProject ? "hover:bg-violet-500/[0.06]" : "hover:bg-muted/50",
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
						onClick={() => void toggle(n.entry.path)}
					>
						{n.loading ? (
							<Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
						) : (
							<ChevronRight
								className={cn(
									"h-3 w-3 text-muted-foreground transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
									n.expanded && "rotate-90",
								)}
							/>
						)}
					</button>
					{n.entry.isProject ? (
						<FolderOpen className="h-4 w-4 shrink-0 text-violet-600 dark:text-violet-400" />
					) : (
						<Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
					)}
					<span
						className="flex-1 truncate"
						onClick={() => !n.entry.isProject && n.entry.hasChildren && void toggle(n.entry.path)}
					>
						{n.entry.name}
					</span>
					{n.entry.isProject ? (
						<Button
							size="xs"
							variant="primary"
							className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
							disabled={switching === n.entry.path}
							onClick={() => void handleSelect(n.entry.path)}
						>
							{switching === n.entry.path ? <Loader2 className="h-3 w-3 animate-spin" /> : "Open"}
						</Button>
					) : (
						<Button
							size="xs"
							variant="secondary"
							className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
							disabled={switching === n.entry.path}
							onClick={() => void handleSelect(n.entry.path)}
						>
							{switching === n.entry.path ? <Loader2 className="h-3 w-3 animate-spin" /> : "Init"}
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
			<div className="flex items-center justify-center gap-2 py-7 text-xs text-muted-foreground">
				<Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading folders...
			</div>
		);
	}

	return <div className="p-1.5">{renderNodes(roots, 0)}</div>;
}

// ─── Main 7-Step Calm Knowns Onboarding Wizard ───────────────────────────────

export function WelcomePage({
	onProjectSelected,
	onBack,
	updateAvailableVersion,
	onOpenUpdate,
}: WelcomePageProps) {
	const { isDesktop } = useUiMode();
	const { isDark, toggle: toggleTheme } = useContext(ThemeContext);

	// Step navigation & direction
	const [step, setStep] = useState<WizardStep>("hero");
	const [direction, setDirection] = useState<1 | -1>(1);
	const [hasNavigated, setHasNavigated] = useState(false);

	// Step 2 (1/4): Project selection state
	const [projects, setProjects] = useState<WorkspaceProject[]>([]);
	const [scanning, setScanning] = useState(true);
	const [searchQuery, setSearchQuery] = useState("");
	const [selectedProject, setSelectedProject] = useState<WorkspaceProject | null>(null);
	const [switchedProjectId, setSwitchedProjectId] = useState<string | null>(null);
	const [switchingProject, setSwitchingProject] = useState(false);
	const [jumpingRecent, setJumpingRecent] = useState(false);
	const [showFolderTree, setShowFolderTree] = useState(false);
	const [pickingFolder, setPickingFolder] = useState(false);
	const [pendingInit, setPendingInit] = useState<{
		path: string;
		createIfMissing?: boolean;
	} | null>(null);
	const [folderWarning, setFolderWarning] = useState<string | null>(null);
	const [showCreateProject, setShowCreateProject] = useState(false);
	const [newProjectParent, setNewProjectParent] = useState("");
	const [newProjectFolder, setNewProjectFolder] = useState("");
	const [pickingParent, setPickingParent] = useState(false);

	// Step 3 (2/4): AI Tools state
	const [integrations, setIntegrations] = useState<IntegrationInfo[]>([]);
	const [loadingIntegrations, setLoadingIntegrations] = useState(false);
	const [integrationsLoaded, setIntegrationsLoaded] = useState(false);
	const [busyIntegrationId, setBusyIntegrationId] = useState<IntegrationId | null>(null);
	const [integrationNotices, setIntegrationNotices] = useState<
		Partial<Record<IntegrationId, { kind: "restart" | "warning" | "error"; message: string }>>
	>({});

	// Step 4 (3/4): Local Workers state
	const [workerMode, setWorkerMode] = useState<WorkerExecutionMode>("worktree");
	const [workerAgents, setWorkerAgents] = useState<WorkerAgentInfo[]>([]);
	const [workerAgentsLoaded, setWorkerAgentsLoaded] = useState(false);
	const [selectedAgent, setSelectedAgent] = useState<string>("agy");
	const [autoStartOnInProgress, setAutoStartOnInProgress] = useState(true);
	const [autoStopOnDone, setAutoStopOnDone] = useState(true);

	// Step 5 (4/4): Confirming / persisting state
	const [confirmingSetup, setConfirmingSetup] = useState(false);

	// Step 6 (done): Staggered checklist reveal
	const [doneRevealCount, setDoneRevealCount] = useState(0);
	const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

	const clearTimers = useCallback(() => {
		for (const t of timersRef.current) clearTimeout(t);
		timersRef.current = [];
	}, []);

	useEffect(() => clearTimers, [clearTimers]);

	const schedule = useCallback((fn: () => void, ms: number) => {
		const id = setTimeout(fn, ms);
		timersRef.current.push(id);
	}, []);

	const navigateStep = useCallback(
		(target: WizardStep, explicitDir?: 1 | -1) => {
			clearTimers();
			const currIdx = STEP_ORDER.indexOf(step);
			const nextIdx = STEP_ORDER.indexOf(target);
			const dir: 1 | -1 = explicitDir ?? (nextIdx >= currIdx ? 1 : -1);
			setDirection(dir);
			setHasNavigated(true);
			setStep(target);
		},
		[clearTimers, step],
	);

	const goBackStep = useCallback(() => {
		const idx = STEP_ORDER.indexOf(step);
		if (idx > 0) {
			const prev = STEP_ORDER[idx - 1];
			if (prev) navigateStep(prev, -1);
		}
	}, [navigateStep, step]);

	// Load workspace projects on mount
	const loadProjects = useCallback(async () => {
		try {
			const list = (await workspaceApi.list()) || [];
			setProjects(list);
			return list;
		} catch {
			setProjects([]);
			return [];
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

	// Load AI integrations
	const loadIntegrations = useCallback(async () => {
		setLoadingIntegrations(true);
		try {
			const data = await integrationsApi.list();
			setIntegrations(sortIntegrations(data.integrations ?? []));
		} catch {
			setIntegrations([]);
		} finally {
			setLoadingIntegrations(false);
			setIntegrationsLoaded(true);
		}
	}, []);

	// Load local worker agents + existing preferences
	const loadWorkerDefaults = useCallback(async () => {
		try {
			const [agentsRes, statusRes] = await Promise.all([
				workersApi.agents().catch(() => ({ agents: [] as WorkerAgentInfo[] })),
				workersApi.status().catch(() => null),
			]);
			const list = agentsRes.agents ?? [];
			setWorkerAgents(list);
			if (statusRes?.preferences) {
				if (statusRes.preferences.defaultExecutionMode) {
					setWorkerMode(statusRes.preferences.defaultExecutionMode);
				}
				if (statusRes.preferences.autoStartOnInProgress !== undefined) {
					setAutoStartOnInProgress(statusRes.preferences.autoStartOnInProgress);
				}
				if (statusRes.preferences.autoStopOnDone !== undefined) {
					setAutoStopOnDone(statusRes.preferences.autoStopOnDone);
				}
			}
			const savedAgent = statusRes?.preferences?.defaultAgent;
			const firstInstalled = list.find((a) => a.installed && a.id !== "custom")?.id;
			setSelectedAgent(savedAgent || firstInstalled || "agy");
		} catch {
			// Safe defaults remain active
		} finally {
			setWorkerAgentsLoaded(true);
		}
	}, []);

	// Warm integrations and worker defaults as user moves through early steps
	useEffect(() => {
		if ((step === "how" || step === "project" || step === "tools") && !integrationsLoaded && !loadingIntegrations) {
			void loadIntegrations();
		}
		if ((step === "tools" || step === "workers" || step === "review") && !workerAgentsLoaded) {
			void loadWorkerDefaults();
		}
	}, [step, integrationsLoaded, loadingIntegrations, workerAgentsLoaded, loadIntegrations, loadWorkerDefaults]);

	// Staggered celebration checklist cascade on Step 6 ("done")
	useEffect(() => {
		if (step !== "done") return;
		if (prefersReducedMotion()) {
			setDoneRevealCount(5);
			return;
		}
		setDoneRevealCount(0);
		schedule(() => setDoneRevealCount(1), 90);
		schedule(() => setDoneRevealCount(2), 145);
		schedule(() => setDoneRevealCount(3), 200);
		schedule(() => setDoneRevealCount(4), 255);
		schedule(() => setDoneRevealCount(5), 310);
	}, [step, schedule]);

	// Populate default parent dir when user opens "New project" inline drawer
	useEffect(() => {
		if (!showCreateProject || newProjectParent) return;
		workspaceApi
			.browse()
			.then((entries) => {
				if (entries.length > 0 && entries[0]?.path) {
					const normalized = entries[0].path.replace(/\\/g, "/");
					const parts = normalized.split("/");
					parts.pop();
					const home = parts.join("/") || "/";
					setNewProjectParent((prev) => prev || home);
				}
			})
			.catch(() => {});
	}, [showCreateProject, newProjectParent]);

	// Curated projects sorted by lastUsed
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
			(p) =>
				p.name.toLowerCase().includes(q) || formatDisplayPath(p.path).toLowerCase().includes(q),
		);
	}, [projects, searchQuery]);

	const firstProject = curatedProjects[0];

	const connectedTools = useMemo(
		() => integrations.filter((item) => item.connected),
		[integrations],
	);

	const agentOptions = useMemo(() => {
		return CANONICAL_AGENTS.map((base) => {
			const live = workerAgents.find((a) => a.id === base.id);
			return {
				id: base.id,
				name: live?.name || base.name,
				handle: base.handle,
				installed: live?.installed ?? false,
			};
		});
	}, [workerAgents]);

	const hasInstalledWorkerAgent = useMemo(
		() => workerAgents.some((agent) => agent.installed && agent.id !== "custom"),
		[workerAgents],
	);

	const activeAgentMeta = useMemo(
		() => agentDisplayMeta(selectedAgent, workerAgents),
		[selectedAgent, workerAgents],
	);

	const newProjectPreviewPath = useMemo(() => {
		const parent = newProjectParent.trim().replace(/[\\/]+$/, "");
		const folder = newProjectFolder.trim();
		if (!parent && !folder) return "";
		if (!folder) return formatDisplayPath(parent);
		const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
		return formatDisplayPath(parent ? `${parent}${sep}${folder}` : folder);
	}, [newProjectParent, newProjectFolder]);

	// ─── Handlers ───────────────────────────────────────────────────────────

	const handleRescan = async () => {
		setScanning(true);
		try {
			await workspaceApi.autoScan();
			await loadProjects();
		} finally {
			setScanning(false);
		}
	};

	const handleJumpToRecent = async (project: WorkspaceProject) => {
		setJumpingRecent(true);
		try {
			await workspaceApi.switchProject(project.id);
			await workersApi.updatePreferences({ onboardingCompleted: true }).catch(() => {});
			onProjectSelected({ skippedProject: false });
		} catch (err) {
			setFolderWarning(err instanceof Error ? err.message : "Could not open this project.");
			navigateStep("project", 1);
		} finally {
			setJumpingRecent(false);
		}
	};

	const handleOpenSelectedPath = useCallback(
		async (selectedPath: string) => {
			setFolderWarning(null);
			const precheck = checkBlockedSystemFolder(selectedPath);
			if (precheck.blocked) {
				setFolderWarning(
					precheck.message ||
						"System and top-level personal folders cannot be initialized as Knowns projects. Please pick a specific project subfolder.",
				);
				return;
			}

			setSwitchingProject(true);
			try {
				const switched = await workspaceApi.switchByPath(selectedPath);
				const resolved: WorkspaceProject = switched?.name
					? switched
					: {
							id: selectedPath,
							name: extractFolderName(selectedPath),
							path: selectedPath,
							lastUsed: new Date().toISOString(),
						};
				setSelectedProject(resolved);
				setSwitchedProjectId(resolved.id);
				setShowFolderTree(false);
				setShowCreateProject(false);
				await loadProjects();
			} catch (err) {
				if (isNotInitializedSwitchError(err)) {
					setPendingInit({ path: selectedPath, createIfMissing: false });
					return;
				}
				setFolderWarning(
					err instanceof Error ? err.message : "Could not open the selected folder.",
				);
			} finally {
				setSwitchingProject(false);
			}
		},
		[loadProjects],
	);

	const handleNativePickFolder = useCallback(async () => {
		setFolderWarning(null);
		if (!hasTauriIpc()) {
			setShowFolderTree((open) => !open);
			setShowCreateProject(false);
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
	}, [handleOpenSelectedPath]);

	const handlePickNewProjectParent = async () => {
		setFolderWarning(null);
		if (!hasTauriIpc()) return;
		setPickingParent(true);
		try {
			const picked = await pickProjectFolder();
			if (picked) setNewProjectParent(picked);
		} finally {
			setPickingParent(false);
		}
	};

	const handleSubmitCreateProject = () => {
		setFolderWarning(null);
		const parent = newProjectParent.trim().replace(/[\\/]+$/, "");
		const folder = newProjectFolder.trim();
		if (!parent) {
			setFolderWarning("Choose or enter a parent directory for the new project.");
			return;
		}
		if (!folder) {
			setFolderWarning("Enter a name for the new project folder.");
			return;
		}
		if (/[\\/]/.test(folder) || folder === "." || folder === "..") {
			setFolderWarning("Folder name should be a single directory name without slashes.");
			return;
		}
		const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
		const targetPath = `${parent}${sep}${folder}`;
		const precheck = checkBlockedSystemFolder(targetPath);
		if (precheck.blocked) {
			setFolderWarning(
				precheck.message ||
					"System and top-level personal folders cannot be initialized as Knowns projects.",
			);
			return;
		}
		setPendingInit({ path: targetPath, createIfMissing: true });
	};

	const handleBrowserInitCurrent = async () => {
		setFolderWarning(null);
		try {
			const res = await apiFetch(`${API_BASE}/api/init`, { method: "POST" });
			if (!res.ok) throw new Error();
			const refreshed = await loadProjects();
			if (refreshed[0]) {
				setSelectedProject(refreshed[0]);
			}
		} catch {
			setFolderWarning("Run 'knowns init' in your terminal to initialize this folder.");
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

	const ensureSelectedProjectSwitched = useCallback(async (): Promise<boolean> => {
		if (!selectedProject) return true;
		if (switchedProjectId === selectedProject.id) return true;
		setSwitchingProject(true);
		setFolderWarning(null);
		try {
			const switched = await workspaceApi.switchProject(selectedProject.id);
			if (switched?.name) {
				setSelectedProject(switched);
				setSwitchedProjectId(switched.id);
			} else {
				setSwitchedProjectId(selectedProject.id);
			}
			return true;
		} catch (err) {
			setFolderWarning(err instanceof Error ? err.message : "Could not open this project.");
			return false;
		} finally {
			setSwitchingProject(false);
		}
	}, [selectedProject, switchedProjectId]);

	const handleConfirmSetup = async () => {
		setConfirmingSetup(true);
		try {
			if (selectedProject && switchedProjectId !== selectedProject.id) {
				await ensureSelectedProjectSwitched();
			}
			await workersApi.updatePreferences({
				onboardingCompleted: true,
				defaultExecutionMode: workerMode,
				defaultAgent: selectedAgent,
				autoStartOnInProgress,
				autoStopOnDone,
			});
		} catch {
			// Non-fatal: still let user finish onboarding smoothly
		} finally {
			setConfirmingSetup(false);
		}
		navigateStep("done", 1);
	};

	// Unified primary bottom CTA handler
	const handlePrimaryAction = async () => {
		if (step === "hero") {
			navigateStep("how", 1);
			return;
		}
		if (step === "how") {
			navigateStep("project", 1);
			return;
		}
		if (step === "project") {
			if (selectedProject) {
				const ok = await ensureSelectedProjectSwitched();
				if (!ok) return;
			}
			navigateStep("tools", 1);
			return;
		}
		if (step === "tools") {
			navigateStep("workers", 1);
			return;
		}
		if (step === "workers") {
			navigateStep("review", 1);
			return;
		}
		if (step === "review") {
			await handleConfirmSetup();
			return;
		}
		if (step === "done") {
			onProjectSelected({ skippedProject: !selectedProject });
		}
	};

	const primaryLabel =
		step === "hero"
			? "Get started"
			: step === "review"
				? confirmingSetup
					? "Saving setup..."
					: "Confirm setup"
				: step === "done"
					? "Open Knowns"
					: switchingProject
						? "Opening project..."
						: "Continue";

	const primaryBusy = switchingProject || confirmingSetup;
	const headerMeta = HEADER_PROGRESS[step];
	const version = import.meta.env.APP_VERSION;

	const workerSummaryMode = workerMode === "worktree" ? "Worktree" : "Direct";
	const liveProfilePreview = `${activeAgentMeta.handle} · ${workerMode} · ${autoStartOnInProgress ? "auto-run" : "manual"}`;

	return (
		<div className="relative flex h-dvh min-h-[600px] flex-col overflow-hidden bg-background text-foreground">
			<MotionStyle />
			<style href="kn-onboarding-wizard" precedence="default">
				{WIZARD_MOTION_CSS}
			</style>

			{/* ── Soft Violet / Indigo Top Radial Ambient Glow (Light & Dark) ── */}
			<div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
				<div
					className={cn(
						"absolute inset-x-0 top-0 h-[56vh] transition-opacity duration-(--kn-dur-travel) ease-(--kn-ease-out) motion-reduce:transition-none",
						step === "done"
							? "bg-[radial-gradient(ellipse_75%_60%_at_50%_-10%,rgba(16,185,129,0.16)_0%,rgba(124,58,237,0.06)_48%,transparent_80%)] dark:bg-[radial-gradient(ellipse_75%_60%_at_50%_-10%,rgba(16,185,129,0.22)_0%,rgba(139,92,246,0.08)_50%,transparent_82%)]"
							: "bg-[radial-gradient(ellipse_75%_60%_at_50%_-10%,rgba(124,58,237,0.15)_0%,rgba(99,102,241,0.07)_45%,transparent_80%)] dark:bg-[radial-gradient(ellipse_75%_60%_at_50%_-10%,rgba(139,92,246,0.22)_0%,rgba(99,102,241,0.1)_48%,transparent_82%)]",
					)}
				/>
			</div>

			{/* ── Native Draggable Titlebar Chrome (Top-Left Back / Top-Right ThemeToggle) ── */}
			<header
				data-tauri-drag-region={isDesktop ? "" : undefined}
				className="relative z-30 flex h-12 shrink-0 items-center justify-between px-5 select-none"
			>
				<div className={cn("flex items-center gap-2.5", isDesktop && "pl-[68px]")}>
					<div className="flex items-center gap-2">
						<img
							src={logoImage}
							alt="Knowns"
							className="size-6 rounded-[6px] shadow-xs ring-1 ring-black/10 dark:ring-white/10"
						/>
						<span className="text-[13.5px] font-semibold tracking-tight text-foreground">
							Knowns
						</span>
					</div>
					{onBack && (
						<button
							type="button"
							onClick={onBack}
							className={cn(
								"inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-background/75 px-3 py-1 text-xs font-medium text-foreground/85 backdrop-blur-sm transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 hover:text-foreground",
								focusRing,
							)}
						>
							<ArrowLeft className="size-3.5" />
							<span>Back to workspace</span>
						</button>
					)}
				</div>

				<div className="flex items-center gap-3">
					{updateAvailableVersion && onOpenUpdate && (
						<button
							type="button"
							data-testid="welcome-update-pill"
							onClick={onOpenUpdate}
							className={cn(
								"inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 text-[11.5px] font-medium text-primary transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-primary/15 tabular-nums",
								focusRing,
							)}
						>
							<span aria-hidden className="size-1.5 rounded-full bg-primary" />
							<span>Update v{updateAvailableVersion.replace(/^v/, "")}</span>
						</button>
					)}
					{!isDesktop && (
						<>
							<button
								type="button"
								onClick={() => void openExternalUrl("https://github.com/knowns-dev/knowns")}
								className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground"
							>
								<Github className="h-3.5 w-3.5" />
								GitHub
							</button>
							{version && (
								<button
									type="button"
									onClick={() => void openExternalUrl("https://knowns.sh/changelog")}
									className="cursor-pointer font-mono text-xs text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground"
								>
									v{version}
								</button>
							)}
						</>
					)}
					<ThemeToggle isDark={isDark} onToggle={toggleTheme} size="sm" />
				</div>
			</header>

			{/* ── Centered Calm Card-less Wizard Column (max-w-[540px]) ── */}
			<div className="relative z-10 mx-auto flex min-h-0 w-full max-w-[540px] flex-1 flex-col px-5">
				{/* Sticky Minimal Progress Header (shown on `how` through `review`) */}
				<div
					className={cn(
						"flex h-12 shrink-0 items-center gap-3.5 transition-opacity duration-(--kn-dur) ease-(--kn-ease-out) motion-reduce:transition-none",
						headerMeta.show ? "opacity-100" : "pointer-events-none opacity-0",
					)}
					aria-hidden={!headerMeta.show}
				>
					<button
						type="button"
						onClick={goBackStep}
						tabIndex={headerMeta.show ? 0 : -1}
						aria-label="Go back"
						className={cn(
							"flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-background/85 text-foreground/85 backdrop-blur-sm transition-[background-color,color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/70 hover:text-foreground active:scale-[0.94] motion-reduce:transition-none motion-reduce:transform-none",
							focusRing,
						)}
					>
						<ArrowLeft className="size-3.5" />
					</button>

					{/* Smooth Violet Linear Progress Bar (compositor scaleX) */}
					<div
						role="progressbar"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(headerMeta.pct * 100)}
						aria-label="Onboarding progress"
						className="h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-white/[0.12]"
					>
						<div
							className="h-full w-full origin-left rounded-full bg-violet-600 transition-transform duration-(--kn-dur-slow) ease-(--kn-ease-inout) dark:bg-violet-400 motion-reduce:transition-none"
							style={{ transform: `scaleX(${headerMeta.pct})` }}
						/>
					</div>

					{/* Tabular Step Counter (hidden on `how`, preserves exact symmetry) */}
					<span className="w-8 shrink-0 text-right font-mono text-xs font-medium tabular-nums text-muted-foreground">
						{headerMeta.counter ?? ""}
					</span>
				</div>

				{/* ── Scrollable Step Viewport (Directional Slide + Subtle Blur Dissolve) ── */}
				<main className="flex min-h-0 flex-1 flex-col overflow-y-auto px-0.5 py-2">
					<div
						key={step}
						data-dir={hasNavigated ? (direction > 0 ? "fwd" : "bwd") : undefined}
						className={cn(
							"kn-wiz-step my-auto w-full py-2",
							step === "hero" || step === "done" ? "text-center" : "text-left",
						)}
					>
						{/* ═══ STEP 0: HERO WELCOME ═══ */}
						{step === "hero" && (
							<div className="space-y-5">
								<div className="flex items-center justify-center gap-2">
									<img
										src={logoImage}
										alt=""
										aria-hidden="true"
										className="size-7 rounded-[8px] shadow-sm ring-1 ring-black/10 dark:ring-white/15"
									/>
									<span className="text-[15px] font-semibold tracking-tight text-foreground">
										Knowns
									</span>
								</div>

								<OnboardingHeroVisual />

								<div className="mx-auto max-w-[420px] space-y-2.5">
									<p className="text-[11.5px] font-semibold tracking-[0.06em] uppercase text-violet-600/90 dark:text-violet-400/90">
										Repos &middot; Specs &middot; Workers
									</p>
									<h1 className="text-[30px] font-semibold leading-[1.12] tracking-[-0.035em] text-foreground sm:text-[34px]">
										Ship faster with local AI workers
									</h1>
									<p className="text-[14.5px] leading-relaxed text-muted-foreground">
										Assign a task. Drag to In Progress. Watch it ship.
									</p>
								</div>
							</div>
						)}

						{/* ═══ STEP 1: HOW IT WORKS ═══ */}
						{step === "how" && (
							<div className="space-y-5">
								<h1 className="text-[26px] font-semibold leading-[1.15] tracking-[-0.03em] text-foreground sm:text-[28px]">
									Three tools, one flow
								</h1>

								<OnboardingHowItWorksCards />
							</div>
						)}

						{/* ═══ STEP 2: CHOOSE PROJECT (1/4) ═══ */}
						{step === "project" && (
							<div className="space-y-4">
								<div className="space-y-1">
									<h1 className="text-[26px] font-semibold leading-[1.15] tracking-[-0.03em] text-foreground">
										Which project first?
									</h1>
									<p className="text-[13.5px] text-muted-foreground">
										Pick a repo or initialize a folder.
									</p>
								</div>

								{/* Blocked Folder Warning (preserved testid) */}
								{folderWarning && (
									<div
										role="alert"
										data-testid="blocked-folder-warning"
										className="flex items-start gap-2.5 rounded-2xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-[12.5px] text-amber-900 dark:text-amber-200"
									>
										<AlertTriangle className="mt-0.5 size-4 shrink-0" />
										<div className="min-w-0 flex-1 space-y-0.5">
											<p className="font-medium">Choose a specific project folder</p>
											<p className="text-xs opacity-90">{folderWarning}</p>
										</div>
									</div>
								)}

								{/* Compact Action Bar: Open folder, New project, Rescan (+ search when >4) */}
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex flex-wrap items-center gap-1.5">
										<button
											type="button"
											disabled={pickingFolder || switchingProject}
											onClick={() => void handleNativePickFolder()}
											className={cn(
												"inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card/90 px-3 text-xs font-medium text-foreground transition-[background-color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 active:scale-[0.94] disabled:opacity-50 motion-reduce:transition-none motion-reduce:transform-none",
												focusRing,
											)}
										>
											{pickingFolder ? (
												<Loader2 className="size-3.5 animate-spin" />
											) : (
												<FolderPlus className="size-3.5 text-violet-600 dark:text-violet-400" />
											)}
											<span>Open folder</span>
										</button>

										<button
											type="button"
											onClick={() => {
												setFolderWarning(null);
												setShowFolderTree(false);
												setShowCreateProject((open) => !open);
											}}
											className={cn(
												"inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-[background-color,border-color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) active:scale-[0.94] motion-reduce:transition-none motion-reduce:transform-none",
												showCreateProject
													? "border-violet-600/60 bg-violet-500/10 text-violet-700 dark:border-violet-400/60 dark:text-violet-300"
													: "border-border/80 bg-card/90 text-foreground hover:bg-muted/60",
												focusRing,
											)}
										>
											<Plus className="size-3.5" />
											<span>New project</span>
										</button>

										<button
											type="button"
											onClick={() => void handleRescan()}
											disabled={scanning}
											className={cn(
												"inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card/90 px-3 text-xs font-medium text-muted-foreground transition-[background-color,color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 hover:text-foreground active:scale-[0.94] disabled:opacity-50 motion-reduce:transition-none motion-reduce:transform-none",
												focusRing,
											)}
										>
											<RefreshCw className={cn("size-3", scanning && "animate-spin")} />
											<span>Rescan</span>
										</button>

										{!isDesktop && (
											<button
												type="button"
												onClick={() => void handleBrowserInitCurrent()}
												className={cn(
													"inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card/90 px-3 text-xs font-medium text-muted-foreground transition-[background-color,color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/60 hover:text-foreground active:scale-[0.94] motion-reduce:transition-none motion-reduce:transform-none",
													focusRing,
												)}
											>
												<FolderOpen className="size-3.5" />
												<span>Init current</span>
											</button>
										)}
									</div>

									{projects.length > 4 && (
										<div className="relative flex items-center">
											<Search className="pointer-events-none absolute left-2.5 size-3 text-muted-foreground/70" />
											<input
												type="text"
												value={searchQuery}
												onChange={(e) => setSearchQuery(e.target.value)}
												placeholder="Filter..."
												aria-label="Filter projects"
												className="h-8 w-32 rounded-full border border-border/80 bg-card/80 pr-2.5 pl-7 text-xs outline-none focus:border-violet-500/60 focus:ring-2 focus:ring-violet-500/15"
											/>
										</div>
									)}
								</div>

								{/* Browser FolderTree Drawer (non-Tauri browser fallback) */}
								{showFolderTree && !hasTauriIpc() && (
									<Card className="max-h-48 overflow-y-auto rounded-2xl border-border/80 bg-card/95">
										<FolderTree onSelect={handleOpenSelectedPath} />
									</Card>
								)}

								{/* New Project Inline Drawer -> opens InitRepoDialog(createIfMissing: true, initGit: true) */}
								{showCreateProject && (
									<Card className="space-y-3 rounded-2xl border-violet-500/35 bg-card/95 p-3.5 shadow-[0_10px_28px_-16px_rgba(109,74,255,0.2)]">
										<div className="flex items-center justify-between">
											<span className="text-xs font-semibold text-foreground">
												Create a new project folder
											</span>
											<button
												type="button"
												onClick={() => setShowCreateProject(false)}
												className="cursor-pointer text-xs text-muted-foreground transition-colors duration-(--kn-dur-fast) hover:text-foreground"
											>
												Cancel
											</button>
										</div>
										<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
											<div className="space-y-1">
												<label
													htmlFor="welcome-new-project-parent"
													className="text-[11px] font-medium text-muted-foreground"
												>
													Parent directory
												</label>
												<div className="flex items-center gap-1.5">
													<input
														id="welcome-new-project-parent"
														type="text"
														value={newProjectParent}
														onChange={(e) => setNewProjectParent(e.target.value)}
														placeholder="/Users/you/Projects"
														className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:ring-1 focus:ring-violet-500"
													/>
													{hasTauriIpc() && (
														<button
															type="button"
															disabled={pickingParent}
															onClick={() => void handlePickNewProjectParent()}
															className="inline-flex h-8 shrink-0 cursor-pointer items-center rounded-lg border border-border/80 bg-muted/40 px-2.5 text-xs font-medium text-foreground transition-colors duration-(--kn-dur-fast) hover:bg-muted disabled:opacity-50"
														>
															{pickingParent ? <Loader2 className="size-3 animate-spin" /> : "Browse"}
														</button>
													)}
												</div>
											</div>
											<div className="space-y-1">
												<label
													htmlFor="welcome-new-project-name"
													className="text-[11px] font-medium text-muted-foreground"
												>
													Folder name
												</label>
												<input
													id="welcome-new-project-name"
													type="text"
													value={newProjectFolder}
													onChange={(e) => setNewProjectFolder(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter") {
															e.preventDefault();
															handleSubmitCreateProject();
														}
													}}
													placeholder="my-app"
													className="h-8 w-full rounded-lg border border-input bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:ring-1 focus:ring-violet-500"
												/>
											</div>
										</div>
										<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
											<span className="truncate font-mono text-[11px] text-muted-foreground">
												{newProjectPreviewPath || "Enter a parent folder and project name"}
											</span>
											<Button
												size="xs"
												variant="primary"
												onClick={handleSubmitCreateProject}
												disabled={!newProjectParent.trim() || !newProjectFolder.trim()}
											>
												Initialize
											</Button>
										</div>
									</Card>
								)}

								{/* Selectable Repo Cards */}
								{scanning ? (
									<div className="flex items-center justify-center gap-2 rounded-2xl border border-border/70 bg-card/70 py-10 text-xs text-muted-foreground">
										<Loader2 className="size-3.5 animate-spin" /> Scanning local repositories...
									</div>
								) : curatedProjects.length === 0 ? (
									<div className="rounded-2xl border border-dashed border-border/80 bg-card/55 px-5 py-9 text-center text-xs text-muted-foreground">
										No Knowns projects detected yet. Open a folder or create a new project above.
									</div>
								) : (
									<div
										role="radiogroup"
										aria-label="Local Knowns projects"
										className="max-h-[280px] space-y-2 overflow-y-auto pr-0.5"
									>
										{curatedProjects.slice(0, 8).map((project, index) => {
											const isSelected = selectedProject?.id === project.id;
											const relTime = formatRelativeLastUsed(project.lastUsed);
											return (
												<button
													key={project.id}
													type="button"
													role="radio"
													aria-checked={isSelected}
													style={{ animationDelay: `${Math.min(index * 35, 180)}ms` }}
													onClick={() => {
														setFolderWarning(null);
														setSelectedProject(project);
													}}
													className={cn(
														"kn-wiz-stagger flex w-full cursor-pointer items-center gap-3 rounded-2xl border-[1.5px] px-3.5 py-3 text-left transition-[background-color,border-color,box-shadow] duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
														isSelected
															? "border-violet-600 bg-violet-500/[0.05] shadow-[0_6px_22px_-12px_rgba(109,74,255,0.35)] dark:border-violet-400 dark:bg-violet-400/[0.09]"
															: "border-border/75 bg-card/90 hover:border-foreground/25 hover:bg-muted/35",
														focusRing,
													)}
												>
													<span
														className={cn(
															"flex size-9 shrink-0 items-center justify-center rounded-xl border text-[11px] font-semibold transition-colors duration-(--kn-dur-fast)",
															isSelected
																? "border-violet-500/35 bg-violet-500/12 text-violet-700 dark:border-violet-400/35 dark:bg-violet-400/20 dark:text-violet-200"
																: "border-border/70 bg-muted/50 text-foreground/80",
														)}
													>
														{projectMonogram(project.name)}
													</span>

													<div className="min-w-0 flex-1">
														<div className="flex items-center gap-2">
															<span className="truncate text-[14px] font-semibold text-foreground">
																{project.name}
															</span>
															{relTime && (
																<span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground/75">
																	{relTime}
																</span>
															)}
														</div>
														<div
															className="truncate font-mono text-[11px] text-muted-foreground"
															title={project.path}
														>
															{formatDisplayPath(project.path)}
														</div>
													</div>

													<SelectionCheckBadge selected={isSelected} />
												</button>
											);
										})}
									</div>
								)}
							</div>
						)}

						{/* ═══ STEP 3: CONNECT AI TOOLS (2/4) ═══ */}
						{step === "tools" && (
							<div className="space-y-4">
								<div className="space-y-1">
									<h1 className="text-[26px] font-semibold leading-[1.15] tracking-[-0.03em] text-foreground">
										Connect your AI tools
									</h1>
									<p className="text-[13.5px] text-muted-foreground">
										Share tasks &amp; specs via MCP.
									</p>
								</div>

								{loadingIntegrations && integrations.length === 0 ? (
									<div className="flex items-center justify-center gap-2 rounded-2xl border border-border/70 bg-card/70 py-10 text-xs text-muted-foreground">
										<Loader2 className="size-3.5 animate-spin" /> Detecting AI tools...
									</div>
								) : integrations.length === 0 ? (
									<div className="rounded-2xl border border-dashed border-border/80 bg-card/55 px-5 py-9 text-center text-xs text-muted-foreground">
										No MCP tools detected right now. You can connect any tool later in Settings.
									</div>
								) : (
									<div className="space-y-2">
										{integrations.map((tool, index) => {
											const status = STATUS_META[tool.status];
											const isBusy = busyIntegrationId === tool.id;
											const notice = integrationNotices[tool.id];
											return (
												<div
													key={tool.id}
													style={{ animationDelay: `${Math.min(index * 35, 180)}ms` }}
													className={cn(
														"kn-wiz-stagger rounded-2xl border-[1.5px] px-3.5 py-2.5 transition-[background-color,border-color] duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
														tool.connected
															? "border-violet-600/70 bg-violet-500/[0.045] dark:border-violet-400/65 dark:bg-violet-400/[0.08]"
															: "border-border/75 bg-card/90",
													)}
												>
													<div className="flex items-center justify-between gap-3">
														<div className="flex min-w-0 flex-1 items-center gap-3">
															<span
																className={cn(
																	"inline-flex size-8 shrink-0 items-center justify-center rounded-xl border",
																	tool.connected
																		? "border-violet-500/30 bg-violet-500/10 dark:border-violet-400/30 dark:bg-violet-400/15"
																		: "border-border/70 bg-muted/45",
																)}
															>
																<IntegrationIcon id={tool.id} className="size-4" />
															</span>
															<div className="min-w-0 flex-1">
																<div className="truncate text-[13.5px] font-semibold text-foreground">
																	{tool.name}
																</div>
																<div className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
																	<StatusDot
																		state={status.dotState}
																		tone={status.tone}
																		pulse={false}
																		label={false}
																		className="size-1.5"
																	/>
																	<span
																		className={cn(
																			tool.connected && "font-medium text-emerald-700 dark:text-emerald-400",
																		)}
																	>
																		{status.label}
																	</span>
																</div>
															</div>
														</div>

														<button
															type="button"
															disabled={busyIntegrationId !== null && !isBusy}
															onClick={() => void handleToggleIntegration(tool)}
															className={cn(
																"inline-flex h-8 min-w-[94px] shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-[background-color,border-color,color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none motion-reduce:transform-none",
																tool.connected
																	? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 hover:bg-emerald-500/18 dark:border-emerald-400/35 dark:bg-emerald-400/15 dark:text-emerald-300"
																	: tool.installed
																		? "border-violet-600 bg-violet-600 text-white hover:bg-violet-700 dark:border-violet-400 dark:bg-violet-500 dark:text-white dark:hover:bg-violet-400"
																		: "border-border/80 bg-background text-foreground hover:bg-muted/60",
																focusRing,
															)}
														>
															{isBusy ? (
																<Loader2 className="size-3.5 animate-spin" />
															) : tool.connected ? (
																<>
																	<Check className="size-3 stroke-[2.75]" />
																	<span>Connected</span>
																</>
															) : (
																<span>Connect</span>
															)}
														</button>
													</div>

													{notice && (
														<p
															className={cn(
																"mt-2 pl-11 text-[11.5px] leading-snug",
																notice.kind === "restart"
																	? "text-muted-foreground"
																	: "text-amber-800 dark:text-amber-300",
															)}
														>
															{notice.message}
														</p>
													)}
												</div>
											);
										})}
									</div>
								)}
							</div>
						)}

						{/* ═══ STEP 4: LOCAL WORKERS (3/4) ═══ */}
						{step === "workers" && (
							<div className="space-y-4">
								<div className="space-y-1">
									<h1 className="text-[26px] font-semibold leading-[1.15] tracking-[-0.03em] text-foreground">
										Configure local workers
									</h1>
									<p className="text-[13.5px] text-muted-foreground">
										Pick isolation, default agent, and automation.
									</p>
								</div>

								{/* Isolation Mode 2-Up Cards */}
								<div className="space-y-2">
									<span className="text-xs font-medium text-muted-foreground">Isolation mode</span>
									<div
										role="radiogroup"
										aria-label="Worker isolation mode"
										className="grid grid-cols-2 gap-2.5"
									>
										<button
											type="button"
											role="radio"
											aria-checked={workerMode === "worktree"}
											onClick={() => setWorkerMode("worktree")}
											className={cn(
												"flex cursor-pointer flex-col items-start gap-1.5 rounded-2xl border-[1.5px] p-3.5 text-left transition-[background-color,border-color,box-shadow] duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
												workerMode === "worktree"
													? "border-violet-600 bg-violet-500/[0.05] shadow-[0_6px_22px_-12px_rgba(109,74,255,0.35)] dark:border-violet-400 dark:bg-violet-400/[0.09]"
													: "border-border/75 bg-card/90 hover:border-foreground/25 hover:bg-muted/35",
												focusRing,
											)}
										>
											<div className="flex w-full items-center justify-between gap-2">
												<GitBranch
													className={cn(
														"size-4",
														workerMode === "worktree"
															? "text-violet-600 dark:text-violet-400"
															: "text-muted-foreground",
													)}
												/>
												<SelectionCheckBadge selected={workerMode === "worktree"} />
											</div>
											<div className="mt-0.5 flex flex-wrap items-center gap-1.5">
												<span className="text-[13.5px] font-semibold text-foreground">
													Git Worktree
												</span>
												<Badge size="sm" shape="pill" tone="accent" className="h-4.5 px-1.5 text-[9.5px]">
													Recommended
												</Badge>
											</div>
											<p className="text-[11.5px] leading-snug text-muted-foreground">
												Isolated branch &amp; folder per task.
											</p>
										</button>

										<button
											type="button"
											role="radio"
											aria-checked={workerMode === "direct"}
											onClick={() => setWorkerMode("direct")}
											className={cn(
												"flex cursor-pointer flex-col items-start gap-1.5 rounded-2xl border-[1.5px] p-3.5 text-left transition-[background-color,border-color,box-shadow] duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none",
												workerMode === "direct"
													? "border-violet-600 bg-violet-500/[0.05] shadow-[0_6px_22px_-12px_rgba(109,74,255,0.35)] dark:border-violet-400 dark:bg-violet-400/[0.09]"
													: "border-border/75 bg-card/90 hover:border-foreground/25 hover:bg-muted/35",
												focusRing,
											)}
										>
											<div className="flex w-full items-center justify-between gap-2">
												<Folder
													className={cn(
														"size-4",
														workerMode === "direct"
															? "text-violet-600 dark:text-violet-400"
															: "text-muted-foreground",
													)}
												/>
												<SelectionCheckBadge selected={workerMode === "direct"} />
											</div>
											<span className="mt-0.5 text-[13.5px] font-semibold text-foreground">
												Direct
											</span>
											<p className="text-[11.5px] leading-snug text-muted-foreground">
												Run directly in your working copy.
											</p>
										</button>
									</div>
								</div>

								{/* Default Agent Cards */}
								<div className="space-y-2">
									<span className="text-xs font-medium text-muted-foreground">Default agent</span>
									<div
										role="radiogroup"
										aria-label="Default local worker agent"
										className="grid grid-cols-2 gap-2 sm:grid-cols-3"
									>
										{agentOptions.map((agent) => {
											const active = selectedAgent === agent.id;
											return (
												<button
													key={agent.id}
													type="button"
													role="radio"
													aria-checked={active}
													onClick={() => setSelectedAgent(agent.id)}
													className={cn(
														"flex cursor-pointer items-center justify-between gap-2 rounded-xl border-[1.5px] px-3 py-2.5 text-left transition-[background-color,border-color,transform] duration-(--kn-dur-fast) ease-(--kn-ease-out) active:scale-[0.97] motion-reduce:transition-none motion-reduce:transform-none",
														active
															? "border-violet-600 bg-violet-500/[0.06] text-foreground dark:border-violet-400 dark:bg-violet-400/[0.1]"
															: "border-border/75 bg-card/90 text-foreground hover:border-foreground/25 hover:bg-muted/35",
														focusRing,
													)}
												>
													<span className="inline-flex min-w-0 items-center gap-2">
														<WorkerAgentIcon agent={agent.id} className="size-4 shrink-0" />
														<span className="truncate text-[13px] font-medium">{agent.name}</span>
													</span>
													<span className="inline-flex shrink-0 items-center gap-1.5">
														{agent.installed && agent.id !== "custom" && (
															<StatusDot
																state="finished"
																pulse={false}
																label={false}
																className="size-1.5"
															/>
														)}
													</span>
												</button>
											);
										})}
									</div>
									{workerAgentsLoaded && !hasInstalledWorkerAgent && (
										<p className="text-[11.5px] text-muted-foreground">
											No local CLI agents detected yet — install anytime later.
										</p>
									)}
								</div>

								{/* Automation Toggles (Compact 2-Row Card) */}
								<Card className="divide-y divide-border/55 rounded-2xl border-border/75 bg-card/90 px-3.5 py-0.5">
									<div className="flex items-center justify-between gap-3 py-2.5">
										<div className="min-w-0">
											<div className="text-[13px] font-medium text-foreground">
												Auto-start on In Progress
											</div>
											<div className="text-[11px] text-muted-foreground">
												Launch the assigned worker when a task moves to In Progress.
											</div>
										</div>
										<Switch
											checked={autoStartOnInProgress}
											onCheckedChange={setAutoStartOnInProgress}
											aria-label="Auto-start on In Progress"
											className="[--kn-accent:theme(colors.violet.600)] dark:[--kn-accent:theme(colors.violet.500)]"
										/>
									</div>

									<div className="flex items-center justify-between gap-3 py-2.5">
										<div className="min-w-0">
											<div className="text-[13px] font-medium text-foreground">
												Auto-stop on Done
											</div>
											<div className="text-[11px] text-muted-foreground">
												Cleanly stop the worker process once the task is marked Done.
											</div>
										</div>
										<Switch
											checked={autoStopOnDone}
											onCheckedChange={setAutoStopOnDone}
											aria-label="Auto-stop on Done"
											className="[--kn-accent:theme(colors.violet.600)] dark:[--kn-accent:theme(colors.violet.500)]"
										/>
									</div>
								</Card>

								{/* Live Mini Profile Preview Pill */}
								<div className="flex items-center justify-center pt-0.5">
									<div className="inline-flex items-center gap-2 rounded-full border border-violet-500/25 bg-violet-500/[0.06] px-3 py-1 font-mono text-[11.5px] text-foreground dark:border-violet-400/30 dark:bg-violet-400/12">
										<WorkerAgentIcon agent={selectedAgent} className="size-3.5" />
										<SwapText value={liveProfilePreview}>{liveProfilePreview}</SwapText>
									</div>
								</div>
							</div>
						)}

						{/* ═══ STEP 5: REVIEW SETUP (4/4) ═══ */}
						{step === "review" && (
							<div className="space-y-4">
								<h1 className="text-[26px] font-semibold leading-[1.15] tracking-[-0.03em] text-foreground">
									Here&apos;s your setup
								</h1>

								<div className="space-y-3">
									{/* Card 1: Project */}
									<Card
										style={{ animationDelay: "0ms" }}
										className="kn-wiz-stagger rounded-2xl border-border/75 bg-card/85 p-4 backdrop-blur-md dark:border-white/10"
									>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-1">
												<span className="text-[11.5px] font-medium text-muted-foreground">
													Project
												</span>
												{selectedProject ? (
													<>
														<div className="truncate text-[15px] font-semibold text-foreground">
															{selectedProject.name}
														</div>
														<div
															className="truncate font-mono text-[11.5px] text-muted-foreground"
															title={selectedProject.path}
														>
															{formatDisplayPath(selectedProject.path)}
														</div>
													</>
												) : (
													<div className="text-[14px] font-medium text-foreground/85">
														Hub mode &mdash; add a project anytime
													</div>
												)}
											</div>
											<button
												type="button"
												onClick={() => navigateStep("project", -1)}
												className={cn(
													"shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-xs font-semibold text-violet-600 transition-colors duration-(--kn-dur-fast) hover:text-violet-700 hover:underline dark:text-violet-400 dark:hover:text-violet-300",
													focusRing,
												)}
											>
												Edit
											</button>
										</div>
									</Card>

									{/* Card 2: AI Tools */}
									<Card
										style={{ animationDelay: "45ms" }}
										className="kn-wiz-stagger rounded-2xl border-border/75 bg-card/85 p-4 backdrop-blur-md dark:border-white/10"
									>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-2">
												<span className="text-[11.5px] font-medium text-muted-foreground">
													AI Tools
												</span>
												{connectedTools.length > 0 ? (
													<div className="flex flex-wrap gap-1.5">
														{connectedTools.map((tool) => (
															<Tag
																key={tool.id}
																size="sm"
																tone="neutral"
																icon={<IntegrationIcon id={tool.id} className="size-3" />}
																className="h-6 rounded-full bg-background/85 px-2.5 text-[11.5px]"
															>
																{tool.name}
															</Tag>
														))}
													</div>
												) : (
													<div className="text-[14px] font-medium text-muted-foreground">
														None connected yet
													</div>
												)}
											</div>
											<button
												type="button"
												onClick={() => navigateStep("tools", -1)}
												className={cn(
													"shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-xs font-semibold text-violet-600 transition-colors duration-(--kn-dur-fast) hover:text-violet-700 hover:underline dark:text-violet-400 dark:hover:text-violet-300",
													focusRing,
												)}
											>
												Edit
											</button>
										</div>
									</Card>

									{/* Card 3: Local Workers */}
									<Card
										style={{ animationDelay: "90ms" }}
										className="kn-wiz-stagger rounded-2xl border-border/75 bg-card/85 p-4 backdrop-blur-md dark:border-white/10"
									>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-2">
												<span className="text-[11.5px] font-medium text-muted-foreground">
													Local Workers
												</span>
												<div className="flex items-center gap-2">
													<WorkerAgentIcon agent={selectedAgent} className="size-4" />
													<span className="text-[15px] font-semibold text-foreground">
														{activeAgentMeta.name}
													</span>
												</div>
												<div className="flex flex-wrap items-center gap-1.5">
													<Badge size="sm" shape="pill" tone="accent">
														{workerSummaryMode}
													</Badge>
													{autoStartOnInProgress && (
														<Badge size="sm" shape="pill" tone="success">
															Auto-start
														</Badge>
													)}
													{autoStopOnDone && (
														<Badge size="sm" shape="pill" variant="outline" tone="neutral">
															Auto-stop
														</Badge>
													)}
												</div>
											</div>
											<button
												type="button"
												onClick={() => navigateStep("workers", -1)}
												className={cn(
													"shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-xs font-semibold text-violet-600 transition-colors duration-(--kn-dur-fast) hover:text-violet-700 hover:underline dark:text-violet-400 dark:hover:text-violet-300",
													focusRing,
												)}
											>
												Edit
											</button>
										</div>
									</Card>
								</div>
							</div>
						)}

						{/* ═══ STEP 6: ALL SET CELEBRATION ═══ */}
						{step === "done" && (
							<div className="space-y-6">
								<div className="space-y-3">
									<OnboardingCompletionEmblem />
									<h1 className="text-[28px] font-semibold leading-[1.15] tracking-[-0.03em] text-foreground">
										You&apos;re all set
									</h1>
								</div>

								<Card className="rounded-2xl border-border/75 bg-card/90 p-4 text-left shadow-[0_12px_36px_-20px_rgba(15,23,42,0.2)] backdrop-blur-md dark:border-white/10">
									<p className="mb-3 text-xs font-semibold uppercase tracking-[0.05em] text-muted-foreground">
										Your first steps
									</p>
									<ul className="space-y-2.5">
										{/* Completed 1: Project ready */}
										<li
											className={cn(
												"flex items-center gap-3 text-[13.5px] transition-[opacity,transform] duration-(--kn-dur) ease-(--kn-ease-out) motion-reduce:transition-none",
												doneRevealCount >= 1
													? "translate-y-0 opacity-100"
													: "translate-y-1.5 opacity-0",
											)}
										>
											<span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:bg-emerald-400/20 dark:text-emerald-400">
												<Check className="size-3 stroke-[2.75]" />
											</span>
											<span className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
												<span className="font-medium text-foreground">Project ready</span>
												<span className="truncate text-xs text-muted-foreground">
													{selectedProject ? selectedProject.name : "Hub ready"}
												</span>
											</span>
										</li>

										{/* Completed 2: AI tools connected */}
										<li
											className={cn(
												"flex items-center gap-3 text-[13.5px] transition-[opacity,transform] duration-(--kn-dur) ease-(--kn-ease-out) motion-reduce:transition-none",
												doneRevealCount >= 2
													? "translate-y-0 opacity-100"
													: "translate-y-1.5 opacity-0",
											)}
										>
											<span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:bg-emerald-400/20 dark:text-emerald-400">
												<Check className="size-3 stroke-[2.75]" />
											</span>
											<span className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
												<span className="font-medium text-foreground">AI tools connected</span>
												<span className="truncate text-xs text-muted-foreground">
													{connectedTools.length > 0
														? `${connectedTools.length} connected`
														: "Ready anytime"}
												</span>
											</span>
										</li>

										{/* Completed 3: Local workers configured */}
										<li
											className={cn(
												"flex items-center gap-3 text-[13.5px] transition-[opacity,transform] duration-(--kn-dur) ease-(--kn-ease-out) motion-reduce:transition-none",
												doneRevealCount >= 3
													? "translate-y-0 opacity-100"
													: "translate-y-1.5 opacity-0",
											)}
										>
											<span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:bg-emerald-400/20 dark:text-emerald-400">
												<Check className="size-3 stroke-[2.75]" />
											</span>
											<span className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
												<span className="font-medium text-foreground">Local workers configured</span>
												<span className="truncate text-xs text-muted-foreground">
													{activeAgentMeta.name} &middot; {workerSummaryMode}
												</span>
											</span>
										</li>

										{/* Active Row 4: Next */}
										<li
											className={cn(
												"flex items-center gap-3 rounded-xl border border-violet-500/25 bg-violet-500/[0.06] px-2.5 py-2 text-[13px] transition-[opacity,transform] duration-(--kn-dur) ease-(--kn-ease-out) dark:border-violet-400/25 dark:bg-violet-400/[0.1] motion-reduce:transition-none",
												doneRevealCount >= 4
													? "translate-y-0 opacity-100"
													: "translate-y-1.5 opacity-0",
											)}
										>
											<span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-violet-600/15 text-violet-600 dark:bg-violet-400/20 dark:text-violet-300">
												<Sparkles className="size-3" />
											</span>
											<span className="min-w-0 flex-1 font-medium text-foreground">
												Assign {activeAgentMeta.handle} &amp; drag to In Progress
											</span>
											<Badge
												size="sm"
												shape="pill"
												className="shrink-0 border-0 bg-violet-600 text-[10px] font-semibold text-white dark:bg-violet-500"
											>
												Next
											</Badge>
										</li>

										{/* Dimmed Row 5 */}
										<li
											className={cn(
												"flex items-center gap-3 px-0.5 text-[13px] text-muted-foreground/70 transition-[opacity,transform] duration-(--kn-dur) ease-(--kn-ease-out) motion-reduce:transition-none",
												doneRevealCount >= 5
													? "translate-y-0 opacity-100"
													: "translate-y-1.5 opacity-0",
											)}
										>
											<span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-border/80" />
											<span>Watch live output &amp; mark Done</span>
										</li>
									</ul>
								</Card>
							</div>
						)}
					</div>
				</main>

				{/* ── Grounded Bottom Primary Pill CTA Footer (Anchored at Constant Y) ── */}
				<footer className="shrink-0 pt-3 pb-6">
					<button
						type="button"
						disabled={primaryBusy}
						onClick={() => void handlePrimaryAction()}
						className={cn(
							"flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-[#1e1d21] px-6 text-[14.5px] font-medium text-white shadow-[0_10px_28px_-10px_rgba(0,0,0,0.45)] transition-[transform,background-color,opacity] duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-[#2c2b31] active:scale-[0.97] disabled:cursor-default disabled:opacity-75 dark:bg-stone-100 dark:text-stone-950 dark:hover:bg-white motion-reduce:transition-none motion-reduce:transform-none",
							focusRing,
						)}
					>
						{primaryBusy && <Loader2 className="size-4 animate-spin" />}
						<SwapText value={primaryLabel}>{primaryLabel}</SwapText>
					</button>

					{/* Constant-height secondary action slot so CTA stays rock-steady in Y */}
					<div className="mt-2.5 flex h-7 items-center justify-center">
						{step === "hero" && firstProject && (
							<button
								type="button"
								disabled={jumpingRecent}
								onClick={() => void handleJumpToRecent(firstProject)}
								className={cn(
									"inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground disabled:opacity-50",
									focusRing,
								)}
							>
								{jumpingRecent ? (
									<Loader2 className="size-3 animate-spin" />
								) : (
									<FolderOpen className="size-3" />
								)}
								<span>Jump to {firstProject.name}</span>
							</button>
						)}

						{step === "project" && !selectedProject && (
							<button
								type="button"
								onClick={() => navigateStep("tools", 1)}
								className={cn(
									"cursor-pointer rounded-full px-3 py-1 text-xs font-medium text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground",
									focusRing,
								)}
							>
								Skip for now
							</button>
						)}

						{step === "tools" && connectedTools.length === 0 && (
							<button
								type="button"
								onClick={() => navigateStep("workers", 1)}
								className={cn(
									"cursor-pointer rounded-full px-3 py-1 text-xs font-medium text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground",
									focusRing,
								)}
							>
								Skip for now
							</button>
						)}
					</div>
				</footer>
			</div>

			{/* Initialize / Create Repository Dialog */}
			<InitRepoDialog
				path={pendingInit?.path ?? null}
				createIfMissing={pendingInit?.createIfMissing}
				onOpenChange={(open) => {
					if (!open) setPendingInit(null);
				}}
				onInitialized={async (result) => {
					setPendingInit(null);
					setShowCreateProject(false);
					setShowFolderTree(false);
					setSelectedProject(result.project);
					setSwitchedProjectId(result.project.id);
					await loadProjects();
				}}
			/>
		</div>
	);
}

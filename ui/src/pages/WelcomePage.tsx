import { useState, useEffect, useCallback, useMemo } from "react";
import {
	AlertTriangle,
	ArrowRight,
	Check,
	CheckCircle2,
	ChevronRight,
	Folder,
	FolderOpen,
	FolderPlus,
	Github,
	Info,
	Loader2,
	Plug,
	Plus,
	RefreshCw,
	Unplug,
} from "lucide-react";
import {
	API_BASE,
	apiFetch,
	integrationsApi,
	workspaceApi,
	WorkspaceInitError,
	type DirEntry,
	type IntegrationId,
	type IntegrationInfo,
	type IntegrationStatus,
	type WorkspaceProject,
} from "@/ui/api/client";
import { ThemeToggle } from "@/ui/components/atoms/ThemeToggle";
import { Badge, type BadgeTone } from "@/ui/components/ui/knowns/badge";
import { Button } from "@/ui/components/ui/knowns/button";
import { Card } from "@/ui/components/ui/knowns/card";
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
}

const STATUS_BADGE: Record<IntegrationStatus, { label: string; tone: BadgeTone; dot: boolean }> = {
	connected: { label: "Connected", tone: "success", dot: true },
	ready: { label: "Ready to connect", tone: "info", dot: true },
	not_installed: { label: "Not installed", tone: "neutral", dot: false },
};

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
			const update = async (nodes: TreeNode[]): Promise<TreeNode[]> => {
				return Promise.all(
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
			};

			const withLoading = await update(roots);
			setRoots(withLoading);

			const loadChildren = async (nodes: TreeNode[]): Promise<TreeNode[]> => {
				return Promise.all(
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
			};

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
						"flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors group cursor-pointer",
						n.entry.isProject ? "hover:bg-primary/5" : "hover:bg-muted/50",
					)}
					style={{ paddingLeft: `${8 + depth * 16}px` }}
				>
					<button
						type="button"
						className={cn(
							"h-4 w-4 shrink-0 flex items-center justify-center rounded",
							n.entry.hasChildren || n.entry.isProject
								? "hover:bg-muted cursor-pointer"
								: "opacity-0 pointer-events-none",
						)}
						onClick={() => toggle(n.entry.path)}
					>
						{n.loading ? (
							<Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
						) : (
							<ChevronRight
								className={cn(
									"h-3 w-3 text-muted-foreground transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-inout)",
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
							className="opacity-0 group-hover:opacity-100 shrink-0"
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
				{n.expanded && n.children?.length === 0 && (
					<div
						className="text-xs text-muted-foreground py-1"
						style={{ paddingLeft: `${8 + (depth + 1) * 16}px` }}
					>
						Empty
					</div>
				)}
			</div>
		));

	if (loading) {
		return (
			<div className="flex items-center justify-center py-8 gap-2 text-sm text-muted-foreground">
				<Loader2 className="h-4 w-4 animate-spin" /> Loading...
			</div>
		);
	}

	return <div className="py-1">{renderNodes(roots, 0)}</div>;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export function WelcomePage({ onProjectSelected }: WelcomePageProps) {
	const { isDesktop } = useUiMode();
	const [projects, setProjects] = useState<WorkspaceProject[]>([]);
	const [scanning, setScanning] = useState(true);
	const [switching, setSwitching] = useState<string | null>(null);
	const [tab, setTab] = useState<"saved" | "browse">("saved");
	const [isDark, setIsDark] = useState(() => {
		if (typeof window !== "undefined") {
			const saved = localStorage.getItem("theme");
			if (saved) return saved === "dark";
			return window.matchMedia("(prefers-color-scheme: dark)").matches;
		}
		return false;
	});

	// Desktop 2-step onboarding state
	const [step, setStep] = useState<1 | 2>(1);
	const [pickingFolder, setPickingFolder] = useState(false);
	const [pendingInitPath, setPendingInitPath] = useState<string | null>(null);
	const [initializing, setInitializing] = useState(false);
	const [folderWarning, setFolderWarning] = useState<string | null>(null);
	const [showBrowserFallback, setShowBrowserFallback] = useState(false);
	const [readyProject, setReadyProject] = useState<WorkspaceProject | null>(null);

	// Step 2: AI Connect state
	const [integrations, setIntegrations] = useState<IntegrationInfo[]>([]);
	const [loadingIntegrations, setLoadingIntegrations] = useState(false);
	const [busyIntegrationId, setBusyIntegrationId] = useState<IntegrationId | null>(null);
	const [integrationNotices, setIntegrationNotices] = useState<
		Partial<Record<IntegrationId, { kind: "restart" | "warning" | "error"; message: string }>>
	>({});

	useEffect(() => {
		if (isDark) {
			document.documentElement.classList.add("dark");
			localStorage.setItem("theme", "dark");
		} else {
			document.documentElement.classList.remove("dark");
			localStorage.setItem("theme", "light");
		}
	}, [isDark]);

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

	const proceedAfterProjectReady = useCallback(
		async (project: WorkspaceProject) => {
			if (!isDesktop) {
				onProjectSelected();
				return;
			}
			setReadyProject(project);
			setLoadingIntegrations(true);
			try {
				const data = await integrationsApi.list();
				const sorted = sortIntegrations(data.integrations ?? []);
				setIntegrations(sorted);
				if (sorted.some((tool) => tool.connected)) {
					onProjectSelected();
				} else {
					setStep(2);
				}
			} catch {
				onProjectSelected();
			} finally {
				setLoadingIntegrations(false);
			}
		},
		[isDesktop, onProjectSelected],
	);

	const handleSwitchById = async (project: WorkspaceProject) => {
		setSwitching(project.id);
		setFolderWarning(null);
		try {
			const active = await workspaceApi.switchProject(project.id);
			await proceedAfterProjectReady(active?.name ? active : project);
		} catch (err) {
			setFolderWarning(err instanceof Error ? err.message : "Could not open this project.");
		} finally {
			setSwitching(null);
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

		try {
			const switched = await workspaceApi.switchByPath(selectedPath);
			await proceedAfterProjectReady(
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
			if (isNotInitializedSwitchError(err)) {
				setPendingInitPath(selectedPath);
				return;
			}
			setFolderWarning(err instanceof Error ? err.message : "Could not open the selected folder.");
		}
	};

	const handleNativePickFolder = async () => {
		setFolderWarning(null);
		if (!hasTauriIpc()) {
			setShowBrowserFallback((open) => !open);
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
	};

	const handleConfirmInit = async () => {
		if (!pendingInitPath) return;
		setInitializing(true);
		setFolderWarning(null);
		try {
			const result = await workspaceApi.init(pendingInitPath);
			setPendingInitPath(null);
			await proceedAfterProjectReady(result.project);
		} catch (err) {
			setPendingInitPath(null);
			if (err instanceof WorkspaceInitError && err.code === "BLOCKED_SYSTEM_DIRECTORY") {
				setFolderWarning(err.message);
			} else if (err instanceof WorkspaceInitError) {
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

	const handleSwitchByPathBrowser = async (path: string) => {
		await workspaceApi.switchByPath(path);
		onProjectSelected();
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

	const connectedCount = useMemo(
		() => integrations.filter((item) => item.connected).length,
		[integrations],
	);
	const version = import.meta.env.APP_VERSION;

	return (
		<div className="relative flex min-h-screen flex-col items-center justify-center bg-background px-6 py-12">
			{/* Top-right controls */}
			<div className="absolute top-4 right-4 flex items-center gap-2">
				<button
					type="button"
					onClick={() => void openExternalUrl("https://github.com/knowns-dev/knowns")}
					className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
				>
					<Github className="h-4 w-4" />
					GitHub
				</button>
				{version && (
					<button
						type="button"
						onClick={() => void openExternalUrl("https://knowns.sh/changelog")}
						className="cursor-pointer text-xs font-mono text-muted-foreground transition-colors hover:text-foreground"
					>
						{version}
					</button>
				)}
				<ThemeToggle isDark={isDark} onToggle={() => setIsDark((d) => !d)} size="sm" />
			</div>

			<div className={cn("w-full space-y-6", isDesktop ? "max-w-xl" : "max-w-lg")}>
				{/* Header */}
				<div className="text-center space-y-3">
					<img
						src={logoImage}
						alt="Knowns"
						className="mx-auto h-14 w-14 rounded-2xl object-contain"
					/>
					<div className="space-y-1">
						<h1 className="text-2xl font-semibold tracking-tight">Knowns</h1>
						<p className="text-sm text-muted-foreground">
							{isDesktop
								? "Your local project memory, ready in two quick steps."
								: "Your project memory, always within reach."}
						</p>
					</div>
				</div>

				{/* Desktop 2-step onboarding */}
				{isDesktop ? (
					<div className="space-y-6">
						{/* Step indicator */}
						<ol
							aria-label="Onboarding steps"
							className="flex items-center justify-center gap-3 text-xs"
						>
							<li className="flex items-center gap-2">
								<span
									className={cn(
										"inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-medium tabular-nums transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
										step === 1
											? "bg-primary text-primary-foreground"
											: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
									)}
								>
									{step > 1 ? <Check className="h-3 w-3" /> : "1"}
								</span>
								<span className={step === 1 ? "font-medium text-foreground" : "text-muted-foreground"}>
									Pick project folder
								</span>
							</li>
							<ChevronRight className="h-3.5 w-3.5 text-muted-foreground/60" aria-hidden />
							<li className="flex items-center gap-2">
								<span
									className={cn(
										"inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-medium tabular-nums transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
										step === 2
											? "bg-primary text-primary-foreground"
											: "bg-muted text-muted-foreground",
									)}
								>
									2
								</span>
								<span className={step === 2 ? "font-medium text-foreground" : "text-muted-foreground"}>
									Connect your AI tool
								</span>
							</li>
						</ol>

						{step === 1 && (
							<Card className="p-5 space-y-4">
								<div className="space-y-1">
									<h2 className="text-base font-semibold tracking-tight">
										Pick your project folder
									</h2>
									<p className="text-[13px] text-muted-foreground">
										Open an existing Knowns project or choose any project folder to set it up in one click.
									</p>
								</div>

								{folderWarning && (
									<div
										role="alert"
										data-testid="blocked-folder-warning"
										className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-3 text-[13px] text-amber-900 dark:text-amber-200"
									>
										<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
										<div className="min-w-0 flex-1 space-y-1">
											<p className="font-medium">Choose a specific project folder</p>
											<p className="text-xs leading-relaxed opacity-90">{folderWarning}</p>
										</div>
									</div>
								)}

								<div className="flex flex-wrap items-center gap-2">
									<Button
										size="md"
										variant="primary"
										icon={<FolderPlus />}
										loading={pickingFolder || loadingIntegrations}
										onClick={() => void handleNativePickFolder()}
										className="flex-1 sm:flex-none min-w-[200px]"
									>
										Choose project folder
									</Button>
									{!hasTauriIpc() && (
										<Button
											size="md"
											variant="secondary"
											onClick={() => setShowBrowserFallback((open) => !open)}
										>
											{showBrowserFallback ? "Hide folder browser" : "Browse folders"}
										</Button>
									)}
								</div>

								{showBrowserFallback && !hasTauriIpc() && (
									<div className="rounded-xl border overflow-hidden max-h-64 overflow-y-auto">
										<FolderTree onSelect={handleOpenSelectedPath} />
									</div>
								)}

								{/* Recent projects */}
								<div className="mt-4 border-t border-border/60 pt-4 space-y-2">
									<div className="flex items-center justify-between">
										<span className="text-xs font-medium text-muted-foreground">
											Recent projects
										</span>
										<button
											type="button"
											className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
											onClick={async () => {
												setScanning(true);
												try {
													await workspaceApi.autoScan();
													await loadProjects();
												} finally {
													setScanning(false);
												}
											}}
											disabled={scanning}
										>
											<RefreshCw className={cn("h-3 w-3", scanning && "animate-spin")} />
											Rescan
										</button>
									</div>

									{scanning ? (
										<div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
											<Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking recent projects...
										</div>
									) : projects.length === 0 ? (
										<p className="py-3 text-xs text-muted-foreground">
											No recent projects yet. Click Choose project folder above to get started.
										</p>
									) : (
										<ul className="divide-y divide-border/60 rounded-xl border overflow-hidden">
											{projects.slice(0, 5).map((p) => (
												<li key={p.id}>
													<button
														type="button"
														className="flex w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/50 disabled:opacity-50"
														onClick={() => void handleSwitchById(p)}
														disabled={switching === p.id || loadingIntegrations}
													>
														{switching === p.id ? (
															<Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
														) : (
															<FolderOpen className="h-4 w-4 shrink-0 text-primary" />
														)}
														<div className="min-w-0 flex-1">
															<div className="truncate text-sm font-medium">{p.name}</div>
															<div
																className="truncate font-mono text-[11px] text-muted-foreground"
																title={p.path}
															>
																{p.path}
															</div>
														</div>
														<ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
													</button>
												</li>
											))}
										</ul>
									)}
								</div>
							</Card>
						)}

						{step === 2 && (
							<Card className="p-5 space-y-4">
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div className="space-y-1">
										<h2 className="text-base font-semibold tracking-tight">
											Connect your AI tool
										</h2>
										<p className="text-[13px] text-muted-foreground">
											Give your AI coding tool access to this project's tasks, docs, and memory.
										</p>
									</div>
									{readyProject && (
										<Badge tone="success" size="sm" icon={<CheckCircle2 />}>
											{readyProject.name}
										</Badge>
									)}
								</div>

								<ul className="divide-y divide-border/60 rounded-xl border overflow-hidden">
									{integrations.map((tool) => {
										const statusMeta = STATUS_BADGE[tool.status];
										const isBusy = busyIntegrationId === tool.id;
										const notice = integrationNotices[tool.id];
										return (
											<li key={tool.id} className="px-4 py-3">
												<div className="flex items-center justify-between gap-3">
													<div className="min-w-0 flex-1">
														<div className="flex flex-wrap items-center gap-2">
															<span className="text-sm font-medium text-foreground">
																{tool.name}
															</span>
															<Badge tone={statusMeta.tone} dot={statusMeta.dot} size="sm">
																{statusMeta.label}
															</Badge>
														</div>
														<p className="mt-0.5 truncate text-xs text-muted-foreground">
															{tool.description}
														</p>
													</div>
													<Button
														size="sm"
														variant={tool.connected ? "secondary" : tool.installed ? "primary" : "secondary"}
														loading={isBusy}
														disabled={busyIntegrationId !== null && !isBusy}
														icon={tool.connected ? <Unplug /> : <Plug />}
														onClick={() => void handleToggleIntegration(tool)}
														className="min-w-[116px]"
													>
														{isBusy
															? tool.connected
																? "Disconnecting"
																: "Connecting"
															: tool.connected
																? "Disconnect"
																: "Connect"}
													</Button>
												</div>

												{notice && (
													<div
														role={notice.kind === "error" ? "alert" : "status"}
														className={cn(
															"mt-2 flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs",
															notice.kind === "restart"
																? "bg-sky-500/10 text-sky-700 dark:text-sky-300"
																: "bg-amber-500/10 text-amber-800 dark:text-amber-300",
														)}
													>
														{notice.kind === "restart" ? (
															<Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
														) : (
															<AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
														)}
														<span>{notice.message}</span>
													</div>
												)}
											</li>
										);
									})}
								</ul>

								<div className="mt-4 flex items-center justify-between gap-3 border-t border-border/60 pt-4">
									<span className="text-xs text-muted-foreground">
										{connectedCount > 0
											? `${connectedCount} tool${connectedCount === 1 ? "" : "s"} connected. You can manage tools anytime in AI Connect.`
											: "You can connect an AI tool later from the AI Connect sidebar."}
									</span>
									<Button
										size="sm"
										variant={connectedCount > 0 ? "primary" : "secondary"}
										iconRight={<ArrowRight />}
										onClick={onProjectSelected}
										className="min-w-[148px]"
									>
										{connectedCount > 0 ? "Continue to workspace" : "Skip for now"}
									</Button>
								</div>
							</Card>
						)}
					</div>
				) : (
					/* Browser mode (CLI `knowns browser`) */
					<>
						<div className="flex gap-1 border-b">
							{(["saved", "browse"] as const).map((t) => (
								<button
									key={t}
									type="button"
									className={cn(
										"px-4 py-2 text-sm font-medium capitalize transition-colors border-b-2 -mb-px",
										tab === t
											? "border-primary text-foreground"
											: "border-transparent text-muted-foreground hover:text-foreground",
									)}
									onClick={() => setTab(t)}
								>
									{t === "saved" ? "Projects" : "Browse"}
								</button>
							))}
						</div>

						{folderWarning && (
							<div
								role="alert"
								className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200"
							>
								{folderWarning}
							</div>
						)}

						{tab === "saved" && (
							<div className="space-y-3">
								<div className="flex items-center justify-between">
									<span className="text-xs text-muted-foreground tabular-nums">
										{scanning
											? "Scanning..."
											: `${projects.length} project${projects.length !== 1 ? "s" : ""} found`}
									</span>
									<button
										type="button"
										className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
										onClick={async () => {
											setScanning(true);
											await workspaceApi.autoScan();
											await loadProjects();
											setScanning(false);
										}}
										disabled={scanning}
									>
										<RefreshCw className={cn("h-3 w-3", scanning && "animate-spin")} />
										Rescan
									</button>
								</div>

								<div className="rounded-xl border overflow-hidden">
									{scanning ? (
										<div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
											<Loader2 className="h-4 w-4 animate-spin" /> Scanning for projects...
										</div>
									) : projects.length === 0 ? (
										<div className="flex flex-col items-center justify-center gap-3 py-12 text-muted-foreground">
											<FolderOpen className="h-8 w-8 opacity-30" />
											<span className="text-sm">No projects found</span>
											<Button variant="secondary" size="sm" onClick={() => setTab("browse")}>
												Browse filesystem
											</Button>
										</div>
									) : (
										<ul className="divide-y">
											{projects.map((p) => (
												<li key={p.id}>
													<button
														type="button"
														className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 transition-colors disabled:opacity-50"
														onClick={() => void handleSwitchById(p)}
														disabled={switching === p.id}
													>
														{switching === p.id ? (
															<Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
														) : (
															<FolderOpen className="h-4 w-4 shrink-0 text-primary" />
														)}
														<div className="min-w-0 flex-1">
															<div className="font-medium text-sm truncate">{p.name}</div>
															<div className="text-xs text-muted-foreground truncate" title={p.path}>
																{p.path}
															</div>
														</div>
														<ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
													</button>
												</li>
											))}
										</ul>
									)}
								</div>

								<Button
									variant="secondary"
									size="sm"
									className="w-full"
									icon={<Plus />}
									onClick={() => void handleBrowserInitCurrent()}
								>
									Initialize current folder as project
								</Button>
							</div>
						)}

						{tab === "browse" && (
							<div className="rounded-xl border overflow-hidden max-h-96 overflow-y-auto">
								<FolderTree onSelect={handleSwitchByPathBrowser} />
							</div>
						)}
					</>
				)}
			</div>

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
					<div className="rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs text-muted-foreground break-all">
						{pendingInitPath}
					</div>
				)}
			</Dialog>
		</div>
	);
}

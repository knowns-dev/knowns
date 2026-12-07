import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
	AlertTriangle,
	Bot,
	Check,
	CheckCircle2,
	Copy,
	CornerDownLeft,
	FileCode2,
	Folder,
	FolderGit2,
	GitBranch,
	Loader2,
	Plus,
	RefreshCw,
	Send,
	SlidersHorizontal,
	Square,
	Terminal,
	Trash2,
	Zap,
} from "lucide-react";
import {
	workersApi,
	type GitDiffSummary,
	type WorkerRecord,
	type WorkerState,
} from "@/ui/api/client";
import { WorkerTerminalDrawer } from "@/ui/components/organisms/WorkerTerminalDrawer";
import {
	copyTextSafe,
	formatWorkerElapsed,
	formatWorkerTitle,
	getAgentDisplayName,
} from "@/ui/components/organisms/workerHelpers";
import { Button } from "@/ui/components/ui/button";
import { Textarea } from "@/ui/components/ui/textarea";
import { toast } from "@/ui/components/ui/sonner";
import { useHubOptional } from "@/ui/contexts/HubContext";
import { useWorkers } from "@/ui/contexts/WorkersContext";
import { cn } from "@/ui/lib/utils";
import { getAgentShortBadge, sortWorkersForDisplay } from "./inboxHelpers";

const INSTALL_HINT_CMD = "cargo install herdr-core";

function getStatusPillStyle(state: WorkerState): {
	label: string;
	dotClass: string;
	pillClass: string;
} {
	switch (state) {
		case "waiting_approval":
			return {
				label: "Waiting approval",
				dotClass: "bg-amber-500",
				pillClass:
					"border-amber-500/30 bg-amber-500/12 text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/12 dark:text-amber-300",
			};
		case "running":
			return {
				label: "Running",
				dotClass: "bg-blue-500",
				pillClass:
					"border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-blue-400/25 dark:bg-blue-400/10 dark:text-blue-300",
			};
		case "done":
			return {
				label: "Done",
				dotClass: "bg-emerald-500",
				pillClass:
					"border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/10 dark:text-emerald-300",
			};
		case "error":
			return {
				label: "Error",
				dotClass: "bg-rose-500",
				pillClass:
					"border-rose-500/25 bg-rose-500/10 text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/10 dark:text-rose-300",
			};
		default:
			return {
				label: "Idle",
				dotClass: "bg-stone-400 dark:bg-stone-500",
				pillClass: "border-border/60 bg-muted/60 text-muted-foreground",
			};
	}
}

function fileStatusTag(status: string): { label: string; className: string } {
	switch (status) {
		case "added":
		case "untracked":
			return { label: "A", className: "text-emerald-600 dark:text-emerald-400" };
		case "deleted":
			return { label: "D", className: "text-rose-600 dark:text-rose-400" };
		case "renamed":
			return { label: "R", className: "text-blue-600 dark:text-blue-400" };
		default:
			return { label: "M", className: "text-amber-600 dark:text-amber-400" };
	}
}

export default function AgentsWorkPage() {
	const {
		status,
		agents,
		workers,
		counts,
		loading,
		error,
		refresh,
		sendToWorker,
		sendKeysToWorker,
		interruptWorker,
		stopWorker,
		removeWorker,
		openLaunchDialog,
		openOnboardingDialog,
	} = useWorkers();
	const hub = useHubOptional();
	const navigate = useNavigate();
	const searchStr = useRouterState({ select: (state) => state.location.searchStr });

	const queryWorkerId = useMemo(() => {
		const params = new URLSearchParams(searchStr);
		return params.get("worker")?.trim() || null;
	}, [searchStr]);

	const sortedWorkers = useMemo(() => sortWorkersForDisplay(workers), [workers]);

	const [selectedId, setSelectedId] = useState<string | null>(queryWorkerId);
	const [terminalOpen, setTerminalOpen] = useState(false);
	const [replyText, setReplyText] = useState("");
	const [sendingReply, setSendingReply] = useState(false);
	const [sendingApprove, setSendingApprove] = useState(false);
	const [interrupting, setInterrupting] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [removing, setRemoving] = useState(false);
	const [removeWorktree, setRemoveWorktree] = useState(false);
	const [copiedAttach, setCopiedAttach] = useState(false);
	const [copiedInstall, setCopiedInstall] = useState(false);
	const [nowMs, setNowMs] = useState(() => Date.now());

	const [detailOutput, setDetailOutput] = useState<string>("");
	const [detailDiff, setDetailDiff] = useState<GitDiffSummary | undefined>(undefined);
	const [detailLoading, setDetailLoading] = useState(false);
	const [detailError, setDetailError] = useState<string | null>(null);
	const detailGenRef = useRef(0);

	// Sync selection from URL query param when navigated from launch or Inbox
	useEffect(() => {
		if (queryWorkerId) {
			setSelectedId(queryWorkerId);
		}
	}, [queryWorkerId]);

	// Keep selection valid when worker list changes
	useEffect(() => {
		if (sortedWorkers.length === 0) {
			setSelectedId(null);
			return;
		}
		if (!selectedId || !sortedWorkers.some((w) => w.id === selectedId)) {
			setSelectedId(sortedWorkers[0]?.id ?? null);
		}
	}, [sortedWorkers, selectedId]);

	// Reset per-worker transient state on switch
	useEffect(() => {
		setReplyText("");
		setRemoveWorktree(false);
		setCopiedAttach(false);
	}, [selectedId]);

	const selectedWorker: WorkerRecord | null = useMemo(
		() => sortedWorkers.find((w) => w.id === selectedId) ?? null,
		[sortedWorkers, selectedId],
	);

	// Live elapsed clock tick while any live worker is present
	const hasLiveWorker = useMemo(
		() => sortedWorkers.some((w) => w.rawState === "live"),
		[sortedWorkers],
	);
	useEffect(() => {
		if (!hasLiveWorker) return;
		const timer = setInterval(() => setNowMs(Date.now()), 10_000);
		return () => clearInterval(timer);
	}, [hasLiveWorker]);

	const loadWorkerDetail = useCallback(async (id: string, signal?: AbortSignal) => {
		const gen = ++detailGenRef.current;
		setDetailLoading(true);
		setDetailError(null);
		try {
			const res = await workersApi.get(id, { lines: 80, signal });
			if (detailGenRef.current !== gen) return;
			setDetailOutput(res.output ?? "");
			setDetailDiff(res.diffSummary ?? res.worker.diffSummary);
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") return;
			if (detailGenRef.current !== gen) return;
			setDetailError(err instanceof Error ? err.message : "Could not load worker output");
		} finally {
			if (detailGenRef.current === gen) {
				setDetailLoading(false);
			}
		}
	}, []);

	useEffect(() => {
		if (!selectedWorker) {
			setDetailOutput("");
			setDetailDiff(undefined);
			setDetailError(null);
			return;
		}
		const controller = new AbortController();
		void loadWorkerDetail(selectedWorker.id, controller.signal);
		return () => controller.abort();
	}, [
		selectedWorker?.id,
		selectedWorker?.state,
		selectedWorker?.turn,
		selectedWorker?.rawState,
		loadWorkerDetail,
	]);

	const handleOpenTask = async (worker: WorkerRecord) => {
		if (!worker.taskId) return;
		if (hub && worker.projectId && worker.projectId !== hub.activeProjectId) {
			try {
				await hub.switchProject(worker.projectId);
			} catch {
				// Best-effort switch before navigating
			}
		}
		navigate({ to: `/tasks/${encodeURIComponent(worker.taskId)}` });
	};

	const handleSendReply = async () => {
		if (!selectedWorker || !replyText.trim() || sendingReply) return;
		setSendingReply(true);
		try {
			await sendToWorker(selectedWorker.id, replyText.trim());
			setReplyText("");
			toast.success("Reply sent to worker");
			void loadWorkerDetail(selectedWorker.id);
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not send reply");
		} finally {
			setSendingReply(false);
		}
	};

	const handleReplyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
			event.preventDefault();
			void handleSendReply();
		}
	};

	const handleApproveEnter = async () => {
		if (!selectedWorker || sendingApprove) return;
		setSendingApprove(true);
		try {
			await sendKeysToWorker(selectedWorker.id, ["enter"]);
			toast.success("Sent Enter approval");
			void loadWorkerDetail(selectedWorker.id);
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not send approval key");
		} finally {
			setSendingApprove(false);
		}
	};

	const handleInterrupt = async () => {
		if (!selectedWorker || interrupting) return;
		setInterrupting(true);
		try {
			await interruptWorker(selectedWorker.id);
			toast.success("Sent interrupt (Ctrl+C)");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not interrupt worker");
		} finally {
			setInterrupting(false);
		}
	};

	const handleStop = async () => {
		if (!selectedWorker || stopping) return;
		setStopping(true);
		try {
			await stopWorker(selectedWorker.id);
			toast.success("Worker stopped");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not stop worker");
		} finally {
			setStopping(false);
		}
	};

	const handleRemove = async () => {
		if (!selectedWorker || removing) return;
		setRemoving(true);
		try {
			await removeWorker(selectedWorker.id, {
				removeWorktree: selectedWorker.mode === "worktree" && removeWorktree,
			});
			setTerminalOpen(false);
			toast.success(
				selectedWorker.mode === "worktree" && removeWorktree
					? "Worker and worktree removed"
					: "Worker removed",
			);
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not remove worker");
		} finally {
			setRemoving(false);
		}
	};

	const handleCopyAttach = async () => {
		if (!selectedWorker?.attachCommand) return;
		const ok = await copyTextSafe(selectedWorker.attachCommand);
		if (ok) {
			setCopiedAttach(true);
			setTimeout(() => setCopiedAttach(false), 1800);
		} else {
			toast.error("Could not copy attach command");
		}
	};

	const handleCopyInstall = async () => {
		const ok = await copyTextSafe(INSTALL_HINT_CMD);
		if (ok) {
			setCopiedInstall(true);
			setTimeout(() => setCopiedInstall(false), 1800);
		}
	};

	const runnerUnavailable = status !== null && !status.available;
	const activeDiff = detailDiff ?? selectedWorker?.diffSummary;
	const selectedPill = selectedWorker ? getStatusPillStyle(selectedWorker.state) : null;
	const isLive = selectedWorker?.rawState === "live";
	const isWaitingApproval = selectedWorker?.state === "waiting_approval";

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
			{/* Top Header */}
			<header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-background px-5 py-3">
				<div className="flex min-w-0 flex-wrap items-center gap-3">
					<h1 className="text-[16px] font-semibold tracking-tight text-foreground">
						Agents&apos; work
					</h1>
					<div className="flex flex-wrap items-center gap-1.5 text-[12px] tabular-nums">
						<span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-muted-foreground">
							<span className="size-1.5 rounded-full bg-blue-500" />
							<span className="font-medium text-foreground">{counts.running}</span>
							<span>running</span>
						</span>
						<span
							className={cn(
								"inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5",
								counts.waitingApproval > 0
									? "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300"
									: "border-border/60 bg-muted/40 text-muted-foreground",
							)}
						>
							<span className="size-1.5 rounded-full bg-amber-500" />
							<span className="font-medium">{counts.waitingApproval}</span>
							<span>waiting approval</span>
						</span>
						<span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-muted-foreground">
							<span className="size-1.5 rounded-full bg-emerald-500" />
							<span className="font-medium text-foreground">{counts.done}</span>
							<span>done</span>
						</span>
						{counts.error > 0 && (
							<span className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/10 dark:text-rose-300">
								<span className="size-1.5 rounded-full bg-rose-500" />
								<span className="font-medium">{counts.error}</span>
								<span>error</span>
							</span>
						)}
					</div>
				</div>

				<div className="flex items-center gap-2">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={() => void refresh()}
						className="h-8 px-2 text-muted-foreground hover:text-foreground"
						title="Refresh workers"
						aria-label="Refresh workers"
					>
						<RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => openOnboardingDialog()}
						className="h-8 gap-1.5 border-border/60 text-xs font-medium"
					>
						<SlidersHorizontal className="size-3.5" />
						<span>Worker Settings</span>
					</Button>
					<Button
						type="button"
						size="sm"
						disabled={runnerUnavailable}
						onClick={() =>
							openLaunchDialog({
								projectId: hub?.activeProjectId ?? undefined,
							})
						}
						className="h-8 gap-1.5 text-xs font-medium"
					>
						<Plus className="size-3.5" />
						<span>Run Worker</span>
					</Button>
				</div>
			</header>

			{/* Body */}
			{loading && !status && workers.length === 0 ? (
				<div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
					<Loader2 className="size-4 animate-spin" />
					<span>Checking local worker engine...</span>
				</div>
			) : runnerUnavailable ? (
				<div className="flex flex-1 items-center justify-center p-6">
					<div className="w-full max-w-lg rounded-xl border border-border/60 bg-muted/20 p-6">
						<div className="flex items-start gap-3">
							<div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300">
								<AlertTriangle className="size-4" />
							</div>
							<div className="min-w-0 flex-1 space-y-2">
								<h2 className="text-sm font-semibold text-foreground">
									Local worker engine not available
								</h2>
								<p className="text-xs leading-relaxed text-muted-foreground">
									Local workers require <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">herdr-core</code> (<code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">hc</code>) on your <code className="font-mono text-[11px]">PATH</code> when running in plain browser mode. Knowns Desktop bundles it automatically.
								</p>
								<div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background px-3 py-2">
									<code className="truncate font-mono text-xs text-foreground">
										{INSTALL_HINT_CMD}
									</code>
									<button
										type="button"
										onClick={() => void handleCopyInstall()}
										className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
									>
										{copiedInstall ? (
											<>
												<Check className="size-3 text-emerald-500" />
												<span>Copied</span>
											</>
										) : (
											<>
												<Copy className="size-3" />
												<span>Copy</span>
											</>
										)}
									</button>
								</div>
								<div className="flex items-center gap-2 pt-1">
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => void refresh()}
										className="h-8 gap-1.5 border-border/60 text-xs"
									>
										<RefreshCw className="size-3.5" />
										<span>Re-check availability</span>
									</Button>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										onClick={() => openOnboardingDialog()}
										className="h-8 text-xs text-muted-foreground"
									>
										Worker Settings
									</Button>
								</div>
							</div>
						</div>
					</div>
				</div>
			) : error && workers.length === 0 ? (
				<div className="flex flex-1 items-center justify-center p-6">
					<div className="w-full max-w-md rounded-xl border border-border/60 bg-muted/20 p-6 text-center">
						<p className="text-sm font-medium text-foreground">Could not load workers</p>
						<p className="mt-1 text-xs text-muted-foreground">{error}</p>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => void refresh()}
							className="mt-4 h-8 gap-1.5 border-border/60 text-xs"
						>
							<RefreshCw className="size-3.5" />
							<span>Retry</span>
						</Button>
					</div>
				</div>
			) : sortedWorkers.length === 0 ? (
				<div className="flex flex-1 items-center justify-center p-6">
					<div className="w-full max-w-md text-center">
						<div className="mx-auto flex size-10 items-center justify-center rounded-xl border border-border/60 bg-muted/40 text-muted-foreground">
							<Bot className="size-5" />
						</div>
						<h2 className="mt-3 text-sm font-semibold text-foreground">
							No active workers yet
						</h2>
						<p className="mt-1 text-xs leading-relaxed text-muted-foreground">
							Launch a local CLI agent in an isolated git worktree or directly in your repository. Workers stay alive even if you close or reload the UI.
						</p>
						<div className="mt-4 flex items-center justify-center gap-2">
							<Button
								type="button"
								size="sm"
								onClick={() =>
									openLaunchDialog({
										projectId: hub?.activeProjectId ?? undefined,
									})
								}
								className="h-8 gap-1.5 text-xs font-medium"
							>
								<Plus className="size-3.5" />
								<span>Run Worker</span>
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => openOnboardingDialog()}
								className="h-8 gap-1.5 border-border/60 text-xs"
							>
								<SlidersHorizontal className="size-3.5" />
								<span>Configure defaults</span>
							</Button>
						</div>
					</div>
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
					{/* Left Worker List */}
					<aside
						aria-label="Local workers"
						className="kn-scroll-auto flex max-h-56 w-full shrink-0 flex-col border-b border-border/60 bg-muted/15 md:max-h-none md:w-[304px] md:border-r md:border-b-0 lg:w-[324px] overflow-y-auto"
					>
						<div className="flex flex-col divide-y divide-border/50">
							{sortedWorkers.map((worker) => {
								const active = worker.id === selectedWorker?.id;
								const pill = getStatusPillStyle(worker.state);
								const title = formatWorkerTitle(worker);
								const elapsed = formatWorkerElapsed(worker.createdAt, worker.finishedAt, nowMs);
								const shortAgent = getAgentShortBadge(worker.agent);
								return (
									<button
										key={worker.id}
										type="button"
										onClick={() => setSelectedId(worker.id)}
										aria-current={active ? "true" : undefined}
										className={cn(
											"flex w-full cursor-pointer flex-col gap-1.5 px-3.5 py-3 text-left outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
											"focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
											active
												? "bg-muted/70 text-foreground"
												: "hover:bg-muted/40 text-foreground/90",
										)}
									>
										<div className="flex items-center justify-between gap-2">
											<div className="flex min-w-0 items-center gap-2">
												<span className={cn("size-2 shrink-0 rounded-full", pill.dotClass)} />
												<span className="truncate text-[13px] font-medium text-foreground">
													{title}
												</span>
											</div>
											<span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
												{elapsed}
											</span>
										</div>

										<div className="flex flex-wrap items-center justify-between gap-1.5 pl-4 text-[11px] text-muted-foreground">
											<div className="flex min-w-0 items-center gap-1.5">
												<span className="rounded border border-border/60 bg-background/80 px-1 py-0.2 font-mono text-[10px] font-medium text-foreground/80">
													{shortAgent}
												</span>
												<span className="truncate">
													{worker.projectName || worker.projectId}
												</span>
												{worker.taskId && (
													<span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
														{worker.taskId}
													</span>
												)}
											</div>

											{worker.diffSummary && worker.diffSummary.filesChanged > 0 ? (
												<span className="shrink-0 font-mono text-[10.5px] tabular-nums">
													<span className="text-emerald-600 dark:text-emerald-400">
														+{worker.diffSummary.insertions}
													</span>{" "}
													<span className="text-rose-600 dark:text-rose-400">
														-{worker.diffSummary.deletions}
													</span>
												</span>
											) : (
												<span className="shrink-0 text-[10.5px] text-muted-foreground">
													{pill.label}
												</span>
											)}
										</div>
									</button>
								);
							})}
						</div>
					</aside>

					{/* Right Detail Workspace */}
					{selectedWorker && selectedPill && (
						<section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
							{/* Selected Worker Header */}
							<div className="flex shrink-0 flex-wrap items-start justify-between gap-3 px-5 py-3.5">
								<div className="min-w-0 flex-1 space-y-1">
									<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
										<span className="inline-flex items-center gap-1 font-medium text-foreground/85">
											<Folder className="size-3.5 text-muted-foreground" />
											{selectedWorker.projectName || selectedWorker.projectId}
										</span>
										{selectedWorker.taskId && (
											<button
												type="button"
												onClick={() => void handleOpenTask(selectedWorker)}
												className="cursor-pointer rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
												title={`Open task ${selectedWorker.taskId}`}
											>
												{selectedWorker.taskId}
											</button>
										)}
										<span
											className={cn(
												"inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
												selectedPill.pillClass,
											)}
										>
											<span className={cn("size-1.5 rounded-full", selectedPill.dotClass)} />
											{selectedPill.label}
										</span>
									</div>
									<h2 className="truncate text-[15px] font-semibold tracking-tight text-foreground">
										{formatWorkerTitle(selectedWorker)}
									</h2>
								</div>

								{/* Header Controls */}
								<div className="flex flex-wrap items-center gap-1.5">
									<Button
										type="button"
										variant={terminalOpen ? "secondary" : "outline"}
										size="sm"
										onClick={() => setTerminalOpen((open) => !open)}
										aria-pressed={terminalOpen}
										className="h-8 gap-1.5 border-border/60 text-xs font-medium"
									>
										<Terminal className="size-3.5" />
										<span>Terminal</span>
									</Button>

									{isLive ? (
										<>
											<Button
												type="button"
												variant="outline"
												size="sm"
												disabled={interrupting}
												onClick={() => void handleInterrupt()}
												className="h-8 gap-1.5 border-border/60 text-xs font-medium"
												title="Send Ctrl+C interrupt"
											>
												{interrupting ? (
													<Loader2 className="size-3.5 animate-spin" />
												) : (
													<Zap className="size-3.5" />
												)}
												<span>Interrupt</span>
											</Button>
											<Button
												type="button"
												variant="outline"
												size="sm"
												disabled={stopping}
												onClick={() => void handleStop()}
												className="h-8 gap-1.5 border-rose-500/30 text-xs font-medium text-rose-700 hover:bg-rose-500/10 hover:text-rose-800 dark:border-rose-400/30 dark:text-rose-300 dark:hover:bg-rose-400/10"
											>
												{stopping ? (
													<Loader2 className="size-3.5 animate-spin" />
												) : (
													<Square className="size-3" />
												)}
												<span>Stop</span>
											</Button>
										</>
									) : (
										<div className="flex items-center gap-2">
											{selectedWorker.mode === "worktree" && (
												<label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none">
													<input
														type="checkbox"
														checked={removeWorktree}
														onChange={(e) => setRemoveWorktree(e.target.checked)}
														className="size-3.5 rounded border-border accent-foreground"
													/>
													<span>Remove worktree</span>
												</label>
											)}
											<Button
												type="button"
												variant="outline"
												size="sm"
												disabled={removing}
												onClick={() => void handleRemove()}
												className="h-8 gap-1.5 border-border/60 text-xs font-medium text-muted-foreground hover:text-foreground"
											>
												{removing ? (
													<Loader2 className="size-3.5 animate-spin" />
												) : (
													<Trash2 className="size-3.5" />
												)}
												<span>Remove</span>
											</Button>
										</div>
									)}
								</div>
							</div>

							{/* Flat Hairline Metadata Strip */}
							<div className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1.5 border-y border-border/60 bg-muted/20 px-5 py-2 text-xs text-muted-foreground">
								<div className="flex items-center gap-1.5">
									<span className="text-muted-foreground/80">Agent</span>
									<span className="font-medium text-foreground">
										{getAgentDisplayName(selectedWorker.agent, agents)}
									</span>
								</div>

								<div className="flex items-center gap-1.5">
									<span className="text-muted-foreground/80">Runtime</span>
									<span className="font-mono text-[11.5px] text-foreground">
										herdr-core ({selectedWorker.id.slice(0, 10)})
									</span>
									{selectedWorker.attachCommand && (
										<button
											type="button"
											onClick={() => void handleCopyAttach()}
											title={`Copy attach command: ${selectedWorker.attachCommand}`}
											className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 font-mono text-[10.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
										>
											{copiedAttach ? (
												<>
													<Check className="size-3 text-emerald-500" />
													<span>Copied</span>
												</>
											) : (
												<>
													<Copy className="size-3" />
													<span>hc attach</span>
												</>
											)}
										</button>
									)}
								</div>

								<div className="flex items-center gap-1.5">
									<span className="text-muted-foreground/80">Mode</span>
									<span className="inline-flex items-center gap-1 font-medium text-foreground">
										{selectedWorker.mode === "worktree" ? (
											<GitBranch className="size-3 text-muted-foreground" />
										) : (
											<FolderGit2 className="size-3 text-muted-foreground" />
										)}
										<span>
											{selectedWorker.mode === "worktree"
												? selectedWorker.branch
													? `worktree (${selectedWorker.branch})`
													: "worktree"
												: "direct"}
										</span>
									</span>
								</div>

								<div className="flex items-center gap-1.5 tabular-nums">
									<span className="text-muted-foreground/80">Diff</span>
									{activeDiff && activeDiff.filesChanged > 0 ? (
										<span className="font-mono text-[11.5px]">
											<span className="text-foreground">
												{activeDiff.filesChanged}{" "}
												{activeDiff.filesChanged === 1 ? "file" : "files"}
											</span>{" "}
											<span className="text-emerald-600 dark:text-emerald-400">
												+{activeDiff.insertions}
											</span>{" "}
											<span className="text-rose-600 dark:text-rose-400">
												-{activeDiff.deletions}
											</span>
										</span>
									) : (
										<span className="text-muted-foreground">No changes yet</span>
									)}
								</div>

								<div className="flex items-center gap-1.5 tabular-nums">
									<span className="text-muted-foreground/80">Elapsed</span>
									<span className="font-mono text-[11.5px] text-foreground">
										{formatWorkerElapsed(
											selectedWorker.createdAt,
											selectedWorker.finishedAt,
											nowMs,
										)}
									</span>
								</div>
							</div>

							{/* Scrollable Structured Workspace Body */}
							<div className="kn-scroll-auto flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
								{/* Approval / Reply Section */}
								<div
									className={cn(
										"flex flex-col gap-3 rounded-xl border p-4",
										isWaitingApproval
											? "border-amber-500/35 bg-amber-500/8 dark:border-amber-400/30 dark:bg-amber-400/8"
											: "border-border/60 bg-muted/15",
									)}
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex min-w-0 items-center gap-2">
											{isWaitingApproval ? (
												<AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
											) : (
												<CheckCircle2 className="size-4 shrink-0 text-muted-foreground" />
											)}
											<div className="min-w-0">
												<h3 className="text-xs font-semibold text-foreground">
													{isWaitingApproval
														? "Approval or input required"
														: isLive
															? "Send instructions or reply"
															: "Run summary"}
												</h3>
												{selectedWorker.statusMessage && (
													<p className="truncate text-xs text-muted-foreground">
														{selectedWorker.statusMessage}
													</p>
												)}
											</div>
										</div>

										{isLive && (
											<div className="flex flex-wrap items-center gap-1.5">
												<Button
													type="button"
													size="sm"
													variant={isWaitingApproval ? "default" : "outline"}
													disabled={sendingApprove}
													onClick={() => void handleApproveEnter()}
													className="h-7 gap-1.5 px-2.5 text-xs font-medium"
												>
													{sendingApprove ? (
														<Loader2 className="size-3 animate-spin" />
													) : (
														<CornerDownLeft className="size-3" />
													)}
													<span>Approve (Enter)</span>
												</Button>
												<Button
													type="button"
													size="sm"
													variant="ghost"
													onClick={() => setTerminalOpen(true)}
													className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
												>
													<Terminal className="size-3" />
													<span>Open interactive prompt</span>
												</Button>
											</div>
										)}
									</div>

									{/* Changed Files Pills */}
									{activeDiff && activeDiff.changedFiles.length > 0 && (
										<div className="flex flex-wrap items-center gap-1.5">
											{activeDiff.changedFiles.slice(0, 12).map((file) => {
												const tag = fileStatusTag(file.status);
												return (
													<span
														key={file.path}
														title={`${file.status}: ${file.path} (+${file.insertions} -${file.deletions})`}
														className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-0.5 font-mono text-[11px] text-foreground"
													>
														<FileCode2 className="size-3 shrink-0 text-muted-foreground" />
														<span className={cn("font-medium", tag.className)}>{tag.label}</span>
														<span className="truncate">{file.path}</span>
														{(file.insertions > 0 || file.deletions > 0) && (
															<span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
																+{file.insertions} -{file.deletions}
															</span>
														)}
													</span>
												);
											})}
											{activeDiff.changedFiles.length > 12 && (
												<span className="text-[11px] tabular-nums text-muted-foreground">
													+{activeDiff.changedFiles.length - 12} more files
												</span>
											)}
										</div>
									)}

									{/* Quick Reply Input for Live Workers */}
									{isLive && (
										<div className="flex flex-col gap-2 sm:flex-row sm:items-end">
											<Textarea
												value={replyText}
												onChange={(e) => setReplyText(e.target.value)}
												onKeyDown={handleReplyKeyDown}
												rows={2}
												placeholder="Reply or steer this worker... (Cmd+Enter to send)"
												className="min-h-[56px] flex-1 resize-none border-border/60 bg-background text-xs leading-relaxed"
											/>
											<Button
												type="button"
												size="sm"
												disabled={!replyText.trim() || sendingReply}
												onClick={() => void handleSendReply()}
												className="h-9 shrink-0 gap-1.5 px-3 text-xs font-medium"
											>
												{sendingReply ? (
													<Loader2 className="size-3.5 animate-spin" />
												) : (
													<Send className="size-3.5" />
												)}
												<span>Send</span>
											</Button>
										</div>
									)}

									{isWaitingApproval && (
										<p className="text-[11px] text-muted-foreground">
											Need arrow keys or a multi-option TUI prompt? Click{" "}
											<button
												type="button"
												onClick={() => setTerminalOpen(true)}
												className="cursor-pointer font-medium text-foreground underline underline-offset-2"
											>
												Open Terminal
											</button>{" "}
											to interact directly with the live PTY.
										</p>
									)}
								</div>

								{/* Recent Output Excerpt */}
								<div className="flex min-h-0 flex-1 flex-col gap-2">
									<div className="flex items-center justify-between gap-2">
										<span className="text-xs font-medium text-muted-foreground">
											Recent output
										</span>
										<div className="flex items-center gap-2">
											{detailLoading && (
												<Loader2 className="size-3 animate-spin text-muted-foreground" />
											)}
											<button
												type="button"
												onClick={() => void loadWorkerDetail(selectedWorker.id)}
												className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
											>
												<RefreshCw className="size-3" />
												<span>Refresh</span>
											</button>
										</div>
									</div>

									{detailError ? (
										<div className="rounded-xl border border-border/60 bg-muted/20 px-3.5 py-3 text-xs text-muted-foreground">
											{detailError}
										</div>
									) : (
										<pre className="kn-scroll-auto max-h-[360px] min-h-[140px] flex-1 overflow-auto rounded-xl border border-border/60 bg-muted/25 p-3.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
											{detailOutput.trim()
												? detailOutput
												: detailLoading
													? "Loading recent output..."
													: "No output captured yet. Open Terminal for live interactive output."}
										</pre>
									)}
								</div>
							</div>

							{/* Collapsible Bottom Lazy Terminal Drawer */}
							{terminalOpen && (
								<div className="shrink-0 border-t border-border/60 bg-background p-3">
									<WorkerTerminalDrawer
										worker={selectedWorker}
										open={terminalOpen}
										onOpenChange={setTerminalOpen}
										height={280}
									/>
								</div>
							)}
						</section>
					)}
				</div>
			)}
		</div>
	);
}

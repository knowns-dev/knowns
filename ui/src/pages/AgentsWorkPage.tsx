import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ChangeEvent,
	type KeyboardEvent,
} from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
	AlertTriangle,
	ArrowDown,
	ArrowUpRight,
	Bot,
	Check,
	CheckCircle2,
	ChevronDown,
	Copy,
	CornerDownLeft,
	FileCode2,
	Loader2,
	MessageSquare,
	Plus,
	RefreshCw,
	Send,
	SlidersHorizontal,
	Square,
	Trash2,
	Users,
	X,
	Zap,
} from "lucide-react";
import {
	api,
	workersApi,
	type GitDiffSummary,
	type WorkerRecord,
	type WorkerState,
} from "@/ui/api/client";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import { WorkerTerminalDrawer } from "@/ui/components/organisms/WorkerTerminalDrawer";
import {
	copyTextSafe,
	formatWorkerElapsed,
	formatWorkerTitle,
	getAgentDisplayName,
	isWorkerWaitingForReply,
} from "@/ui/components/organisms/workerHelpers";
import { Button } from "@/ui/components/ui/button";
import { Textarea } from "@/ui/components/ui/textarea";
import { toast } from "@/ui/components/ui/sonner";
import { useHubOptional } from "@/ui/contexts/HubContext";
import { useWorkers } from "@/ui/contexts/WorkersContext";
import { cn } from "@/ui/lib/utils";
import { sortWorkersForDisplay } from "./inboxHelpers";

const INSTALL_HINT_CMD = "cargo install herdr-core";
const LIVE_DETAIL_LINES = 80;
const FINISHED_OUTPUT_LINES = 200;
const STICKY_BOTTOM_THRESHOLD_PX = 48;

function getStatusPillStyle(
	state: WorkerState,
	worker?: Pick<WorkerRecord, "rawState" | "turn">,
): {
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
			if (worker && isWorkerWaitingForReply({ state, ...worker })) {
				return {
					label: "Waiting for reply",
					dotClass: "bg-violet-500",
					pillClass:
						"border-violet-500/30 bg-violet-500/10 text-violet-700 dark:border-violet-400/30 dark:bg-violet-400/10 dark:text-violet-300",
				};
			}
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
		openProfilesDialog,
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
	const [steeringOpen, setSteeringOpen] = useState(false);
	const [filesExpanded, setFilesExpanded] = useState(false);
	const [replyText, setReplyText] = useState("");
	const [sendingReply, setSendingReply] = useState(false);
	const [sendingApprove, setSendingApprove] = useState(false);
	const [markingDone, setMarkingDone] = useState(false);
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
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);

	const detailGenRef = useRef(0);
	const outputRef = useRef<HTMLPreElement | null>(null);
	const stuckToBottomRef = useRef(true);
	const replyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
	const prevWorkerTurnRef = useRef<{ id: string; turn: number } | null>(null);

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

	// Reset per-worker transient state on switch (steering always closed by default)
	useEffect(() => {
		setSteeringOpen(false);
		setFilesExpanded(false);
		setReplyText("");
		setRemoveWorktree(false);
		setCopiedAttach(false);
		stuckToBottomRef.current = true;
		setShowJumpToLatest(false);
	}, [selectedId]);

	const selectedWorker: WorkerRecord | null = useMemo(
		() => sortedWorkers.find((w) => w.id === selectedId) ?? null,
		[sortedWorkers, selectedId],
	);

	// Auto-open steering mode when someone actively steers the currently viewed live worker
	useEffect(() => {
		if (!selectedWorker) {
			prevWorkerTurnRef.current = null;
			return;
		}
		const prev = prevWorkerTurnRef.current;
		if (
			prev &&
			prev.id === selectedWorker.id &&
			selectedWorker.rawState === "live" &&
			selectedWorker.turn > prev.turn
		) {
			setSteeringOpen(true);
		}
		prevWorkerTurnRef.current = {
			id: selectedWorker.id,
			turn: selectedWorker.turn,
		};
	}, [selectedWorker?.id, selectedWorker?.turn, selectedWorker?.rawState]);

	// Cleanly exit steering if the selected worker transitions to finished
	useEffect(() => {
		if (selectedWorker && selectedWorker.rawState !== "live") {
			setSteeringOpen(false);
		}
	}, [selectedWorker?.id, selectedWorker?.rawState]);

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

	const loadWorkerDetail = useCallback(
		async (
			id: string,
			options?: { lines?: number; signal?: AbortSignal; silent?: boolean },
		) => {
			const gen = ++detailGenRef.current;
			if (!options?.silent) {
				setDetailLoading(true);
			}
			setDetailError(null);
			try {
				const res = await workersApi.get(id, {
					lines: options?.lines ?? FINISHED_OUTPUT_LINES,
					signal: options?.signal,
				});
				if (detailGenRef.current !== gen) return;
				setDetailOutput(res.output ?? "");
				setDetailDiff(res.diffSummary ?? res.worker.diffSummary);
			} catch (err) {
				if (err instanceof DOMException && err.name === "AbortError") return;
				if (detailGenRef.current !== gen) return;
				if (!options?.silent) {
					setDetailError(err instanceof Error ? err.message : "Could not load worker output");
				}
			} finally {
				if (detailGenRef.current === gen && !options?.silent) {
					setDetailLoading(false);
				}
			}
		},
		[],
	);

	// Fetch worker detail once on selection / state / turn change:
	// - Live workers stream output over xterm PTY WS, so this keeps detailDiff/changed files fresh.
	// - Finished workers render the captured final output from this response.
	useEffect(() => {
		if (!selectedWorker) {
			setDetailOutput("");
			setDetailDiff(undefined);
			setDetailError(null);
			return;
		}
		const controller = new AbortController();
		const isSelectedLive = selectedWorker.rawState === "live";
		void loadWorkerDetail(selectedWorker.id, {
			lines: isSelectedLive ? LIVE_DETAIL_LINES : FINISHED_OUTPUT_LINES,
			signal: controller.signal,
			silent: isSelectedLive,
		});
		return () => controller.abort();
	}, [
		selectedWorker?.id,
		selectedWorker?.state,
		selectedWorker?.turn,
		selectedWorker?.rawState,
		loadWorkerDetail,
	]);

	// Smart sticky auto-scroll when final output arrives for finished workers
	useEffect(() => {
		if (selectedWorker?.rawState === "live") return;
		const el = outputRef.current;
		if (!el) return;
		if (stuckToBottomRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [detailOutput, selectedWorker?.id, selectedWorker?.rawState]);

	const handleOutputScroll = () => {
		const el = outputRef.current;
		if (!el) return;
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		const stuck = distanceFromBottom < STICKY_BOTTOM_THRESHOLD_PX;
		stuckToBottomRef.current = stuck;
		setShowJumpToLatest(!stuck);
	};

	const scrollToLatest = () => {
		const el = outputRef.current;
		if (!el) return;
		stuckToBottomRef.current = true;
		setShowJumpToLatest(false);
		el.scrollTop = el.scrollHeight;
	};

	const handleToggleSteering = () => {
		setSteeringOpen((open) => !open);
	};

	const handleOpenSteering = () => {
		setSteeringOpen(true);
	};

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

	const handleReplyChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
		const el = event.target;
		setReplyText(el.value);
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
	};

	const handleSendReply = async () => {
		if (!selectedWorker || !replyText.trim() || sendingReply) return;
		setSendingReply(true);
		try {
			await sendToWorker(selectedWorker.id, replyText.trim());
			setReplyText("");
			if (replyTextareaRef.current) {
				replyTextareaRef.current.style.height = "auto";
			}
			toast.success("Steering message sent");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not send message");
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
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not send approval key");
		} finally {
			setSendingApprove(false);
		}
	};

	const handleMarkTaskDone = async () => {
		if (!selectedWorker?.taskId || markingDone) return;
		setMarkingDone(true);
		try {
			await api.updateTask(
				selectedWorker.taskId,
				{ status: "done" },
				selectedWorker.projectId || undefined,
			);
			toast.success(`Marked ${selectedWorker.taskId} as Done`);
			void refresh();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not mark task done");
		} finally {
			setMarkingDone(false);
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
			setSteeringOpen(false);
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
			setSteeringOpen(false);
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
	const selectedPill = selectedWorker
		? getStatusPillStyle(selectedWorker.state, selectedWorker)
		: null;
	const isLive = selectedWorker?.rawState === "live";
	const isWaitingApproval = selectedWorker?.state === "waiting_approval";
	const isWaitingForReply = selectedWorker ? isWorkerWaitingForReply(selectedWorker) : false;
	const selectedTitle = selectedWorker ? formatWorkerTitle(selectedWorker) : "";
	const normalizedSelectedTaskId = selectedWorker?.taskId?.trim().toLowerCase() ?? "";
	const titleMatchesTaskId =
		Boolean(normalizedSelectedTaskId) &&
		(selectedTitle.toLowerCase() === normalizedSelectedTaskId ||
			selectedTitle.toLowerCase().startsWith(normalizedSelectedTaskId));
	const hasAnyCountBadge =
		counts.running > 0 ||
		counts.waitingApproval > 0 ||
		counts.done > 0 ||
		counts.error > 0;

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
			{/* Top Header */}
			<header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-background px-5 py-3">
				<div className="flex min-w-0 flex-wrap items-center gap-3">
					<h1 className="text-[16px] font-semibold tracking-tight text-foreground">
						Agents&apos; work
					</h1>
					{hasAnyCountBadge && (
						<div className="flex flex-wrap items-center gap-1.5 text-[12px] tabular-nums">
							{counts.running > 0 && (
								<span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-muted-foreground">
									<span className="size-1.5 rounded-full bg-blue-500" />
									<span className="font-medium text-foreground">{counts.running}</span>
									<span>running</span>
								</span>
							)}
							{counts.waitingApproval > 0 && (
								<span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300">
									<span className="size-1.5 rounded-full bg-amber-500" />
									<span className="font-medium">{counts.waitingApproval}</span>
									<span>waiting approval</span>
								</span>
							)}
							{counts.done > 0 && (
								<span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-muted-foreground">
									<span className="size-1.5 rounded-full bg-emerald-500" />
									<span className="font-medium text-foreground">{counts.done}</span>
									<span>done</span>
								</span>
							)}
							{counts.error > 0 && (
								<span className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/10 dark:text-rose-300">
									<span className="size-1.5 rounded-full bg-rose-500" />
									<span className="font-medium">{counts.error}</span>
									<span>error</span>
								</span>
							)}
						</div>
					)}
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
						onClick={() => openProfilesDialog()}
						className="h-8 gap-1.5 border-border/60 text-xs font-medium"
					>
						<Users className="size-3.5" />
						<span>Profiles</span>
						{(status?.preferences.profiles?.length ?? 0) > 0 && (
							<span className="rounded bg-muted px-1 py-0.2 font-mono text-[10.5px] text-muted-foreground">
								{status?.preferences.profiles?.length}
							</span>
						)}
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
									Local workers require{" "}
									<code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
										herdr-core
									</code>{" "}
									(
									<code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
										hc
									</code>
									) on your <code className="font-mono text-[11px]">PATH</code> when running in
									plain browser mode. Knowns Desktop bundles it automatically.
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
							Launch a local CLI agent in an isolated git worktree or directly in your repository.
							Workers stay alive even if you close or reload the UI.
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
					{/* Compact Left Worker Rail */}
					<aside
						aria-label="Local workers"
						className="kn-scroll-auto flex max-h-52 w-full shrink-0 flex-col overflow-y-auto border-b border-border/60 bg-muted/15 md:max-h-none md:w-[272px] md:border-r md:border-b-0 lg:w-[288px]"
					>
						<div className="flex flex-col divide-y divide-border/45">
							{sortedWorkers.map((worker) => {
								const active = worker.id === selectedWorker?.id;
								const pill = getStatusPillStyle(worker.state, worker);
								const title = formatWorkerTitle(worker);
								const elapsed = formatWorkerElapsed(worker.createdAt, worker.finishedAt, nowMs);
								const hasDiff = Boolean(worker.diffSummary && worker.diffSummary.filesChanged > 0);
								return (
									<button
										key={worker.id}
										type="button"
										onClick={() => setSelectedId(worker.id)}
										aria-current={active ? "true" : undefined}
										className={cn(
											"flex w-full cursor-pointer flex-col gap-1 px-3 py-2.5 text-left outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
											"focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
											active
												? "bg-muted/75 text-foreground"
												: "text-foreground/90 hover:bg-muted/40",
										)}
									>
										<div className="flex items-center gap-2">
											<WorkerAgentIcon agent={worker.agent} className="size-3.5 shrink-0" />
											<span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
												{title}
											</span>
										</div>

										<div className="flex items-center justify-between gap-2 pl-[22px] text-[11px] text-muted-foreground">
											<div className="flex min-w-0 items-center gap-1.5">
												<span className={cn("size-1.5 shrink-0 rounded-full", pill.dotClass)} />
												<span className="truncate">{pill.label}</span>
												<span aria-hidden="true" className="text-muted-foreground/45">
													·
												</span>
												<span className="shrink-0 font-mono text-[10.5px] tabular-nums">
													{elapsed}
												</span>
											</div>

											{hasDiff && worker.diffSummary && (
												<span className="shrink-0 font-mono text-[10.5px] tabular-nums">
													<span className="text-emerald-600 dark:text-emerald-400">
														+{worker.diffSummary.insertions}
													</span>{" "}
													<span className="text-rose-600 dark:text-rose-400">
														-{worker.diffSummary.deletions}
													</span>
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
							{/* Single Compact Header Bar */}
							<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-background px-5 py-3">
								<div className="min-w-0 flex-1 space-y-1">
									<div className="flex min-w-0 flex-wrap items-center gap-2">
										<WorkerAgentIcon agent={selectedWorker.agent} className="size-4 shrink-0" />
										{selectedWorker.taskId && titleMatchesTaskId ? (
											<h2 className="min-w-0 truncate text-[14.5px] font-semibold tracking-tight text-foreground">
												<button
													type="button"
													onClick={() => void handleOpenTask(selectedWorker)}
													title={`Open task ${selectedWorker.taskId}`}
													className="group inline-flex max-w-full cursor-pointer items-center gap-1 rounded text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
												>
													<span className="truncate">{selectedTitle}</span>
													<ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
												</button>
											</h2>
										) : (
											<>
												<h2 className="truncate text-[14.5px] font-semibold tracking-tight text-foreground">
													{selectedTitle}
												</h2>
												{selectedWorker.taskId && (
													<button
														type="button"
														onClick={() => void handleOpenTask(selectedWorker)}
														className="shrink-0 cursor-pointer rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
														title={`Open task ${selectedWorker.taskId}`}
													>
														{selectedWorker.taskId}
													</button>
												)}
											</>
										)}
										<span
											className={cn(
												"inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
												selectedPill.pillClass,
											)}
										>
											<span className={cn("size-1.5 rounded-full", selectedPill.dotClass)} />
											{selectedPill.label}
										</span>
										{isLive && steeringOpen && (
											<span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:border-blue-400/30 dark:bg-blue-400/10 dark:text-blue-300">
												<span className="size-1.5 rounded-full bg-blue-500" />
												Steering active
											</span>
										)}
									</div>

									{/* Single subtle secondary metadata line */}
									<div className="flex min-w-0 items-center gap-2 truncate text-[11.5px] text-muted-foreground">
										<span className="shrink-0">
											{getAgentDisplayName(selectedWorker.agent, agents)}
										</span>
										{selectedWorker.model && (
											<>
												<span aria-hidden="true" className="shrink-0 text-muted-foreground/45">
													·
												</span>
												<span
													className="max-w-[180px] truncate font-mono text-[11px]"
													title={selectedWorker.model}
												>
													{selectedWorker.model}
												</span>
											</>
										)}
										<span aria-hidden="true" className="shrink-0 text-muted-foreground/45">
											·
										</span>
										<span
											className="max-w-[160px] truncate"
											title={
												selectedWorker.mode === "worktree"
													? selectedWorker.branch
														? `worktree (${selectedWorker.branch})`
														: "worktree"
													: "direct"
											}
										>
											{selectedWorker.mode === "worktree" ? "worktree" : "direct"}
										</span>
										<span aria-hidden="true" className="shrink-0 text-muted-foreground/45">
											·
										</span>
										<span className="shrink-0 font-mono text-[11px] tabular-nums">
											{formatWorkerElapsed(
												selectedWorker.createdAt,
												selectedWorker.finishedAt,
												nowMs,
											)}
										</span>

										{activeDiff && activeDiff.filesChanged > 0 && (
											<>
												<span aria-hidden="true" className="shrink-0 text-muted-foreground/45">
													·
												</span>
												<button
													type="button"
													onClick={() => setFilesExpanded((v) => !v)}
													aria-expanded={filesExpanded}
													className={cn(
														"inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
														filesExpanded
															? "bg-muted text-foreground"
															: "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
													)}
												>
													<FileCode2 className="size-3" />
													<span>Files</span>
													<span className="font-mono text-[10.5px] tabular-nums">
														(
														<span className="text-emerald-600 dark:text-emerald-400">
															+{activeDiff.insertions}
														</span>{" "}
														<span className="text-rose-600 dark:text-rose-400">
															-{activeDiff.deletions}
														</span>
														)
													</span>
													<ChevronDown
														className={cn(
															"size-3 transition-transform",
															filesExpanded && "rotate-180",
														)}
													/>
												</button>
											</>
										)}

										{selectedWorker.attachCommand && (
											<button
												type="button"
												onClick={() => void handleCopyAttach()}
												title="Copy hc attach command"
												aria-label="Copy hc attach command"
												className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
											>
												{copiedAttach ? (
													<Check className="size-3 text-emerald-500" />
												) : (
													<Copy className="size-3" />
												)}
											</button>
										)}
									</div>
								</div>

								{/* Minimal Right Controls */}
								<div className="flex shrink-0 items-center gap-1.5">
									{isLive ? (
										<>
											<Button
												type="button"
												variant={steeringOpen ? "default" : "outline"}
												size="sm"
												onClick={handleToggleSteering}
												aria-pressed={steeringOpen}
												className={cn(
													"h-8 gap-1.5 text-xs font-medium",
													!steeringOpen && "border-border/60",
												)}
											>
												{steeringOpen ? (
													<>
														<X className="size-3.5" />
														<span>Exit Steering</span>
													</>
												) : (
													<>
														<MessageSquare className="size-3.5" />
														<span>Steer</span>
													</>
												)}
											</Button>
											<Button
												type="button"
												variant="ghost"
												size="sm"
												disabled={stopping}
												onClick={() => void handleStop()}
												className="h-8 gap-1.5 text-xs font-medium text-rose-700 hover:bg-rose-500/10 hover:text-rose-800 dark:text-rose-300 dark:hover:bg-rose-400/10"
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

							{/* Optional Collapsible Changed Files Strip */}
							{filesExpanded && activeDiff && activeDiff.changedFiles.length > 0 && (
								<div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 bg-muted/20 px-5 py-2">
									{activeDiff.changedFiles.slice(0, 12).map((file) => {
										const tag = fileStatusTag(file.status);
										return (
											<span
												key={file.path}
												title={`${file.status}: ${file.path} (+${file.insertions} -${file.deletions})`}
												className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-0.5 font-mono text-[11px] text-foreground"
											>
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

							{/* Main Viewport Container */}
							<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
								{/* Slim Approval Banner (only when waiting approval and steering is closed) */}
								{isWaitingApproval && !steeringOpen && (
									<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 dark:border-amber-400/30 dark:bg-amber-400/10">
										<div className="flex min-w-0 items-center gap-2">
											<AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
											<span className="truncate text-xs font-medium text-amber-900 dark:text-amber-200">
												{selectedWorker.statusMessage || "Worker is waiting for approval"}
											</span>
										</div>
										<div className="flex shrink-0 items-center gap-1.5">
											<Button
												type="button"
												size="sm"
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
												variant="outline"
												onClick={handleOpenSteering}
												className="h-7 gap-1.5 border-amber-500/35 bg-background/80 px-2.5 text-xs font-medium hover:bg-background"
											>
												<MessageSquare className="size-3" />
												<span>Steer</span>
											</Button>
										</div>
									</div>
								)}

								{/* Contextual Waiting-for-Reply Banner (only when waiting for reply and steering is closed) */}
								{isWaitingForReply && !steeringOpen && (
									<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-violet-500/35 bg-violet-500/10 px-3.5 py-2.5 dark:border-violet-400/30 dark:bg-violet-400/10">
										<div className="flex min-w-0 flex-1 items-start gap-2.5">
											<MessageSquare className="mt-0.5 size-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
											<div className="min-w-0 flex-1 space-y-0.5">
												<div className="text-xs font-semibold text-violet-950 dark:text-violet-200">
													Waiting for your reply
												</div>
												<p
													title={
														selectedWorker.statusMessage?.trim() ||
														"Worker finished its turn and is waiting for your instructions"
													}
													className="line-clamp-2 text-xs leading-snug text-violet-900/85 dark:text-violet-200/85"
												>
													{selectedWorker.statusMessage?.trim() ||
														"Worker finished its turn and is waiting for your instructions"}
												</p>
											</div>
										</div>
										<div className="flex shrink-0 items-center gap-1.5">
											<Button
												type="button"
												size="sm"
												onClick={handleOpenSteering}
												className="h-7 gap-1.5 bg-violet-600 px-2.5 text-xs font-medium text-white hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-400"
											>
												<MessageSquare className="size-3" />
												<span>Reply</span>
											</Button>
											{selectedWorker.taskId && (
												<Button
													type="button"
													size="sm"
													variant="outline"
													disabled={markingDone}
													onClick={() => void handleMarkTaskDone()}
													className="h-7 gap-1.5 border-violet-500/35 bg-background/80 px-2.5 text-xs font-medium text-violet-900 hover:bg-background dark:border-violet-400/35 dark:text-violet-200"
												>
													{markingDone ? (
														<Loader2 className="size-3 animate-spin" />
													) : (
														<CheckCircle2 className="size-3" />
													)}
													<span>Mark Done</span>
												</Button>
											)}
										</div>
									</div>
								)}

								{/* Single Full-Height Output / Live PTY Viewport */}
								<div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-zinc-950 text-zinc-100 shadow-xs">
									{isLive ? (
										<WorkerTerminalDrawer
											worker={selectedWorker}
											open={true}
											readOnly={!steeringOpen}
											onWorkerExited={() => void refresh()}
											onOpenChange={(open) => {
												if (!open) setSteeringOpen(false);
											}}
											embedded
										/>
									) : (
										<>
											<div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-zinc-900/90 px-3.5 py-2">
												<div className="flex min-w-0 items-center gap-2">
													<span className="relative flex size-2 shrink-0">
														<span className="relative inline-flex size-2 rounded-full bg-zinc-600" />
													</span>
													<span className="truncate text-xs font-medium text-zinc-200">
														Final output
													</span>
													<span className="rounded-md border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-zinc-400">
														Read-only
													</span>
												</div>

												<div className="flex items-center gap-1.5">
													{detailLoading && (
														<Loader2 className="size-3 animate-spin text-zinc-400" />
													)}
													<button
														type="button"
														onClick={() =>
															void loadWorkerDetail(selectedWorker.id, {
																lines: FINISHED_OUTPUT_LINES,
															})
														}
														title="Refresh output"
														aria-label="Refresh output"
														className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100"
													>
														<RefreshCw className="size-3.5" />
													</button>
												</div>
											</div>

											<div className="relative flex min-h-0 flex-1 flex-col">
												{detailError ? (
													<div className="px-4 py-3 text-xs text-amber-300">{detailError}</div>
												) : (
													<pre
														ref={outputRef}
														onScroll={handleOutputScroll}
														className="kn-scroll-auto min-h-0 flex-1 overflow-auto p-4 font-mono text-[12px] leading-[1.6] whitespace-pre-wrap break-words text-zinc-100/95"
													>
														{detailOutput.trim()
															? detailOutput
															: detailLoading
																? "Loading output..."
																: "No output captured yet."}
													</pre>
												)}

												{showJumpToLatest && detailOutput.trim() && (
													<button
														type="button"
														onClick={scrollToLatest}
														className="absolute right-4 bottom-3 inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-white/15 bg-zinc-900/95 px-2.5 py-1 text-[11px] font-medium text-zinc-100 shadow-md backdrop-blur-xs transition-colors hover:bg-zinc-800"
													>
														<ArrowDown className="size-3" />
														<span>Jump to latest</span>
													</button>
												)}
											</div>
										</>
									)}
								</div>

								{/* Compact Bottom Steering Bar (docked below viewport, ONLY when steeringOpen && isLive) */}
								{isLive && steeringOpen && (
									<div className="flex shrink-0 flex-col gap-2 rounded-xl border border-border/70 bg-muted/25 p-2.5">
										<div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
											<span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
												<span className="size-1.5 rounded-full bg-blue-500" />
												<span>Steering controls</span>
											</span>
											<div className="flex flex-wrap items-center gap-1.5">
												{isWaitingApproval && (
													<Button
														type="button"
														size="sm"
														disabled={sendingApprove}
														onClick={() => void handleApproveEnter()}
														className="h-7 gap-1.5 px-2.5 text-[11.5px] font-medium"
													>
														{sendingApprove ? (
															<Loader2 className="size-3 animate-spin" />
														) : (
															<CornerDownLeft className="size-3" />
														)}
														<span>Approve (Enter)</span>
													</Button>
												)}
												<Button
													type="button"
													variant="outline"
													size="sm"
													disabled={interrupting}
													onClick={() => void handleInterrupt()}
													className="h-7 gap-1.5 border-border/60 bg-background px-2.5 text-[11.5px] font-medium"
													title="Send Ctrl+C interrupt"
												>
													{interrupting ? (
														<Loader2 className="size-3 animate-spin" />
													) : (
														<Zap className="size-3" />
													)}
													<span>Interrupt (Ctrl+C)</span>
												</Button>
											</div>
										</div>

										<div className="flex items-end gap-2">
											<Textarea
												ref={replyTextareaRef}
												value={replyText}
												onChange={handleReplyChange}
												onKeyDown={handleReplyKeyDown}
												rows={1}
												placeholder="Steer this worker… (⌘↵ to send)"
												className="min-h-[36px] max-h-[120px] flex-1 resize-none border-border/60 bg-background py-2 text-xs leading-relaxed"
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
									</div>
								)}
							</div>
						</section>
					)}
				</div>
			)}
		</div>
	);
}

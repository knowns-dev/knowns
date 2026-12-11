import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
	AlertTriangle,
	ArrowUpRight,
	Check,
	CheckCheck,
	CheckCircle2,
	CornerDownLeft,
	FileCode2,
	Folder,
	FolderGit2,
	GitBranch,
	Inbox as InboxIcon,
	Loader2,
	Mail,
	MailOpen,
	RefreshCw,
	ScrollText,
	Send,
	Square,
	Terminal,
	Trash2,
	X,
	Zap,
} from "lucide-react";
import {
	hubApi,
	workersApi,
	type GitDiffSummary,
	type HubKnowledgeItem,
	type WorkerState,
} from "@/ui/api/client";
import { WorkerTerminalDrawer } from "@/ui/components/organisms/WorkerTerminalDrawer";
import {
	formatRelativeWorkerTime,
	formatWorkerElapsed,
	getAgentDisplayName,
} from "@/ui/components/organisms/workerHelpers";
import { Button } from "@/ui/components/ui/button";
import { Textarea } from "@/ui/components/ui/textarea";
import { toast } from "@/ui/components/ui/sonner";
import { useHubOptional } from "@/ui/contexts/HubContext";
import { useSSEEvent } from "@/ui/contexts/SSEContext";
import { useWorkers } from "@/ui/contexts/WorkersContext";
import { navigateTo } from "@/ui/lib/navigation";
import { cn } from "@/ui/lib/utils";
import {
	buildInboxItems,
	countInboxTabs,
	countUnreadInboxItems,
	filterInboxItems,
	INBOX_DISMISSED_STORAGE_KEY,
	INBOX_READ_STORAGE_KEY,
	loadInboxKeySet,
	markInboxActivity,
	notifyInboxStateChanged,
	saveInboxKeySet,
	unmarkInboxActivity,
	type InboxFilterTab,
	type InboxItem,
} from "./inboxHelpers";

const FILTER_TABS: Array<{ id: InboxFilterTab; label: string }> = [
	{ id: "all", label: "All" },
	{ id: "approvals", label: "Approvals" },
	{ id: "finished", label: "Finished" },
	{ id: "decisions", label: "Decisions" },
];

// Lightweight SWR cache so switching back to Inbox renders immediately without a blank flash.
let cachedInboxDecisions: HubKnowledgeItem[] | null = null;

function getWorkerBadgeMeta(state: WorkerState): {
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

function getItemDotClass(item: InboxItem): string {
	switch (item.kind) {
		case "worker_approval":
			return "bg-amber-500";
		case "worker_error":
			return "bg-rose-500";
		case "decision_draft":
			return "bg-blue-500";
		case "worker_done":
			return "bg-emerald-500";
	}
}

export default function InboxPage() {
	const {
		agents,
		workers,
		loading: workersLoading,
		refresh: refreshWorkers,
		sendToWorker,
		sendKeysToWorker,
		interruptWorker,
		stopWorker,
		removeWorker,
	} = useWorkers();
	const hub = useHubOptional();
	const navigate = useNavigate();

	const [decisions, setDecisions] = useState<HubKnowledgeItem[]>(() => cachedInboxDecisions ?? []);
	const [decisionsLoading, setDecisionsLoading] = useState(() => cachedInboxDecisions === null);
	const [activeTab, setActiveTab] = useState<InboxFilterTab>("all");
	const [readKeys, setReadKeys] = useState<Set<string>>(() =>
		loadInboxKeySet(INBOX_READ_STORAGE_KEY),
	);
	const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() =>
		loadInboxKeySet(INBOX_DISMISSED_STORAGE_KEY),
	);
	const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
	const [terminalOpen, setTerminalOpen] = useState(false);
	const [replyText, setReplyText] = useState("");
	const [sendingReply, setSendingReply] = useState(false);
	const [sendingApprove, setSendingApprove] = useState(false);
	const [interrupting, setInterrupting] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [removing, setRemoving] = useState(false);
	const [openingDecision, setOpeningDecision] = useState(false);
	const [nowMs, setNowMs] = useState(() => Date.now());

	const [workerOutput, setWorkerOutput] = useState("");
	const [workerDiff, setWorkerDiff] = useState<GitDiffSummary | undefined>(undefined);
	const [workerDetailLoading, setWorkerDetailLoading] = useState(false);

	const decisionsGenRef = useRef(0);
	const workerDetailGenRef = useRef(0);

	const loadDraftDecisions = useCallback(async (signal?: AbortSignal) => {
		const gen = ++decisionsGenRef.current;
		if (cachedInboxDecisions === null) {
			setDecisionsLoading(true);
		}
		try {
			const res = await hubApi.getKnowledge({ kind: "decisions", signal });
			if (decisionsGenRef.current !== gen) return;
			const nextItems = res.items ?? [];
			cachedInboxDecisions = nextItems;
			setDecisions(nextItems);
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") return;
			if (decisionsGenRef.current !== gen) return;
			if (cachedInboxDecisions === null) {
				setDecisions([]);
			}
		} finally {
			if (decisionsGenRef.current === gen) {
				setDecisionsLoading(false);
			}
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void loadDraftDecisions(controller.signal);
		return () => controller.abort();
	}, [loadDraftDecisions]);

	const refreshAll = useCallback(() => {
		void refreshWorkers();
		void loadDraftDecisions();
	}, [refreshWorkers, loadDraftDecisions]);

	useSSEEvent("refresh", () => void loadDraftDecisions(), [loadDraftDecisions]);
	useSSEEvent("hub:refresh", () => void loadDraftDecisions(), [loadDraftDecisions]);
	useSSEEvent("inbox:updated", refreshAll, [refreshAll]);

	// Keep relative timestamps fresh
	useEffect(() => {
		const timer = setInterval(() => setNowMs(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);

	const allItems = useMemo(
		() => buildInboxItems(workers, decisions),
		[workers, decisions],
	);
	const tabCounts = useMemo(
		() => countInboxTabs(allItems, dismissedKeys),
		[allItems, dismissedKeys],
	);
	const visibleItems = useMemo(
		() => filterInboxItems(allItems, activeTab, dismissedKeys),
		[allItems, activeTab, dismissedKeys],
	);
	const unreadCount = useMemo(
		() => countUnreadInboxItems(allItems, readKeys, dismissedKeys),
		[allItems, readKeys, dismissedKeys],
	);

	// Keep selection valid
	useEffect(() => {
		if (visibleItems.length === 0) {
			setSelectedItemId(null);
			return;
		}
		if (!selectedItemId || !visibleItems.some((item) => item.id === selectedItemId)) {
			setSelectedItemId(visibleItems[0]?.id ?? null);
		}
	}, [visibleItems, selectedItemId]);

	const selectedItem: InboxItem | null = useMemo(
		() => visibleItems.find((item) => item.id === selectedItemId) ?? null,
		[visibleItems, selectedItemId],
	);

	const persistRead = useCallback((next: Set<string>) => {
		setReadKeys(next);
		saveInboxKeySet(INBOX_READ_STORAGE_KEY, next);
		notifyInboxStateChanged();
	}, []);

	const persistDismissed = useCallback((next: Set<string>) => {
		setDismissedKeys(next);
		saveInboxKeySet(INBOX_DISMISSED_STORAGE_KEY, next);
		notifyInboxStateChanged();
	}, []);

	const handleSelectItem = useCallback(
		(item: InboxItem) => {
			setSelectedItemId(item.id);
			setReplyText("");
			setTerminalOpen(false);
			if (!readKeys.has(item.activityKey)) {
				persistRead(markInboxActivity(readKeys, item.activityKey));
			}
		},
		[readKeys, persistRead],
	);

	const handleToggleRead = useCallback(
		(item: InboxItem) => {
			if (readKeys.has(item.activityKey)) {
				persistRead(unmarkInboxActivity(readKeys, item.activityKey));
			} else {
				persistRead(markInboxActivity(readKeys, item.activityKey));
			}
		},
		[readKeys, persistRead],
	);

	const handleDismissItem = useCallback(
		(item: InboxItem) => {
			const nextDismissed = markInboxActivity(dismissedKeys, item.activityKey);
			const nextRead = markInboxActivity(readKeys, item.activityKey);
			persistRead(nextRead);
			persistDismissed(nextDismissed);
			if (selectedItemId === item.id) {
				setTerminalOpen(false);
			}
		},
		[dismissedKeys, readKeys, selectedItemId, persistDismissed, persistRead],
	);

	const handleMarkAllRead = useCallback(() => {
		const next = new Set(readKeys);
		for (const item of allItems) {
			if (!dismissedKeys.has(item.activityKey)) {
				next.add(item.activityKey);
			}
		}
		persistRead(next);
	}, [allItems, readKeys, dismissedKeys, persistRead]);

	// Fetch worker output & diff when a worker item is selected
	const selectedWorker = selectedItem?.worker ?? null;
	const loadWorkerDetail = useCallback(async (id: string, signal?: AbortSignal) => {
		const gen = ++workerDetailGenRef.current;
		setWorkerDetailLoading(true);
		try {
			const res = await workersApi.get(id, { lines: 60, signal });
			if (workerDetailGenRef.current !== gen) return;
			setWorkerOutput(res.output ?? "");
			setWorkerDiff(res.diffSummary ?? res.worker.diffSummary);
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") return;
			if (workerDetailGenRef.current !== gen) return;
			setWorkerOutput("");
		} finally {
			if (workerDetailGenRef.current === gen) {
				setWorkerDetailLoading(false);
			}
		}
	}, []);

	useEffect(() => {
		if (!selectedWorker) {
			setWorkerOutput("");
			setWorkerDiff(undefined);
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
			await removeWorker(selectedWorker.id);
			setTerminalOpen(false);
			toast.success("Worker removed");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not remove worker");
		} finally {
			setRemoving(false);
		}
	};

	const handleReviewDecision = async (item: InboxItem) => {
		if (openingDecision) return;
		setOpeningDecision(true);
		try {
			if (hub && item.projectId && item.projectId !== hub.activeProjectId) {
				await hub.switchProject(item.projectId);
			}
			hub?.setKnowledgeScope({ kind: "decisions" });
			navigate({ to: "/decisions" });
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Could not switch project");
		} finally {
			setOpeningDecision(false);
		}
	};

	const isInitialLoading = workersLoading && decisionsLoading && allItems.length === 0;
	const activeDiff = workerDiff ?? selectedWorker?.diffSummary;
	const selectedWorkerPill = selectedWorker ? getWorkerBadgeMeta(selectedWorker.state) : null;
	const isSelectedWorkerLive = selectedWorker?.rawState === "live";

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
			{/* Header + Filter Tabs */}
			<header className="flex shrink-0 flex-col gap-2.5 border-b border-border/60 bg-background px-5 py-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-2.5">
						<h1 className="text-[16px] font-semibold tracking-tight text-foreground">
							Inbox
						</h1>
						<span className="rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-[11.5px] font-medium tabular-nums text-muted-foreground">
							{unreadCount} unread
						</span>
					</div>

					<div className="flex items-center gap-1.5">
						{unreadCount > 0 && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={handleMarkAllRead}
								className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
							>
								<CheckCheck className="size-3.5" />
								<span>Mark all read</span>
							</Button>
						)}
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={refreshAll}
							className="h-8 px-2 text-muted-foreground hover:text-foreground"
							title="Refresh inbox"
							aria-label="Refresh inbox"
						>
							<RefreshCw
								className={cn(
									"size-3.5",
									(workersLoading || decisionsLoading) && "animate-spin",
								)}
							/>
						</Button>
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Inbox filter">
					{FILTER_TABS.map((tab) => {
						const active = activeTab === tab.id;
						const count = tabCounts[tab.id];
						return (
							<button
								key={tab.id}
								type="button"
								role="tab"
								aria-selected={active}
								onClick={() => setActiveTab(tab.id)}
								className={cn(
									"inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) focus-visible:ring-2 focus-visible:ring-ring/50",
									active
										? "border-border/80 bg-muted/70 text-foreground"
										: "border-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
								)}
							>
								<span>{tab.label}</span>
								<span className="text-[11px] tabular-nums text-muted-foreground">
									{count}
								</span>
							</button>
						);
					})}
				</div>
			</header>

			{/* Main Split Pane */}
			{isInitialLoading ? (
				<div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
					<Loader2 className="size-4 animate-spin" />
					<span>Loading inbox...</span>
				</div>
			) : visibleItems.length === 0 ? (
				<div className="flex flex-1 items-center justify-center p-6">
					<div className="w-full max-w-sm text-center">
						<div className="mx-auto flex size-10 items-center justify-center rounded-xl border border-border/60 bg-muted/40 text-muted-foreground">
							<InboxIcon className="size-5" />
						</div>
						<h2 className="mt-3 text-sm font-semibold text-foreground">
							All caught up
						</h2>
						<p className="mt-1 text-xs leading-relaxed text-muted-foreground">
							{activeTab === "all"
								? "Worker approvals, finished runs, errors, and draft System Decisions across all repositories appear here."
								: `No items in ${FILTER_TABS.find((t) => t.id === activeTab)?.label ?? "this view"}.`}
						</p>
						{activeTab !== "all" && tabCounts.all > 0 && (
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => setActiveTab("all")}
								className="mt-4 h-8 border-border/60 text-xs"
							>
								Show all ({tabCounts.all})
							</Button>
						)}
					</div>
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
					{/* Left Inbox List */}
					<aside
						aria-label="Inbox notifications"
						className="kn-scroll-auto flex max-h-64 w-full shrink-0 flex-col border-b border-border/60 bg-muted/15 md:max-h-none md:w-[340px] md:border-r md:border-b-0 overflow-y-auto"
					>
						<div className="flex flex-col divide-y divide-border/50">
							{visibleItems.map((item) => {
								const selected = item.id === selectedItem?.id;
								const isUnread = !readKeys.has(item.activityKey);
								const relTime = formatRelativeWorkerTime(item.updatedAt, nowMs);

								return (
									<div
										key={item.id}
										className={cn(
											"group relative flex items-start gap-2 px-3.5 py-3 transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)",
											selected ? "bg-muted/70" : "hover:bg-muted/40",
										)}
									>
										<button
											type="button"
											onClick={() => handleSelectItem(item)}
											aria-current={selected ? "true" : undefined}
											className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded-sm"
										>
											<div className="flex items-center justify-between gap-2">
												<div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
													<span
														className={cn(
															"size-2 shrink-0 rounded-full",
															isUnread
																? getItemDotClass(item)
																: "bg-border",
														)}
														aria-label={isUnread ? "Unread" : "Read"}
													/>
													<span className="shrink-0 font-medium text-foreground/85">
														{item.categoryLabel}
													</span>
													<span className="text-muted-foreground/60">·</span>
													<span className="truncate">{item.projectName}</span>
												</div>
												{relTime && (
													<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
														{relTime}
													</span>
												)}
											</div>

											<div
												className={cn(
													"truncate pl-3.5 text-[13px]",
													isUnread
														? "font-semibold text-foreground"
														: "font-medium text-foreground/80",
												)}
											>
												{item.title}
											</div>

											<p className="truncate pl-3.5 text-[11.5px] text-muted-foreground">
												{item.summary}
											</p>
										</button>

										{/* Inline Read / Dismiss Controls */}
										<div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													handleToggleRead(item);
												}}
												title={isUnread ? "Mark as read" : "Mark as unread"}
												aria-label={isUnread ? "Mark as read" : "Mark as unread"}
												className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
											>
												{isUnread ? (
													<MailOpen className="size-3.5" />
												) : (
													<Mail className="size-3.5" />
												)}
											</button>
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													handleDismissItem(item);
												}}
												title="Dismiss"
												aria-label="Dismiss item"
												className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
											>
												<X className="size-3.5" />
											</button>
										</div>
									</div>
								);
							})}
						</div>
					</aside>

					{/* Right Detail Pane */}
					{selectedItem && (
						<section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
							{selectedItem.worker && selectedWorkerPill ? (
								<>
									{/* Worker Item Header */}
									<div className="flex shrink-0 flex-wrap items-start justify-between gap-3 px-5 py-3.5">
										<div className="min-w-0 flex-1 space-y-1">
											<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
												<span className="inline-flex items-center gap-1 font-medium text-foreground/85">
													<Folder className="size-3.5 text-muted-foreground" />
													{selectedItem.projectName}
												</span>
												{selectedItem.worker.taskId && (
													<span className="rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
														{selectedItem.worker.taskId}
													</span>
												)}
												<span
													className={cn(
														"inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
														selectedWorkerPill.pillClass,
													)}
												>
													<span
														className={cn(
															"size-1.5 rounded-full",
															selectedWorkerPill.dotClass,
														)}
													/>
													{selectedWorkerPill.label}
												</span>
											</div>
											<h2 className="truncate text-[15px] font-semibold tracking-tight text-foreground">
												{selectedItem.title}
											</h2>
										</div>

										<div className="flex flex-wrap items-center gap-1.5">
											<Button
												type="button"
												variant="outline"
												size="sm"
												onClick={() =>
													void navigateTo(
														`/agents?worker=${encodeURIComponent(selectedItem.worker!.id)}`,
													)
												}
												className="h-8 gap-1.5 border-border/60 text-xs font-medium"
											>
												<span>Open in Agents&apos; work</span>
												<ArrowUpRight className="size-3.5" />
											</Button>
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
											<Button
												type="button"
												variant="ghost"
												size="sm"
												onClick={() => handleDismissItem(selectedItem)}
												className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
												title="Dismiss notification"
											>
												<Check className="size-3.5" />
												<span>Dismiss</span>
											</Button>
										</div>
									</div>

									{/* Flat Hairline Metadata Strip */}
									<div className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1.5 border-y border-border/60 bg-muted/20 px-5 py-2 text-xs text-muted-foreground">
										<div className="flex items-center gap-1.5">
											<span className="text-muted-foreground/80">Agent</span>
											<span className="font-medium text-foreground">
												{getAgentDisplayName(selectedItem.worker.agent, agents)}
											</span>
										</div>

										<div className="flex items-center gap-1.5">
											<span className="text-muted-foreground/80">Mode</span>
											<span className="inline-flex items-center gap-1 font-medium text-foreground">
												{selectedItem.worker.mode === "worktree" ? (
													<GitBranch className="size-3 text-muted-foreground" />
												) : (
													<FolderGit2 className="size-3 text-muted-foreground" />
												)}
												<span>
													{selectedItem.worker.mode === "worktree"
														? selectedItem.worker.branch
															? `worktree (${selectedItem.worker.branch})`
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
												<span>No changes yet</span>
											)}
										</div>

										<div className="flex items-center gap-1.5 tabular-nums">
											<span className="text-muted-foreground/80">Elapsed</span>
											<span className="font-mono text-[11.5px] text-foreground">
												{formatWorkerElapsed(
													selectedItem.worker.createdAt,
													selectedItem.worker.finishedAt,
													nowMs,
												)}
											</span>
										</div>
									</div>

									{/* Worker Detail Content */}
									<div className="kn-scroll-auto flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
										{/* Inline Action / Reply Surface */}
										<div
											className={cn(
												"flex flex-col gap-3 rounded-xl border p-4",
												selectedItem.kind === "worker_approval"
													? "border-amber-500/35 bg-amber-500/8 dark:border-amber-400/30 dark:bg-amber-400/8"
													: selectedItem.kind === "worker_error"
														? "border-rose-500/30 bg-rose-500/8 dark:border-rose-400/25 dark:bg-rose-400/8"
														: "border-border/60 bg-muted/15",
											)}
										>
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div className="flex min-w-0 items-center gap-2">
													{selectedItem.kind === "worker_approval" ? (
														<AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
													) : selectedItem.kind === "worker_error" ? (
														<AlertTriangle className="size-4 shrink-0 text-rose-600 dark:text-rose-400" />
													) : (
														<CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
													)}
													<div className="min-w-0">
														<h3 className="text-xs font-semibold text-foreground">
															{selectedItem.categoryLabel}
														</h3>
														<p className="truncate text-xs text-muted-foreground">
															{selectedItem.summary}
														</p>
													</div>
												</div>

												<div className="flex flex-wrap items-center gap-1.5">
													{isSelectedWorkerLive ? (
														<>
															<Button
																type="button"
																size="sm"
																variant={
																	selectedItem.kind === "worker_approval"
																		? "default"
																		: "outline"
																}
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
																disabled={interrupting}
																onClick={() => void handleInterrupt()}
																className="h-7 gap-1 border-border/60 px-2 text-xs"
																title="Send Ctrl+C"
															>
																<Zap className="size-3" />
																<span>Interrupt</span>
															</Button>
															<Button
																type="button"
																size="sm"
																variant="outline"
																disabled={stopping}
																onClick={() => void handleStop()}
																className="h-7 gap-1 border-rose-500/30 px-2 text-xs text-rose-700 hover:bg-rose-500/10 dark:border-rose-400/30 dark:text-rose-300"
															>
																<Square className="size-3" />
																<span>Stop</span>
															</Button>
														</>
													) : (
														<Button
															type="button"
															size="sm"
															variant="outline"
															disabled={removing}
															onClick={() => void handleRemove()}
															className="h-7 gap-1 border-border/60 px-2.5 text-xs text-muted-foreground hover:text-foreground"
														>
															{removing ? (
																<Loader2 className="size-3 animate-spin" />
															) : (
																<Trash2 className="size-3" />
															)}
															<span>Remove</span>
														</Button>
													)}
												</div>
											</div>

											{activeDiff && activeDiff.changedFiles.length > 0 && (
												<div className="flex flex-wrap items-center gap-1.5">
													{activeDiff.changedFiles.slice(0, 10).map((file) => (
														<span
															key={file.path}
															className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-0.5 font-mono text-[11px] text-foreground"
														>
															<FileCode2 className="size-3 shrink-0 text-muted-foreground" />
															<span className="truncate">{file.path}</span>
														</span>
													))}
												</div>
											)}

											{isSelectedWorkerLive && (
												<div className="flex flex-col gap-2 sm:flex-row sm:items-end">
													<Textarea
														value={replyText}
														onChange={(e) => setReplyText(e.target.value)}
														onKeyDown={handleReplyKeyDown}
														rows={2}
														placeholder="Send a reply to this worker... (Cmd+Enter to send)"
														className="min-h-[54px] flex-1 resize-none border-border/60 bg-background text-xs leading-relaxed"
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
										</div>

										{/* Recent Output Excerpt */}
										<div className="flex min-h-0 flex-1 flex-col gap-2">
											<div className="flex items-center justify-between gap-2">
												<span className="text-xs font-medium text-muted-foreground">
													Recent output
												</span>
												{workerDetailLoading && (
													<Loader2 className="size-3 animate-spin text-muted-foreground" />
												)}
											</div>
											<pre className="kn-scroll-auto max-h-[320px] min-h-[120px] flex-1 overflow-auto rounded-xl border border-border/60 bg-muted/25 p-3.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
												{workerOutput.trim()
													? workerOutput
													: workerDetailLoading
														? "Loading recent output..."
														: "No output captured yet. Open Terminal to inspect live output."}
											</pre>
										</div>
									</div>

									{/* Collapsible Lazy Terminal Drawer Inside Inbox */}
									{terminalOpen && (
										<div className="shrink-0 border-t border-border/60 bg-background p-3">
											<WorkerTerminalDrawer
												worker={selectedItem.worker}
												open={terminalOpen}
												onOpenChange={setTerminalOpen}
												height={260}
											/>
										</div>
									)}
								</>
							) : (
								/* Draft System Decision Detail Pane */
								<div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5">
									<div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-4">
										<div className="min-w-0 flex-1 space-y-1.5">
											<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
												<span className="inline-flex items-center gap-1.5 rounded-full border border-blue-500/25 bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:border-blue-400/25 dark:bg-blue-400/10 dark:text-blue-300">
													<ScrollText className="size-3" />
													<span>Draft decision</span>
												</span>
												<span className="inline-flex items-center gap-1 font-medium text-foreground/85">
													<Folder className="size-3.5 text-muted-foreground" />
													{selectedItem.projectName}
												</span>
												{selectedItem.updatedAt && (
													<span className="tabular-nums text-muted-foreground">
														Updated {formatRelativeWorkerTime(selectedItem.updatedAt, nowMs)}
													</span>
												)}
											</div>
											<h2 className="text-base font-semibold tracking-tight text-foreground">
												{selectedItem.title}
											</h2>
										</div>

										<Button
											type="button"
											variant="ghost"
											size="sm"
											onClick={() => handleDismissItem(selectedItem)}
											className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
										>
											<Check className="size-3.5" />
											<span>Dismiss</span>
										</Button>
									</div>

									<div className="mt-5 max-w-2xl space-y-4">
										<div className="space-y-1.5">
											<h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
												Summary
											</h3>
											<p className="text-sm leading-relaxed text-foreground/90">
												{selectedItem.decision?.description?.trim() ||
													"This draft System Decision candidate is awaiting review before becoming active project guidance."}
											</p>
										</div>

										{selectedItem.decision?.tags &&
											selectedItem.decision.tags.length > 0 && (
												<div className="flex flex-wrap items-center gap-1.5">
													{selectedItem.decision.tags.map((tag) => (
														<span
															key={tag}
															className="rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
														>
															{tag}
														</span>
													))}
												</div>
											)}

										<div className="flex flex-wrap items-center gap-2 pt-2">
											<Button
												type="button"
												size="sm"
												disabled={openingDecision}
												onClick={() => void handleReviewDecision(selectedItem)}
												className="h-8 gap-1.5 text-xs font-medium"
											>
												{openingDecision ? (
													<Loader2 className="size-3.5 animate-spin" />
												) : (
													<ScrollText className="size-3.5" />
												)}
												<span>Review in Decisions</span>
												<ArrowUpRight className="size-3.5" />
											</Button>
										</div>
									</div>
								</div>
							)}
						</section>
					)}
				</div>
			)}
		</div>
	);
}

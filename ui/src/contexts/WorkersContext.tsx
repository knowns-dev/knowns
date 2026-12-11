import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import {
	workersApi,
	type StartWorkerInput,
	type WorkerAgentInfo,
	type WorkerCounts,
	type WorkerInterruptResponse,
	type WorkerKeysResponse,
	type WorkerPreferences,
	type WorkerPreferencesPatch,
	type WorkerRecord,
	type WorkerRemoveResponse,
	type WorkerSendResponse,
	type WorkerStatusResponse,
} from "@/ui/api/client";
import {
	countActionableWorkers,
	EMPTY_WORKER_COUNTS,
	formatWorkerTitle,
	getAgentDisplayName,
	isWorkerWaitingForReply,
	needsWorkerOnboarding,
} from "@/ui/components/organisms/workerHelpers";
import { toast } from "@/ui/components/ui/sonner";
import { navigateTo } from "@/ui/lib/navigation";
import { useSSEEvent } from "./SSEContext";

export interface WorkerLaunchRequest {
	projectId?: string;
	taskId?: string;
	taskTitle?: string;
	specPath?: string;
	specTitle?: string;
	prompt?: string;
	onLaunched?: (worker: WorkerRecord) => void;
}

export interface WorkersContextValue {
	status: WorkerStatusResponse | null;
	agents: WorkerAgentInfo[];
	agentsLoading: boolean;
	workers: WorkerRecord[];
	counts: WorkerCounts;
	actionableCount: number;
	loading: boolean;
	error: string | null;
	refresh: () => Promise<void>;
	refreshAgents: () => Promise<WorkerAgentInfo[]>;
	updatePreferences: (patch: WorkerPreferencesPatch) => Promise<WorkerPreferences>;
	startWorker: (req: StartWorkerInput) => Promise<WorkerRecord>;
	sendToWorker: (id: string, text: string) => Promise<WorkerSendResponse>;
	sendKeysToWorker: (id: string, keys: string[]) => Promise<WorkerKeysResponse>;
	interruptWorker: (id: string) => Promise<WorkerInterruptResponse>;
	stopWorker: (id: string) => Promise<WorkerRecord>;
	removeWorker: (
		id: string,
		opts?: { removeWorktree?: boolean; force?: boolean },
	) => Promise<WorkerRemoveResponse>;
	launchRequest: WorkerLaunchRequest | null;
	onboardingOpen: boolean;
	launchDialogOpen: boolean;
	profilesDialogOpen: boolean;
	openLaunchDialog: (opts?: WorkerLaunchRequest) => void;
	openOnboardingDialog: () => void;
	openProfilesDialog: () => void;
	closeProfilesDialog: () => void;
	completeOnboarding: () => void;
	closeDialogs: () => void;
}

const WorkersContext = createContext<WorkersContextValue | null>(null);

const SSE_DEBOUNCE_MS = 150;

function notifyDesktopIfHidden(title: string, body: string, targetUrl: string): void {
	try {
		if (
			typeof Notification !== "undefined" &&
			Notification.permission === "granted" &&
			typeof document !== "undefined" &&
			document.hidden
		) {
			const notification = new Notification(title, { body });
			notification.onclick = () => {
				if (typeof window !== "undefined") {
					window.focus();
				}
				void navigateTo(targetUrl);
				notification.close();
			};
		}
	} catch {
		// Best-effort native notification; ignore unsupported environments
	}
}

export function WorkersProvider({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<WorkerStatusResponse | null>(null);
	const [agents, setAgents] = useState<WorkerAgentInfo[]>([]);
	const [agentsLoading, setAgentsLoading] = useState(false);
	const [workers, setWorkers] = useState<WorkerRecord[]>([]);
	const [counts, setCounts] = useState<WorkerCounts>(EMPTY_WORKER_COUNTS);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [launchRequest, setLaunchRequest] = useState<WorkerLaunchRequest | null>(null);
	const [onboardingOpen, setOnboardingOpen] = useState(false);
	const [profilesDialogOpen, setProfilesDialogOpen] = useState(false);

	const fetchGenerationRef = useRef(0);
	const abortControllerRef = useRef<AbortController | null>(null);
	const agentsAbortRef = useRef<AbortController | null>(null);
	const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const agentsLoadedRef = useRef(false);
	const prevWorkersRef = useRef<Map<string, WorkerRecord> | null>(null);

	const refresh = useCallback(async () => {
		abortControllerRef.current?.abort();
		const controller = new AbortController();
		abortControllerRef.current = controller;
		const generation = ++fetchGenerationRef.current;

		try {
			const [statusRes, listRes] = await Promise.all([
				workersApi.status({ signal: controller.signal }),
				workersApi.list({ includeFinished: true, signal: controller.signal }),
			]);
			if (generation !== fetchGenerationRef.current) return;
			const nextWorkers = listRes.workers ?? [];
			const prevMap = prevWorkersRef.current;
			if (prevMap !== null) {
				for (const next of nextWorkers) {
					const prev = prevMap.get(next.id);
					if (!prev) continue;
					const title = formatWorkerTitle(next);
					const targetUrl = `/agents?worker=${encodeURIComponent(next.id)}`;

					if (prev.state !== "waiting_approval" && next.state === "waiting_approval") {
						const description = next.statusMessage?.trim() || "Action required";
						toast.warning(`${title} needs approval`, {
							description,
							duration: 8000,
							action: {
								label: "Review",
								onClick: () => void navigateTo(targetUrl),
							},
						});
						notifyDesktopIfHidden(`${title} needs approval`, description, targetUrl);
					} else if (!isWorkerWaitingForReply(prev) && isWorkerWaitingForReply(next)) {
						const description =
							next.statusMessage?.trim() ||
							"Worker paused and is waiting for instructions";
						toast.info(`${title} needs your reply`, {
							description,
							duration: 8000,
							action: {
								label: "Reply",
								onClick: () => void navigateTo(targetUrl),
							},
						});
						notifyDesktopIfHidden(`${title} needs your reply`, description, targetUrl);
					} else if (prev.state !== "error" && next.state === "error") {
						const description =
							next.statusMessage?.trim() ||
							next.reason?.trim() ||
							"Inspect output for details";
						toast.error(`${title} stopped with an error`, {
							description,
							duration: 8000,
							action: {
								label: "Inspect",
								onClick: () => void navigateTo(targetUrl),
							},
						});
						notifyDesktopIfHidden(`${title} stopped with an error`, description, targetUrl);
					}
				}
			}
			const nextMap = new Map<string, WorkerRecord>();
			for (const worker of nextWorkers) {
				nextMap.set(worker.id, worker);
			}
			prevWorkersRef.current = nextMap;

			setStatus(statusRes);
			setWorkers(nextWorkers);
			setCounts(listRes.counts ?? EMPTY_WORKER_COUNTS);
			setError(null);
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") return;
			if (generation !== fetchGenerationRef.current) return;
			setError(err instanceof Error ? err.message : "Failed to load local workers");
		} finally {
			if (generation === fetchGenerationRef.current) {
				setLoading(false);
			}
		}
	}, []);

	const refreshAgents = useCallback(async (): Promise<WorkerAgentInfo[]> => {
		agentsAbortRef.current?.abort();
		const controller = new AbortController();
		agentsAbortRef.current = controller;
		setAgentsLoading(true);
		try {
			const res = await workersApi.agents({ signal: controller.signal });
			const next = res.agents ?? [];
			agentsLoadedRef.current = true;
			setAgents(next);
			return next;
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") return [];
			return [];
		} finally {
			if (agentsAbortRef.current === controller) {
				setAgentsLoading(false);
			}
		}
	}, []);

	const scheduleRefresh = useCallback(() => {
		if (debounceTimerRef.current !== null) {
			clearTimeout(debounceTimerRef.current);
		}
		debounceTimerRef.current = setTimeout(() => {
			debounceTimerRef.current = null;
			void refresh();
		}, SSE_DEBOUNCE_MS);
	}, [refresh]);

	useEffect(() => {
		void refresh();
		return () => {
			abortControllerRef.current?.abort();
			agentsAbortRef.current?.abort();
			if (debounceTimerRef.current !== null) {
				clearTimeout(debounceTimerRef.current);
			}
		};
	}, [refresh]);

	useSSEEvent("workers:updated", scheduleRefresh, [scheduleRefresh]);
	// External CLI / MCP worker launches mutate the linked task file on disk; refreshing here
	// attaches the server's lazy herdr-core stream immediately so live badges & tray counts appear.
	useSSEEvent("tasks:updated", scheduleRefresh, [scheduleRefresh]);
	useSSEEvent("tasks:refresh", scheduleRefresh, [scheduleRefresh]);

	useSSEEvent(
		"worker:auto-started",
		(data) => {
			scheduleRefresh();
			const profileLabel = data.profileName || getAgentDisplayName(data.agent);
			const taskLabel = data.taskId || "task";
			const detail = data.model ? `${getAgentDisplayName(data.agent)} · ${data.model}` : getAgentDisplayName(data.agent);
			toast.success(`Started ${profileLabel} on ${taskLabel}`, {
				description: detail,
				duration: 7000,
				action: {
					label: "View",
					onClick: () => {
						void navigateTo(`/agents?worker=${encodeURIComponent(data.workerId)}`);
					},
				},
			});
		},
		[scheduleRefresh],
	);

	useSSEEvent(
		"worker:auto-stopped",
		(data) => {
			scheduleRefresh();
			toast.info(`Stopped ${getAgentDisplayName(data.agent)} on ${data.taskId}`, {
				description: "Task marked Done",
			});
		},
		[scheduleRefresh],
	);

	const updatePreferences = useCallback(
		async (patch: WorkerPreferencesPatch): Promise<WorkerPreferences> => {
			const res = await workersApi.updatePreferences(patch);
			setStatus((prev) => (prev ? { ...prev, preferences: res.preferences } : prev));
			return res.preferences;
		},
		[],
	);

	const startWorker = useCallback(
		async (req: StartWorkerInput): Promise<WorkerRecord> => {
			const res = await workersApi.start(req);
			void refresh();
			return res.worker;
		},
		[refresh],
	);

	const sendToWorker = useCallback(
		async (id: string, text: string): Promise<WorkerSendResponse> => {
			const res = await workersApi.send(id, text);
			scheduleRefresh();
			return res;
		},
		[scheduleRefresh],
	);

	const sendKeysToWorker = useCallback(
		async (id: string, keys: string[]): Promise<WorkerKeysResponse> => {
			const res = await workersApi.keys(id, keys);
			scheduleRefresh();
			return res;
		},
		[scheduleRefresh],
	);

	const interruptWorker = useCallback(
		async (id: string): Promise<WorkerInterruptResponse> => {
			const res = await workersApi.interrupt(id);
			scheduleRefresh();
			return res;
		},
		[scheduleRefresh],
	);

	const stopWorker = useCallback(
		async (id: string): Promise<WorkerRecord> => {
			const res = await workersApi.stop(id);
			scheduleRefresh();
			return res.worker;
		},
		[scheduleRefresh],
	);

	const removeWorker = useCallback(
		async (
			id: string,
			opts?: { removeWorktree?: boolean; force?: boolean },
		): Promise<WorkerRemoveResponse> => {
			const res = await workersApi.remove(id, opts);
			prevWorkersRef.current?.delete(id);
			setWorkers((prev) => prev.filter((w) => w.id !== id));
			scheduleRefresh();
			return res;
		},
		[scheduleRefresh],
	);

	const openLaunchDialog = useCallback(
		(opts?: WorkerLaunchRequest) => {
			if (!agentsLoadedRef.current) {
				void refreshAgents();
			}
			const nextRequest: WorkerLaunchRequest = opts ? { ...opts } : {};
			setLaunchRequest(nextRequest);
			if (needsWorkerOnboarding(status)) {
				setOnboardingOpen(true);
			} else {
				setOnboardingOpen(false);
			}
		},
		[status, refreshAgents],
	);

	const openOnboardingDialog = useCallback(() => {
		if (!agentsLoadedRef.current) {
			void refreshAgents();
		}
		setOnboardingOpen(true);
	}, [refreshAgents]);

	const openProfilesDialog = useCallback(() => {
		if (!agentsLoadedRef.current) {
			void refreshAgents();
		}
		setProfilesDialogOpen(true);
	}, [refreshAgents]);

	const closeProfilesDialog = useCallback(() => {
		setProfilesDialogOpen(false);
	}, []);

	const completeOnboarding = useCallback(() => {
		setOnboardingOpen(false);
	}, []);

	const closeDialogs = useCallback(() => {
		setOnboardingOpen(false);
		setProfilesDialogOpen(false);
		setLaunchRequest(null);
	}, []);

	const launchDialogOpen = launchRequest !== null && !onboardingOpen;
	const actionableCount = useMemo(() => countActionableWorkers(workers), [workers]);

	const value = useMemo<WorkersContextValue>(
		() => ({
			status,
			agents,
			agentsLoading,
			workers,
			counts,
			actionableCount,
			loading,
			error,
			refresh,
			refreshAgents,
			updatePreferences,
			startWorker,
			sendToWorker,
			sendKeysToWorker,
			interruptWorker,
			stopWorker,
			removeWorker,
			launchRequest,
			onboardingOpen,
			launchDialogOpen,
			profilesDialogOpen,
			openLaunchDialog,
			openOnboardingDialog,
			openProfilesDialog,
			closeProfilesDialog,
			completeOnboarding,
			closeDialogs,
		}),
		[
			status,
			agents,
			agentsLoading,
			workers,
			counts,
			actionableCount,
			loading,
			error,
			refresh,
			refreshAgents,
			updatePreferences,
			startWorker,
			sendToWorker,
			sendKeysToWorker,
			interruptWorker,
			stopWorker,
			removeWorker,
			launchRequest,
			onboardingOpen,
			launchDialogOpen,
			profilesDialogOpen,
			openLaunchDialog,
			openOnboardingDialog,
			openProfilesDialog,
			closeProfilesDialog,
			completeOnboarding,
			closeDialogs,
		],
	);

	return <WorkersContext.Provider value={value}>{children}</WorkersContext.Provider>;
}

export function useWorkers(): WorkersContextValue {
	const ctx = useContext(WorkersContext);
	if (!ctx) {
		throw new Error("useWorkers must be used within a WorkersProvider");
	}
	return ctx;
}

/** Safe accessor that returns null outside WorkersProvider. */
export function useWorkersOptional(): WorkersContextValue | null {
	return useContext(WorkersContext);
}

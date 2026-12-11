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
	needsWorkerOnboarding,
} from "@/ui/components/organisms/workerHelpers";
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
	openLaunchDialog: (opts?: WorkerLaunchRequest) => void;
	openOnboardingDialog: () => void;
	completeOnboarding: () => void;
	closeDialogs: () => void;
}

const WorkersContext = createContext<WorkersContextValue | null>(null);

const SSE_DEBOUNCE_MS = 150;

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

	const fetchGenerationRef = useRef(0);
	const abortControllerRef = useRef<AbortController | null>(null);
	const agentsAbortRef = useRef<AbortController | null>(null);
	const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const agentsLoadedRef = useRef(false);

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
			setStatus(statusRes);
			setWorkers(listRes.workers ?? []);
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

	const completeOnboarding = useCallback(() => {
		setOnboardingOpen(false);
	}, []);

	const closeDialogs = useCallback(() => {
		setOnboardingOpen(false);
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
			openLaunchDialog,
			openOnboardingDialog,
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
			openLaunchDialog,
			openOnboardingDialog,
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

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
	hubApi,
	invalidateClientReadCaches,
	workspaceApi,
	type HubPreferencesPatch,
	type HubProjectSummary,
	type HubSummaryResponse,
} from "@/ui/api/client";
import {
	applyActiveProjectToSummary,
	applyHubPreferencesToSummary,
	resolveDefaultKnowledgeScope,
	resolveDefaultWorkScope,
	type HubKnowledgeScope,
	type HubWorkScope,
} from "@/ui/components/organisms/hubHelpers";
import { useConfig } from "./ConfigContext";
import { useSSEEvent } from "./SSEContext";

export type { HubWorkScope, HubKnowledgeScope };

export interface HubContextValue {
	summary: HubSummaryResponse | null;
	loading: boolean;
	error: string | null;
	activeProjectId: string | null;
	activeProject: HubProjectSummary | null;
	switchingProjectId: string | null;
	workScope: HubWorkScope;
	knowledgeScope: HubKnowledgeScope;
	setWorkScope: (scope: HubWorkScope) => void;
	setKnowledgeScope: (scope: HubKnowledgeScope) => void;
	switchProject: (projectId: string) => Promise<void>;
	pinProject: (id: string) => Promise<void>;
	unpinProject: (id: string) => Promise<void>;
	hideProject: (id: string) => Promise<void>;
	unhideProject: (id: string) => Promise<void>;
	refreshSummary: () => Promise<void>;
	showAllProjects: boolean;
	setShowAllProjects: (value: boolean) => void;
}

const HubContext = createContext<HubContextValue | null>(null);

const SSE_DEBOUNCE_MS = 250;

export function HubProvider({ children }: { children: ReactNode }) {
	const { refetch: refetchConfig } = useConfig();
	const [summary, setSummary] = useState<HubSummaryResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [activeProjectIdOverride, setActiveProjectIdOverride] = useState<string | null>(null);
	const [switchingProjectId, setSwitchingProjectId] = useState<string | null>(null);
	const [workScopeOverride, setWorkScopeOverride] = useState<HubWorkScope | null>(null);
	const [knowledgeScopeOverride, setKnowledgeScopeOverride] = useState<HubKnowledgeScope | null>(null);
	const [showAllProjects, setShowAllProjects] = useState(false);

	const fetchGenerationRef = useRef(0);
	const abortControllerRef = useRef<AbortController | null>(null);
	const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastManualSwitchAtRef = useRef(0);

	const refreshSummary = useCallback(async () => {
		abortControllerRef.current?.abort();
		const controller = new AbortController();
		abortControllerRef.current = controller;
		const generation = ++fetchGenerationRef.current;

		try {
			const data = await hubApi.getSummary({ signal: controller.signal });
			if (generation !== fetchGenerationRef.current) return;
			setSummary(data);
			setActiveProjectIdOverride(data.activeProjectId);
			setError(null);
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") return;
			if (generation !== fetchGenerationRef.current) return;
			setError(err instanceof Error ? err.message : "Failed to load hub summary");
		} finally {
			if (generation === fetchGenerationRef.current) {
				setLoading(false);
			}
		}
	}, []);

	const scheduleSummaryRefresh = useCallback(() => {
		if (debounceTimerRef.current !== null) {
			clearTimeout(debounceTimerRef.current);
		}
		debounceTimerRef.current = setTimeout(() => {
			debounceTimerRef.current = null;
			void refreshSummary();
		}, SSE_DEBOUNCE_MS);
	}, [refreshSummary]);

	useEffect(() => {
		void refreshSummary();
		return () => {
			abortControllerRef.current?.abort();
			if (debounceTimerRef.current !== null) {
				clearTimeout(debounceTimerRef.current);
			}
		};
	}, [refreshSummary]);

	// Keep hub counts, project order, and preferences live over SSE (debounced to coalesce bursts).
	useSSEEvent("hub:refresh", (data) => {
		if (data?.reason === "preferences") {
			void refreshSummary();
		} else {
			scheduleSummaryRefresh();
		}
	}, [refreshSummary, scheduleSummaryRefresh]);

	useSSEEvent("refresh", (data) => {
		if (data?.reason === "workspace-switch") {
			// Skip the immediate echo SSE fired by our own switchProject() call.
			if (Date.now() - lastManualSwitchAtRef.current < 800) {
				return;
			}
			void refetchConfig();
			void refreshSummary();
		} else {
			scheduleSummaryRefresh();
		}
	}, [refetchConfig, refreshSummary, scheduleSummaryRefresh]);

	useSSEEvent("tasks:updated", scheduleSummaryRefresh, [scheduleSummaryRefresh]);
	useSSEEvent("tasks:refresh", scheduleSummaryRefresh, [scheduleSummaryRefresh]);
	useSSEEvent("docs:updated", scheduleSummaryRefresh, [scheduleSummaryRefresh]);
	useSSEEvent("docs:refresh", scheduleSummaryRefresh, [scheduleSummaryRefresh]);

	const activeProjectId = activeProjectIdOverride ?? summary?.activeProjectId ?? null;

	const activeProject = useMemo<HubProjectSummary | null>(() => {
		if (!summary || !activeProjectId) return null;
		return summary.projects.find((project) => project.id === activeProjectId) ?? null;
	}, [summary, activeProjectId]);

	// Default both scopes to the active project on startup (D2), or cross-project "all" when no project is active.
	const workScope = useMemo<HubWorkScope>(
		() => resolveDefaultWorkScope(activeProjectId, workScopeOverride),
		[workScopeOverride, activeProjectId],
	);

	const knowledgeScope = useMemo<HubKnowledgeScope>(
		() => resolveDefaultKnowledgeScope(activeProjectId, knowledgeScopeOverride),
		[knowledgeScopeOverride, activeProjectId],
	);

	const setWorkScope = useCallback((scope: HubWorkScope) => {
		setWorkScopeOverride(scope);
	}, []);

	const setKnowledgeScope = useCallback((scope: HubKnowledgeScope) => {
		setKnowledgeScopeOverride(scope);
	}, []);

	const switchProject = useCallback(
		async (projectId: string) => {
			if (!projectId) return;
			setSwitchingProjectId(projectId);
			try {
				if (projectId !== activeProjectId) {
					lastManualSwitchAtRef.current = Date.now();
					invalidateClientReadCaches();
					await workspaceApi.switchProject(projectId);
				}
				setActiveProjectIdOverride(projectId);
				setSummary((prev) => (prev ? applyActiveProjectToSummary(prev, projectId) : prev));
				setWorkScopeOverride({ kind: "project", projectId });
				setKnowledgeScopeOverride({ kind: "project", projectId });
				await Promise.all([refetchConfig(), refreshSummary()]);
			} catch (err) {
				await refreshSummary();
				throw err;
			} finally {
				setSwitchingProjectId((current) => (current === projectId ? null : current));
			}
		},
		[activeProjectId, refetchConfig, refreshSummary],
	);

	const updatePreferenceOptimistically = useCallback(
		async (patch: HubPreferencesPatch) => {
			setSummary((prev) => (prev ? applyHubPreferencesToSummary(prev, patch) : prev));
			try {
				await hubApi.updatePreferences(patch);
			} catch (err) {
				await refreshSummary();
				throw err;
			}
		},
		[refreshSummary],
	);

	const pinProject = useCallback(
		(id: string) => updatePreferenceOptimistically({ pinProjectId: id }),
		[updatePreferenceOptimistically],
	);

	const unpinProject = useCallback(
		(id: string) => updatePreferenceOptimistically({ unpinProjectId: id }),
		[updatePreferenceOptimistically],
	);

	const hideProject = useCallback(
		(id: string) => updatePreferenceOptimistically({ hideProjectId: id }),
		[updatePreferenceOptimistically],
	);

	const unhideProject = useCallback(
		(id: string) => updatePreferenceOptimistically({ unhideProjectId: id }),
		[updatePreferenceOptimistically],
	);

	const value = useMemo<HubContextValue>(
		() => ({
			summary,
			loading,
			error,
			activeProjectId,
			activeProject,
			switchingProjectId,
			workScope,
			knowledgeScope,
			setWorkScope,
			setKnowledgeScope,
			switchProject,
			pinProject,
			unpinProject,
			hideProject,
			unhideProject,
			refreshSummary,
			showAllProjects,
			setShowAllProjects,
		}),
		[
			summary,
			loading,
			error,
			activeProjectId,
			activeProject,
			switchingProjectId,
			workScope,
			knowledgeScope,
			setWorkScope,
			setKnowledgeScope,
			switchProject,
			pinProject,
			unpinProject,
			hideProject,
			unhideProject,
			refreshSummary,
			showAllProjects,
		],
	);

	return <HubContext.Provider value={value}>{children}</HubContext.Provider>;
}

export function useHub(): HubContextValue {
	const context = useContext(HubContext);
	if (!context) {
		throw new Error("useHub must be used within a HubProvider");
	}
	return context;
}

/** Safe accessor that returns null outside HubProvider. */
export function useHubOptional(): HubContextValue | null {
	return useContext(HubContext);
}

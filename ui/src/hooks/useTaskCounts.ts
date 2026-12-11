import { useEffect, useMemo, useRef, useState } from "react";
import { api, type TaskCounts, type TaskFilters } from "../api/client";
import { useHubOptional } from "../contexts/HubContext";
import { useSSEEvent } from "../contexts/SSEContext";

/**
 * Counts per status from the server (GET /api/tasks/counts), under the same filters as the lists but
 * without the status. Refetched shortly after any task event so the badges follow the lists.
 */
export function useTaskCounts(filters: TaskFilters, enabled = true): { counts: TaskCounts | null; refresh: () => void } {
	const hub = useHubOptional();
	const effectiveEnabled = enabled && (!hub || Boolean(hub.activeProjectId));
	const key = useMemo(() => JSON.stringify(filters), [filters]);
	const [counts, setCounts] = useState<TaskCounts | null>(null);
	const [tick, setTick] = useState(0);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: key stands for filters; tick forces a refetch
	useEffect(() => {
		if (!effectiveEnabled) {
			setCounts(null);
			return;
		}
		const ctl = new AbortController();
		api
			.getTaskCounts({ ...filters, signal: ctl.signal })
			.then(setCounts)
			.catch(() => {});
		return () => ctl.abort();
	}, [key, effectiveEnabled, tick]);

	const refresh = () => {
		if (!effectiveEnabled) return;
		if (timer.current) clearTimeout(timer.current);
		timer.current = setTimeout(() => setTick((n) => n + 1), 300);
	};
	useEffect(() => () => {
		if (timer.current) clearTimeout(timer.current);
	}, []);
	useSSEEvent("tasks:updated", refresh);
	useSSEEvent("tasks:refresh", refresh);
	useSSEEvent("tasks:lifecycle", refresh);

	return { counts, refresh };
}

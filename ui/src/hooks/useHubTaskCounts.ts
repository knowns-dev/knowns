import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hubApi, type HubTaskCountsResponse, type HubTasksParams } from "../api/client";
import { useSSEEvent } from "../contexts/SSEContext";

export type HubTaskCountsParams = Omit<HubTasksParams, "limit" | "cursor" | "sort" | "summary" | "status" | "signal">;

const SSE_DEBOUNCE_MS = 300;

/**
 * Aggregated cross-project counts & filter facets from GET /api/hub/tasks/counts.
 * Keeps header totals, column badges, assignee counts, and labels exact across 10k+ tasks
 * without downloading the full task list.
 */
export function useHubTaskCounts(
	params: HubTaskCountsParams,
	enabled = true,
	refreshTrigger = 0,
): { counts: HubTaskCountsResponse | null; loading: boolean; refresh: () => void } {
	const key = useMemo(() => JSON.stringify(params), [params]);
	const [counts, setCounts] = useState<HubTaskCountsResponse | null>(null);
	const [loading, setLoading] = useState(false);
	const [tick, setTick] = useState(0);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: key stands for params
	useEffect(() => {
		if (!enabled) {
			setCounts(null);
			setLoading(false);
			return;
		}
		const ctl = new AbortController();
		setLoading(true);
		hubApi
			.getTaskCounts({ ...params, signal: ctl.signal })
			.then((res) => {
				setCounts(res);
			})
			.catch((err) => {
				if (err instanceof DOMException && err.name === "AbortError") return;
			})
			.finally(() => {
				if (!ctl.signal.aborted) setLoading(false);
			});
		return () => ctl.abort();
	}, [key, enabled, tick, refreshTrigger]);

	const refresh = useCallback(() => {
		if (!enabled) return;
		if (timer.current) clearTimeout(timer.current);
		timer.current = setTimeout(() => {
			timer.current = null;
			setTick((n) => n + 1);
		}, SSE_DEBOUNCE_MS);
	}, [enabled]);

	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);

	useSSEEvent("tasks:updated", refresh, [refresh]);
	useSSEEvent("tasks:refresh", refresh, [refresh]);
	useSSEEvent("tasks:lifecycle", refresh, [refresh]);
	useSSEEvent("hub:refresh", refresh, [refresh]);

	return { counts, loading, refresh };
}

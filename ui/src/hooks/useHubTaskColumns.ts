import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hubApi, type HubTask, type HubTasksParams } from "../api/client";
import { useSSEEvent } from "../contexts/SSEContext";
import type { ColumnStatus } from "./useTaskColumns";

export interface HubColumnState {
	items: HubTask[];
	total: number;
	hasMore: boolean;
	status: ColumnStatus;
	error: string | null;
}

interface Internal extends HubColumnState {
	cursor?: string;
	exhausted: boolean;
}

const EMPTY: Internal = {
	items: [],
	total: 0,
	hasMore: true,
	status: "loading",
	error: null,
	exhausted: false,
};

const SSE_DEBOUNCE_MS = 350;

function hubTaskKey(task: Pick<HubTask, "projectId" | "id">): string {
	return `${task.projectId}::${task.id}`;
}

function appendUniqueHub(existing: readonly HubTask[], incoming: readonly HubTask[]): HubTask[] {
	if (existing.length === 0) return [...incoming];
	const seen = new Set(existing.map(hubTaskKey));
	const out = [...existing];
	for (const t of incoming) {
		const k = hubTaskKey(t);
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(t);
	}
	return out;
}

export type HubColumnQuery = Omit<HubTasksParams, "limit" | "cursor" | "sort" | "signal" | "summary">;

interface Options {
	keys: readonly string[];
	queryFor: (key: string) => HubColumnQuery;
	sort?: string;
	pageSize?: number;
	enabled?: boolean;
	refreshTrigger?: number;
}

export interface HubTaskColumns {
	column: (key: string) => HubColumnState;
	loadMore: (key: string) => void;
	retry: (key: string) => void;
	refresh: () => void;
	all: HubTask[];
}

/**
 * Server-paged cross-project task lists backed by GET /api/hub/tasks?summary=true&limit=...&cursor=...
 * Mirrors useTaskColumns so Board, List, and Grouped views only fetch & render what is on screen.
 */
export function useHubTaskColumns({
	keys,
	queryFor,
	sort = "updated-desc",
	pageSize = 50,
	enabled = true,
	refreshTrigger = 0,
}: Options): HubTaskColumns {
	const queryJson = useMemo(() => JSON.stringify(keys.map((k) => [k, queryFor(k)])), [keys, queryFor]);
	const restartKey = `${queryJson}|${sort}|${pageSize}|${enabled}`;
	const queryForRef = useRef(queryFor);
	queryForRef.current = queryFor;
	const sortRef = useRef(sort);
	sortRef.current = sort;

	const [state, setState] = useState<Record<string, Internal>>({});
	const stateRef = useRef(state);
	stateRef.current = state;
	const generation = useRef(0);
	const inFlight = useRef(new Set<string>());
	const headSeq = useRef(new Map<string, number>());
	const seqCounter = useRef(0);
	const controllers = useRef(new Set<AbortController>());
	const sseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const setCol = useCallback((key: string, fn: (c: Internal) => Internal) => {
		setState((prev) => ({ ...prev, [key]: fn(prev[key] ?? EMPTY) }));
	}, []);

	const fetchPage = useCallback(
		async (key: string, mode: "first" | "next" | "replace") => {
			if ((mode === "first" || mode === "next") && inFlight.current.has(key)) return;
			const gen = generation.current;
			const ctl = new AbortController();
			controllers.current.add(ctl);
			const quiet = mode === "replace";
			const seq = ++seqCounter.current;
			if (mode === "first" || mode === "replace") headSeq.current.set(key, seq);
			if (!quiet) {
				inFlight.current.add(key);
				setCol(key, (c) => ({
					...c,
					error: null,
					status: mode === "first" ? "loading" : "loadingMore",
				}));
			}
			try {
				const cursor = mode === "next" ? stateRef.current[key]?.cursor : undefined;
				const page = await hubApi.getTasks({
					...queryForRef.current(key),
					summary: true,
					sort: sortRef.current,
					limit: pageSize,
					...(cursor ? { cursor } : {}),
					signal: ctl.signal,
				});
				if (gen !== generation.current) return;
				if ((mode === "first" || mode === "replace") && headSeq.current.get(key) !== seq) return;
				setCol(key, (c) => {
					if (mode === "next") {
						return {
							...c,
							items: appendUniqueHub(c.items, page.tasks),
							total: page.total,
							cursor: page.nextCursor,
							exhausted: !page.nextCursor,
							hasMore: Boolean(page.nextCursor),
							status: "ready",
							error: null,
						};
					}
					return {
						...c,
						items: appendUniqueHub([], page.tasks),
						total: page.total,
						cursor: page.nextCursor,
						exhausted: !page.nextCursor,
						hasMore: Boolean(page.nextCursor),
						status: "ready",
						error: null,
					};
				});
			} catch (e) {
				if (e instanceof DOMException && e.name === "AbortError") return;
				if (gen !== generation.current || quiet) return;
				setCol(key, (c) => ({
					...c,
					status: "error",
					error: e instanceof Error ? e.message : "Failed to load tasks across projects",
				}));
			} finally {
				controllers.current.delete(ctl);
				if (!quiet && gen === generation.current) inFlight.current.delete(key);
			}
		},
		[pageSize, setCol],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: restartKey covers keys, queryFor, sort, pageSize, enabled
	useEffect(() => {
		generation.current += 1;
		for (const c of controllers.current) c.abort();
		controllers.current.clear();
		inFlight.current.clear();
		setState(
			Object.fromEntries(
				keys.map((k) => [k, { ...EMPTY, status: enabled ? "loading" : "ready", hasMore: enabled }]),
			),
		);
		if (!enabled) return;
		for (const k of keys) void fetchPage(k, "first");
		return () => {
			for (const c of controllers.current) c.abort();
		};
	}, [restartKey, fetchPage]);

	const refresh = useCallback(() => {
		if (!enabled) return;
		for (const k of keys) void fetchPage(k, "replace");
	}, [enabled, keys, fetchPage]);

	useEffect(() => {
		if (refreshTrigger > 0 && enabled) {
			refresh();
		}
	}, [refreshTrigger, enabled, refresh]);

	const scheduleRefresh = useCallback(() => {
		if (!enabled) return;
		if (sseTimer.current) clearTimeout(sseTimer.current);
		sseTimer.current = setTimeout(() => {
			sseTimer.current = null;
			refresh();
		}, SSE_DEBOUNCE_MS);
	}, [enabled, refresh]);

	useEffect(
		() => () => {
			if (sseTimer.current) clearTimeout(sseTimer.current);
		},
		[],
	);

	useSSEEvent("tasks:updated", scheduleRefresh, [scheduleRefresh]);
	useSSEEvent("tasks:refresh", scheduleRefresh, [scheduleRefresh]);
	useSSEEvent("tasks:lifecycle", scheduleRefresh, [scheduleRefresh]);
	useSSEEvent("hub:refresh", scheduleRefresh, [scheduleRefresh]);

	const loadMore = useCallback(
		(key: string) => {
			const c = stateRef.current[key];
			if (!enabled || !c || c.exhausted || c.status === "error" || inFlight.current.has(key)) return;
			void fetchPage(key, "next");
		},
		[enabled, fetchPage],
	);

	const retry = useCallback(
		(key: string) => {
			if (!enabled) return;
			const c = stateRef.current[key];
			void fetchPage(key, c && c.items.length > 0 && c.cursor ? "next" : "first");
		},
		[enabled, fetchPage],
	);

	const column = useCallback(
		(key: string): HubColumnState => {
			const c = state[key] ?? EMPTY;
			return {
				items: c.items,
				total: c.total,
				hasMore: enabled && !c.exhausted,
				status: c.status,
				error: c.error,
			};
		},
		[state, enabled],
	);

	const all = useMemo(() => Object.values(state).flatMap((c) => c.items), [state]);

	return { column, loadMore, retry, refresh, all };
}

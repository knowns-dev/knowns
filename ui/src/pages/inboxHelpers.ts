import type { HubKnowledgeItem, WorkerRecord } from "@/ui/api/client";
import {
	formatWorkerTitle,
	getAgentDisplayName,
	isActionableWorker,
} from "@/ui/components/organisms/workerHelpers";

export type InboxFilterTab = "all" | "approvals" | "finished" | "decisions";

export type InboxItemKind =
	| "worker_approval"
	| "worker_error"
	| "worker_done"
	| "decision_draft";

export interface InboxItem {
	id: string;
	kind: InboxItemKind;
	/** Lower number sorts higher in the Inbox list (0 = waiting_approval). */
	priority: number;
	title: string;
	summary: string;
	categoryLabel: string;
	projectId: string;
	projectName: string;
	updatedAt: string;
	/** Persisted read/dismiss key that rotates whenever item activity/state changes. */
	activityKey: string;
	worker?: WorkerRecord;
	decision?: HubKnowledgeItem;
}

export const INBOX_READ_STORAGE_KEY = "knowns.inbox.read.v1";
export const INBOX_DISMISSED_STORAGE_KEY = "knowns.inbox.dismissed.v1";
export const INBOX_STATE_CHANGED_EVENT = "knowns:inbox-state-changed";

const MAX_PERSISTED_KEYS = 250;

function parseTimeMs(iso: string | null | undefined): number {
	if (!iso) return 0;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : 0;
}

function summarizeWorker(worker: WorkerRecord): string {
	const msg = worker.statusMessage?.trim();
	if (msg) return msg;

	const parts: string[] = [];
	if (worker.taskId) {
		parts.push(worker.taskId);
	}
	if (worker.diffSummary && worker.diffSummary.filesChanged > 0) {
		const { filesChanged, insertions, deletions } = worker.diffSummary;
		parts.push(
			`${filesChanged} ${filesChanged === 1 ? "file" : "files"} +${insertions} -${deletions}`,
		);
	}
	if (worker.branch) {
		parts.push(worker.branch);
	}
	if (parts.length > 0) {
		return parts.join(" · ");
	}
	if (worker.state === "waiting_approval") {
		return `${getAgentDisplayName(worker.agent)} is waiting for input`;
	}
	if (worker.state === "error") {
		return worker.reason?.trim() || `${getAgentDisplayName(worker.agent)} exited with an error`;
	}
	return `${getAgentDisplayName(worker.agent)} completed work`;
}

function workerToInboxItem(worker: WorkerRecord): InboxItem | null {
	if (!isActionableWorker(worker)) return null;

	const updatedAt = worker.finishedAt || worker.createdAt || "";
	const id = `worker:${worker.id}`;
	const projectName = worker.projectName?.trim() || worker.projectId || "Workspace";

	let kind: InboxItemKind;
	let priority: number;
	let categoryLabel: string;

	if (worker.state === "waiting_approval") {
		kind = "worker_approval";
		priority = 0;
		categoryLabel = "Approval needed";
	} else if (worker.state === "error") {
		kind = "worker_error";
		priority = 1;
		categoryLabel = "Worker failed";
	} else {
		kind = "worker_done";
		priority = 3;
		categoryLabel = "Worker finished";
	}

	const activityKey = `${id}@${worker.state}|${worker.turn}|${updatedAt}`;

	return {
		id,
		kind,
		priority,
		title: formatWorkerTitle(worker),
		summary: summarizeWorker(worker),
		categoryLabel,
		projectId: worker.projectId,
		projectName,
		updatedAt,
		activityKey,
		worker,
	};
}

function isDraftDecision(item: HubKnowledgeItem): boolean {
	return (
		item.kind === "decision" &&
		(item.status ?? "").trim().toLowerCase() === "draft"
	);
}

function decisionToInboxItem(decision: HubKnowledgeItem): InboxItem | null {
	if (!isDraftDecision(decision)) return null;

	const id = `decision:${decision.projectId}:${decision.id}`;
	const updatedAt = decision.updatedAt || "";
	const summary =
		decision.description?.trim() || "Draft System Decision awaiting review";

	return {
		id,
		kind: "decision_draft",
		priority: 2,
		title: decision.title?.trim() || decision.id,
		summary,
		categoryLabel: "Draft decision",
		projectId: decision.projectId,
		projectName: decision.projectName?.trim() || decision.projectId || "Workspace",
		updatedAt,
		activityKey: `${id}@${updatedAt}`,
		decision,
	};
}

/**
 * Consolidates actionable workers (`waiting_approval`, `error`, `done`) and
 * draft System Decisions across all projects into a single priority-sorted list.
 *
 * Priority order:
 * 1. `waiting_approval` workers (0)
 * 2. `error` workers (1)
 * 3. `draft` System Decisions (2)
 * 4. `done` workers (3)
 * Ties break by newest `updatedAt` descending, then stable `id` order.
 */
export function buildInboxItems(
	workers: readonly WorkerRecord[],
	decisions: readonly HubKnowledgeItem[],
): InboxItem[] {
	const items: InboxItem[] = [];

	for (const worker of workers) {
		const mapped = workerToInboxItem(worker);
		if (mapped) items.push(mapped);
	}

	for (const decision of decisions) {
		const mapped = decisionToInboxItem(decision);
		if (mapped) items.push(mapped);
	}

	return items.sort((a, b) => {
		if (a.priority !== b.priority) return a.priority - b.priority;
		const timeDiff = parseTimeMs(b.updatedAt) - parseTimeMs(a.updatedAt);
		if (timeDiff !== 0) return timeDiff;
		return a.id.localeCompare(b.id);
	});
}

export function matchesInboxTab(item: Pick<InboxItem, "kind">, tab: InboxFilterTab): boolean {
	switch (tab) {
		case "all":
			return true;
		case "approvals":
			return item.kind === "worker_approval" || item.kind === "decision_draft";
		case "finished":
			return item.kind === "worker_done" || item.kind === "worker_error";
		case "decisions":
			return item.kind === "decision_draft";
	}
}

export function filterInboxItems(
	items: readonly InboxItem[],
	tab: InboxFilterTab,
	dismissedKeys?: ReadonlySet<string>,
): InboxItem[] {
	return items.filter((item) => {
		if (dismissedKeys?.has(item.activityKey)) return false;
		return matchesInboxTab(item, tab);
	});
}

export function countInboxTabs(
	items: readonly InboxItem[],
	dismissedKeys?: ReadonlySet<string>,
): Record<InboxFilterTab, number> {
	const counts: Record<InboxFilterTab, number> = {
		all: 0,
		approvals: 0,
		finished: 0,
		decisions: 0,
	};

	for (const item of items) {
		if (dismissedKeys?.has(item.activityKey)) continue;
		counts.all++;
		if (matchesInboxTab(item, "approvals")) counts.approvals++;
		if (matchesInboxTab(item, "finished")) counts.finished++;
		if (matchesInboxTab(item, "decisions")) counts.decisions++;
	}

	return counts;
}

export function countUnreadInboxItems(
	items: readonly InboxItem[],
	readKeys: ReadonlySet<string>,
	dismissedKeys?: ReadonlySet<string>,
): number {
	let count = 0;
	for (const item of items) {
		if (dismissedKeys?.has(item.activityKey)) continue;
		if (!readKeys.has(item.activityKey)) count++;
	}
	return count;
}

function resolveDefaultStorage(): Storage | null {
	if (typeof window === "undefined") return null;
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

export function loadInboxKeySet(
	storageKey: string,
	storage: Pick<Storage, "getItem"> | null = resolveDefaultStorage(),
): Set<string> {
	if (!storage) return new Set();
	try {
		const raw = storage.getItem(storageKey);
		if (!raw) return new Set();
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return new Set();
		const result = new Set<string>();
		for (const entry of parsed) {
			if (typeof entry === "string" && entry.trim() !== "") {
				result.add(entry);
			}
		}
		return result;
	} catch {
		return new Set();
	}
}

export function saveInboxKeySet(
	storageKey: string,
	keys: ReadonlySet<string>,
	storage: Pick<Storage, "setItem"> | null = resolveDefaultStorage(),
	maxEntries: number = MAX_PERSISTED_KEYS,
): void {
	if (!storage) return;
	try {
		const arr = Array.from(keys);
		const trimmed = arr.length > maxEntries ? arr.slice(arr.length - maxEntries) : arr;
		storage.setItem(storageKey, JSON.stringify(trimmed));
	} catch {
		// Ignore quota or storage access errors cleanly
	}
}

export function markInboxActivity(
	keys: ReadonlySet<string>,
	activityKey: string,
): Set<string> {
	if (keys.has(activityKey)) return new Set(keys);
	const next = new Set(keys);
	next.add(activityKey);
	return next;
}

export function unmarkInboxActivity(
	keys: ReadonlySet<string>,
	activityKey: string,
): Set<string> {
	if (!keys.has(activityKey)) return new Set(keys);
	const next = new Set(keys);
	next.delete(activityKey);
	return next;
}

export function notifyInboxStateChanged(): void {
	if (typeof window === "undefined") return;
	try {
		window.dispatchEvent(new CustomEvent(INBOX_STATE_CHANGED_EVENT));
	} catch {
		// Ignore environments without CustomEvent
	}
}

/**
 * Compact 2-character badge code for sidebar/card live worker chips.
 */
export function getAgentShortBadge(agentId: string): string {
	const normalized = agentId.trim().toLowerCase();
	switch (normalized) {
		case "claude":
			return "CL";
		case "codex":
			return "CX";
		case "agy":
		case "antigravity":
			return "AG";
		case "custom":
			return "CLI";
		default: {
			const letters = normalized.replace(/[^a-z0-9]/g, "");
			return letters.length >= 2 ? letters.slice(0, 2).toUpperCase() : "WK";
		}
	}
}

const LIVE_WORKER_SORT_RANK: Record<WorkerRecord["state"], number> = {
	waiting_approval: 0,
	running: 1,
	idle: 2,
	error: 3,
	done: 4,
};

/**
 * Orders workers for `Agents' work`: live workers needing attention first,
 * then running, idle, error, and done; newest first within each group.
 */
export function sortWorkersForDisplay(workers: readonly WorkerRecord[]): WorkerRecord[] {
	return [...workers].sort((a, b) => {
		const liveDiff = (a.rawState === "live" ? 0 : 1) - (b.rawState === "live" ? 0 : 1);
		if (liveDiff !== 0) return liveDiff;

		const rankDiff = (LIVE_WORKER_SORT_RANK[a.state] ?? 9) - (LIVE_WORKER_SORT_RANK[b.state] ?? 9);
		if (rankDiff !== 0) return rankDiff;

		const timeDiff = parseTimeMs(b.finishedAt || b.createdAt) - parseTimeMs(a.finishedAt || a.createdAt);
		if (timeDiff !== 0) return timeDiff;

		return a.id.localeCompare(b.id);
	});
}

/**
 * Finds the highest-priority live worker currently working on a given task ID
 * (optionally scoped to `projectId` when available).
 */
export function findLiveWorkerForTask(
	workers: readonly WorkerRecord[],
	taskId: string,
	projectId?: string,
): WorkerRecord | undefined {
	const needle = taskId.trim();
	if (!needle) return undefined;

	let best: WorkerRecord | undefined;
	let bestRank = Number.POSITIVE_INFINITY;

	for (const worker of workers) {
		if (worker.rawState !== "live") continue;
		if (!worker.taskId || worker.taskId.trim() !== needle) continue;
		if (projectId && worker.projectId && worker.projectId !== projectId) continue;

		const rank = LIVE_WORKER_SORT_RANK[worker.state] ?? 9;
		if (rank < bestRank) {
			best = worker;
			bestRank = rank;
		}
	}

	return best;
}

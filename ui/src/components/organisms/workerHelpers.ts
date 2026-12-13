import {
	buildWorkerPtyWsUrl,
	type WorkerAgentId,
	type WorkerAgentInfo,
	type WorkerCounts,
	type WorkerProfile,
	type WorkerPtyWsUrlOptions,
	type WorkerRecord,
	type WorkerState,
	type WorkerStatusResponse,
} from "@/ui/api/client";
import { writeClipboard } from "@/ui/lib/knowns/utils";

export { buildWorkerPtyWsUrl, type WorkerPtyWsUrlOptions };

export type WorkerStateTone = "running" | "approval" | "idle" | "done" | "error";

export interface WorkerStatePresentation {
	state: WorkerState;
	label: string;
	shortLabel: string;
	tone: WorkerStateTone;
	dotClass: string;
	badgeClass: string;
	isLive: boolean;
	needsAttention: boolean;
}

const STATE_PRESENTATIONS: Record<WorkerState, WorkerStatePresentation> = {
	running: {
		state: "running",
		label: "Working",
		shortLabel: "Working",
		tone: "running",
		dotClass: "bg-emerald-500",
		badgeClass:
			"border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/10 dark:text-emerald-300",
		isLive: true,
		needsAttention: false,
	},
	waiting_approval: {
		state: "waiting_approval",
		label: "Waiting approval",
		shortLabel: "Approval",
		tone: "approval",
		dotClass: "bg-amber-500",
		badgeClass:
			"border-amber-500/30 bg-amber-500/12 text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/12 dark:text-amber-300",
		isLive: true,
		needsAttention: true,
	},
	idle: {
		state: "idle",
		label: "Idle",
		shortLabel: "Idle",
		tone: "idle",
		dotClass: "bg-stone-400 dark:bg-stone-500",
		badgeClass:
			"border-border bg-muted/60 text-muted-foreground",
		isLive: true,
		needsAttention: false,
	},
	done: {
		state: "done",
		label: "Done",
		shortLabel: "Done",
		tone: "done",
		dotClass: "bg-sky-500",
		badgeClass:
			"border-sky-500/25 bg-sky-500/10 text-sky-700 dark:border-sky-400/25 dark:bg-sky-400/10 dark:text-sky-300",
		isLive: false,
		needsAttention: false,
	},
	error: {
		state: "error",
		label: "Error",
		shortLabel: "Error",
		tone: "error",
		dotClass: "bg-red-500",
		badgeClass:
			"border-red-500/25 bg-red-500/10 text-red-700 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300",
		isLive: false,
		needsAttention: true,
	},
};

export function getWorkerStatePresentation(state: WorkerState): WorkerStatePresentation {
	return STATE_PRESENTATIONS[state] ?? STATE_PRESENTATIONS.idle;
}

export const EMPTY_WORKER_COUNTS: WorkerCounts = {
	total: 0,
	running: 0,
	waitingApproval: 0,
	done: 0,
	error: 0,
};

/**
 * Formats the elapsed duration of a worker run in compact tabular form (e.g. `14s`, `3m 12s`, `1h 08m`).
 */
export function formatWorkerElapsed(
	createdAt: string | undefined,
	finishedAt?: string | null,
	nowMs: number = Date.now(),
): string {
	if (!createdAt) return "0s";
	const startMs = Date.parse(createdAt);
	if (!Number.isFinite(startMs)) return "0s";

	const parsedEnd = finishedAt ? Date.parse(finishedAt) : Number.NaN;
	const endMs = Number.isFinite(parsedEnd) ? parsedEnd : nowMs;
	const diffSec = Math.max(0, Math.floor((endMs - startMs) / 1000));

	if (diffSec < 60) {
		return `${diffSec}s`;
	}
	const mins = Math.floor(diffSec / 60);
	const secs = diffSec % 60;
	if (mins < 60) {
		return secs > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins}m`;
	}
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	if (hours < 24) {
		return remMins > 0 ? `${hours}h ${String(remMins).padStart(2, "0")}m` : `${hours}h`;
	}
	const days = Math.floor(hours / 24);
	const remHours = hours % 24;
	return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Formats a timestamp relative to `nowMs` (`just now`, `4m ago`, `2h ago`, `3d ago`).
 */
export function formatRelativeWorkerTime(
	iso: string | null | undefined,
	nowMs: number = Date.now(),
): string {
	if (!iso) return "";
	const ts = Date.parse(iso);
	if (!Number.isFinite(ts)) return "";
	const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
	if (diffSec < 45) return "just now";
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

export type WorkerInboxCategory = "approval" | "reply" | "finished" | "error";

export type WorkerActionabilityFields = Pick<WorkerRecord, "state"> &
	Partial<Pick<WorkerRecord, "rawState" | "turn">>;

/**
 * Returns true when a live worker has completed at least one turn and paused in `idle`
 * waiting for the user's reply or next instruction.
 */
export function isWorkerWaitingForReply(worker: WorkerActionabilityFields): boolean {
	return worker.rawState === "live" && worker.state === "idle" && (worker.turn ?? 0) > 0;
}

/**
 * Returns true when a worker should appear as an actionable item in Inbox:
 * `waiting_approval`, waiting for reply (`live` + `idle` + `turn > 0`), `done`, or `error`.
 */
export function isActionableWorker(worker: WorkerActionabilityFields): boolean {
	return (
		worker.state === "waiting_approval" ||
		isWorkerWaitingForReply(worker) ||
		worker.state === "done" ||
		worker.state === "error"
	);
}

/**
 * Classifies an actionable worker into its Inbox bucket.
 */
export function classifyWorkerInboxCategory(
	worker: WorkerActionabilityFields,
): WorkerInboxCategory | null {
	if (worker.state === "waiting_approval") return "approval";
	if (isWorkerWaitingForReply(worker)) return "reply";
	if (worker.state === "done") return "finished";
	if (worker.state === "error") return "error";
	return null;
}

export function getWorkerInboxLabel(worker: WorkerActionabilityFields): string {
	if (worker.state === "waiting_approval") return "Approval needed";
	if (isWorkerWaitingForReply(worker)) return "Waiting for reply";
	if (worker.state === "done") return "Worker finished";
	if (worker.state === "error") return "Worker failed";
	if (worker.state === "running") return "Working";
	return "Idle";
}

export function countActionableWorkers(workers: readonly WorkerActionabilityFields[]): number {
	let count = 0;
	for (const worker of workers) {
		if (isActionableWorker(worker)) count++;
	}
	return count;
}

/**
 * Determines whether the first-run Worker Onboarding dialog must be shown before launching.
 */
export function needsWorkerOnboarding(
	status: Pick<WorkerStatusResponse, "preferences"> | null | undefined,
): boolean {
	return status?.preferences?.onboardingCompleted !== true;
}

/**
 * Picks the best initial CLI agent ID from detected agents and user preferences.
 */
export function resolveDefaultWorkerAgent(
	agents: readonly WorkerAgentInfo[],
	preferredAgent?: string,
): WorkerAgentId {
	const normalizedPreferred = preferredAgent?.trim().toLowerCase();
	if (normalizedPreferred) {
		const exact = agents.find((agent) => agent.id === normalizedPreferred);
		if (exact && (exact.installed || exact.id === "custom")) {
			return exact.id;
		}
		if (
			normalizedPreferred === "claude" ||
			normalizedPreferred === "codex" ||
			normalizedPreferred === "agy" ||
			normalizedPreferred === "opencode" ||
			normalizedPreferred === "pi" ||
			normalizedPreferred === "kiro" ||
			normalizedPreferred === "grok" ||
			normalizedPreferred === "devin" ||
			normalizedPreferred === "custom"
		) {
			if (agents.length === 0) return normalizedPreferred;
		}
	}

	const firstInstalled = agents.find((agent) => agent.installed && agent.id !== "custom");
	if (firstInstalled) return firstInstalled.id;

	const fallbackKnown = agents.find((agent) => agent.id !== "custom");
	if (fallbackKnown) return fallbackKnown.id;

	return "claude";
}

const DEFAULT_AGENT_NAMES: Record<string, string> = {
	claude: "Claude Code",
	codex: "Codex",
	agy: "Antigravity",
	opencode: "OpenCode",
	pi: "Pi",
	kiro: "Kiro",
	grok: "Grok Bot",
	devin: "Devin",
	custom: "Custom CLI",
};

export function getAgentDisplayName(
	agentId: string,
	agents?: readonly WorkerAgentInfo[],
): string {
	const normalized = agentId.trim().toLowerCase();
	const found = agents?.find((agent) => agent.id === normalized);
	if (found) return found.name;
	return DEFAULT_AGENT_NAMES[normalized] ?? (agentId.trim() || "Worker");
}

export function formatWorkerTitle(
	worker: Pick<WorkerRecord, "id" | "title" | "name" | "taskId" | "specPath" | "agent">,
): string {
	const explicit = worker.title?.trim() || worker.name?.trim();
	if (explicit) return explicit;
	if (worker.taskId) return worker.taskId;
	if (worker.specPath) {
		const parts = worker.specPath.split("/").filter(Boolean);
		return parts[parts.length - 1] ?? worker.specPath;
	}
	return `${getAgentDisplayName(worker.agent)} (${worker.id.slice(0, 8)})`;
}

export function formatExecutionModeLabel(mode: "worktree" | "direct"): string {
	return mode === "worktree" ? "Worktree" : "Direct";
}

/**
 * Clipboard-safe copy helper wrapping Knowns' `writeClipboard` (async Clipboard API with
 * hidden textarea + `document.execCommand("copy")` fallback). Never throws; returns true on success.
 */
export async function copyTextSafe(
	text: string,
	writer: (value: string) => Promise<void> = writeClipboard,
): Promise<boolean> {
	if (!text) return false;
	try {
		await writer(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * Normalizes a worker profile assignee handle so it always begins with `@` and contains no whitespace.
 */
export function normalizeProfileAssignee(raw: string): string {
	const cleaned = raw.trim().replace(/^@+/, "").replace(/\s+/g, "-");
	return cleaned ? `@${cleaned}` : "";
}

/**
 * Generates a stable URL/slug-safe profile ID from a profile name or assignee.
 */
export function buildWorkerProfileId(name: string, existingIds: readonly string[] = []): string {
	const base =
		name
			.trim()
			.toLowerCase()
			.replace(/^@+/, "")
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "worker-profile";
	const taken = new Set(existingIds.map((id) => id.toLowerCase()));
	if (!taken.has(base)) return base;
	let i = 2;
	while (taken.has(`${base}-${i}`)) i++;
	return `${base}-${i}`;
}

/**
 * Returns true when a worker profile will auto-start on In Progress given global preferences.
 */
export function isProfileAutoStartEnabled(
	profile: Pick<WorkerProfile, "autoStartOnInProgress">,
	globalAutoStart?: boolean,
): boolean {
	return profile.autoStartOnInProgress !== false && globalAutoStart !== false;
}

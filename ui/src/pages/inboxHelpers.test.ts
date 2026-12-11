import { describe, expect, it } from "bun:test";
import type { HubKnowledgeItem, WorkerRecord } from "@/ui/api/client";
import {
	buildInboxItems,
	countInboxTabs,
	countUnreadInboxItems,
	filterInboxItems,
	findLiveWorkerForTask,
	getAgentShortBadge,
	INBOX_DISMISSED_STORAGE_KEY,
	INBOX_READ_STORAGE_KEY,
	loadInboxKeySet,
	markInboxActivity,
	saveInboxKeySet,
	sortWorkersForDisplay,
	unmarkInboxActivity,
} from "./inboxHelpers";

function makeWorker(overrides: Partial<WorkerRecord> & { id: string }): WorkerRecord {
	return {
		projectId: "proj-a",
		projectName: "Repo Alpha",
		agent: "claude",
		mode: "worktree",
		state: "running",
		rawState: "live",
		cwd: "/tmp/repo-a",
		command: ["claude"],
		turn: 1,
		createdAt: "2026-12-07T10:00:00.000Z",
		attachCommand: `HC_SESSION=knowns hc attach ${overrides.id}`,
		labels: { "knowns.managed": "true" },
		...overrides,
	};
}

function makeDecision(
	overrides: Partial<HubKnowledgeItem> & { id: string; title: string },
): HubKnowledgeItem {
	return {
		kind: "decision",
		status: "draft",
		tags: [],
		updatedAt: "2026-12-07T11:00:00.000Z",
		projectId: "proj-b",
		projectName: "Repo Beta",
		...overrides,
	};
}

function createMemoryStorage(): Storage {
	const store = new Map<string, string>();
	return {
		get length() {
			return store.size;
		},
		clear() {
			store.clear();
		},
		getItem(key: string) {
			return store.get(key) ?? null;
		},
		key(index: number) {
			return Array.from(store.keys())[index] ?? null;
		},
		removeItem(key: string) {
			store.delete(key);
		},
		setItem(key: string, value: string) {
			store.set(key, value);
		},
	};
}

describe("inboxHelpers consolidation and priority sorting", () => {
	it("consolidates actionable workers (including waiting-for-reply) while excluding running/fresh-idle workers and ignoring decisions", () => {
		const workers: WorkerRecord[] = [
			makeWorker({ id: "w-run", state: "running", rawState: "live", createdAt: "2026-12-07T12:00:00Z" }),
			makeWorker({ id: "w-idle", state: "idle", rawState: "live", turn: 0, createdAt: "2026-12-07T12:05:00Z" }),
			makeWorker({
				id: "w-reply",
				state: "idle",
				rawState: "live",
				turn: 2,
				title: "Paused for branch mismatch",
				statusMessage: "How would you like me to proceed?",
				createdAt: "2026-12-07T12:10:00Z",
			}),
			makeWorker({
				id: "w-reply-default",
				state: "idle",
				rawState: "live",
				turn: 1,
				taskId: "KN-200",
				createdAt: "2026-12-07T07:00:00Z",
			}),
			makeWorker({
				id: "w-done",
				state: "done",
				rawState: "finished",
				taskId: "KN-101",
				title: "Finish API client",
				createdAt: "2026-12-07T09:00:00Z",
				finishedAt: "2026-12-07T12:30:00Z",
				diffSummary: { filesChanged: 3, insertions: 48, deletions: 12, changedFiles: [] },
			}),
			makeWorker({
				id: "w-err",
				state: "error",
				rawState: "finished",
				title: "Broken build worker",
				reason: "exit code 1",
				createdAt: "2026-12-07T09:30:00Z",
				finishedAt: "2026-12-07T11:30:00Z",
			}),
			makeWorker({
				id: "w-approve-old",
				state: "waiting_approval",
				rawState: "live",
				title: "Older approval",
				statusMessage: "Allow running bun test?",
				createdAt: "2026-12-07T08:00:00Z",
			}),
			makeWorker({
				id: "w-approve-new",
				state: "waiting_approval",
				rawState: "live",
				title: "Newer approval",
				createdAt: "2026-12-07T12:15:00Z",
			}),
		];

		const decisions: HubKnowledgeItem[] = [
			makeDecision({
				id: "dec-draft",
				title: "Use isolated worker runner",
				status: "draft",
				description: "Keep worker daemon isolated per Knowns session.",
				updatedAt: "2026-12-07T12:20:00Z",
			}),
			makeDecision({
				id: "dec-accepted",
				title: "Already accepted decision",
				status: "accepted",
				updatedAt: "2026-12-07T12:25:00Z",
			}),
		];

		const items = buildInboxItems(workers, decisions);
		expect(items.map((item) => item.id)).toEqual([
			"worker:w-approve-new",
			"worker:w-reply",
			"worker:w-approve-old",
			"worker:w-reply-default",
			"worker:w-err",
			"worker:w-done",
		]);

		expect(items[0]?.categoryLabel).toBe("Approval needed");
		expect(items[1]?.kind).toBe("worker_reply");
		expect(items[1]?.categoryLabel).toBe("Waiting for reply");
		expect(items[1]?.summary).toBe("How would you like me to proceed?");
		expect(items[2]?.summary).toBe("Allow running bun test?");
		expect(items[3]?.kind).toBe("worker_reply");
		expect(items[3]?.summary).toBe("Claude Code finished its turn and is waiting for your reply");
		expect(items[4]?.summary).toBe("exit code 1");
		expect(items[5]?.summary).toContain("3 files +48 -12");
	});
});

describe("inboxHelpers filter tabs, counts, and read/dismiss persistence", () => {
	const sampleWorkers: WorkerRecord[] = [
		makeWorker({ id: "w-app", state: "waiting_approval", rawState: "live", turn: 2, createdAt: "2026-12-07T10:05:00Z" }),
		makeWorker({ id: "w-reply", state: "idle", rawState: "live", turn: 1, createdAt: "2026-12-07T10:00:00Z" }),
		makeWorker({ id: "w-err", state: "error", rawState: "finished", finishedAt: "2026-12-07T11:00:00Z" }),
		makeWorker({ id: "w-done", state: "done", rawState: "finished", finishedAt: "2026-12-07T10:30:00Z" }),
	];

	it("filters All, Approvals, and Finished tabs accurately", () => {
		const items = buildInboxItems(sampleWorkers);

		expect(filterInboxItems(items, "all").map((i) => i.id)).toEqual([
			"worker:w-app",
			"worker:w-reply",
			"worker:w-err",
			"worker:w-done",
		]);
		expect(filterInboxItems(items, "approvals").map((i) => i.id)).toEqual([
			"worker:w-app",
			"worker:w-reply",
		]);
		expect(filterInboxItems(items, "finished").map((i) => i.id)).toEqual([
			"worker:w-err",
			"worker:w-done",
		]);

		expect(countInboxTabs(items)).toEqual({
			all: 4,
			approvals: 2,
			finished: 2,
		});
	});

	it("persists read and dismissed keys and resurfaces items when activity updates", () => {
		const storage = createMemoryStorage();
		const items = buildInboxItems(sampleWorkers);
		const approvalItem = items[0]!;
		const doneItem = items[3]!;

		let readKeys = loadInboxKeySet(INBOX_READ_STORAGE_KEY, storage);
		let dismissedKeys = loadInboxKeySet(INBOX_DISMISSED_STORAGE_KEY, storage);
		expect(countUnreadInboxItems(items, readKeys, dismissedKeys)).toBe(4);

		// Mark approval read and dismiss done item
		readKeys = markInboxActivity(readKeys, approvalItem.activityKey);
		dismissedKeys = markInboxActivity(dismissedKeys, doneItem.activityKey);
		saveInboxKeySet(INBOX_READ_STORAGE_KEY, readKeys, storage);
		saveInboxKeySet(INBOX_DISMISSED_STORAGE_KEY, dismissedKeys, storage);

		const reloadedRead = loadInboxKeySet(INBOX_READ_STORAGE_KEY, storage);
		const reloadedDismissed = loadInboxKeySet(INBOX_DISMISSED_STORAGE_KEY, storage);

		expect(countUnreadInboxItems(items, reloadedRead, reloadedDismissed)).toBe(2);
		expect(filterInboxItems(items, "all", reloadedDismissed)).toHaveLength(3);
		expect(countInboxTabs(items, reloadedDismissed)).toEqual({
			all: 3,
			approvals: 2,
			finished: 1,
		});

		// Unmark read restores unread count
		const unreadAgain = unmarkInboxActivity(reloadedRead, approvalItem.activityKey);
		expect(countUnreadInboxItems(items, unreadAgain, reloadedDismissed)).toBe(3);

		// When the approval worker advances to a new turn, its activityKey changes and it resurfaces as unread
		const updatedWorkers = sampleWorkers.map((w) =>
			w.id === "w-app" ? { ...w, turn: 3 } : w,
		);
		const nextItems = buildInboxItems(updatedWorkers);
		expect(nextItems[0]?.activityKey).not.toBe(approvalItem.activityKey);
		expect(countUnreadInboxItems(nextItems, reloadedRead, reloadedDismissed)).toBe(3);
	});

	it("handles malformed or throwing storage cleanly", () => {
		const brokenStorage: Pick<Storage, "getItem" | "setItem"> = {
			getItem() {
				return "{not-json";
			},
			setItem() {
				throw new Error("QuotaExceededError");
			},
		};

		expect(loadInboxKeySet(INBOX_READ_STORAGE_KEY, brokenStorage).size).toBe(0);
		expect(() =>
			saveInboxKeySet(INBOX_READ_STORAGE_KEY, new Set(["a"]), brokenStorage),
		).not.toThrow();
	});
});

describe("inboxHelpers worker display and task lookup helpers", () => {
	it("maps agent IDs to compact badges", () => {
		expect(getAgentShortBadge("claude")).toBe("CL");
		expect(getAgentShortBadge("codex")).toBe("CX");
		expect(getAgentShortBadge("agy")).toBe("AG");
		expect(getAgentShortBadge("custom")).toBe("CLI");
		expect(getAgentShortBadge("aider")).toBe("AI");
	});

	it("sorts live workers ahead of finished workers with waiting_approval first", () => {
		const workers = [
			makeWorker({ id: "done-1", state: "done", rawState: "finished", finishedAt: "2026-12-07T12:00:00Z" }),
			makeWorker({ id: "run-1", state: "running", rawState: "live", createdAt: "2026-12-07T11:00:00Z" }),
			makeWorker({ id: "app-1", state: "waiting_approval", rawState: "live", createdAt: "2026-12-07T10:00:00Z" }),
			makeWorker({ id: "err-1", state: "error", rawState: "finished", finishedAt: "2026-12-07T11:30:00Z" }),
		];

		expect(sortWorkersForDisplay(workers).map((w) => w.id)).toEqual([
			"app-1",
			"run-1",
			"err-1",
			"done-1",
		]);
	});

	it("finds highest-priority live worker matching taskId and optional projectId", () => {
		const workers = [
			makeWorker({ id: "finished", taskId: "KN-42", projectId: "p1", state: "done", rawState: "finished" }),
			makeWorker({ id: "running", taskId: "KN-42", projectId: "p1", state: "running", rawState: "live" }),
			makeWorker({ id: "approval", taskId: "KN-42", projectId: "p1", state: "waiting_approval", rawState: "live" }),
			makeWorker({ id: "other-proj", taskId: "KN-42", projectId: "p2", state: "running", rawState: "live" }),
		];

		expect(findLiveWorkerForTask(workers, "KN-42", "p1")?.id).toBe("approval");
		expect(findLiveWorkerForTask(workers, "KN-42", "p2")?.id).toBe("other-proj");
		expect(findLiveWorkerForTask(workers, "KN-999")).toBeUndefined();
	});
});

import { describe, expect, it } from "bun:test";
import type { WorkerAgentInfo, WorkerRecord } from "@/ui/api/client";
import {
	buildWorkerProfileId,
	buildWorkerPtyWsUrl,
	classifyWorkerInboxCategory,
	copyTextSafe,
	countActionableWorkers,
	formatExecutionModeLabel,
	formatRelativeWorkerTime,
	formatWorkerElapsed,
	formatWorkerTitle,
	getAgentDisplayName,
	getWorkerInboxLabel,
	getWorkerStatePresentation,
	isActionableWorker,
	isProfileAutoStartEnabled,
	isWorkerWaitingForReply,
	needsWorkerOnboarding,
	normalizeProfileAssignee,
	resolveDefaultWorkerAgent,
} from "./workerHelpers";

function makeAgent(overrides: Partial<WorkerAgentInfo> & { id: WorkerAgentInfo["id"] }): WorkerAgentInfo {
	return {
		name: overrides.id,
		command: overrides.id,
		installed: false,
		description: "",
		defaultArgs: [],
		...overrides,
	};
}

function makeWorker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
	return {
		id: "wrk-12345678",
		projectId: "proj-1",
		agent: "claude",
		mode: "worktree",
		state: "running",
		rawState: "live",
		cwd: "/tmp/repo",
		command: ["claude"],
		turn: 1,
		createdAt: "2026-12-07T10:00:00.000Z",
		attachCommand: "HC_SESSION=knowns-v0.1.20 hc attach wrk-12345678",
		labels: { "knowns.managed": "true" },
		...overrides,
	};
}

describe("workerHelpers state presentations", () => {
	it("returns distinct labels, tones, and live flags for all worker states", () => {
		const running = getWorkerStatePresentation("running");
		expect(running.label).toBe("Working");
		expect(running.tone).toBe("running");
		expect(running.isLive).toBe(true);
		expect(running.needsAttention).toBe(false);

		const approval = getWorkerStatePresentation("waiting_approval");
		expect(approval.label).toBe("Waiting approval");
		expect(approval.tone).toBe("approval");
		expect(approval.isLive).toBe(true);
		expect(approval.needsAttention).toBe(true);

		const idle = getWorkerStatePresentation("idle");
		expect(idle.label).toBe("Idle");
		expect(idle.tone).toBe("idle");
		expect(idle.isLive).toBe(true);

		const done = getWorkerStatePresentation("done");
		expect(done.label).toBe("Done");
		expect(done.tone).toBe("done");
		expect(done.isLive).toBe(false);

		const error = getWorkerStatePresentation("error");
		expect(error.label).toBe("Error");
		expect(error.tone).toBe("error");
		expect(error.isLive).toBe(false);
		expect(error.needsAttention).toBe(true);
	});
});

describe("workerHelpers elapsed & relative time formatting", () => {
	const base = Date.parse("2026-12-07T10:00:00.000Z");

	it("formats seconds, minutes, hours, and days cleanly", () => {
		expect(formatWorkerElapsed("2026-12-07T10:00:00.000Z", null, base + 9_000)).toBe("9s");
		expect(formatWorkerElapsed("2026-12-07T10:00:00.000Z", null, base + 125_000)).toBe("2m 05s");
		expect(formatWorkerElapsed("2026-12-07T10:00:00.000Z", null, base + 180_000)).toBe("3m");
		expect(formatWorkerElapsed("2026-12-07T10:00:00.000Z", null, base + 4_080_000)).toBe("1h 08m");
		expect(formatWorkerElapsed("2026-12-07T10:00:00.000Z", null, base + 93_600_000)).toBe("1d 2h");
	});

	it("uses finishedAt when present instead of current wall-clock time", () => {
		const elapsed = formatWorkerElapsed(
			"2026-12-07T10:00:00.000Z",
			"2026-12-07T10:04:30.000Z",
			base + 3_600_000,
		);
		expect(elapsed).toBe("4m 30s");
	});

	it("clamps negative or invalid timestamps safely", () => {
		expect(formatWorkerElapsed("not-a-date", null, base)).toBe("0s");
		expect(formatWorkerElapsed("2026-12-07T10:05:00.000Z", null, base)).toBe("0s");
	});

	it("formats relative timestamps concisely", () => {
		expect(formatRelativeWorkerTime("2026-12-07T10:00:00.000Z", base + 20_000)).toBe("just now");
		expect(formatRelativeWorkerTime("2026-12-07T10:00:00.000Z", base + 300_000)).toBe("5m ago");
		expect(formatRelativeWorkerTime("2026-12-07T10:00:00.000Z", base + 7_200_000)).toBe("2h ago");
		expect(formatRelativeWorkerTime("2026-12-07T10:00:00.000Z", base + 172_800_000)).toBe("2d ago");
		expect(formatRelativeWorkerTime(undefined, base)).toBe("");
	});
});

describe("workerHelpers inbox classification", () => {
	it("detects live idle workers with turn > 0 as waiting for reply", () => {
		expect(isWorkerWaitingForReply({ state: "idle", rawState: "live", turn: 1 })).toBe(true);
		expect(isWorkerWaitingForReply({ state: "idle", rawState: "live", turn: 3 })).toBe(true);
		expect(isWorkerWaitingForReply({ state: "idle", rawState: "live", turn: 0 })).toBe(false);
		expect(isWorkerWaitingForReply({ state: "idle", rawState: "finished", turn: 2 })).toBe(false);
		expect(isWorkerWaitingForReply({ state: "running", rawState: "live", turn: 2 })).toBe(false);
		expect(isWorkerWaitingForReply({ state: "waiting_approval", rawState: "live", turn: 2 })).toBe(false);
		expect(isWorkerWaitingForReply({ state: "idle" })).toBe(false);
	});

	it("identifies actionable worker states for Inbox", () => {
		expect(isActionableWorker({ state: "waiting_approval" })).toBe(true);
		expect(isActionableWorker({ state: "idle", rawState: "live", turn: 1 })).toBe(true);
		expect(isActionableWorker({ state: "done" })).toBe(true);
		expect(isActionableWorker({ state: "error" })).toBe(true);
		expect(isActionableWorker({ state: "running" })).toBe(false);
		expect(isActionableWorker({ state: "idle" })).toBe(false);
		expect(isActionableWorker({ state: "idle", rawState: "live", turn: 0 })).toBe(false);
		expect(isActionableWorker({ state: "idle", rawState: "finished", turn: 2 })).toBe(false);
	});

	it("maps actionable states to categories and labels", () => {
		expect(classifyWorkerInboxCategory({ state: "waiting_approval" })).toBe("approval");
		expect(classifyWorkerInboxCategory({ state: "idle", rawState: "live", turn: 1 })).toBe("reply");
		expect(classifyWorkerInboxCategory({ state: "done" })).toBe("finished");
		expect(classifyWorkerInboxCategory({ state: "error" })).toBe("error");
		expect(classifyWorkerInboxCategory({ state: "running" })).toBeNull();
		expect(classifyWorkerInboxCategory({ state: "idle", rawState: "live", turn: 0 })).toBeNull();

		expect(getWorkerInboxLabel({ state: "waiting_approval" })).toBe("Approval needed");
		expect(getWorkerInboxLabel({ state: "idle", rawState: "live", turn: 1 })).toBe("Waiting for reply");
		expect(getWorkerInboxLabel({ state: "done" })).toBe("Worker finished");
		expect(getWorkerInboxLabel({ state: "error" })).toBe("Worker failed");
		expect(getWorkerInboxLabel({ state: "idle", rawState: "live", turn: 0 })).toBe("Idle");
	});

	it("counts actionable workers across a mixed list", () => {
		const list = [
			makeWorker({ id: "1", state: "running" }),
			makeWorker({ id: "2", state: "waiting_approval" }),
			makeWorker({ id: "3", state: "done" }),
			makeWorker({ id: "4", state: "error" }),
			makeWorker({ id: "5", state: "idle", rawState: "live", turn: 1 }),
			makeWorker({ id: "6", state: "idle", rawState: "live", turn: 0 }),
		];
		expect(countActionableWorkers(list)).toBe(4);
	});
});

describe("workerHelpers onboarding, agent selection, and labels", () => {
	it("checks onboarding completion flag safely", () => {
		expect(needsWorkerOnboarding(null)).toBe(true);
		expect(
			needsWorkerOnboarding({
				preferences: { onboardingCompleted: false, defaultExecutionMode: "worktree" },
			}),
		).toBe(true);
		expect(
			needsWorkerOnboarding({
				preferences: { onboardingCompleted: true, defaultExecutionMode: "direct" },
			}),
		).toBe(false);
	});

	it("resolves preferred installed agent, falling back to first installed non-custom agent", () => {
		const agents = [
			makeAgent({ id: "claude", name: "Claude Code", installed: false }),
			makeAgent({ id: "codex", name: "Codex", installed: true }),
			makeAgent({ id: "agy", name: "Antigravity", installed: true }),
			makeAgent({ id: "custom", name: "Custom CLI", installed: true }),
		];
		expect(resolveDefaultWorkerAgent(agents, "agy")).toBe("agy");
		expect(resolveDefaultWorkerAgent(agents, "claude")).toBe("codex");
		expect(resolveDefaultWorkerAgent(agents)).toBe("codex");
		expect(resolveDefaultWorkerAgent(agents, "custom")).toBe("custom");
	});

	it("formats agent display names, titles, and execution mode labels", () => {
		const agents = [makeAgent({ id: "codex", name: "OpenAI Codex", installed: true })];
		expect(getAgentDisplayName("codex", agents)).toBe("OpenAI Codex");
		expect(getAgentDisplayName("claude")).toBe("Claude Code");
		expect(formatExecutionModeLabel("worktree")).toBe("Worktree");
		expect(formatExecutionModeLabel("direct")).toBe("Direct");

		expect(formatWorkerTitle(makeWorker({ title: "Fix auth", taskId: "KN-1" }))).toBe("Fix auth");
		expect(formatWorkerTitle(makeWorker({ title: undefined, name: undefined, taskId: "KN-1" }))).toBe("KN-1");
		expect(
			formatWorkerTitle(makeWorker({ title: undefined, name: undefined, taskId: undefined, specPath: "specs/my-spec" })),
		).toBe("my-spec");
		expect(
			formatWorkerTitle(makeWorker({ id: "abcdef123456", title: undefined, name: undefined, taskId: undefined })),
		).toBe("Claude Code (abcdef12)");
	});
});

describe("workerHelpers WebSocket URL builder", () => {
	it("converts http and https base URLs to ws and wss with dimensions and token", () => {
		expect(
			buildWorkerPtyWsUrl("wrk-42", {
				baseUrl: "http://127.0.0.1:6420",
				cols: 120,
				rows: 36,
				token: "secret-tok",
			}),
		).toBe("ws://127.0.0.1:6420/api/workers/wrk-42/pty?cols=120&rows=36&token=secret-tok");

		expect(
			buildWorkerPtyWsUrl("wrk/special id", {
				baseUrl: "https://knowns.example.com/",
				cols: 80.7,
				rows: 24.2,
				history: 200,
				token: "",
			}),
		).toBe("wss://knowns.example.com/api/workers/wrk%2Fspecial%20id/pty?cols=80&rows=24&history=200");
	});

	it("preserves existing ws and wss protocols and omits invalid dimensions", () => {
		expect(
			buildWorkerPtyWsUrl("wrk-1", {
				baseUrl: "ws://localhost:6420/",
				cols: 0,
				rows: -5,
				token: "",
			}),
		).toBe("ws://localhost:6420/api/workers/wrk-1/pty");
	});
});

describe("workerHelpers copyTextSafe", () => {
	it("returns true when the clipboard writer succeeds and false when it rejects or text is empty", async () => {
		let written = "";
		const ok = await copyTextSafe("HC_SESSION=knowns hc attach 1", async (val) => {
			written = val;
		});
		expect(ok).toBe(true);
		expect(written).toBe("HC_SESSION=knowns hc attach 1");

		const failed = await copyTextSafe("hello", async () => {
			throw new Error("blocked");
		});
		expect(failed).toBe(false);

		const empty = await copyTextSafe("", async () => {
			throw new Error("should not be called");
		});
		expect(empty).toBe(false);
	});
});

describe("workerHelpers profile helpers", () => {
	it("normalizes assignee handles with leading @ and no whitespace", () => {
		expect(normalizeProfileAssignee("antigravity")).toBe("@antigravity");
		expect(normalizeProfileAssignee("@@claude code")).toBe("@claude-code");
		expect(normalizeProfileAssignee("   ")).toBe("");
	});

	it("builds unique slug-safe profile IDs", () => {
		expect(buildWorkerProfileId("Antigravity (UI Polish)")).toBe("antigravity-ui-polish");
		expect(buildWorkerProfileId("Antigravity (UI Polish)", ["antigravity-ui-polish"])).toBe(
			"antigravity-ui-polish-2",
		);
		expect(buildWorkerProfileId("   ")).toBe("worker-profile");
	});

	it("evaluates effective auto-start state from profile and global flags", () => {
		expect(isProfileAutoStartEnabled({}, undefined)).toBe(true);
		expect(isProfileAutoStartEnabled({ autoStartOnInProgress: true }, true)).toBe(true);
		expect(isProfileAutoStartEnabled({ autoStartOnInProgress: false }, true)).toBe(false);
		expect(isProfileAutoStartEnabled({ autoStartOnInProgress: true }, false)).toBe(false);
	});
});

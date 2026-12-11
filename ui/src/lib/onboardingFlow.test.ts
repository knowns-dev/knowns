import { afterEach, describe, expect, test } from "bun:test";
import {
	integrationsApi,
	workspaceApi,
	WorkspaceInitError,
	type IntegrationInfo,
	type WorkspaceProject,
} from "@/ui/api/client";
import {
	buildTrayRecentProjects,
	checkBlockedSystemFolder,
	extractFolderName,
	formatFriendlyIntegrationError,
	isNotInitializedSwitchError,
	isOptionalRuntimeService,
	sortIntegrations,
} from "./onboardingFlow";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function mockFetchOnce(status: number, body: unknown) {
	globalThis.fetch = (async () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		})) as unknown as typeof fetch;
}

describe("onboardingFlow helpers", () => {
	test("sorts connected then ready then not_installed tools while keeping priority order", () => {
		const tools: IntegrationInfo[] = [
			{
				id: "windsurf",
				name: "Windsurf",
				description: "Windsurf IDE",
				installed: false,
				connected: false,
				status: "not_installed",
				configPath: "~/.codeium/windsurf/mcp_config.json",
				needsRestart: true,
			},
			{
				id: "cursor",
				name: "Cursor",
				description: "Cursor IDE",
				installed: true,
				connected: false,
				status: "ready",
				configPath: "~/.cursor/mcp.json",
				needsRestart: true,
			},
			{
				id: "claude-code",
				name: "Claude Code",
				description: "Anthropic CLI",
				installed: true,
				connected: true,
				status: "connected",
				configPath: "~/.claude.json",
				needsRestart: false,
			},
			{
				id: "claude-desktop",
				name: "Claude Desktop",
				description: "Claude app",
				installed: true,
				connected: false,
				status: "ready",
				configPath: "~/Library/Application Support/Claude/claude_desktop_config.json",
				needsRestart: true,
			},
		];

		expect(sortIntegrations(tools).map((t) => t.id)).toEqual([
			"claude-code",
			"cursor",
			"claude-desktop",
			"windsurf",
		]);
	});

	test("formats malformed JSON and permission errors cleanly with no stack traces", () => {
		const malformed = formatFriendlyIntegrationError(
			new Error("Malformed JSON in Cursor config\n    at parseJson (foo.ts:12)"),
			"Cursor",
		);
		expect(malformed).toContain("invalid JSON");
		expect(malformed).toContain("Cursor");
		expect(malformed).not.toContain("foo.ts");
		expect(malformed).not.toContain("—");

		const denied = formatFriendlyIntegrationError(new Error("EACCES: permission denied"), "Claude Desktop");
		expect(denied).toContain("permission");
		expect(denied).toContain("Claude Desktop");
	});

	test("blocks system and top-level personal folders while allowing dedicated project subfolders", () => {
		for (const blocked of [
			"/",
			"~",
			"~/Desktop",
			"~/Downloads",
			"~/Documents",
			"/Users/alice",
			"/Users/alice/Desktop",
			"/Applications",
			"/System/Library",
			"C:\\",
			"C:\\Windows",
			"C:\\Program Files",
			"C:\\Users\\alice",
			"C:\\Users\\alice\\Downloads",
		]) {
			const res = checkBlockedSystemFolder(blocked);
			expect(res.blocked).toBe(true);
			expect(res.message).toBeTruthy();
		}

		for (const allowed of [
			"/Users/alice/Projects/my-saas",
			"/Users/alice/Desktop/my-app",
			"/tmp/test-project",
			"C:\\Users\\alice\\Projects\\my-app",
			"D:\\code\\knowns-demo",
		]) {
			expect(checkBlockedSystemFolder(allowed).blocked).toBe(false);
		}
	});

	test("extracts folder names across POSIX and Windows paths", () => {
		expect(extractFolderName("/Users/alice/Projects/my-saas/")).toBe("my-saas");
		expect(extractFolderName("C:\\Users\\alice\\Projects\\demo\\")).toBe("demo");
	});

	test("detects uninitialized folder switch errors", () => {
		expect(isNotInitializedSwitchError(new Error("no .knowns/ directory at /Users/alice/my-app"))).toBe(true);
		expect(isNotInitializedSwitchError(new Error("network failed"))).toBe(false);
	});

	test("identifies optional runtime services suppressed in Simple Mode", () => {
		expect(isOptionalRuntimeService("Ollama")).toBe(true);
		expect(isOptionalRuntimeService("Qdrant vector store")).toBe(true);
		expect(isOptionalRuntimeService("Docker daemon")).toBe(true);
		expect(isOptionalRuntimeService("TypeScript LSP")).toBe(true);
		expect(isOptionalRuntimeService("HTTP API")).toBe(false);
	});

	test("builds up to 5 tray recent projects with active project first", () => {
		const projects: WorkspaceProject[] = [
			{ id: "1", name: "Oldest", path: "/p/1", lastUsed: "2026-01-01T00:00:00Z" },
			{ id: "2", name: "Active", path: "/p/2", lastUsed: "2026-01-02T00:00:00Z" },
			{ id: "3", name: "Newest", path: "/p/3", lastUsed: "2026-01-06T00:00:00Z" },
			{ id: "4", name: "Fourth", path: "/p/4", lastUsed: "2026-01-05T00:00:00Z" },
			{ id: "5", name: "Fifth", path: "/p/5", lastUsed: "2026-01-04T00:00:00Z" },
			{ id: "6", name: "Sixth", path: "/p/6", lastUsed: "2026-01-03T00:00:00Z" },
		];

		const tray = buildTrayRecentProjects(projects, "/p/2");
		expect(tray).toHaveLength(5);
		expect(tray[0]).toEqual({ id: "2", name: "Active", path: "/p/2", active: true });
		expect(tray[1]?.id).toBe("3");
		expect(tray.some((p) => p.id === "1")).toBe(false);
	});
});

describe("API client desktop endpoints", () => {
	test("workspaceApi.init preserves structured BLOCKED_SYSTEM_DIRECTORY error", async () => {
		mockFetchOnce(400, {
			error: "blocked",
			code: "BLOCKED_SYSTEM_DIRECTORY",
			message: "This folder (your Desktop folder) cannot be initialized.",
		});

		try {
			await workspaceApi.init("/Users/alice/Desktop");
			expect.unreachable("Expected WorkspaceInitError");
		} catch (err) {
			expect(err).toBeInstanceOf(WorkspaceInitError);
			const initErr = err as WorkspaceInitError;
			expect(initErr.code).toBe("BLOCKED_SYSTEM_DIRECTORY");
			expect(initErr.status).toBe(400);
			expect(initErr.message).toContain("Desktop");
		}
	});

	test("workspaceApi.init returns initialized project payload", async () => {
		mockFetchOnce(200, {
			ok: true,
			alreadyInitialized: false,
			project: { id: "p-1", name: "my-saas", path: "/Users/alice/Projects/my-saas", lastUsed: "2026-12-07T00:00:00Z" },
		});

		const res = await workspaceApi.init("/Users/alice/Projects/my-saas");
		expect(res.ok).toBe(true);
		expect(res.alreadyInitialized).toBe(false);
		expect(res.project.name).toBe("my-saas");
	});

	test("workspaceApi.init supports both legacy string name and structured WorkspaceInitOptions", async () => {
		let capturedBody: Record<string, unknown> | null = null;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					ok: true,
					alreadyInitialized: false,
					project: { id: "p-2", name: "My App", path: "/Users/alice/Projects/my-app", lastUsed: "2026-12-11T00:00:00Z" },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		await workspaceApi.init("/Users/alice/Projects/my-app", "Legacy Name");
		expect(capturedBody).toEqual({
			path: "/Users/alice/Projects/my-app",
			name: "Legacy Name",
		});

		await workspaceApi.init("/Users/alice/Projects/my-app", {
			name: "My App",
			gitTrackingMode: "git-ignored",
			taskPrefix: "APP",
			syncAgentFiles: true,
			createIfMissing: true,
			initGit: true,
		});
		expect(capturedBody).toEqual({
			path: "/Users/alice/Projects/my-app",
			name: "My App",
			gitTrackingMode: "git-ignored",
			taskPrefix: "APP",
			syncAgentFiles: true,
			createIfMissing: true,
			initGit: true,
		});
	});

	test("integrationsApi lists, connects, and disconnects tools", async () => {
		const cursorReady: IntegrationInfo = {
			id: "cursor",
			name: "Cursor",
			description: "AI code editor",
			installed: true,
			connected: false,
			status: "ready",
			configPath: "~/.cursor/mcp.json",
			needsRestart: true,
			restartHint: "Restart Cursor to activate Knowns.",
		};

		mockFetchOnce(200, { integrations: [cursorReady], syncedBinaryPath: "/Users/alice/.knowns/bin/knowns" });
		const listed = await integrationsApi.list();
		expect(listed.integrations).toHaveLength(1);
		expect(listed.syncedBinaryPath).toBe("/Users/alice/.knowns/bin/knowns");

		mockFetchOnce(200, {
			ok: true,
			integration: { ...cursorReady, connected: true, status: "connected" },
			restartHint: "Restart Cursor to activate Knowns.",
		});
		const connected = await integrationsApi.connect("cursor");
		expect(connected.ok).toBe(true);
		expect(connected.integration.connected).toBe(true);
		expect(connected.restartHint).toContain("Restart Cursor");

		mockFetchOnce(200, {
			ok: true,
			integration: { ...cursorReady, connected: false, status: "ready" },
		});
		const disconnected = await integrationsApi.disconnect("cursor");
		expect(disconnected.ok).toBe(true);
		expect(disconnected.integration.connected).toBe(false);
	});
});

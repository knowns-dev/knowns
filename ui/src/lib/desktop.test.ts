import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	checkForUpdates,
	getDesktopInfo,
	getDesktopSettings,
	hasTauriIpc,
	isDesktopApp,
	listenSwitchProject,
	openExternalUrl,
	openLogsFolder,
	pickProjectFolder,
	restartMcpSessions,
	setDesktopAppOverride,
	setHealthDesktopMode,
	updateDesktopSettings,
	updateRecentProjects,
	updateTrayStatus,
} from "./desktop";

interface MockWindow {
	__TAURI_INTERNALS__?: {
		invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
		transformCallback?: (cb?: (event: unknown) => void) => number;
		unregisterCallback?: (id: number) => void;
	};
	__TAURI__?: {
		event?: {
			listen: (event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>;
		};
	};
	open?: (url: string, target?: string, features?: string) => void;
}

const originalWindow = (globalThis as { window?: unknown }).window;

function installWindow(mock: MockWindow) {
	(globalThis as { window?: unknown }).window = mock;
}

beforeEach(() => {
	setDesktopAppOverride(null);
	setHealthDesktopMode(false);
	installWindow({});
});

afterEach(() => {
	setDesktopAppOverride(null);
	setHealthDesktopMode(false);
	if (originalWindow === undefined) {
		delete (globalThis as { window?: unknown }).window;
	} else {
		(globalThis as { window?: unknown }).window = originalWindow;
	}
});

describe("desktop bridge in browser mode", () => {
	test("reports browser mode and safely no-ops Tauri commands", async () => {
		const opened: Array<[string, string | undefined, string | undefined]> = [];
		installWindow({
			open: (url, target, features) => {
				opened.push([url, target, features]);
			},
		});

		expect(isDesktopApp()).toBe(false);
		expect(hasTauriIpc()).toBe(false);
		expect(await getDesktopInfo()).toBeNull();
		expect(await pickProjectFolder()).toBeNull();
		expect(await checkForUpdates()).toEqual({ hasUpdate: false, currentVersion: "" });
		await updateRecentProjects([{ id: "p1", name: "App", path: "/tmp/app" }]);

		await openExternalUrl("https://knowns.sh");
		expect(opened).toEqual([["https://knowns.sh", "_blank", "noopener,noreferrer"]]);

		const unlisten = await listenSwitchProject(() => {});
		expect(typeof unlisten).toBe("function");
		unlisten();
	});

	test("supports /api/health desktopMode fallback and explicit override", () => {
		expect(isDesktopApp()).toBe(false);
		setHealthDesktopMode(true);
		expect(isDesktopApp()).toBe(true);
		expect(hasTauriIpc()).toBe(false);

		setDesktopAppOverride(false);
		expect(isDesktopApp()).toBe(false);

		setDesktopAppOverride(true);
		expect(isDesktopApp()).toBe(true);
	});
});

describe("desktop bridge with mocked Tauri v2 internals", () => {
	test("invokes native commands and caps recent projects to 5", async () => {
		const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
		installWindow({
			__TAURI_INTERNALS__: {
				invoke: async (cmd, args) => {
					calls.push({ cmd, args });
					if (cmd === "get_desktop_info") {
						return {
							serverUrl: "http://127.0.0.1:51234",
							syncedBinaryPath: "/Users/dev/.knowns/bin/knowns",
							appVersion: "0.14.0",
							platform: "macos",
						};
					}
					if (cmd === "pick_project_folder") {
						return "/Users/dev/Projects/my-saas";
					}
					if (cmd === "check_for_updates") {
						return {
							hasUpdate: true,
							currentVersion: "0.14.0",
							latestVersion: "0.15.0",
							releaseUrl: "https://github.com/knowns-dev/knowns/releases/tag/v0.15.0",
						};
					}
					return null;
				},
			},
		});

		expect(isDesktopApp()).toBe(true);
		expect(hasTauriIpc()).toBe(true);

		const info = await getDesktopInfo();
		expect(info?.syncedBinaryPath).toBe("/Users/dev/.knowns/bin/knowns");

		const folder = await pickProjectFolder();
		expect(folder).toBe("/Users/dev/Projects/my-saas");

		await updateRecentProjects([
			{ id: "1", name: "One", path: "/p/1", active: true },
			{ id: "2", name: "Two", path: "/p/2" },
			{ id: "3", name: "Three", path: "/p/3" },
			{ id: "4", name: "Four", path: "/p/4" },
			{ id: "5", name: "Five", path: "/p/5" },
			{ id: "6", name: "Six", path: "/p/6" },
		]);

		const recentCall = calls.find((c) => c.cmd === "update_recent_projects");
		expect(recentCall).toBeDefined();
		const sentProjects = (recentCall?.args?.projects as Array<{ id: string }>) ?? [];
		expect(sentProjects).toHaveLength(5);
		expect(sentProjects.map((p) => p.id)).toEqual(["1", "2", "3", "4", "5"]);

		const update = await checkForUpdates();
		expect(update).toEqual({
			hasUpdate: true,
			currentVersion: "0.14.0",
			latestVersion: "0.15.0",
			releaseUrl: "https://github.com/knowns-dev/knowns/releases/tag/v0.15.0",
		});

		await openExternalUrl("https://github.com/knowns-dev/knowns/releases");
		expect(calls.some((c) => c.cmd === "open_external_url")).toBe(true);
	});

	test("falls back silently when check_for_updates fails offline", async () => {
		installWindow({
			__TAURI_INTERNALS__: {
				invoke: async () => {
					throw new Error("network unreachable");
				},
			},
		});

		expect(await checkForUpdates()).toEqual({ hasUpdate: false, currentVersion: "" });
		expect(await pickProjectFolder()).toBeNull();
		expect(await getDesktopInfo()).toBeNull();
	});

	test("subscribes and unsubscribes to knowns:switch-project events via Tauri internals", async () => {
		const callbacks = new Map<number, (event: unknown) => void>();
		let nextCallbackId = 1;
		const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

		installWindow({
			__TAURI_INTERNALS__: {
				transformCallback: (cb) => {
					const id = nextCallbackId++;
					if (cb) callbacks.set(id, cb);
					return id;
				},
				unregisterCallback: (id) => {
					callbacks.delete(id);
				},
				invoke: async (cmd, args) => {
					calls.push({ cmd, args });
					if (cmd === "plugin:event|listen") return 42;
					return null;
				},
			},
		});

		const received: Array<{ id: string; path: string }> = [];
		const unlisten = await listenSwitchProject((payload) => {
			received.push(payload);
		});

		expect(calls[0]?.cmd).toBe("plugin:event|listen");
		expect(calls[0]?.args?.event).toBe("knowns:switch-project");

		const handlerId = calls[0]?.args?.handler as number;
		callbacks.get(handlerId)?.({ payload: { id: "proj-2", path: "/Users/dev/app-2" } });
		expect(received).toEqual([{ id: "proj-2", path: "/Users/dev/app-2" }]);

		unlisten();
		expect(calls.some((c) => c.cmd === "plugin:event|unlisten" && c.args?.eventId === 42)).toBe(true);
		expect(callbacks.has(handlerId)).toBe(false);
	});

	test("reads/updates desktop settings, syncs tray status, restarts MCP, and normalizes rich update payloads", async () => {
		const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
		installWindow({
			__TAURI_INTERNALS__: {
				invoke: async (cmd, args) => {
					calls.push({ cmd, args });
					if (cmd === "get_desktop_settings") {
						return {
							closeToTray: true,
							startMinimized: false,
							autoCheckUpdates: true,
							skippedVersion: "0.37.1",
							openAtLogin: true,
						};
					}
					if (cmd === "update_desktop_settings") {
						return {
							closeToTray: false,
							startMinimized: true,
							autoCheckUpdates: true,
							skippedVersion: null,
							openAtLogin: true,
						};
					}
					if (cmd === "open_logs_folder") return "/Users/dev/.knowns/logs";
					if (cmd === "restart_mcp_sessions") return { stopped: [1234], stillRunning: [] };
					if (cmd === "check_for_updates") {
						return {
							hasUpdate: true,
							currentVersion: "0.37.2",
							latestVersion: "0.38.0",
							releaseUrl: "https://github.com/knowns-dev/knowns/releases/tag/v0.38.0",
							releaseNotes: "## Highlights\n- In-app updater",
							assetName: "Knowns_0.38.0_aarch64.dmg",
							assetUrl: "https://github.com/knowns-dev/knowns/releases/download/v0.38.0/Knowns_0.38.0_aarch64.dmg",
							checksumUrl: "https://github.com/knowns-dev/knowns/releases/download/v0.38.0/Knowns_0.38.0_aarch64.dmg.sha256",
							canAutoInstall: true,
						};
					}
					return null;
				},
			},
		});

		const initial = await getDesktopSettings();
		expect(initial.openAtLogin).toBe(true);
		expect(initial.skippedVersion).toBe("0.37.1");

		const updated = await updateDesktopSettings({ closeToTray: false, startMinimized: true, skippedVersion: null });
		expect(updated.closeToTray).toBe(false);
		expect(updated.startMinimized).toBe(true);
		expect(updated.skippedVersion).toBeNull();

		await updateTrayStatus({ runningWorkers: 2, attentionWorkers: 1, activeProject: "Knowns" });
		const trayCall = calls.find((c) => c.cmd === "update_tray_status");
		expect(trayCall?.args).toEqual({
			status: { runningWorkers: 2, attentionWorkers: 1, activeProject: "Knowns" },
		});

		expect(await openLogsFolder()).toBe("/Users/dev/.knowns/logs");
		expect(await restartMcpSessions()).toEqual({ stopped: [1234], stillRunning: [] });

		const release = await checkForUpdates();
		expect(release.canAutoInstall).toBe(true);
		expect(release.assetName).toBe("Knowns_0.38.0_aarch64.dmg");
		expect(release.releaseNotes).toContain("In-app updater");
	});
});

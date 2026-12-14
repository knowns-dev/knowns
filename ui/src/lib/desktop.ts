export interface DesktopInfo {
	serverUrl: string;
	syncedBinaryPath: string;
	appVersion: string;
	platform: string;
	herdrCoreAvailable?: boolean;
	herdrCoreVersion?: string;
	cliSyncStatus?: string;
	logsDir?: string;
}

export interface DesktopSettings {
	closeToTray: boolean;
	startMinimized: boolean;
	autoCheckUpdates: boolean;
	skippedVersion?: string | null;
	openAtLogin: boolean;
}

export interface DesktopSettingsPatch {
	closeToTray?: boolean;
	startMinimized?: boolean;
	autoCheckUpdates?: boolean;
	skippedVersion?: string | null;
	openAtLogin?: boolean;
}

export interface TrayRuntimeStatus {
	runningWorkers: number;
	attentionWorkers: number;
	activeProject?: string | null;
}

export interface RecentProjectPayload {
	id: string;
	name: string;
	path: string;
	active?: boolean;
}

export interface UpdateCheckResult {
	hasUpdate: boolean;
	currentVersion: string;
	latestVersion?: string;
	releaseUrl?: string;
	releaseNotes?: string;
	assetName?: string;
	assetUrl?: string;
	checksumUrl?: string;
	canAutoInstall?: boolean;
	manualInstallReason?: string;
}

export interface InstallUpdateRequest {
	version: string;
	assetName: string;
	assetUrl: string;
	checksumUrl?: string;
}

export interface UpdateProgressEvent {
	stage: "downloading" | "verifying" | "installing" | "failed" | "cancelled";
	received: number;
	total: number;
	message?: string;
}

export interface RestartMcpResult {
	stopped: number[];
	stillRunning: number[];
}

export interface SwitchProjectPayload {
	id: string;
	path: string;
}

export interface TrayNavigatePayload {
	path: string;
}

const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
	closeToTray: true,
	startMinimized: false,
	autoCheckUpdates: true,
	skippedVersion: null,
	openAtLogin: false,
};

interface TauriInternals {
	invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
	transformCallback?: <T = unknown>(callback?: (response: T) => void, once?: boolean) => number;
	unregisterCallback?: (id: number) => void;
}

interface TauriEventGlobal {
	listen?: <T = unknown>(
		event: string,
		handler: (event: { payload: T }) => void,
	) => Promise<() => void>;
}

interface TauriWindow extends Window {
	__TAURI_INTERNALS__?: TauriInternals;
	__TAURI__?: {
		event?: TauriEventGlobal;
	};
}

let desktopOverride: boolean | null = null;
let healthDesktopMode = false;
const desktopListeners = new Set<(isDesktop: boolean) => void>();

function getTauriWindow(): TauriWindow | null {
	if (typeof window === "undefined") return null;
	return window as TauriWindow;
}

function getTauriInternals(): TauriInternals | null {
	const win = getTauriWindow();
	const internals = win?.__TAURI_INTERNALS__;
	if (!internals || typeof internals.invoke !== "function") return null;
	return internals;
}

function normalizeUpdateResult(result: Partial<UpdateCheckResult> | null | undefined): UpdateCheckResult {
	const fallback: UpdateCheckResult = { hasUpdate: false, currentVersion: "" };
	if (!result || typeof result !== "object") return fallback;
	const out: UpdateCheckResult = {
		hasUpdate: Boolean(result.hasUpdate),
		currentVersion: typeof result.currentVersion === "string" ? result.currentVersion : "",
	};
	if (typeof result.latestVersion === "string") out.latestVersion = result.latestVersion;
	if (typeof result.releaseUrl === "string") out.releaseUrl = result.releaseUrl;
	if (typeof result.releaseNotes === "string") out.releaseNotes = result.releaseNotes;
	if (typeof result.assetName === "string") out.assetName = result.assetName;
	if (typeof result.assetUrl === "string") out.assetUrl = result.assetUrl;
	if (typeof result.checksumUrl === "string") out.checksumUrl = result.checksumUrl;
	if (typeof result.canAutoInstall === "boolean") out.canAutoInstall = result.canAutoInstall;
	if (typeof result.manualInstallReason === "string") out.manualInstallReason = result.manualInstallReason;
	return out;
}

async function listenTauriEvent<T>(eventName: string, cb: (payload: T) => void): Promise<() => void> {
	const win = getTauriWindow();
	if (!win) return () => {};

	const globalListen = win.__TAURI__?.event?.listen;
	if (typeof globalListen === "function") {
		try {
			return await globalListen<T>(eventName, (event) => {
				cb(event?.payload as T);
			});
		} catch {
			return () => {};
		}
	}

	const internals = getTauriInternals();
	if (!internals || typeof internals.transformCallback !== "function") {
		return () => {};
	}

	const handlerId = internals.transformCallback<{ payload?: T } | T>((event) => {
		if (event && typeof event === "object" && "payload" in (event as Record<string, unknown>)) {
			cb((event as { payload: T }).payload);
			return;
		}
		cb(event as T);
	});

	try {
		const eventId = await internals.invoke<number>("plugin:event|listen", {
			event: eventName,
			target: { kind: "Any" },
			handler: handlerId,
		});
		return () => {
			void internals
				.invoke("plugin:event|unlisten", { event: eventName, eventId })
				.catch(() => {});
			internals.unregisterCallback?.(handlerId);
		};
	} catch {
		internals.unregisterCallback?.(handlerId);
		return () => {};
	}
}

/**
 * Explicit test helper for forcing Desktop vs Browser mode in unit tests.
 * Pass `null` to restore automatic runtime detection.
 */
export function setDesktopAppOverride(value: boolean | null): void {
	desktopOverride = value;
	const current = isDesktopApp();
	for (const listener of desktopListeners) listener(current);
}

/**
 * Records the `desktopMode` flag reported by `GET /api/health` as a fallback
 * for WebView startup timing or integration tests without `__TAURI_INTERNALS__`.
 */
export function setHealthDesktopMode(desktopMode: boolean): void {
	const prev = isDesktopApp();
	healthDesktopMode = desktopMode;
	const next = isDesktopApp();
	if (prev !== next) {
		for (const listener of desktopListeners) listener(next);
	}
}

export function subscribeDesktopMode(listener: (isDesktop: boolean) => void): () => void {
	desktopListeners.add(listener);
	return () => {
		desktopListeners.delete(listener);
	};
}

/**
 * Returns true when running inside the Knowns Desktop (Tauri v2) shell, or when
 * `/api/health` / a test override indicates Desktop mode.
 */
export function isDesktopApp(): boolean {
	if (desktopOverride !== null) return desktopOverride;
	if (healthDesktopMode) return true;
	const win = getTauriWindow();
	return win !== null && "__TAURI_INTERNALS__" in win && win.__TAURI_INTERNALS__ != null;
}

/**
 * Returns true specifically when the Tauri v2 IPC bridge is available for invoking native commands.
 */
export function hasTauriIpc(): boolean {
	return getTauriInternals() !== null;
}

export async function getDesktopInfo(): Promise<DesktopInfo | null> {
	const internals = getTauriInternals();
	if (!internals) return null;
	try {
		const info = await internals.invoke<DesktopInfo | null>("get_desktop_info");
		return info ?? null;
	} catch {
		return null;
	}
}

export async function getDesktopSettings(): Promise<DesktopSettings> {
	const internals = getTauriInternals();
	if (!internals) return { ...DEFAULT_DESKTOP_SETTINGS };
	try {
		const raw = await internals.invoke<Partial<DesktopSettings> | null>("get_desktop_settings");
		if (!raw || typeof raw !== "object") return { ...DEFAULT_DESKTOP_SETTINGS };
		return {
			closeToTray: raw.closeToTray ?? true,
			startMinimized: Boolean(raw.startMinimized),
			autoCheckUpdates: raw.autoCheckUpdates ?? true,
			skippedVersion: typeof raw.skippedVersion === "string" ? raw.skippedVersion : null,
			openAtLogin: Boolean(raw.openAtLogin),
		};
	} catch {
		return { ...DEFAULT_DESKTOP_SETTINGS };
	}
}

export async function updateDesktopSettings(patch: DesktopSettingsPatch): Promise<DesktopSettings> {
	const internals = getTauriInternals();
	if (!internals) {
		return {
			...DEFAULT_DESKTOP_SETTINGS,
			...patch,
		};
	}
	const updated = await internals.invoke<DesktopSettings>("update_desktop_settings", { patch });
	return {
		closeToTray: updated.closeToTray ?? true,
		startMinimized: Boolean(updated.startMinimized),
		autoCheckUpdates: updated.autoCheckUpdates ?? true,
		skippedVersion: typeof updated.skippedVersion === "string" ? updated.skippedVersion : null,
		openAtLogin: Boolean(updated.openAtLogin),
	};
}

export async function pickProjectFolder(): Promise<string | null> {
	const internals = getTauriInternals();
	if (!internals) return null;
	try {
		const picked = await internals.invoke<string | null>("pick_project_folder");
		return typeof picked === "string" && picked.trim() !== "" ? picked : null;
	} catch {
		return null;
	}
}

export async function updateRecentProjects(projects: RecentProjectPayload[]): Promise<void> {
	const internals = getTauriInternals();
	if (!internals) return;
	try {
		const normalized = projects.slice(0, 5).map((project) => ({
			id: project.id,
			name: project.name,
			path: project.path,
			active: Boolean(project.active),
		}));
		await internals.invoke("update_recent_projects", { projects: normalized });
	} catch {
		// Non-critical tray sync should never interrupt workspace usage.
	}
}

export async function updateTrayStatus(status: TrayRuntimeStatus): Promise<void> {
	const internals = getTauriInternals();
	if (!internals) return;
	try {
		await internals.invoke("update_tray_status", {
			status: {
				runningWorkers: Math.max(0, Math.trunc(status.runningWorkers || 0)),
				attentionWorkers: Math.max(0, Math.trunc(status.attentionWorkers || 0)),
				activeProject: status.activeProject ?? null,
			},
		});
	} catch {
		// Non-critical tray sync should never interrupt workspace usage.
	}
}

export async function checkForUpdates(): Promise<UpdateCheckResult> {
	const fallback: UpdateCheckResult = { hasUpdate: false, currentVersion: "" };
	const internals = getTauriInternals();
	if (!internals) return fallback;
	try {
		const result = await internals.invoke<Partial<UpdateCheckResult> | null>("check_for_updates");
		return normalizeUpdateResult(result);
	} catch {
		return fallback;
	}
}

export async function getLatestUpdate(): Promise<UpdateCheckResult | null> {
	const internals = getTauriInternals();
	if (!internals) return null;
	try {
		const result = await internals.invoke<Partial<UpdateCheckResult> | null>("get_latest_update");
		return result ? normalizeUpdateResult(result) : null;
	} catch {
		return null;
	}
}

export async function openUpdaterWindow(): Promise<boolean> {
	const internals = getTauriInternals();
	if (!internals) return false;
	try {
		await internals.invoke("open_updater_window");
		return true;
	} catch {
		return false;
	}
}

export async function closeUpdaterWindow(): Promise<void> {
	const internals = getTauriInternals();
	if (!internals) return;
	try {
		await internals.invoke("close_updater_window");
	} catch {
		// ignore
	}
}

export async function installAppUpdate(request: InstallUpdateRequest): Promise<void> {
	const internals = getTauriInternals();
	if (!internals) {
		throw new Error("In-app updates are only available in Knowns Desktop.");
	}
	await internals.invoke("install_app_update", { request });
}

export async function cancelAppUpdate(): Promise<void> {
	const internals = getTauriInternals();
	if (!internals) return;
	try {
		await internals.invoke("cancel_app_update");
	} catch {
		// Best effort
	}
}

export async function openLogsFolder(): Promise<string | null> {
	const internals = getTauriInternals();
	if (!internals) return null;
	return internals.invoke<string>("open_logs_folder");
}

export async function restartMcpSessions(): Promise<RestartMcpResult> {
	const internals = getTauriInternals();
	if (!internals) {
		return { stopped: [], stillRunning: [] };
	}
	return internals.invoke<RestartMcpResult>("restart_mcp_sessions");
}

export async function openExternalUrl(url: string): Promise<void> {
	if (!url) return;
	const internals = getTauriInternals();
	if (internals) {
		try {
			await internals.invoke("open_external_url", { url });
			return;
		} catch {
			// Fall back to standard browser window open if native command fails.
		}
	}
	if (typeof window !== "undefined" && typeof window.open === "function") {
		window.open(url, "_blank", "noopener,noreferrer");
	}
}

export async function listenSwitchProject(
	cb: (payload: SwitchProjectPayload) => void,
): Promise<() => void> {
	return listenTauriEvent<SwitchProjectPayload>("knowns:switch-project", (payload) => {
		if (payload && (typeof payload.id === "string" || typeof payload.path === "string")) {
			cb({ id: payload.id ?? "", path: payload.path ?? "" });
		}
	});
}

export async function listenUpdateProgress(
	cb: (payload: UpdateProgressEvent) => void,
): Promise<() => void> {
	return listenTauriEvent<UpdateProgressEvent>("knowns:update-progress", (payload) => {
		if (payload && typeof payload.stage === "string") cb(payload);
	});
}

export async function listenOpenUpdateDialog(
	cb: (payload: UpdateCheckResult | null) => void,
): Promise<() => void> {
	return listenTauriEvent<Partial<UpdateCheckResult> | null>("knowns:open-update-dialog", (payload) => {
		cb(payload ? normalizeUpdateResult(payload) : null);
	});
}

export async function listenUpdateCheckResult(
	cb: (payload: UpdateCheckResult) => void,
): Promise<() => void> {
	return listenTauriEvent<Partial<UpdateCheckResult>>("knowns:update-check-result", (payload) => {
		if (payload) cb(normalizeUpdateResult(payload));
	});
}

export async function listenTrayNavigate(
	cb: (payload: TrayNavigatePayload) => void,
): Promise<() => void> {
	return listenTauriEvent<TrayNavigatePayload>("knowns:tray-navigate", (payload) => {
		if (payload && typeof payload.path === "string" && payload.path.trim() !== "") {
			cb({ path: payload.path });
		}
	});
}

export async function listenDesktopSettingsChanged(
	cb: (payload: DesktopSettings) => void,
): Promise<() => void> {
	return listenTauriEvent<DesktopSettings>("knowns:desktop-settings-changed", (payload) => {
		if (payload && typeof payload === "object") cb(payload);
	});
}

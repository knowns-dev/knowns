export interface DesktopInfo {
	serverUrl: string;
	syncedBinaryPath: string;
	appVersion: string;
	platform: string;
	herdrCoreAvailable?: boolean;
	herdrCoreVersion?: string;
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
}

export interface SwitchProjectPayload {
	id: string;
	path: string;
}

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

export async function checkForUpdates(): Promise<UpdateCheckResult> {
	const fallback: UpdateCheckResult = { hasUpdate: false, currentVersion: "" };
	const internals = getTauriInternals();
	if (!internals) return fallback;
	try {
		const result = await internals.invoke<Partial<UpdateCheckResult> | null>("check_for_updates");
		if (!result || typeof result !== "object") return fallback;
		return {
			hasUpdate: Boolean(result.hasUpdate),
			currentVersion: typeof result.currentVersion === "string" ? result.currentVersion : "",
			latestVersion: typeof result.latestVersion === "string" ? result.latestVersion : undefined,
			releaseUrl: typeof result.releaseUrl === "string" ? result.releaseUrl : undefined,
		};
	} catch {
		return fallback;
	}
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
	const win = getTauriWindow();
	if (!win) return () => {};

	const globalListen = win.__TAURI__?.event?.listen;
	if (typeof globalListen === "function") {
		try {
			return await globalListen<SwitchProjectPayload>("knowns:switch-project", (event) => {
				if (event?.payload) cb(event.payload);
			});
		} catch {
			return () => {};
		}
	}

	const internals = getTauriInternals();
	if (!internals || typeof internals.transformCallback !== "function") {
		return () => {};
	}

	const eventName = "knowns:switch-project";
	const handlerId = internals.transformCallback<{ payload?: SwitchProjectPayload } | SwitchProjectPayload>(
		(event) => {
			if (!event || typeof event !== "object") return;
			const payload = "payload" in event && event.payload ? event.payload : (event as SwitchProjectPayload);
			if (typeof payload.id === "string" || typeof payload.path === "string") {
				cb({ id: payload.id ?? "", path: payload.path ?? "" });
			}
		},
	);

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

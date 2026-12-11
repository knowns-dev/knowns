import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { getHealth } from "@/ui/api/client";
import { isDesktopApp, setHealthDesktopMode, subscribeDesktopMode } from "@/ui/lib/desktop";

export type UiMode = "simple" | "pro";

export const UI_MODE_STORAGE_KEY = "knowns:ui-mode";

export function resolveDefaultUiMode(desktop: boolean): UiMode {
	return desktop ? "simple" : "pro";
}

export function readStoredUiMode(storage?: Pick<Storage, "getItem"> | null): UiMode | null {
	try {
		const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
		const raw = target?.getItem(UI_MODE_STORAGE_KEY);
		if (raw === "simple" || raw === "pro") return raw;
	} catch {
		// Ignore storage access errors (private browsing / restricted webview).
	}
	return null;
}

export function writeStoredUiMode(mode: UiMode, storage?: Pick<Storage, "setItem"> | null): void {
	try {
		const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
		target?.setItem(UI_MODE_STORAGE_KEY, mode);
	} catch {
		// Ignore storage access errors.
	}
}

export function resolveInitialUiMode(
	desktop: boolean,
	storage?: Pick<Storage, "getItem"> | null,
): UiMode {
	const stored = readStoredUiMode(storage);
	if (stored) return stored;
	return resolveDefaultUiMode(desktop);
}

export interface UiModeContextValue {
	mode: UiMode;
	isSimpleMode: boolean;
	isProMode: boolean;
	isDesktop: boolean;
	setMode: (mode: UiMode) => void;
	toggleProMode: (enabled?: boolean) => void;
}

const UiModeContext = createContext<UiModeContextValue | null>(null);

export function UiModeProvider({ children }: { children: ReactNode }) {
	const [isDesktop, setIsDesktop] = useState<boolean>(() => isDesktopApp());
	const [mode, setModeState] = useState<UiMode>(() => resolveInitialUiMode(isDesktopApp()));

	useEffect(() => {
		return subscribeDesktopMode((desktop) => {
			setIsDesktop(desktop);
			if (readStoredUiMode() === null) {
				setModeState(resolveDefaultUiMode(desktop));
			}
		});
	}, []);

	useEffect(() => {
		if (isDesktopApp()) return;
		let cancelled = false;
		getHealth()
			.then((health) => {
				if (cancelled) return;
				if (health.desktopMode) {
					setHealthDesktopMode(true);
				}
			})
			.catch(() => {
				// Ignore transient startup health check failures.
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const setMode = useCallback((next: UiMode) => {
		setModeState(next);
		writeStoredUiMode(next);
	}, []);

	const toggleProMode = useCallback((enabled?: boolean) => {
		setModeState((current) => {
			const next: UiMode =
				typeof enabled === "boolean" ? (enabled ? "pro" : "simple") : current === "pro" ? "simple" : "pro";
			writeStoredUiMode(next);
			return next;
		});
	}, []);

	const value = useMemo<UiModeContextValue>(
		() => ({
			mode,
			isSimpleMode: mode === "simple",
			isProMode: mode === "pro",
			isDesktop,
			setMode,
			toggleProMode,
		}),
		[mode, isDesktop, setMode, toggleProMode],
	);

	return <UiModeContext.Provider value={value}>{children}</UiModeContext.Provider>;
}

export function useUiMode(): UiModeContextValue {
	const context = useContext(UiModeContext);
	if (!context) {
		const desktop = isDesktopApp();
		const mode = resolveInitialUiMode(desktop);
		return {
			mode,
			isSimpleMode: mode === "simple",
			isProMode: mode === "pro",
			isDesktop: desktop,
			setMode: (next) => writeStoredUiMode(next),
			toggleProMode: () => {},
		};
	}
	return context;
}

import { describe, expect, test } from "bun:test";
import {
	UI_MODE_STORAGE_KEY,
	readStoredUiMode,
	resolveDefaultUiMode,
	resolveInitialUiMode,
	writeStoredUiMode,
} from "./UiModeContext";

function createMemoryStorage(initial: Record<string, string> = {}) {
	const map = new Map<string, string>(Object.entries(initial));
	return {
		getItem: (key: string) => map.get(key) ?? null,
		setItem: (key: string, value: string) => {
			map.set(key, value);
		},
	};
}

describe("UiMode defaults and persistence", () => {
	test("defaults to simple in Desktop mode and pro in plain Browser mode", () => {
		expect(resolveDefaultUiMode(true)).toBe("simple");
		expect(resolveDefaultUiMode(false)).toBe("pro");
		expect(resolveInitialUiMode(true, createMemoryStorage())).toBe("simple");
		expect(resolveInitialUiMode(false, createMemoryStorage())).toBe("pro");
	});

	test("persists and restores toggled mode from knowns:ui-mode", () => {
		const storage = createMemoryStorage();
		writeStoredUiMode("pro", storage);
		expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("pro");
		expect(readStoredUiMode(storage)).toBe("pro");
		expect(resolveInitialUiMode(true, storage)).toBe("pro");

		writeStoredUiMode("simple", storage);
		expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("simple");
		expect(resolveInitialUiMode(false, storage)).toBe("simple");
	});

	test("ignores invalid stored values and handles throwing storage cleanly", () => {
		const corrupt = createMemoryStorage({ [UI_MODE_STORAGE_KEY]: "invalid-value" });
		expect(readStoredUiMode(corrupt)).toBeNull();
		expect(resolveInitialUiMode(true, corrupt)).toBe("simple");
		expect(resolveInitialUiMode(false, corrupt)).toBe("pro");

		const brokenStorage = {
			getItem: () => {
				throw new Error("storage blocked");
			},
			setItem: () => {
				throw new Error("storage blocked");
			},
		};
		expect(readStoredUiMode(brokenStorage)).toBeNull();
		expect(() => writeStoredUiMode("pro", brokenStorage)).not.toThrow();
	});
});

// Port of internal/storage/user_prefs_store.go: ~/.knowns/preferences.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readFileRetrying } from "../core/fs-retry.ts";
import { goJsonStringify, parseJsonPreservingNumbers } from "../core/util.ts";
import { isNotFound } from "./internal.ts";

export interface HubPrefs {
  pinnedProjectIds?: string[];
  hiddenProjectIds?: string[];
}

export interface NormalizedHubPrefs {
  pinnedProjectIds: string[];
  hiddenProjectIds: string[];
}

/** UserPrefs persisted in ~/.knowns/preferences.json; unknown keys are dropped on save. */
export interface UserPrefs {
  hub?: HubPrefs;
}

function normalizeIdList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseHubPrefs(raw: unknown): HubPrefs | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const pinned = normalizeIdList(obj.pinnedProjectIds);
  const hidden = normalizeIdList(obj.hiddenProjectIds);
  const out: HubPrefs = {};
  if (pinned !== undefined) out.pinnedProjectIds = pinned;
  if (hidden !== undefined) out.hiddenProjectIds = hidden;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeUserPrefs(raw: unknown): UserPrefs {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: UserPrefs = {};
  const hub = parseHubPrefs(obj.hub);
  if (hub) out.hub = hub;
  return out;
}

export function getHubPrefs(prefs: UserPrefs): NormalizedHubPrefs {
  return {
    pinnedProjectIds: normalizeIdList(prefs.hub?.pinnedProjectIds) ?? [],
    hiddenProjectIds: normalizeIdList(prefs.hub?.hiddenProjectIds) ?? [],
  };
}

/** Merge known preference fields from an incoming payload onto loaded prefs. */
export function mergeUserPrefs(loaded: UserPrefs, incoming: Record<string, unknown>): UserPrefs {
  const next: UserPrefs = {};
  if (loaded.hub) {
    next.hub = {
      ...(loaded.hub.pinnedProjectIds !== undefined
        ? { pinnedProjectIds: [...loaded.hub.pinnedProjectIds] }
        : {}),
      ...(loaded.hub.hiddenProjectIds !== undefined
        ? { hiddenProjectIds: [...loaded.hub.hiddenProjectIds] }
        : {}),
    };
  }
  if ("hub" in incoming) {
    const rawHub = incoming.hub;
    if (rawHub === null) {
      delete next.hub;
    } else if (typeof rawHub === "object" && !Array.isArray(rawHub)) {
      const obj = rawHub as Record<string, unknown>;
      const merged: HubPrefs = { ...(next.hub ?? {}) };
      if ("pinnedProjectIds" in obj) {
        const pinned = normalizeIdList(obj.pinnedProjectIds);
        if (pinned !== undefined) merged.pinnedProjectIds = pinned;
      }
      if ("hiddenProjectIds" in obj) {
        const hidden = normalizeIdList(obj.hiddenProjectIds);
        if (hidden !== undefined) merged.hiddenProjectIds = hidden;
      }
      if (Object.keys(merged).length > 0) next.hub = merged;
    }
  }
  return next;
}

export class UserPrefsStore {
  constructor(
    readonly filePath: string = join(process.env.HOME || homedir(), ".knowns", "preferences.json"),
  ) {}

  load(): UserPrefs {
    let data: string;
    try {
      data = readFileRetrying(this.filePath, "utf8");
    } catch (e) {
      if (isNotFound(e)) return {};
      throw new Error(`read user prefs: ${(e as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = parseJsonPreservingNumbers(data);
    } catch (e) {
      throw new Error(`parse user prefs: ${(e as Error).message}`);
    }
    return normalizeUserPrefs(parsed);
  }

  /** Save: indented JSON with no trailing newline (os.WriteFile of MarshalIndent output). */
  save(prefs: UserPrefs = {}): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o755 });
    writeFileSync(this.filePath, goJsonStringify(normalizeUserPrefs(prefs)), { mode: 0o644 });
  }
}

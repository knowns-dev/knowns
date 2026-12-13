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

export type WorkerExecutionMode = "worktree" | "direct";

export interface WorkerProfile {
  id: string;
  name: string;
  assignee: string; // normalized with leading "@", e.g. "@antigravity"
  agent: string; // "claude" | "codex" | "agy" | "custom"
  model?: string;
  mode?: WorkerExecutionMode;
  autoApprove?: boolean;
  autoStartOnInProgress?: boolean;
  instructions?: string;
  customCommand?: string;
}

export const DEFAULT_WORKER_PROFILES: readonly WorkerProfile[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    assignee: "@antigravity",
    agent: "agy",
    model: "gemini-4-neon-high",
    mode: "worktree",
    autoApprove: true,
    autoStartOnInProgress: true,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    assignee: "@claude-code",
    agent: "claude",
    model: "claude-sonnet-4-6",
    mode: "worktree",
    autoApprove: false,
    autoStartOnInProgress: true,
  },
  {
    id: "codex",
    name: "Codex",
    assignee: "@codex",
    agent: "codex",
    model: "gpt-5.4",
    mode: "worktree",
    autoApprove: false,
    autoStartOnInProgress: true,
  },
];

export interface WorkerPrefs {
  onboardingCompleted?: boolean;
  defaultExecutionMode?: WorkerExecutionMode;
  defaultAgent?: string;
  defaultModels?: Record<string, string>;
  autoApprove?: boolean;
  worktreeBaseDir?: string;
  profiles?: WorkerProfile[];
  autoStartOnInProgress?: boolean;
  autoStopOnDone?: boolean;
}

export interface NormalizedWorkerPrefs {
  onboardingCompleted: boolean;
  defaultExecutionMode: WorkerExecutionMode;
  defaultAgent?: string;
  defaultModels?: Record<string, string>;
  autoApprove?: boolean;
  worktreeBaseDir?: string;
  profiles: WorkerProfile[];
  autoStartOnInProgress: boolean;
  autoStopOnDone: boolean;
}

/** UserPrefs persisted in ~/.knowns/preferences.json; unknown keys are dropped on save. */
export interface UserPrefs {
  hub?: HubPrefs;
  workers?: WorkerPrefs;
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

function normalizeNonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed !== "" ? trimmed : undefined;
}

function normalizeExecutionMode(raw: unknown): WorkerExecutionMode | undefined {
  if (raw === "worktree" || raw === "direct") return raw;
  return undefined;
}

function normalizeModelMap(raw: unknown): Record<string, string> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    const val = normalizeNonEmptyString(v);
    if (key !== "" && val !== undefined) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const VALID_PROFILE_AGENTS = new Set([
  "claude",
  "codex",
  "agy",
  "opencode",
  "pi",
  "kiro",
  "grok",
  "devin",
  "custom",
]);

export function normalizeWorkerAssignee(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/^@+/, "").trim();
  return trimmed !== "" ? `@${trimmed}` : undefined;
}

export function normalizeWorkerProfile(raw: unknown): WorkerProfile | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = normalizeNonEmptyString(obj.id);
  const name = normalizeNonEmptyString(obj.name);
  const assignee = normalizeWorkerAssignee(obj.assignee);
  const rawAgent = normalizeNonEmptyString(obj.agent)?.toLowerCase();
  if (!id || !name || !assignee || !rawAgent || !VALID_PROFILE_AGENTS.has(rawAgent)) {
    return undefined;
  }

  const profile: WorkerProfile = {
    id,
    name,
    assignee,
    agent: rawAgent,
  };
  const model = normalizeNonEmptyString(obj.model);
  if (model !== undefined) profile.model = model;
  const mode = normalizeExecutionMode(obj.mode);
  if (mode !== undefined) profile.mode = mode;
  if (typeof obj.autoApprove === "boolean") profile.autoApprove = obj.autoApprove;
  if (typeof obj.autoStartOnInProgress === "boolean") {
    profile.autoStartOnInProgress = obj.autoStartOnInProgress;
  }
  const instructions = normalizeNonEmptyString(obj.instructions);
  if (instructions !== undefined) profile.instructions = instructions;
  const customCommand = normalizeNonEmptyString(obj.customCommand);
  if (customCommand !== undefined) profile.customCommand = customCommand;
  return profile;
}

function normalizeWorkerProfiles(raw: unknown): WorkerProfile[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: WorkerProfile[] = [];
  for (const item of raw) {
    const profile = normalizeWorkerProfile(item);
    if (!profile || seen.has(profile.id)) continue;
    seen.add(profile.id);
    out.push(profile);
  }
  return out;
}

function parseWorkerPrefs(raw: unknown): WorkerPrefs | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: WorkerPrefs = {};
  if (typeof obj.onboardingCompleted === "boolean") {
    out.onboardingCompleted = obj.onboardingCompleted;
  }
  const mode = normalizeExecutionMode(obj.defaultExecutionMode);
  if (mode !== undefined) out.defaultExecutionMode = mode;
  const defaultAgent = normalizeNonEmptyString(obj.defaultAgent);
  if (defaultAgent !== undefined) out.defaultAgent = defaultAgent;
  const defaultModels = normalizeModelMap(obj.defaultModels);
  if (defaultModels !== undefined) out.defaultModels = defaultModels;
  if (typeof obj.autoApprove === "boolean") {
    out.autoApprove = obj.autoApprove;
  }
  const worktreeBaseDir = normalizeNonEmptyString(obj.worktreeBaseDir);
  if (worktreeBaseDir !== undefined) out.worktreeBaseDir = worktreeBaseDir;
  if (typeof obj.autoStartOnInProgress === "boolean") {
    out.autoStartOnInProgress = obj.autoStartOnInProgress;
  }
  if (typeof obj.autoStopOnDone === "boolean") {
    out.autoStopOnDone = obj.autoStopOnDone;
  }
  if ("profiles" in obj) {
    const profiles = normalizeWorkerProfiles(obj.profiles);
    if (profiles !== undefined) out.profiles = profiles;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeUserPrefs(raw: unknown): UserPrefs {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: UserPrefs = {};
  const hub = parseHubPrefs(obj.hub);
  if (hub) out.hub = hub;
  const workers = parseWorkerPrefs(obj.workers);
  if (workers) out.workers = workers;
  return out;
}

export function getHubPrefs(prefs: UserPrefs): NormalizedHubPrefs {
  return {
    pinnedProjectIds: normalizeIdList(prefs.hub?.pinnedProjectIds) ?? [],
    hiddenProjectIds: normalizeIdList(prefs.hub?.hiddenProjectIds) ?? [],
  };
}

export function getWorkerPrefs(prefs: UserPrefs): NormalizedWorkerPrefs {
  const w = prefs.workers;
  const savedProfiles = w && "profiles" in w ? normalizeWorkerProfiles(w.profiles) : undefined;
  const out: NormalizedWorkerPrefs = {
    onboardingCompleted: w?.onboardingCompleted === true,
    defaultExecutionMode: normalizeExecutionMode(w?.defaultExecutionMode) ?? "worktree",
    autoStartOnInProgress: w?.autoStartOnInProgress !== false,
    autoStopOnDone: w?.autoStopOnDone !== false,
    profiles:
      savedProfiles !== undefined
        ? savedProfiles.map((p) => ({ ...p }))
        : DEFAULT_WORKER_PROFILES.map((p) => ({ ...p })),
  };
  const defaultAgent = normalizeNonEmptyString(w?.defaultAgent);
  if (defaultAgent !== undefined) out.defaultAgent = defaultAgent;
  const defaultModels = normalizeModelMap(w?.defaultModels);
  if (defaultModels !== undefined) out.defaultModels = defaultModels;
  if (typeof w?.autoApprove === "boolean") out.autoApprove = w.autoApprove;
  const worktreeBaseDir = normalizeNonEmptyString(w?.worktreeBaseDir);
  if (worktreeBaseDir !== undefined) out.worktreeBaseDir = worktreeBaseDir;
  return out;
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
  if (loaded.workers) {
    next.workers = {
      ...loaded.workers,
      ...(loaded.workers.defaultModels !== undefined
        ? { defaultModels: { ...loaded.workers.defaultModels } }
        : {}),
      ...(loaded.workers.profiles !== undefined
        ? { profiles: loaded.workers.profiles.map((p) => ({ ...p })) }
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
  if ("workers" in incoming) {
    const rawWorkers = incoming.workers;
    if (rawWorkers === null) {
      delete next.workers;
    } else if (typeof rawWorkers === "object" && !Array.isArray(rawWorkers)) {
      const obj = rawWorkers as Record<string, unknown>;
      const merged: WorkerPrefs = { ...(next.workers ?? {}) };
      if ("onboardingCompleted" in obj && typeof obj.onboardingCompleted === "boolean") {
        merged.onboardingCompleted = obj.onboardingCompleted;
      }
      if ("defaultExecutionMode" in obj) {
        const mode = normalizeExecutionMode(obj.defaultExecutionMode);
        if (mode !== undefined) merged.defaultExecutionMode = mode;
      }
      if ("defaultAgent" in obj) {
        if (obj.defaultAgent === null || obj.defaultAgent === "") {
          delete merged.defaultAgent;
        } else {
          const val = normalizeNonEmptyString(obj.defaultAgent);
          if (val !== undefined) merged.defaultAgent = val;
        }
      }
      if ("defaultModels" in obj) {
        if (obj.defaultModels === null) {
          delete merged.defaultModels;
        } else if (typeof obj.defaultModels === "object" && !Array.isArray(obj.defaultModels)) {
          const nextModels: Record<string, string> = { ...(merged.defaultModels ?? {}) };
          for (const [k, v] of Object.entries(obj.defaultModels as Record<string, unknown>)) {
            const key = k.trim();
            if (key === "") continue;
            if (v === null || v === "") {
              delete nextModels[key];
            } else {
              const val = normalizeNonEmptyString(v);
              if (val !== undefined) nextModels[key] = val;
            }
          }
          if (Object.keys(nextModels).length > 0) merged.defaultModels = nextModels;
          else delete merged.defaultModels;
        }
      }
      if ("autoApprove" in obj && typeof obj.autoApprove === "boolean") {
        merged.autoApprove = obj.autoApprove;
      }
      if ("worktreeBaseDir" in obj) {
        if (obj.worktreeBaseDir === null || obj.worktreeBaseDir === "") {
          delete merged.worktreeBaseDir;
        } else {
          const val = normalizeNonEmptyString(obj.worktreeBaseDir);
          if (val !== undefined) merged.worktreeBaseDir = val;
        }
      }
      if ("autoStartOnInProgress" in obj && typeof obj.autoStartOnInProgress === "boolean") {
        merged.autoStartOnInProgress = obj.autoStartOnInProgress;
      }
      if ("autoStopOnDone" in obj && typeof obj.autoStopOnDone === "boolean") {
        merged.autoStopOnDone = obj.autoStopOnDone;
      }
      if ("profiles" in obj) {
        if (obj.profiles === null) {
          delete merged.profiles;
        } else {
          const profiles = normalizeWorkerProfiles(obj.profiles);
          if (profiles !== undefined) merged.profiles = profiles;
        }
      }
      if (Object.keys(merged).length > 0) next.workers = merged;
      else delete next.workers;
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

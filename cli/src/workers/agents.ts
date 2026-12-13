import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import type { WorkerAgentId, WorkerAgentInfo, WorkerModelOption } from "./types.ts";

export interface PathLookupOptions {
  pathEnv?: string;
  pathExtEnv?: string;
  platform?: NodeJS.Platform;
  extraDirs?: string[];
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform PATH executable lookup without any shell invocation.
 */
export function resolveExecutableOnPath(
  command: string,
  opts: PathLookupOptions = {},
): string | undefined {
  const trimmed = command.trim();
  if (trimmed === "") return undefined;

  const platform = opts.platform ?? process.platform;
  const pathSep = platform === "win32" ? ";" : delimiter;
  const rawPath = opts.pathEnv ?? process.env.PATH ?? "";
  const dirs = [
    ...rawPath
      .split(pathSep)
      .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
      .filter((d) => d !== ""),
    ...(opts.extraDirs ?? []),
  ];

  // Direct path (contains slash or backslash)
  if (trimmed.includes("/") || (platform === "win32" && trimmed.includes("\\"))) {
    return isExecutableFile(trimmed, platform) ? trimmed : undefined;
  }

  const extensions =
    platform === "win32"
      ? extname(trimmed) !== ""
        ? [""]
        : (opts.pathExtEnv ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .map((e) => e.trim())
            .filter((e) => e !== "")
      : [""];

  const seenDirs = new Set<string>();
  for (const dir of dirs) {
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    for (const ext of extensions) {
      const candidate = join(dir, `${trimmed}${ext}`);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

interface AgentSpec {
  id: Exclude<WorkerAgentId, "custom">;
  name: string;
  command: string;
  /** Optional fallback CLI binaries to probe if the primary command is not on PATH. */
  alternateCommands?: readonly string[];
  description: string;
  defaultArgs: string[];
  /** Optional CLI flag required before the initial interactive prompt (e.g. `agy --prompt-interactive`). */
  promptFlag?: string;
  /** CLI flag used to select a model (e.g. `--model`). */
  modelFlag?: string;
  /** Optional CLI flag to auto-approve tool permissions in unattended worker runs. */
  autoApproveFlag?: string;
  /** Curated fallback models when live discovery is unavailable. */
  fallbackModels: readonly WorkerModelOption[];
}

const KNOWN_AGENTS: readonly AgentSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    description: "Anthropic Claude Code interactive CLI agent",
    defaultArgs: [],
    modelFlag: "--model",
    autoApproveFlag: "--dangerously-skip-permissions",
    fallbackModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
    ],
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    description: "OpenAI Codex interactive CLI agent",
    defaultArgs: ["--no-daemon"],
    modelFlag: "--model",
    autoApproveFlag: "--full-auto",
    fallbackModels: [
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
      { id: "o3", label: "o3" },
      { id: "o4-mini", label: "o4-mini" },
    ],
  },
  {
    id: "agy",
    name: "Antigravity",
    command: "agy",
    description: "Antigravity interactive CLI coding agent",
    defaultArgs: [],
    promptFlag: "--prompt-interactive",
    modelFlag: "--model",
    autoApproveFlag: "--dangerously-skip-permissions",
    fallbackModels: [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
      { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
      { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    ],
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    description: "OpenCode open-source interactive terminal coding agent",
    defaultArgs: [],
    modelFlag: "--model",
    fallbackModels: [
      { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "openai/gpt-5.4", label: "GPT-5.4" },
      { id: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    ],
  },
  {
    id: "pi",
    name: "Pi",
    command: "pi",
    description: "Pi lightweight interactive coding agent CLI",
    defaultArgs: [],
    modelFlag: "--model",
    fallbackModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
    ],
  },
  {
    id: "kiro",
    name: "Kiro",
    command: "kiro-cli",
    alternateCommands: ["kiro"],
    description: "AWS Kiro spec-driven interactive CLI coding agent",
    defaultArgs: ["chat"],
    fallbackModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
    ],
  },
  {
    id: "grok",
    name: "Grok Bot",
    command: "grok",
    alternateCommands: ["grok-cli"],
    description: "xAI Grok interactive CLI coding agent",
    defaultArgs: [],
    modelFlag: "--model",
    fallbackModels: [
      { id: "grok-4", label: "Grok 4" },
      { id: "grok-code-fast-1", label: "Grok Code Fast" },
      { id: "grok-3", label: "Grok 3" },
    ],
  },
  {
    id: "devin",
    name: "Devin",
    command: "devin",
    description: "Cognition Devin autonomous software engineer CLI",
    defaultArgs: [],
    modelFlag: "--model",
    fallbackModels: [{ id: "devin-default", label: "Devin Default" }],
  },
];

const AGY_MODELS_CACHE_TTL_MS = 5 * 60_000;
let agyModelsCache: { bin: string; models: WorkerModelOption[]; expiresAt: number } | null = null;

/** Parse tab-separated `agy models` output (`<id>\t<Display Name>`) into model options. */
export function parseAgyModelsOutput(raw: string): WorkerModelOption[] {
  const out: WorkerModelOption[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching\b/i.test(trimmed)) continue;
    const tabIdx = trimmed.indexOf("\t");
    if (tabIdx <= 0) continue;
    const id = trimmed.slice(0, tabIdx).trim();
    const label = trimmed.slice(tabIdx + 1).trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

function discoverAgyModels(resolvedBin: string): WorkerModelOption[] | null {
  const now = Date.now();
  if (agyModelsCache && agyModelsCache.bin === resolvedBin && agyModelsCache.expiresAt > now) {
    return agyModelsCache.models;
  }
  try {
    const res = spawnSync(resolvedBin, ["models"], {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const parsed = parseAgyModelsOutput(res.stdout);
    if (parsed.length === 0) return null;
    agyModelsCache = { bin: resolvedBin, models: parsed, expiresAt: now + AGY_MODELS_CACHE_TTL_MS };
    return parsed;
  } catch {
    return null;
  }
}

export const VALID_WORKER_AGENT_IDS = new Set<string>([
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

function resolveAgentSpecCommand(
  spec: AgentSpec,
  opts?: PathLookupOptions,
): { command: string; resolvedPath?: string } {
  const candidates = [spec.command, ...(spec.alternateCommands ?? [])];
  for (const candidate of candidates) {
    const resolved = resolveExecutableOnPath(candidate, opts);
    if (resolved !== undefined) {
      return { command: candidate, resolvedPath: resolved };
    }
  }
  return { command: spec.command };
}

export function detectWorkerAgents(opts: PathLookupOptions = {}): WorkerAgentInfo[] {
  const skipLiveProbe = opts.pathEnv !== undefined;
  const agents: WorkerAgentInfo[] = KNOWN_AGENTS.map((spec) => {
    const { command, resolvedPath } = resolveAgentSpecCommand(spec, opts);
    let models: WorkerModelOption[] = [...spec.fallbackModels];
    if (spec.id === "agy" && resolvedPath && !skipLiveProbe) {
      const live = discoverAgyModels(resolvedPath);
      if (live && live.length > 0) models = live;
    }
    return {
      id: spec.id,
      name: spec.name,
      command,
      installed: resolvedPath !== undefined,
      ...(resolvedPath !== undefined ? { resolvedPath } : {}),
      description: spec.description,
      defaultArgs: [...spec.defaultArgs],
      models,
      supportsAutoApprove: Boolean(spec.autoApproveFlag),
    };
  });

  agents.push({
    id: "custom",
    name: "Custom CLI",
    command: "",
    installed: true,
    description: "Run any custom interactive CLI command",
    defaultArgs: [],
  });

  return agents;
}

/**
 * Splits a user-supplied command string into argv tokens respecting single/double quotes and
 * backslash escapes, without spawning a shell.
 */
export function parseCommandArgv(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i] as string;
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (escaped) current += "\\";
  if (hasToken) args.push(current);
  return args;
}

export function buildAgentCommand(
  agent: WorkerAgentId,
  opts: {
    prompt?: string;
    model?: string;
    autoApprove?: boolean;
    customCommand?: string | string[];
    pathLookup?: PathLookupOptions;
  } = {},
): string[] {
  const prompt = opts.prompt?.trim() ?? "";
  const model = opts.model?.trim() ?? "";

  if (agent === "custom") {
    const argv = Array.isArray(opts.customCommand)
      ? opts.customCommand.map((s) => s.trim()).filter((s) => s !== "")
      : parseCommandArgv((opts.customCommand ?? "").trim());
    if (argv.length === 0) {
      throw new Error("customCommand is required when agent is custom");
    }
    return prompt !== "" ? [...argv, prompt] : argv;
  }

  const spec = KNOWN_AGENTS.find((a) => a.id === agent);
  if (!spec) {
    throw new Error(`unsupported agent: ${agent}`);
  }
  const { command, resolvedPath } = resolveAgentSpecCommand(spec, opts.pathLookup);
  const bin = resolvedPath ?? command;
  const argv = [bin, ...spec.defaultArgs];
  if (opts.autoApprove && spec.autoApproveFlag) {
    argv.push(spec.autoApproveFlag);
  }
  if (model !== "" && spec.modelFlag) {
    argv.push(spec.modelFlag, model);
  }
  if (prompt !== "") {
    if (spec.promptFlag) argv.push(spec.promptFlag);
    argv.push(prompt);
  }
  return argv;
}

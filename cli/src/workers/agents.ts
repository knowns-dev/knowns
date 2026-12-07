import { accessSync, constants, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import type { WorkerAgentId, WorkerAgentInfo } from "./types.ts";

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
  description: string;
  defaultArgs: string[];
}

const KNOWN_AGENTS: readonly AgentSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    description: "Anthropic Claude Code interactive CLI agent",
    defaultArgs: [],
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    description: "OpenAI Codex interactive CLI agent",
    defaultArgs: ["--no-daemon"],
  },
  {
    id: "agy",
    name: "Antigravity",
    command: "agy",
    description: "Antigravity interactive CLI coding agent",
    defaultArgs: [],
  },
];

export const VALID_WORKER_AGENT_IDS = new Set<string>(["claude", "codex", "agy", "custom"]);

export function detectWorkerAgents(opts: PathLookupOptions = {}): WorkerAgentInfo[] {
  const agents: WorkerAgentInfo[] = KNOWN_AGENTS.map((spec) => {
    const resolvedPath = resolveExecutableOnPath(spec.command, opts);
    return {
      id: spec.id,
      name: spec.name,
      command: spec.command,
      installed: resolvedPath !== undefined,
      ...(resolvedPath !== undefined ? { resolvedPath } : {}),
      description: spec.description,
      defaultArgs: [...spec.defaultArgs],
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
    customCommand?: string | string[];
    pathLookup?: PathLookupOptions;
  } = {},
): string[] {
  const prompt = opts.prompt?.trim() ?? "";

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
  const resolved = resolveExecutableOnPath(spec.command, opts.pathLookup);
  const bin = resolved ?? spec.command;
  const argv = [bin, ...spec.defaultArgs];
  if (prompt !== "") argv.push(prompt);
  return argv;
}

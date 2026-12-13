import { readFileSync } from "node:fs";
import { atomicWriteFile } from "./atomic-fs.ts";
import { IntegrationError } from "./types.ts";

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strictly parses a JSON config file. Missing or blank files yield `{}`.
 * Malformed JSON or non-object roots throw a friendly 400 IntegrationError
 * so the user's file is never wiped or corrupted.
 */
export function readStrictJsonConfig(
  configPath: string,
  toolName: string,
): { exists: boolean; config: JsonObject } {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, config: {} };
    }
    throw new IntegrationError(
      `Could not read ${toolName} config at ${configPath}: ${(err as Error).message}`,
      500,
      "IO_ERROR",
    );
  }

  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (cleaned === "") {
    return { exists: true, config: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new IntegrationError(
      `Cannot update ${toolName} config because ${configPath} contains invalid JSON. Fix the syntax error in that file and try again.`,
      400,
      "MALFORMED_CONFIG",
    );
  }

  if (!isPlainObject(parsed)) {
    throw new IntegrationError(
      `Cannot update ${toolName} config because ${configPath} must contain a JSON object at the top level.`,
      400,
      "MALFORMED_CONFIG",
    );
  }

  return { exists: true, config: parsed };
}

/**
 * Best-effort read of `mcpServers.knowns.command` for status detection.
 * Never throws on missing or malformed config files.
 */
export function readJsonMcpCommand(configPath: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return undefined;
  }

  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (cleaned === "") return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return undefined;
  }

  if (!isPlainObject(parsed)) return undefined;
  const servers = parsed.mcpServers;
  if (!isPlainObject(servers)) return undefined;
  const knowns = servers.knowns;
  if (!isPlainObject(knowns)) return undefined;

  if (typeof knowns.command === "string" && knowns.command.trim() !== "") {
    return knowns.command;
  }
  if (
    Array.isArray(knowns.command) &&
    typeof knowns.command[0] === "string" &&
    knowns.command[0].trim() !== ""
  ) {
    return knowns.command[0];
  }
  return undefined;
}

/**
 * Merges `mcpServers.knowns` into a JSON config file while preserving all
 * existing top-level keys and sibling MCP servers, written atomically.
 */
export function upsertJsonMcpServer(
  configPath: string,
  toolName: string,
  command: string,
  args: readonly string[],
): void {
  const { config } = readStrictJsonConfig(configPath, toolName);
  const existingServers = config.mcpServers;
  if (existingServers !== undefined && !isPlainObject(existingServers)) {
    throw new IntegrationError(
      `Cannot update ${toolName} config because "mcpServers" in ${configPath} is not a JSON object.`,
      400,
      "MALFORMED_CONFIG",
    );
  }

  const servers: JsonObject = existingServers ? { ...existingServers } : {};
  servers.knowns = { command, args: [...args] };
  const nextConfig: JsonObject = { ...config, mcpServers: servers };
  atomicWriteFile(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
}

/**
 * Removes ONLY `mcpServers.knowns` from a JSON config file, leaving all sibling
 * MCP servers and top-level keys untouched. Succeeds idempotently if absent.
 */
export function removeJsonMcpServer(configPath: string, toolName: string): boolean {
  const { exists, config } = readStrictJsonConfig(configPath, toolName);
  if (!exists) return false;

  const existingServers = config.mcpServers;
  if (existingServers === undefined) return false;
  if (!isPlainObject(existingServers)) {
    throw new IntegrationError(
      `Cannot update ${toolName} config because "mcpServers" in ${configPath} is not a JSON object.`,
      400,
      "MALFORMED_CONFIG",
    );
  }

  if (!Object.hasOwn(existingServers, "knowns")) {
    return false;
  }

  const nextServers: JsonObject = {};
  for (const [key, value] of Object.entries(existingServers)) {
    if (key !== "knowns") nextServers[key] = value;
  }

  const nextConfig: JsonObject = { ...config, mcpServers: nextServers };
  atomicWriteFile(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
  return true;
}

/**
 * Best-effort read of OpenCode's `mcp.knowns.command[0]` (`~/.config/opencode/opencode.json`).
 */
export function readOpenCodeMcpCommand(configPath: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return undefined;
  }

  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (cleaned === "") return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return undefined;
  }

  if (!isPlainObject(parsed)) return undefined;
  const mcp = parsed.mcp;
  if (!isPlainObject(mcp)) return undefined;
  const knowns = mcp.knowns;
  if (!isPlainObject(knowns)) return undefined;

  if (
    Array.isArray(knowns.command) &&
    typeof knowns.command[0] === "string" &&
    knowns.command[0].trim() !== ""
  ) {
    return knowns.command[0];
  }
  if (typeof knowns.command === "string" && knowns.command.trim() !== "") {
    return knowns.command;
  }
  return undefined;
}

/**
 * Merges `mcp.knowns = { type: "local", command: [cmd, ...args], enabled: true }` into OpenCode's JSON config.
 */
export function upsertOpenCodeMcpServer(
  configPath: string,
  toolName: string,
  command: string,
  args: readonly string[],
): void {
  const { config } = readStrictJsonConfig(configPath, toolName);
  const existingMcp = config.mcp;
  if (existingMcp !== undefined && !isPlainObject(existingMcp)) {
    throw new IntegrationError(
      `Cannot update ${toolName} config because "mcp" in ${configPath} is not a JSON object.`,
      400,
      "MALFORMED_CONFIG",
    );
  }

  const mcp: JsonObject = existingMcp ? { ...existingMcp } : {};
  mcp.knowns = { type: "local", command: [command, ...args], enabled: true };
  const nextConfig: JsonObject = { ...config, mcp };
  atomicWriteFile(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
}

/**
 * Removes ONLY `mcp.knowns` from OpenCode's JSON config, preserving sibling MCP entries.
 */
export function removeOpenCodeMcpServer(configPath: string, toolName: string): boolean {
  const { exists, config } = readStrictJsonConfig(configPath, toolName);
  if (!exists) return false;

  const existingMcp = config.mcp;
  if (existingMcp === undefined) return false;
  if (!isPlainObject(existingMcp)) {
    throw new IntegrationError(
      `Cannot update ${toolName} config because "mcp" in ${configPath} is not a JSON object.`,
      400,
      "MALFORMED_CONFIG",
    );
  }

  if (!Object.hasOwn(existingMcp, "knowns")) {
    return false;
  }

  const nextMcp: JsonObject = {};
  for (const [key, value] of Object.entries(existingMcp)) {
    if (key !== "knowns") nextMcp[key] = value;
  }

  const nextConfig: JsonObject = { ...config, mcp: nextMcp };
  atomicWriteFile(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
  return true;
}

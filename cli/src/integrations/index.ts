import { existsSync, readFileSync } from "node:fs";
import { listSkillDirs, staleSkillDirs } from "../domain/instructions/index.ts";
import { syncGlobalSkills } from "../domain/setup/global.ts";
import { atomicWriteFile } from "./atomic-fs.ts";
import {
  type ResolvedIntegrationEnv,
  resolveIntegrationEnv,
  resolveMcpServerCommand,
} from "./env.ts";
import {
  readJsonMcpCommand,
  readOpenCodeMcpCommand,
  removeJsonMcpServer,
  removeOpenCodeMcpServer,
  upsertJsonMcpServer,
  upsertOpenCodeMcpServer,
} from "./json-config.ts";
import {
  findToolDefinition,
  isToolInstalled,
  resolveSkillsTargetDir,
  TOOL_REGISTRY,
  type ToolDefinition,
} from "./registry.ts";
import { readCodexMcpCommand, removeCodexMcpServer, upsertCodexMcpServer } from "./toml.ts";
import {
  ALL_INTEGRATION_IDS,
  type ConnectIntegrationResult,
  type DisconnectIntegrationResult,
  type IntegrationEnv,
  IntegrationError,
  type IntegrationId,
  type IntegrationInfo,
  type IntegrationStatus,
  isIntegrationId,
  type ListIntegrationsResult,
} from "./types.ts";

export {
  joinPath,
  resolveIntegrationEnv,
  resolveMcpServerCommand,
  resolveSyncedBinaryPath,
} from "./env.ts";
export { TOOL_REGISTRY, type ToolDefinition } from "./registry.ts";
export { readCodexMcpCommand, removeCodexMcpServer, upsertCodexMcpServer } from "./toml.ts";
export {
  ALL_INTEGRATION_IDS,
  type ConnectIntegrationResult,
  type DisconnectIntegrationResult,
  type IntegrationEnv,
  IntegrationError,
  type IntegrationId,
  type IntegrationInfo,
  type IntegrationStatus,
  isIntegrationId,
  type ListIntegrationsResult,
};

const STATUS_RANK: Record<IntegrationStatus, number> = {
  connected: 0,
  ready: 1,
  not_installed: 2,
};

function readConfiguredBinary(tool: ToolDefinition, configPath: string): string | undefined {
  if (tool.format === "toml") {
    try {
      const content = readFileSync(configPath, "utf8");
      return readCodexMcpCommand(content);
    } catch {
      return undefined;
    }
  }
  if (tool.format === "opencode-json") {
    return readOpenCodeMcpCommand(configPath);
  }
  return readJsonMcpCommand(configPath);
}

function areSkillsSynced(tool: ToolDefinition, env: ResolvedIntegrationEnv): boolean | undefined {
  const dir = resolveSkillsTargetDir(tool, env);
  if (!dir) return undefined;
  try {
    if (!existsSync(dir)) return false;
    if (listSkillDirs().length === 0) return false;
    return staleSkillDirs([dir]).length === 0;
  } catch {
    return false;
  }
}

function inspectTool(tool: ToolDefinition, env: ResolvedIntegrationEnv): IntegrationInfo {
  const configPath = tool.resolveConfigPath(env);
  const binaryPath = readConfiguredBinary(tool, configPath);
  const connected = binaryPath !== undefined;
  const installed = connected || isToolInstalled(tool, env);
  const status: IntegrationStatus = connected ? "connected" : installed ? "ready" : "not_installed";
  const skillsSynced = areSkillsSynced(tool, env);

  const info: IntegrationInfo = {
    id: tool.id,
    name: tool.name,
    description: tool.description,
    installed,
    connected,
    status,
    configPath,
    needsRestart: tool.needsRestart,
    restartHint: tool.restartHint,
  };
  if (binaryPath !== undefined) info.binaryPath = binaryPath;
  if (skillsSynced !== undefined) info.skillsSynced = skillsSynced;
  return info;
}

function requireTool(id: string): ToolDefinition {
  const tool = findToolDefinition(id);
  if (!tool) {
    throw new IntegrationError(
      `Unknown integration "${id}". Supported integrations: ${ALL_INTEGRATION_IDS.join(", ")}.`,
      404,
      "UNKNOWN_INTEGRATION",
    );
  }
  return tool;
}

/**
 * Resolves the canonical config file path for a supported tool under the given env.
 */
export function resolveToolConfigPath(
  id: IntegrationId,
  envOverrides?: Partial<IntegrationEnv>,
): string {
  const tool = requireTool(id);
  return tool.resolveConfigPath(resolveIntegrationEnv(envOverrides));
}

/**
 * Detects installation and Knowns MCP connection status for all 6 supported tools.
 * Connected and ready tools are surfaced first in deterministic priority order.
 */
export function listIntegrations(envOverrides?: Partial<IntegrationEnv>): ListIntegrationsResult {
  const env = resolveIntegrationEnv(envOverrides);
  const priority = new Map<IntegrationId, number>(
    ALL_INTEGRATION_IDS.map((id, index) => [id, index]),
  );

  const integrations = TOOL_REGISTRY.map((tool) => inspectTool(tool, env)).sort((a, b) => {
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return (priority.get(a.id) ?? 0) - (priority.get(b.id) ?? 0);
  });

  return {
    integrations,
    syncedBinaryPath: env.syncedBinaryPath,
  };
}

/**
 * Inspects a single integration by id. Throws a 404 IntegrationError for unknown ids.
 */
export function getIntegration(
  id: string,
  envOverrides?: Partial<IntegrationEnv>,
): IntegrationInfo {
  const tool = requireTool(id);
  return inspectTool(tool, resolveIntegrationEnv(envOverrides));
}

/**
 * Connects Knowns MCP to the specified AI coding tool using an atomic config write
 * and syncs global skills when supported by that platform.
 */
export function connectIntegration(
  id: string,
  envOverrides?: Partial<IntegrationEnv>,
): ConnectIntegrationResult {
  const tool = requireTool(id);
  const env = resolveIntegrationEnv(envOverrides);
  const configPath = tool.resolveConfigPath(env);
  const mcpCmd = resolveMcpServerCommand(env);

  if (tool.format === "toml") {
    let existing = "";
    try {
      existing = readFileSync(configPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new IntegrationError(
          `Could not read ${tool.name} config at ${configPath}: ${(err as Error).message}`,
          500,
          "IO_ERROR",
        );
      }
    }
    const updated = upsertCodexMcpServer(existing, mcpCmd.command, mcpCmd.args);
    try {
      atomicWriteFile(configPath, updated);
    } catch (err) {
      throw new IntegrationError(
        `Could not save ${tool.name} config at ${configPath}: ${(err as Error).message}`,
        500,
        "IO_ERROR",
      );
    }
  } else if (tool.format === "opencode-json") {
    try {
      upsertOpenCodeMcpServer(configPath, tool.name, mcpCmd.command, mcpCmd.args);
    } catch (err) {
      if (err instanceof IntegrationError) throw err;
      throw new IntegrationError(
        `Could not save ${tool.name} config at ${configPath}: ${(err as Error).message}`,
        500,
        "IO_ERROR",
      );
    }
  } else {
    try {
      upsertJsonMcpServer(configPath, tool.name, mcpCmd.command, mcpCmd.args);
    } catch (err) {
      if (err instanceof IntegrationError) throw err;
      throw new IntegrationError(
        `Could not save ${tool.name} config at ${configPath}: ${(err as Error).message}`,
        500,
        "IO_ERROR",
      );
    }
  }

  let warning: string | undefined;
  if (tool.skillsPlatform) {
    try {
      syncGlobalSkills(env.homeDir, [tool.skillsPlatform]);
    } catch (err) {
      warning = `Connected MCP, but syncing global skills failed: ${(err as Error).message}`;
    }
  }

  const integration = inspectTool(tool, env);
  const result: ConnectIntegrationResult = {
    ok: true,
    integration,
    restartHint: tool.restartHint,
  };
  if (warning !== undefined) result.warning = warning;
  return result;
}

/**
 * Disconnects Knowns MCP from the specified AI coding tool cleanly and atomically,
 * preserving all sibling MCP servers and unrelated configuration keys.
 */
export function disconnectIntegration(
  id: string,
  envOverrides?: Partial<IntegrationEnv>,
): DisconnectIntegrationResult {
  const tool = requireTool(id);
  const env = resolveIntegrationEnv(envOverrides);
  const configPath = tool.resolveConfigPath(env);

  if (tool.format === "toml") {
    let existing = "";
    let fileExists = true;
    try {
      existing = readFileSync(configPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        fileExists = false;
      } else {
        throw new IntegrationError(
          `Could not read ${tool.name} config at ${configPath}: ${(err as Error).message}`,
          500,
          "IO_ERROR",
        );
      }
    }
    if (fileExists) {
      const { content, removed } = removeCodexMcpServer(existing);
      if (removed) {
        try {
          atomicWriteFile(configPath, content);
        } catch (err) {
          throw new IntegrationError(
            `Could not save ${tool.name} config at ${configPath}: ${(err as Error).message}`,
            500,
            "IO_ERROR",
          );
        }
      }
    }
  } else if (tool.format === "opencode-json") {
    try {
      removeOpenCodeMcpServer(configPath, tool.name);
    } catch (err) {
      if (err instanceof IntegrationError) throw err;
      throw new IntegrationError(
        `Could not save ${tool.name} config at ${configPath}: ${(err as Error).message}`,
        500,
        "IO_ERROR",
      );
    }
  } else {
    try {
      removeJsonMcpServer(configPath, tool.name);
    } catch (err) {
      if (err instanceof IntegrationError) throw err;
      throw new IntegrationError(
        `Could not save ${tool.name} config at ${configPath}: ${(err as Error).message}`,
        500,
        "IO_ERROR",
      );
    }
  }

  const integration = inspectTool(tool, env);
  return {
    ok: true,
    integration,
  };
}

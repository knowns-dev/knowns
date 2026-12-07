import { existsSync } from "node:fs";
import { joinPath, type ResolvedIntegrationEnv } from "./env.ts";
import type { IntegrationId } from "./types.ts";

export type ConfigFormat = "json" | "toml";

export interface ToolDefinition {
  id: IntegrationId;
  name: string;
  description: string;
  format: ConfigFormat;
  needsRestart: boolean;
  restartHint: string;
  /** Platform id passed to `syncGlobalSkills`, if this tool supports global skills. */
  skillsPlatform?: "claude-code" | "cursor" | "codex" | "antigravity";
  /** Optional CLI binary name to probe on PATH for installation detection. */
  cliBinary?: string;
  resolveConfigPath(env: ResolvedIntegrationEnv): string;
  detectPaths(env: ResolvedIntegrationEnv): string[];
}

export const TOOL_REGISTRY: readonly ToolDefinition[] = [
  {
    id: "cursor",
    name: "Cursor",
    description: "AI code editor with built-in MCP server support",
    format: "json",
    needsRestart: true,
    restartHint: "Restart Cursor or reload MCP servers in Cursor Settings to activate Knowns.",
    skillsPlatform: "cursor",
    resolveConfigPath: (env) => joinPath(env.homeDir, ".cursor", "mcp.json"),
    detectPaths: (env) => {
      if (env.platform === "darwin") {
        return [
          ...env.applicationsDirs.map((dir) => joinPath(dir, "Cursor.app")),
          joinPath(env.homeDir, ".cursor"),
        ];
      }
      if (env.platform === "win32") {
        return [
          joinPath(env.localAppDataDir, "Programs", "cursor"),
          joinPath(env.homeDir, ".cursor"),
        ];
      }
      return [joinPath(env.homeDir, ".cursor")];
    },
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    description: "Anthropic's desktop app for Claude with local MCP tools",
    format: "json",
    needsRestart: true,
    restartHint: "Quit and reopen Claude Desktop to activate Knowns.",
    resolveConfigPath: (env) => {
      if (env.platform === "darwin") {
        return joinPath(
          env.homeDir,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        );
      }
      if (env.platform === "win32") {
        return joinPath(env.appDataDir, "Claude", "claude_desktop_config.json");
      }
      return joinPath(env.homeDir, ".config", "claude", "claude_desktop_config.json");
    },
    detectPaths: (env) => {
      if (env.platform === "darwin") {
        return [
          ...env.applicationsDirs.map((dir) => joinPath(dir, "Claude.app")),
          joinPath(env.homeDir, "Library", "Application Support", "Claude"),
        ];
      }
      if (env.platform === "win32") {
        return [
          joinPath(env.localAppDataDir, "AnthropicClaude"),
          joinPath(env.appDataDir, "Claude"),
        ];
      }
      return [joinPath(env.homeDir, ".config", "claude")];
    },
  },
  {
    id: "claude-code",
    name: "Claude Code",
    description: "Anthropic's agentic coding tool with global MCP and /kn-* skills",
    format: "json",
    needsRestart: true,
    restartHint: "Start a new Claude Code session to activate Knowns.",
    skillsPlatform: "claude-code",
    cliBinary: "claude",
    resolveConfigPath: (env) => joinPath(env.homeDir, ".claude.json"),
    detectPaths: (env) => [joinPath(env.homeDir, ".claude"), joinPath(env.homeDir, ".claude.json")],
  },
  {
    id: "codex",
    name: "Codex",
    description: "OpenAI's Codex coding agent with TOML MCP config and global skills",
    format: "toml",
    needsRestart: true,
    restartHint: "Restart Codex or open a new session to activate Knowns.",
    skillsPlatform: "codex",
    cliBinary: "codex",
    resolveConfigPath: (env) => joinPath(env.homeDir, ".codex", "config.toml"),
    detectPaths: (env) => {
      if (env.platform === "darwin") {
        return [
          ...env.applicationsDirs.map((dir) => joinPath(dir, "Codex.app")),
          joinPath(env.homeDir, ".codex"),
        ];
      }
      if (env.platform === "win32") {
        return [
          joinPath(env.localAppDataDir, "Programs", "Codex"),
          joinPath(env.homeDir, ".codex"),
        ];
      }
      return [joinPath(env.homeDir, ".codex")];
    },
  },
  {
    id: "antigravity",
    name: "Antigravity",
    description: "Google Antigravity agent IDE & CLI with global MCP and skills",
    format: "json",
    needsRestart: true,
    restartHint: "Restart Antigravity or reload MCP servers to activate Knowns.",
    skillsPlatform: "antigravity",
    cliBinary: "agy",
    resolveConfigPath: (env) => joinPath(env.homeDir, ".gemini", "antigravity", "mcp_config.json"),
    detectPaths: (env) => {
      if (env.platform === "darwin") {
        return [
          ...env.applicationsDirs.map((dir) => joinPath(dir, "Antigravity.app")),
          joinPath(env.homeDir, ".gemini", "antigravity"),
          joinPath(env.homeDir, ".gemini", "antigravity-cli"),
        ];
      }
      if (env.platform === "win32") {
        return [
          joinPath(env.localAppDataDir, "Programs", "Antigravity"),
          joinPath(env.homeDir, ".gemini", "antigravity"),
          joinPath(env.homeDir, ".gemini", "antigravity-cli"),
        ];
      }
      return [
        joinPath(env.homeDir, ".gemini", "antigravity"),
        joinPath(env.homeDir, ".gemini", "antigravity-cli"),
      ];
    },
  },
  {
    id: "windsurf",
    name: "Windsurf",
    description: "Codeium's AI IDE with Cascade MCP integration",
    format: "json",
    needsRestart: true,
    restartHint: "Restart Windsurf or refresh MCP servers in Cascade to activate Knowns.",
    resolveConfigPath: (env) => joinPath(env.homeDir, ".codeium", "windsurf", "mcp_config.json"),
    detectPaths: (env) => {
      if (env.platform === "darwin") {
        return [
          ...env.applicationsDirs.map((dir) => joinPath(dir, "Windsurf.app")),
          joinPath(env.homeDir, ".codeium", "windsurf"),
        ];
      }
      if (env.platform === "win32") {
        return [
          joinPath(env.localAppDataDir, "Programs", "Windsurf"),
          joinPath(env.homeDir, ".codeium", "windsurf"),
        ];
      }
      return [joinPath(env.homeDir, ".codeium", "windsurf")];
    },
  },
];

export function findToolDefinition(id: string): ToolDefinition | undefined {
  return TOOL_REGISTRY.find((tool) => tool.id === id);
}

export function isToolInstalled(tool: ToolDefinition, env: ResolvedIntegrationEnv): boolean {
  for (const candidate of tool.detectPaths(env)) {
    try {
      if (existsSync(candidate)) return true;
    } catch {
      // Ignore unreadable path
    }
  }
  if (tool.cliBinary) {
    try {
      if (env.lookPath(tool.cliBinary) !== undefined) return true;
    } catch {
      // Ignore PATH lookup errors
    }
  }
  return false;
}

export function resolveSkillsTargetDir(
  tool: ToolDefinition,
  env: ResolvedIntegrationEnv,
): string | undefined {
  if (!tool.skillsPlatform) return undefined;
  if (tool.skillsPlatform === "claude-code") {
    return joinPath(env.homeDir, ".claude", "skills");
  }
  return joinPath(env.homeDir, ".agents", "skills");
}

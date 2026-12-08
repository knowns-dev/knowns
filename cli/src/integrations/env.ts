import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { lookPath as defaultLookPath } from "../domain/setup/env.ts";
import { launcherPath, stableLauncherPath } from "../platform/launcher.ts";
import type { IntegrationEnv } from "./types.ts";

/**
 * Joins path segments using Windows rules when `base` is a Windows drive or UNC path,
 * and native rules otherwise. This allows simulating Windows path strings (`C:\Users\...`)
 * as well as real sandboxed temp directories (`/tmp/...`) on macOS/Linux in tests.
 */
export function joinPath(base: string, ...segments: string[]): string {
  if (/^[A-Za-z]:([\\/]|$)|^\\\\/.test(base)) {
    return win32.join(base, ...segments);
  }
  if (base.startsWith("/")) {
    return posix.join(base, ...segments);
  }
  return join(base, ...segments);
}

function binaryStem(p: string): string {
  return (p.replace(/^.*[\\/]/, "") || "").replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
}

/**
 * Resolves the executable path written into AI tool MCP configs (Decision D1).
 * Priority:
 *   1. Explicit `syncedBinaryPath` in IntegrationEnv
 *   2. `KNOWNS_SYNCED_BIN` environment variable (set by Knowns Desktop shell)
 *   3. Stable launcher path when invoked through the `knowns` native launcher
 *   4. Resolved `knowns` binary on PATH
 *   5. `process.execPath` when running as a compiled `knowns` binary (never `bun`/`node`)
 *   6. Fallback `"knowns"`
 */
export function resolveSyncedBinaryPath(overrides: Partial<IntegrationEnv> = {}): string {
  const direct = overrides.syncedBinaryPath?.trim();
  if (direct) return direct;

  const envMap = overrides.env ?? process.env;
  const fromEnv = envMap.KNOWNS_SYNCED_BIN?.trim();
  if (fromEnv) return fromEnv;

  const platform = overrides.platform ?? process.platform;

  const launcher = launcherPath(envMap, { platform });
  if (launcher) return stableLauncherPath(launcher);

  const findBin = overrides.lookPath ?? ((name: string) => defaultLookPath(name, envMap, platform));
  const onPath = findBin("knowns");
  if (onPath) return onPath;

  const execStem = binaryStem(process.execPath);
  if (execStem === "knowns" || execStem === "kn") {
    return process.execPath;
  }

  return "knowns";
}

export interface ResolvedMcpCommand {
  command: string;
  args: readonly string[];
}

/**
 * Resolves the MCP stdio server command/args to write into AI tool configs.
 * When the lightweight Rust `knowns-mcp-proxy` binary is installed next to the synced
 * `knowns` binary (and `KNOWNS_MCP_PROXY !== "0"`), prefers it (~4 MB RAM vs ~150+ MB
 * for the Bun binary). Falls back transparently to `<syncedBinaryPath> mcp`.
 */
export function resolveMcpServerCommand(env: ResolvedIntegrationEnv): ResolvedMcpCommand {
  if (env.env.KNOWNS_MCP_PROXY?.trim() !== "0") {
    const proxyName = env.platform === "win32" ? "knowns-mcp-proxy.exe" : "knowns-mcp-proxy";
    const bin = env.syncedBinaryPath;
    const isWinPath = /^[A-Za-z]:([\\/]|$)|^\\\\/.test(bin);
    const parent = isWinPath ? win32.dirname(bin) : dirname(bin);
    if (parent && parent !== "." && parent !== bin) {
      const sibling = joinPath(parent, proxyName);
      if (existsSync(sibling)) {
        return { command: sibling, args: ["mcp", "--stdio"] };
      }
    }
  }
  return { command: env.syncedBinaryPath, args: ["mcp"] };
}

export interface ResolvedIntegrationEnv extends IntegrationEnv {
  homeDir: string;
  appDataDir: string;
  localAppDataDir: string;
  platform: string;
  syncedBinaryPath: string;
  applicationsDirs: readonly string[];
  lookPath: (name: string) => string | undefined;
  env: Record<string, string | undefined>;
}

/**
 * Produces a complete, deterministic environment context from optional overrides.
 * When `homeDir` is explicitly overridden (e.g. in unit/route tests), host `/Applications`
 * and host `PATH` are not probed unless explicitly supplied.
 */
export function resolveIntegrationEnv(
  overrides: Partial<IntegrationEnv> = {},
): ResolvedIntegrationEnv {
  const platform = overrides.platform ?? process.platform;
  const envMap = overrides.env ?? process.env;
  const hasCustomHome = overrides.homeDir !== undefined && overrides.homeDir !== "";

  const homeDir =
    overrides.homeDir ??
    (platform === "win32" ? envMap.USERPROFILE || envMap.HOME : envMap.HOME) ??
    homedir();

  const appDataDir =
    overrides.appDataDir ??
    (hasCustomHome
      ? joinPath(homeDir, "AppData", "Roaming")
      : envMap.APPDATA || joinPath(homeDir, "AppData", "Roaming"));

  const localAppDataDir =
    overrides.localAppDataDir ??
    (hasCustomHome
      ? joinPath(homeDir, "AppData", "Local")
      : envMap.LOCALAPPDATA || joinPath(homeDir, "AppData", "Local"));

  const applicationsDirs: readonly string[] =
    overrides.applicationsDirs !== undefined
      ? overrides.applicationsDirs
      : platform === "darwin"
        ? hasCustomHome
          ? [joinPath(homeDir, "Applications")]
          : ["/Applications", joinPath(homeDir, "Applications")]
        : [];

  const resolvedLookPath: (name: string) => string | undefined =
    overrides.lookPath !== undefined
      ? overrides.lookPath
      : hasCustomHome && overrides.env?.PATH === undefined
        ? () => undefined
        : (name: string) => defaultLookPath(name, envMap, platform);

  const syncedBinaryPath = resolveSyncedBinaryPath({
    ...overrides,
    platform,
    env: envMap,
    lookPath: resolvedLookPath,
  });

  return {
    homeDir,
    appDataDir,
    localAppDataDir,
    platform,
    syncedBinaryPath,
    projectRoot: overrides.projectRoot,
    applicationsDirs,
    lookPath: resolvedLookPath,
    env: envMap,
  };
}

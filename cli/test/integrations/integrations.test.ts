import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ALL_INTEGRATION_IDS,
  connectIntegration,
  disconnectIntegration,
  getIntegration,
  type IntegrationEnv,
  IntegrationError,
  type IntegrationId,
  listIntegrations,
  readCodexMcpCommand,
  removeCodexMcpServer,
  resolveSyncedBinaryPath,
  resolveToolConfigPath,
  upsertCodexMcpServer,
} from "../../src/integrations/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "knowns-int-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("path resolution (macOS & Windows)", () => {
  test("resolves canonical macOS config paths for all tools", () => {
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir: "/Users/alice",
      syncedBinaryPath: "/Users/alice/.knowns/bin/knowns",
    };

    expect(resolveToolConfigPath("cursor", env)).toBe("/Users/alice/.cursor/mcp.json");
    expect(resolveToolConfigPath("claude-desktop", env)).toBe(
      "/Users/alice/Library/Application Support/Claude/claude_desktop_config.json",
    );
    expect(resolveToolConfigPath("claude-code", env)).toBe("/Users/alice/.claude.json");
    expect(resolveToolConfigPath("codex", env)).toBe("/Users/alice/.codex/config.toml");
    expect(resolveToolConfigPath("antigravity", env)).toBe(
      "/Users/alice/.gemini/antigravity/mcp_config.json",
    );
    expect(resolveToolConfigPath("windsurf", env)).toBe(
      "/Users/alice/.codeium/windsurf/mcp_config.json",
    );
    expect(resolveToolConfigPath("opencode", env)).toBe(
      "/Users/alice/.config/opencode/opencode.json",
    );
    expect(resolveToolConfigPath("pi", env)).toBe("/Users/alice/.pi/agent/mcp.json");
    expect(resolveToolConfigPath("kiro", env)).toBe("/Users/alice/.kiro/settings/mcp.json");
    expect(resolveToolConfigPath("grok", env)).toBe("/Users/alice/.grok/mcp.json");
    expect(resolveToolConfigPath("devin", env)).toBe("/Users/alice/.devin/mcp.json");
  });

  test("resolves canonical Windows config paths using %USERPROFILE% and %APPDATA%", () => {
    const env: IntegrationEnv = {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      appDataDir: "C:\\Users\\alice\\AppData\\Roaming",
      localAppDataDir: "C:\\Users\\alice\\AppData\\Local",
      syncedBinaryPath: "C:\\Users\\alice\\AppData\\Local\\knowns\\bin\\knowns.exe",
    };

    expect(resolveToolConfigPath("cursor", env)).toBe("C:\\Users\\alice\\.cursor\\mcp.json");
    expect(resolveToolConfigPath("claude-desktop", env)).toBe(
      "C:\\Users\\alice\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
    );
    expect(resolveToolConfigPath("claude-code", env)).toBe("C:\\Users\\alice\\.claude.json");
    expect(resolveToolConfigPath("codex", env)).toBe("C:\\Users\\alice\\.codex\\config.toml");
    expect(resolveToolConfigPath("antigravity", env)).toBe(
      "C:\\Users\\alice\\.gemini\\antigravity\\mcp_config.json",
    );
    expect(resolveToolConfigPath("windsurf", env)).toBe(
      "C:\\Users\\alice\\.codeium\\windsurf\\mcp_config.json",
    );
    expect(resolveToolConfigPath("opencode", env)).toBe(
      "C:\\Users\\alice\\.config\\opencode\\opencode.json",
    );
    expect(resolveToolConfigPath("pi", env)).toBe("C:\\Users\\alice\\.pi\\agent\\mcp.json");
    expect(resolveToolConfigPath("kiro", env)).toBe("C:\\Users\\alice\\.kiro\\settings\\mcp.json");
    expect(resolveToolConfigPath("grok", env)).toBe("C:\\Users\\alice\\.grok\\mcp.json");
    expect(resolveToolConfigPath("devin", env)).toBe("C:\\Users\\alice\\.devin\\mcp.json");
  });

  test("prefers KNOWNS_SYNCED_BIN env var over PATH fallback", () => {
    const resolved = resolveSyncedBinaryPath({
      platform: "darwin",
      env: { KNOWNS_SYNCED_BIN: "/Users/alice/.knowns/bin/knowns" },
      lookPath: () => "/usr/local/bin/knowns",
    });
    expect(resolved).toBe("/Users/alice/.knowns/bin/knowns");

    const fromPath = resolveSyncedBinaryPath({
      platform: "darwin",
      env: {},
      lookPath: () => "/opt/homebrew/bin/knowns",
    });
    expect(fromPath).toBe("/opt/homebrew/bin/knowns");

    const fallback = resolveSyncedBinaryPath({
      platform: "darwin",
      env: {},
      lookPath: () => undefined,
    });
    expect(fallback).toBe("knowns");
  });
});

describe("detection, sorting, and status transitions", () => {
  test("transitions not_installed -> ready -> connected -> ready for all tools on macOS", () => {
    const root = makeTempDir();
    const homeDir = join(root, "home");
    const appsDir = join(root, "Applications");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(appsDir, { recursive: true });

    const syncedBinaryPath = "/Users/vibe/.knowns/bin/knowns";
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      applicationsDirs: [appsDir],
      syncedBinaryPath,
    };

    // 1. Fresh machine: all registered tools are not_installed
    const initial = listIntegrations(env);
    expect(initial.syncedBinaryPath).toBe(syncedBinaryPath);
    expect(initial.integrations.map((i) => i.id)).toEqual([...ALL_INTEGRATION_IDS]);
    for (const item of initial.integrations) {
      expect(item.installed).toBe(false);
      expect(item.connected).toBe(false);
      expect(item.status).toBe("not_installed");
      expect(item.binaryPath).toBeUndefined();
    }

    // 2. Simulate installation for each tool
    mkdirSync(join(appsDir, "Cursor.app"));
    mkdirSync(join(appsDir, "Claude.app"));
    mkdirSync(join(homeDir, ".claude"));
    mkdirSync(join(homeDir, ".codex"));
    mkdirSync(join(appsDir, "Antigravity.app"));
    mkdirSync(join(appsDir, "Windsurf.app"));
    mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
    mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
    mkdirSync(join(appsDir, "Kiro.app"));
    mkdirSync(join(homeDir, ".grok"), { recursive: true });
    mkdirSync(join(homeDir, ".devin"), { recursive: true });

    for (const id of ALL_INTEGRATION_IDS) {
      const ready = getIntegration(id, env);
      expect(ready.installed).toBe(true);
      expect(ready.connected).toBe(false);
      expect(ready.status).toBe("ready");

      // 3. Connect
      const connected = connectIntegration(id, env);
      expect(connected.ok).toBe(true);
      expect(connected.restartHint).toBeTruthy();
      expect(connected.integration.installed).toBe(true);
      expect(connected.integration.connected).toBe(true);
      expect(connected.integration.status).toBe("connected");
      expect(connected.integration.binaryPath).toBe(syncedBinaryPath);

      // No leftover .tmp files in config directory after atomic write
      const entries = readdirSync(dirname(connected.integration.configPath));
      expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false);

      // 4. Disconnect
      const disconnected = disconnectIntegration(id, env);
      expect(disconnected.ok).toBe(true);
      expect(disconnected.integration.installed).toBe(true);
      expect(disconnected.integration.connected).toBe(false);
      expect(disconnected.integration.status).toBe("ready");
      expect(disconnected.integration.binaryPath).toBeUndefined();
    }
  });

  test("detects Windows installations and writes Windows binary path verbatim", () => {
    const root = makeTempDir("knowns-win-");
    const homeDir = join(root, "Users", "alice");
    const appDataDir = join(homeDir, "AppData", "Roaming");
    const localAppDataDir = join(homeDir, "AppData", "Local");
    mkdirSync(join(localAppDataDir, "AnthropicClaude"), { recursive: true });
    mkdirSync(join(localAppDataDir, "Programs", "cursor"), { recursive: true });
    mkdirSync(join(homeDir, ".codex"), { recursive: true });

    const winBin = "C:\\Users\\alice\\AppData\\Local\\knowns\\bin\\knowns.exe";
    const env: IntegrationEnv = {
      platform: "win32",
      homeDir,
      appDataDir,
      localAppDataDir,
      syncedBinaryPath: winBin,
    };

    expect(getIntegration("claude-desktop", env).status).toBe("ready");
    expect(getIntegration("cursor", env).status).toBe("ready");
    expect(getIntegration("codex", env).status).toBe("ready");
    expect(getIntegration("windsurf", env).status).toBe("not_installed");

    // Connect Claude Desktop on simulated Windows
    const claudeRes = connectIntegration("claude-desktop", env);
    expect(claudeRes.integration.configPath).toBe(
      join(appDataDir, "Claude", "claude_desktop_config.json"),
    );
    const claudeJson = JSON.parse(readFileSync(claudeRes.integration.configPath, "utf8")) as {
      mcpServers: { knowns: { command: string; args: string[] } };
    };
    expect(claudeJson.mcpServers.knowns).toEqual({ command: winBin, args: ["mcp"] });
    expect(getIntegration("claude-desktop", env).binaryPath).toBe(winBin);

    // Connect Codex on simulated Windows (verifying backslash escaping in TOML round-trip)
    const codexRes = connectIntegration("codex", env);
    expect(codexRes.integration.binaryPath).toBe(winBin);
    const codexToml = readFileSync(codexRes.integration.configPath, "utf8");
    expect(readCodexMcpCommand(codexToml)).toBe(winBin);
  });

  test("detects CLI tools via PATH lookup and sorts connected -> ready -> not_installed", () => {
    const homeDir = makeTempDir();
    mkdirSync(join(homeDir, ".codeium", "windsurf"), { recursive: true });

    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: "/Users/test/.knowns/bin/knowns",
      lookPath: (name) => (name === "claude" ? "/usr/local/bin/claude" : undefined),
    };

    connectIntegration("windsurf", env);

    const { integrations } = listIntegrations(env);
    // windsurf is connected -> first; claude-code is ready via PATH -> second; rest are not_installed
    expect(integrations[0]?.id).toBe("windsurf");
    expect(integrations[0]?.status).toBe("connected");
    expect(integrations[1]?.id).toBe("claude-code");
    expect(integrations[1]?.status).toBe("ready");
    expect(integrations.slice(2).every((i) => i.status === "not_installed")).toBe(true);
  });
});

describe("config preservation and safety (NFR-2)", () => {
  const jsonToolIds: IntegrationId[] = [
    "cursor",
    "claude-desktop",
    "claude-code",
    "antigravity",
    "windsurf",
    "pi",
    "kiro",
    "grok",
    "devin",
  ];

  test("connect and disconnect preserve sibling MCP servers and unrelated keys in all JSON tools", () => {
    const homeDir = makeTempDir();
    const binPath = "/Users/dev/.knowns/bin/knowns";
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: binPath,
    };

    for (const id of jsonToolIds) {
      const configPath = resolveToolConfigPath(id, env);
      mkdirSync(dirname(configPath), { recursive: true });

      const original = {
        theme: "dark",
        telemetry: false,
        nested: { keep: [1, 2, 3] },
        mcpServers: {
          filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"] },
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_secret" },
          },
        },
      };
      writeFileSync(configPath, `${JSON.stringify(original, null, 2)}\n`);

      connectIntegration(id, env);
      const afterConnect = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      expect(afterConnect.theme).toBe("dark");
      expect(afterConnect.telemetry).toBe(false);
      expect(afterConnect.nested).toEqual({ keep: [1, 2, 3] });
      expect(afterConnect.mcpServers).toEqual({
        ...original.mcpServers,
        knowns: { command: binPath, args: ["mcp"] },
      });

      disconnectIntegration(id, env);
      const afterDisconnect = JSON.parse(readFileSync(configPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(afterDisconnect).toEqual(original);
    }
  });

  test("OpenCode opencode-json connect and disconnect preserve sibling MCP servers and unrelated keys", () => {
    const homeDir = makeTempDir();
    const binPath = "/Users/dev/.knowns/bin/knowns";
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: binPath,
    };

    const configPath = resolveToolConfigPath("opencode", env);
    mkdirSync(dirname(configPath), { recursive: true });

    const original = {
      $schema: "https://opencode.ai/config.json",
      theme: "dark",
      mcp: {
        github: {
          type: "local",
          command: ["npx", "-y", "@modelcontextprotocol/server-github"],
          enabled: true,
        },
      },
    };
    writeFileSync(configPath, `${JSON.stringify(original, null, 2)}\n`);

    const connected = connectIntegration("opencode", env);
    expect(connected.ok).toBe(true);
    expect(connected.integration.connected).toBe(true);
    expect(connected.integration.binaryPath).toBe(binPath);

    const afterConnect = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(afterConnect.$schema).toBe("https://opencode.ai/config.json");
    expect(afterConnect.theme).toBe("dark");
    expect(afterConnect.mcp).toEqual({
      ...original.mcp,
      knowns: {
        type: "local",
        command: [binPath, "mcp"],
        enabled: true,
      },
    });

    const disconnected = disconnectIntegration("opencode", env);
    expect(disconnected.ok).toBe(true);
    expect(disconnected.integration.connected).toBe(false);
    expect(disconnected.integration.binaryPath).toBeUndefined();

    const afterDisconnect = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(afterDisconnect).toEqual(original);
  });

  test("Codex TOML connect and disconnect preserve sibling MCP servers, features, and comments", () => {
    const homeDir = makeTempDir();
    const binPath = "/Users/dev/.knowns/bin/knowns";
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: binPath,
    };

    const configPath = resolveToolConfigPath("codex", env);
    mkdirSync(dirname(configPath), { recursive: true });

    const originalToml = [
      "# User Codex configuration",
      'model = "gpt-5"',
      "",
      "[features]",
      "hooks = true",
      "",
      "[mcp_servers.filesystem]",
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]',
      "",
      "[mcp_servers.github]",
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-github"]',
      "",
    ].join("\n");
    writeFileSync(configPath, originalToml);

    connectIntegration("codex", env);
    const afterConnect = readFileSync(configPath, "utf8");
    expect(afterConnect).toContain("# User Codex configuration");
    expect(afterConnect).toContain('model = "gpt-5"');
    expect(afterConnect).toContain("[features]\nhooks = true");
    expect(afterConnect).toContain("[mcp_servers.filesystem]");
    expect(afterConnect).toContain("[mcp_servers.github]");
    expect(afterConnect).toContain(`[mcp_servers.knowns]\ncommand = "${binPath}"\nargs = ["mcp"]`);

    // Re-connecting updates in place without duplicating the section
    const updatedBin = "/Users/dev/.knowns/bin/knowns-v2";
    connectIntegration("codex", { ...env, syncedBinaryPath: updatedBin });
    const afterReconnect = readFileSync(configPath, "utf8");
    expect(afterReconnect.match(/\[mcp_servers\.knowns\]/g)?.length).toBe(1);
    expect(readCodexMcpCommand(afterReconnect)).toBe(updatedBin);

    disconnectIntegration("codex", env);
    const afterDisconnect = readFileSync(configPath, "utf8");
    expect(afterDisconnect).not.toContain("[mcp_servers.knowns]");
    expect(afterDisconnect).toContain("# User Codex configuration");
    expect(afterDisconnect).toContain('model = "gpt-5"');
    expect(afterDisconnect).toContain("[features]\nhooks = true");
    expect(afterDisconnect).toContain("[mcp_servers.filesystem]");
    expect(afterDisconnect).toContain("[mcp_servers.github]");
    expect(afterDisconnect).toBe(originalToml);
  });

  test("Codex TOML removal handles middle section and nested subtables", () => {
    const toml = [
      "[mcp_servers.filesystem]",
      'command = "fs-srv"',
      "",
      "[mcp_servers.knowns]",
      'command = "/bin/knowns"',
      'args = ["mcp"]',
      "",
      "[mcp_servers.knowns.env]",
      'KNOWNS_DEBUG = "1"',
      "",
      "[mcp_servers.github]",
      'command = "gh-srv"',
      "",
    ].join("\n");

    const updated = upsertCodexMcpServer(toml, "/new/knowns", ["mcp"]);
    expect(updated).toContain('command = "/new/knowns"');
    expect(updated).toContain("[mcp_servers.filesystem]");
    expect(updated).toContain("[mcp_servers.github]");

    const { content, removed } = removeCodexMcpServer(updated);
    expect(removed).toBe(true);
    expect(content).not.toContain("knowns");
    expect(content).toContain("[mcp_servers.filesystem]");
    expect(content).toContain("[mcp_servers.github]");
  });

  test("malformed JSON config is NOT overwritten and throws 400 IntegrationError", () => {
    const homeDir = makeTempDir();
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: "/Users/dev/.knowns/bin/knowns",
    };

    const configPath = resolveToolConfigPath("cursor", env);
    mkdirSync(dirname(configPath), { recursive: true });
    const brokenContent = '{ "mcpServers": { "filesystem": { "command": "npx" } '; // missing braces
    writeFileSync(configPath, brokenContent);

    // listIntegrations does not crash on a broken config file
    const listed = listIntegrations(env);
    expect(listed.integrations.find((i) => i.id === "cursor")?.connected).toBe(false);

    // connect throws 400 IntegrationError and preserves the broken file byte-for-byte
    let caught: unknown;
    try {
      connectIntegration("cursor", env);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IntegrationError);
    expect((caught as IntegrationError).status).toBe(400);
    expect((caught as IntegrationError).code).toBe("MALFORMED_CONFIG");
    expect(readFileSync(configPath, "utf8")).toBe(brokenContent);

    // disconnect also refuses to wipe a malformed file
    expect(() => disconnectIntegration("cursor", env)).toThrow(IntegrationError);
    expect(readFileSync(configPath, "utf8")).toBe(brokenContent);
  });

  test("disconnect is idempotent when config file does not exist", () => {
    const homeDir = makeTempDir();
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: "/Users/dev/.knowns/bin/knowns",
    };

    for (const id of ALL_INTEGRATION_IDS) {
      const configPath = resolveToolConfigPath(id, env);
      const res = disconnectIntegration(id, env);
      expect(res.ok).toBe(true);
      expect(res.integration.connected).toBe(false);
      expect(existsSync(configPath)).toBe(false);
    }
  });

  test("connect syncs global skills for supported platforms", () => {
    const homeDir = makeTempDir();
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: "/Users/dev/.knowns/bin/knowns",
    };

    const claudeCode = connectIntegration("claude-code", env);
    expect(claudeCode.integration.skillsSynced).toBe(true);
    expect(existsSync(join(homeDir, ".claude", "skills"))).toBe(true);

    const codex = connectIntegration("codex", env);
    expect(codex.integration.skillsSynced).toBe(true);
    expect(existsSync(join(homeDir, ".agents", "skills"))).toBe(true);

    const claudeDesktop = connectIntegration("claude-desktop", env);
    expect(claudeDesktop.integration.skillsSynced).toBeUndefined();
  });

  test("unknown integration id throws 404 IntegrationError", () => {
    const homeDir = makeTempDir();
    const env: IntegrationEnv = { platform: "darwin", homeDir };

    for (const fn of [
      () => getIntegration("vscode", env),
      () => connectIntegration("vscode", env),
      () => disconnectIntegration("vscode", env),
    ]) {
      let err: unknown;
      try {
        fn();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(IntegrationError);
      expect((err as IntegrationError).status).toBe(404);
      expect((err as IntegrationError).code).toBe("UNKNOWN_INTEGRATION");
    }
  });

  test("prefers sibling knowns-mcp-proxy binary when installed and respects KNOWNS_MCP_PROXY=0", () => {
    const homeDir = makeTempDir();
    const binDir = join(homeDir, ".knowns", "bin");
    mkdirSync(binDir, { recursive: true });
    const proxyName = process.platform === "win32" ? "knowns-mcp-proxy.exe" : "knowns-mcp-proxy";
    const knownsName = process.platform === "win32" ? "knowns.exe" : "knowns";
    const proxyBin = join(binDir, proxyName);
    const knownsBin = join(binDir, knownsName);
    writeFileSync(knownsBin, "stub");
    writeFileSync(proxyBin, "stub");

    const res = connectIntegration("cursor", {
      platform: process.platform,
      homeDir,
      syncedBinaryPath: knownsBin,
      env: {},
    });
    expect(res.ok).toBe(true);
    const cfg = JSON.parse(readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf8"));
    expect(cfg.mcpServers.knowns.command).toBe(proxyBin);
    expect(cfg.mcpServers.knowns.args).toEqual(["mcp", "--stdio"]);

    const optOut = connectIntegration("cursor", {
      platform: process.platform,
      homeDir,
      syncedBinaryPath: knownsBin,
      env: { KNOWNS_MCP_PROXY: "0" },
    });
    expect(optOut.ok).toBe(true);
    const cfg2 = JSON.parse(readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf8"));
    expect(cfg2.mcpServers.knowns.command).toBe(knownsBin);
    expect(cfg2.mcpServers.knowns.args).toEqual(["mcp"]);
  });
});

export const ALL_INTEGRATION_IDS = [
  "cursor",
  "claude-desktop",
  "claude-code",
  "codex",
  "antigravity",
  "windsurf",
  "opencode",
  "pi",
  "kiro",
  "grok",
  "devin",
] as const;

export type IntegrationId = (typeof ALL_INTEGRATION_IDS)[number];

export type IntegrationStatus = "connected" | "ready" | "not_installed";

export interface IntegrationInfo {
  id: IntegrationId;
  name: string;
  description: string;
  installed: boolean;
  connected: boolean;
  status: IntegrationStatus;
  configPath: string;
  binaryPath?: string;
  needsRestart: boolean;
  restartHint?: string;
  skillsSynced?: boolean;
}

export interface IntegrationEnv {
  homeDir: string;
  appDataDir?: string;
  localAppDataDir?: string;
  platform: NodeJS.Platform | string;
  syncedBinaryPath?: string;
  projectRoot?: string;
  /** Override macOS /Applications roots for deterministic tests. */
  applicationsDirs?: readonly string[];
  /** Override CLI PATH lookup for deterministic tests. */
  lookPath?: (name: string) => string | undefined;
  /** Raw env map used for fallback resolution (defaults to process.env). */
  env?: Record<string, string | undefined>;
}

export interface ListIntegrationsResult {
  integrations: IntegrationInfo[];
  syncedBinaryPath: string;
}

export interface ConnectIntegrationResult {
  ok: true;
  integration: IntegrationInfo;
  restartHint?: string;
  warning?: string;
}

export interface DisconnectIntegrationResult {
  ok: true;
  integration: IntegrationInfo;
}

export type IntegrationErrorCode = "UNKNOWN_INTEGRATION" | "MALFORMED_CONFIG" | "IO_ERROR";

export class IntegrationError extends Error {
  readonly status: number;
  readonly code: IntegrationErrorCode;

  constructor(message: string, status: number, code: IntegrationErrorCode) {
    super(message);
    this.name = "IntegrationError";
    this.status = status;
    this.code = code;
  }
}

export function isIntegrationId(value: string): value is IntegrationId {
  return (ALL_INTEGRATION_IDS as readonly string[]).includes(value);
}

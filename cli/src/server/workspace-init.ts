// Safe workspace initialization helper for POST /api/workspaces/init (Desktop App D3 / FR-4).
// Guards against initializing Knowns in sensitive OS or top-level user directories and performs
// zero-dependency, non-interactive .knowns/ setup offline without Ollama, Qdrant, Docker, or LSP.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, relative, resolve, win32 } from "node:path";
import { writeKnownsGitignore } from "../domain/setup/gitignore.ts";
import {
  buildSemanticSettings,
  type GlobalProjectDefaults,
  lifecycleSeedForInit,
  resolveNonInteractiveInit,
} from "../domain/setup/init-config.ts";
import { createInstructionFilesForPlatforms } from "../domain/setup/instruction-files.ts";
import { defaultInstructionFiles, shouldCreateInstructionFile } from "../domain/setup/platforms.ts";
import { normalizeTaskIdPrefix } from "../models/id.ts";
import { createStorage } from "../storage/adapters.ts";
import { Store } from "../storage/core/index.ts";
import { EmbeddingSettingsStore } from "../storage/stores/embedding-settings-store.ts";

export type WorkspaceGitTrackingMode = "git-tracked" | "git-ignored" | "none";

export interface InitializeWorkspaceOptions {
  name?: string;
  gitTrackingMode?: WorkspaceGitTrackingMode;
  taskPrefix?: string;
  syncAgentFiles?: boolean;
  createIfMissing?: boolean;
  initGit?: boolean;
}

export interface InitializeWorkspaceResult {
  alreadyInitialized: boolean;
  syncedAgentFiles: string[];
  gitInitialized: boolean;
}

export interface ValidatePathOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export type PathValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: "INVALID_PATH" | "BLOCKED_SYSTEM_DIRECTORY";
      reason: string;
      message: string;
    };

function blockedResult(label: string): PathValidationResult {
  return {
    ok: false,
    code: "BLOCKED_SYSTEM_DIRECTORY",
    reason: `blocked directory: ${label}`,
    message: `This folder (${label}) is a system or top-level personal folder and can't be initialized as a Knowns project. Please choose or create a dedicated project subfolder instead.`,
  };
}

function defaultHomeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

function expandTildeWith(raw: string, homeDir: string, platform: NodeJS.Platform): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    const rest = raw.slice(2);
    return platform === "win32" ? win32.join(homeDir, rest) : posix.join(homeDir, rest);
  }
  return raw;
}

function normalizePosix(p: string): string {
  const n = posix.normalize(p);
  if (n.length > 1 && n.endsWith("/")) return n.replace(/\/+$/, "") || "/";
  return n;
}

function normalizeWin32(p: string): string {
  const withBackslashes = p.replace(/\//g, "\\");
  const n = win32.normalize(withBackslashes);
  // Preserve drive root (e.g. C:\) and UNC root (\\server\share\).
  if (/^[A-Za-z]:\\?$/.test(n)) return `${n.slice(0, 2)}\\`;
  if (/^\\\\[^\\]+\\[^\\]+\\?$/.test(n)) return n.endsWith("\\") ? n : `${n}\\`;
  return n.replace(/\\+$/, "");
}

function isSameOrSubpathPosix(
  candidate: string,
  prefix: string,
  caseInsensitive: boolean,
): boolean {
  const a = caseInsensitive ? candidate.toLowerCase() : candidate;
  const b = caseInsensitive ? prefix.toLowerCase() : prefix;
  return a === b || a.startsWith(`${b}/`);
}

function validateWindowsPath(expanded: string, homeDir: string): PathValidationResult {
  const norm = normalizeWin32(expanded);
  const lower = norm.toLowerCase();

  if (/^[a-z]:\\$/.test(lower)) return blockedResult(norm);
  if (/^\\\\[^\\]+\\[^\\]+\\$/.test(lower)) return blockedResult(norm);

  const subtreeBlocks: [RegExp, string][] = [
    [/^[a-z]:\\windows($|\\)/, "Windows system folder"],
    [/^[a-z]:\\program files($|\\)/, "Program Files"],
    [/^[a-z]:\\program files \(x86\)($|\\)/, "Program Files (x86)"],
    [/^[a-z]:\\programdata($|\\)/, "ProgramData"],
  ];
  for (const [re, label] of subtreeBlocks) {
    if (re.test(lower)) return blockedResult(label);
  }

  if (/^[a-z]:\\users$/.test(lower)) return blockedResult("Users folder");

  const normHome = homeDir.trim() !== "" ? normalizeWin32(homeDir).toLowerCase() : "";
  if ((normHome !== "" && lower === normHome) || /^[a-z]:\\users\\[^\\]+$/.test(lower)) {
    return blockedResult("your home folder");
  }

  const personalNames = ["Desktop", "Downloads", "Documents"] as const;
  for (const folder of personalNames) {
    const lowerFolder = folder.toLowerCase();
    if (normHome !== "" && lower === `${normHome}\\${lowerFolder}`) {
      return blockedResult(`your ${folder} folder`);
    }
    if (new RegExp(`^[a-z]:\\\\users\\\\[^\\\\]+\\\\${lowerFolder}$`).test(lower)) {
      return blockedResult(`your ${folder} folder`);
    }
  }

  return { ok: true };
}

function validatePosixPath(
  expanded: string,
  homeDir: string,
  platform: NodeJS.Platform,
): PathValidationResult {
  const norm = normalizePosix(expanded);
  const ci = platform === "darwin";
  const fold = (s: string) => (ci ? s.toLowerCase() : s);
  const folded = fold(norm);

  if (norm === "/") return blockedResult("the root folder");

  const normHome = homeDir.trim() !== "" ? normalizePosix(homeDir) : "";
  const foldedHome = normHome !== "" ? fold(normHome) : "";

  if (foldedHome !== "" && folded === foldedHome) {
    return blockedResult("your home folder");
  }
  if (platform === "darwin" && (folded === "/users" || /^\/users\/[^/]+$/.test(folded))) {
    return blockedResult(folded === "/users" ? "the Users folder" : "your home folder");
  }
  if (platform === "linux" && (norm === "/home" || /^\/home\/[^/]+$/.test(norm))) {
    return blockedResult(norm === "/home" ? "the home folder" : "your home folder");
  }

  const personalNames = ["Desktop", "Downloads", "Documents"] as const;
  for (const folder of personalNames) {
    if (foldedHome !== "" && folded === fold(posix.join(normHome, folder))) {
      return blockedResult(`your ${folder} folder`);
    }
    if (platform === "darwin" && folded.endsWith(`/${folder.toLowerCase()}`)) {
      if (new RegExp(`^/users/[^/]+/${folder.toLowerCase()}$`).test(folded)) {
        return blockedResult(`your ${folder} folder`);
      }
    }
    if (platform === "linux" && new RegExp(`^/home/[^/]+/${folder}$`).test(norm)) {
      return blockedResult(`your ${folder} folder`);
    }
  }

  const subtreeBlocks: [string, string][] = [
    ["/Applications", "Applications"],
    ["/System", "System"],
    ["/Library", "Library"],
    ["/usr", "/usr"],
    ["/etc", "/etc"],
    ["/bin", "/bin"],
    ["/sbin", "/sbin"],
  ];
  if (platform === "darwin") {
    subtreeBlocks.push(["/private/etc", "/etc"]);
  }
  for (const [prefix, label] of subtreeBlocks) {
    if (isSameOrSubpathPosix(norm, prefix, ci)) {
      return blockedResult(label);
    }
  }

  // Exact-only blocks for /var and /tmp so temporary test/workspace subfolders remain usable.
  const exactSystemBlocks: [string, string][] = [
    ["/var", "/var"],
    ["/tmp", "/tmp"],
  ];
  if (platform === "darwin") {
    exactSystemBlocks.push(["/private/var", "/var"], ["/private/tmp", "/tmp"]);
  }
  for (const [target, label] of exactSystemBlocks) {
    if (folded === fold(target)) {
      return blockedResult(label);
    }
  }

  return { ok: true };
}

/**
 * Pure, cross-platform guard rejecting OS system directories and top-level personal roots
 * (~, ~/Desktop, ~/Downloads, ~/Documents, /, C:\, C:\Windows, etc.) while permitting dedicated
 * project subfolders such as ~/Projects/my-saas or ~/Desktop/my-app.
 */
export function validateProjectInitPath(
  targetPath: string,
  opts?: ValidatePathOptions,
): PathValidationResult {
  const raw = targetPath.trim();
  if (raw === "") {
    return {
      ok: false,
      code: "INVALID_PATH",
      reason: "path is required",
      message: "Please choose a project folder first.",
    };
  }
  const platform = opts?.platform ?? process.platform;
  const homeDir = opts?.homeDir ?? defaultHomeDir();
  const expanded = expandTildeWith(raw, homeDir, platform);
  if (platform === "win32") {
    return validateWindowsPath(expanded, homeDir);
  }
  return validatePosixPath(expanded, homeDir, platform);
}

/** Expand leading ~ and resolve to an absolute filesystem path on the current host. */
export function resolveInitPath(rawPath: string, homeDir = defaultHomeDir()): string {
  const trimmed = rawPath.trim();
  const expanded = expandTildeWith(trimmed, homeDir, process.platform);
  return resolve(expanded);
}

/**
 * Validates `absPath` plus its realpath (or nearest existing ancestor's realpath when creating
 * a missing directory) so symlinks cannot bypass `validateProjectInitPath`.
 */
export function validateResolvedInitTarget(
  absPath: string,
  createIfMissing = false,
  opts?: ValidatePathOptions,
): PathValidationResult {
  const checkRaw = validateProjectInitPath(absPath, opts);
  if (!checkRaw.ok) return checkRaw;

  if (existsSync(absPath)) {
    let resolvedPath = absPath;
    try {
      resolvedPath = realpathSync(absPath);
    } catch {
      // keep absPath
    }
    return validateProjectInitPath(resolvedPath, opts);
  }

  if (createIfMissing) {
    let cur = dirname(absPath);
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (existsSync(cur)) {
      let realAncestor = cur;
      try {
        realAncestor = realpathSync(cur);
      } catch {
        // keep cur
      }
      const tail = relative(cur, absPath);
      const resolvedCandidate = tail !== "" ? join(realAncestor, tail) : realAncestor;
      return validateProjectInitPath(resolvedCandidate, opts);
    }
  }

  return { ok: true };
}

/**
 * Non-interactive, zero-dependency .knowns/ initialization for a workspace directory.
 * Never prompts and never invokes Ollama, Qdrant, Docker, or LSP.
 * Accepts either a project name string (backwards compatible) or `InitializeWorkspaceOptions`.
 */
export function initializeWorkspaceDir(
  absPath: string,
  opts?: string | InitializeWorkspaceOptions,
): InitializeWorkspaceResult {
  const options: InitializeWorkspaceOptions =
    typeof opts === "string" ? { name: opts } : (opts ?? {});

  const createIfMissing = options.createIfMissing === true;
  if (createIfMissing && !existsSync(absPath)) {
    const check = validateResolvedInitTarget(absPath, true);
    if (!check.ok) {
      throw new Error(check.message);
    }
    mkdirSync(absPath, { recursive: true });
  }

  const knownsDir = join(absPath, ".knowns");
  const configPath = join(knownsDir, "config.json");
  if (existsSync(configPath)) {
    return { alreadyInitialized: true, syncedAgentFiles: [], gitInitialized: false };
  }

  let gitInitialized = false;
  if (options.initGit === true && !existsSync(join(absPath, ".git"))) {
    try {
      const res = spawnSync("git", ["init"], {
        cwd: absPath,
        encoding: "utf8",
        windowsHide: true,
      });
      if (!res.error && res.status === 0) {
        gitInitialized = true;
      }
    } catch {
      gitInitialized = false;
    }
  }

  let globalDefaults: GlobalProjectDefaults | undefined;
  try {
    const settingsPath = join(defaultHomeDir(), ".knowns", "settings.json");
    globalDefaults = new EmbeddingSettingsStore(settingsPath).load().projectDefaults;
  } catch {
    globalDefaults = undefined;
  }

  const trimmedName = typeof options.name === "string" ? options.name.trim() : "";
  const normalizedPrefix = normalizeTaskIdPrefix(options.taskPrefix ?? "");
  const requestedGitMode = options.gitTrackingMode;
  const taskLifecycleSeed = lifecycleSeedForInit(undefined, false, globalDefaults);
  const cfg = resolveNonInteractiveInit({
    cwd: absPath,
    nameArg: trimmedName !== "" ? trimmedName : undefined,
    gitTracked: requestedGitMode === "git-tracked",
    gitIgnored: requestedGitMode === "git-ignored",
    force: false,
    taskPrefixFlag: normalizedPrefix,
    globalDefaults,
    existing: undefined,
    taskLifecycleSeed,
  });
  if (requestedGitMode === "none") {
    cfg.gitTrackingMode = "none";
  }

  const store = Store.open(knownsDir);
  store.init(cfg.name);

  const { config } = createStorage(store);
  const project = config.load();
  const s = project.settings;
  if (cfg.gitTrackingMode !== "") s.gitTrackingMode = cfg.gitTrackingMode;
  if (cfg.gitTrackingMode !== "none") s.gitTracking = cfg.gitTracking;
  const semantic = buildSemanticSettings(cfg);
  if (semantic) s.semanticSearch = semantic;
  if (cfg.platforms.length > 0) s.platforms = cfg.platforms;
  if (cfg.taskIdPrefix === "") delete s.defaultTaskIdPrefix;
  else s.defaultTaskIdPrefix = cfg.taskIdPrefix;
  if (cfg.taskLifecycle) s.taskLifecycle = { ...cfg.taskLifecycle };
  config.save(project);

  writeKnownsGitignore(absPath, cfg.gitTrackingMode, cfg.gitTracking);

  const syncedAgentFiles: string[] = [];
  if (options.syncAgentFiles !== false) {
    createInstructionFilesForPlatforms(absPath, false, cfg.platforms);
    for (const f of defaultInstructionFiles) {
      if (!shouldCreateInstructionFile(cfg.platforms, f)) continue;
      if (existsSync(join(absPath, f.path))) {
        syncedAgentFiles.push(f.path);
      }
    }
  }

  return { alreadyInitialized: false, syncedAgentFiles, gitInitialized };
}

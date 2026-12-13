import type { WorkerExecutionMode } from "../storage/stores/user-prefs-store.ts";

export type { WorkerExecutionMode };

export const PINNED_HERDR_CORE_VERSION = "0.1.20";
export const DEFAULT_HERDR_CORE_SESSION = "knowns-v0.1.20";
export const KNOWNS_MANAGED_LABEL_KEY = "knowns.managed";
export const KNOWNS_MANAGED_LABEL_VALUE = "true";

export type WorkerAgentId =
  | "claude"
  | "codex"
  | "agy"
  | "opencode"
  | "pi"
  | "kiro"
  | "grok"
  | "devin"
  | "custom";

export interface WorkerModelOption {
  id: string;
  label: string;
}

export interface WorkerAgentInfo {
  id: WorkerAgentId;
  name: string;
  command: string;
  installed: boolean;
  resolvedPath?: string;
  description: string;
  defaultArgs: string[];
  models?: WorkerModelOption[];
  supportsAutoApprove?: boolean;
}

export type WorkerState = "running" | "waiting_approval" | "idle" | "done" | "error";

export interface GitChangedFile {
  path: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  insertions: number;
  deletions: number;
}

export interface GitDiffSummary {
  filesChanged: number;
  insertions: number;
  deletions: number;
  changedFiles: GitChangedFile[];
}

export interface WorkerRecord {
  id: string;
  name?: string;
  projectId: string;
  projectName?: string;
  taskId?: string;
  specPath?: string;
  agent: string;
  model?: string;
  mode: WorkerExecutionMode;
  state: WorkerState;
  rawState: "live" | "finished";
  statusWord?: string;
  statusKind?: string;
  statusMessage?: string;
  cwd: string;
  repoRoot?: string;
  branch?: string;
  command: string[];
  pid?: number;
  exitCode?: number | null;
  reason?: string | null;
  turn: number;
  title?: string;
  createdAt: string;
  finishedAt?: string | null;
  attachCommand: string;
  labels: Record<string, string>;
  diffSummary?: GitDiffSummary;
}

export interface WorkerCounts {
  total: number;
  running: number;
  waitingApproval: number;
  done: number;
  error: number;
}

export interface WorkerRunnerStatus {
  available: boolean;
  running: boolean;
  version: string | null;
  pinnedVersion: string;
  binaryPath?: string;
  session: string;
  activeCount: number;
}

export interface StartWorkerRequest {
  projectId: string;
  projectName?: string;
  taskId?: string;
  specPath?: string;
  agent: string;
  model?: string;
  mode: WorkerExecutionMode;
  cwd: string;
  repoRoot?: string;
  branch?: string;
  command: string[];
  name?: string;
  extraLabels?: Record<string, string>;
}

export interface WorkerReadResult {
  text: string;
  complete: boolean;
  how: string;
  why?: string | null;
}

export interface WorkerSendResult {
  turn: number;
  started?: boolean | null;
  status?: string | null;
}

export interface WorkerKeysResult {
  turn: number;
  status?: string | null;
}

export interface WorkerInterruptResult {
  outcome: string;
  key: string;
}

export interface WorkerPtyAttachOptions {
  cols?: number;
  rows?: number;
  history?: number;
}

export interface WorkerPtyCallbacks {
  onData: (chunk: string) => void;
  onExit: (code?: number | null) => void;
  onError: (message: string) => void;
}

export interface WorkerPtySession {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  sendKeys?(keys: string[]): Promise<void>;
  close(): void;
}

export interface WorkerEvent {
  type: string;
  workerId?: string;
  seq?: number;
  data?: unknown;
}

export class WorkerError extends Error {
  constructor(
    message: string,
    readonly code:
      | "NOT_FOUND"
      | "UNAVAILABLE"
      | "ALREADY_FINISHED"
      | "STILL_RUNNING"
      | "WORKTREE_DIRTY"
      | "INVALID_REQUEST"
      | "RUNNER_ERROR",
    readonly statusCode = 500,
  ) {
    super(message);
    this.name = "WorkerError";
  }
}

export interface WorkerRunner {
  readonly session: string;
  readonly pinnedVersion: string;
  status(): Promise<WorkerRunnerStatus>;
  list(opts?: { includeFinished?: boolean }): Promise<WorkerRecord[]>;
  get(id: string): Promise<WorkerRecord | null>;
  read(id: string, lines?: number): Promise<WorkerReadResult>;
  start(req: StartWorkerRequest): Promise<WorkerRecord>;
  send(id: string, text: string): Promise<WorkerSendResult>;
  keys(id: string, keys: string[]): Promise<WorkerKeysResult>;
  interrupt(id: string): Promise<WorkerInterruptResult>;
  stop(id: string): Promise<WorkerRecord>;
  remove(id: string): Promise<{ removed: boolean }>;
  attach(
    id: string,
    opts: WorkerPtyAttachOptions,
    callbacks: WorkerPtyCallbacks,
  ): Promise<WorkerPtySession>;
  subscribeEvents(onEvent: (event: WorkerEvent) => void): () => void;
  close(): void;
}

export function computeWorkerCounts(workers: readonly WorkerRecord[]): WorkerCounts {
  const counts: WorkerCounts = {
    total: workers.length,
    running: 0,
    waitingApproval: 0,
    done: 0,
    error: 0,
  };
  for (const w of workers) {
    switch (w.state) {
      case "running":
      case "idle":
        counts.running++;
        break;
      case "waiting_approval":
        counts.waitingApproval++;
        break;
      case "done":
        counts.done++;
        break;
      case "error":
        counts.error++;
        break;
    }
  }
  return counts;
}

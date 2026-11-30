// Machine-level Team link state (FR-17, FR-19). Everything lives under `<globalRootPath()>/team/`,
// never in the repository:
//
//   links.json                   {links: {[projectId]: TeamLink}}
//   credentials.json (0600)      {tokens: {[projectId]: token}}
//   bindings/<projectId>.json    {tasks: {[taskId]: Binding}}
//   queue/<projectId>.jsonl      the push queue (queue.ts)
//   state/<projectId>.json       why the queue is paused, the last rejection and the last error
//
// `globalRootPath()` honors $HOME, so tests point HOME at a temp dir and never touch ~/.knowns.
//
// No link, no change (NFR-1): `findLink` costs one existsSync when links.json is absent, and every
// Team path starts with it.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath } from "../storage/core/canonical-path.ts";
import { globalRootPath } from "../storage/core/global-root.ts";
import { loadMachineRegistry } from "../storage/core/machine-registry.ts";
import { atomicWrite } from "../storage/core/util.ts";

export interface TeamLink {
  /** Canonical knowledge root (the project's .knowns, or its store folder). */
  root: string;
  serverUrl: string;
  projectKey: string;
  linkedAt: string;
  /**
   * Opaque id of this install's link to the project; pushes and binds carry it. One per link, so a
   * link made after an unlink starts a fresh sequence space instead of colliding with sequences
   * Team already stored for the old one.
   */
  clientId: string;
  /** The token owner's name as `GET /api/me` answered, for `team status`. */
  owner?: string;
}

export interface LinksFile {
  links: Record<string, TeamLink>;
}

export interface Binding {
  issueKey: string;
  version: number;
  /** The CLI status last pushed or pulled, so a status push knows where it moves from. */
  lastStatus: string;
  /**
   * The status Team holds as far as this machine knows: set by a pull, advanced when a status push
   * is queued. The agent status rule (D4) is checked from it before anything is queued.
   */
  teamStatus?: string;
  /** False until `POST /api/link/bind` succeeded; a later pull retries it. */
  anchored: boolean;
}

export interface QueueState {
  paused?: { reason: string; status: number; at: string };
  lastRejection?: {
    issueKey: string;
    sequence: number;
    type: string;
    code: string;
    message: string;
    at: string;
  };
  lastError?: { message: string; at: string };
  lastDrainAt?: string;
}

export function teamDir(): string {
  return join(globalRootPath(), "team");
}

export const linksPath = (): string => join(teamDir(), "links.json");
export const credentialsPath = (): string => join(teamDir(), "credentials.json");
export const bindingsPath = (projectId: string): string =>
  join(teamDir(), "bindings", `${projectId}.json`);
export const queuePath = (projectId: string): string =>
  join(teamDir(), "queue", `${projectId}.jsonl`);
export const queueLockPath = (projectId: string): string =>
  join(teamDir(), "queue", `${projectId}.lock`);
export const drainLockPath = (projectId: string): string =>
  join(teamDir(), "queue", `${projectId}.drain.lock`);
export const statePath = (projectId: string): string =>
  join(teamDir(), "state", `${projectId}.json`);

function readJson<T>(path: string, fallback: T): T {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new Error(`read ${path}: ${(e as Error).message}`);
  }
}

function writeJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function readLinks(): LinksFile | undefined {
  if (!existsSync(linksPath())) return undefined;
  return readJson<LinksFile | undefined>(linksPath(), undefined);
}

export interface ResolvedLink {
  projectId: string;
  clientId: string;
  link: TeamLink;
}

/** The link of the project whose knowledge lives at `knowledgeRoot`, if any. */
export function findLink(knowledgeRoot: string): ResolvedLink | undefined {
  if (!existsSync(linksPath())) return undefined;
  const file = readLinks();
  if (!file) return undefined;
  const root = canonicalPath(knowledgeRoot);
  for (const [projectId, link] of Object.entries(file.links ?? {})) {
    if (link.root === root) return { projectId, clientId: link.clientId, link };
  }
  return undefined;
}

/**
 * The id a project's Team files are named by: its machine registry id when registered, else a hash
 * of the canonical knowledge root.
 */
export function projectIdFor(knowledgeRoot: string): string {
  const root = canonicalPath(knowledgeRoot);
  const registry = loadMachineRegistry();
  const registered = registry?.projects.find(
    (p) => canonicalPath(registry.knowledgeRoot(p)) === root,
  );
  if (registered && /^[A-Za-z0-9._-]{1,64}$/.test(registered.id)) return registered.id;
  return `p-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`;
}

export function saveLink(
  knowledgeRoot: string,
  link: Omit<TeamLink, "root" | "linkedAt" | "clientId">,
  token: string,
  now: Date = new Date(),
): ResolvedLink {
  const root = canonicalPath(knowledgeRoot);
  const file: LinksFile = readLinks() ?? { links: {} };
  file.links ??= {};
  let projectId = Object.entries(file.links).find(([, l]) => l.root === root)?.[0];
  projectId ??= projectIdFor(root);
  // Relinking the same project to the same Team project (a rotated token) keeps the client id, so
  // queued pushes keep their sequences.
  const previous = file.links[projectId];
  const clientId =
    previous && previous.serverUrl === link.serverUrl && previous.projectKey === link.projectKey
      ? previous.clientId
      : randomUUID();
  const entry: TeamLink = { root, ...link, clientId, linkedAt: now.toISOString() };
  file.links[projectId] = entry;
  writeJson(linksPath(), file);
  const creds = readJson<{ tokens: Record<string, string> }>(credentialsPath(), { tokens: {} });
  creds.tokens ??= {};
  creds.tokens[projectId] = token;
  writeJson(credentialsPath(), creds);
  // A fresh token lifts a pause from a revoked one.
  const state = readState(projectId);
  if (state.paused) {
    delete state.paused;
    writeState(projectId, state);
  }
  return { projectId, clientId, link: entry };
}

/** Removes the link, its token, bindings, queue and state. Returns the pushes dropped. */
export function removeLink(projectId: string, pendingDropped: number): number {
  const file = readLinks();
  if (file?.links?.[projectId]) {
    delete file.links[projectId];
    // The last link gone leaves no links.json, so every path is back to the unlinked fast path.
    if (Object.keys(file.links).length === 0) unlinkIfPresent(linksPath());
    else writeJson(linksPath(), file);
  }
  const creds = readJson<{ tokens: Record<string, string> }>(credentialsPath(), { tokens: {} });
  if (creds.tokens?.[projectId] !== undefined) {
    delete creds.tokens[projectId];
    if (Object.keys(creds.tokens).length === 0) unlinkIfPresent(credentialsPath());
    else writeJson(credentialsPath(), creds);
  }
  for (const path of [
    bindingsPath(projectId),
    queuePath(projectId),
    statePath(projectId),
    queueLockPath(projectId),
    drainLockPath(projectId),
    join(teamDir(), "signals", `${projectId}.json`),
  ]) {
    unlinkIfPresent(path);
  }
  return pendingDropped;
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

export function readToken(projectId: string): string | undefined {
  const creds = readJson<{ tokens?: Record<string, string> }>(credentialsPath(), {});
  return creds.tokens?.[projectId];
}

// --- bindings ----------------------------------------------------------------------------------

export function readBindings(projectId: string): Record<string, Binding> {
  return readJson<{ tasks?: Record<string, Binding> }>(bindingsPath(projectId), {}).tasks ?? {};
}

export function bindingFor(projectId: string, taskId: string): Binding | undefined {
  return readBindings(projectId)[taskId];
}

export function findBindingByIssue(
  projectId: string,
  issueKey: string,
): { taskId: string; binding: Binding } | undefined {
  for (const [taskId, binding] of Object.entries(readBindings(projectId))) {
    if (binding.issueKey === issueKey) return { taskId, binding };
  }
  return undefined;
}

export function saveBinding(projectId: string, taskId: string, binding: Binding): void {
  const tasks = readBindings(projectId);
  // One task per issue: a re-created task replaces the old binding.
  for (const [id, b] of Object.entries(tasks)) {
    if (b.issueKey === binding.issueKey && id !== taskId) delete tasks[id];
  }
  tasks[taskId] = binding;
  writeJson(bindingsPath(projectId), { tasks });
}

export function updateBinding(
  projectId: string,
  taskId: string,
  patch: Partial<Binding>,
): Binding | undefined {
  const tasks = readBindings(projectId);
  const current = tasks[taskId];
  if (!current) return undefined;
  tasks[taskId] = { ...current, ...patch };
  writeJson(bindingsPath(projectId), { tasks });
  return tasks[taskId];
}

// --- queue state -------------------------------------------------------------------------------

export function readState(projectId: string): QueueState {
  return readJson<QueueState>(statePath(projectId), {});
}

export function writeState(projectId: string, state: QueueState): void {
  writeJson(statePath(projectId), state);
}

export function patchState(projectId: string, patch: (s: QueueState) => void): QueueState {
  const state = readState(projectId);
  patch(state);
  writeState(projectId, state);
  return state;
}

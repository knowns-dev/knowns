// The seam between the shared task edit path (tasklifecycle Service.updateTask, used by the CLI,
// MCP and the web UI) and the Team link.
//
// No link, no change (NFR-1): `teamLinked()` is one existsSync on links.json, and nothing else in
// this file, nor any Team module, is loaded or touched when it is false.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { globalRootPath } from "../storage/core/global-root.ts";

/** True when this machine has any Team link at all. */
export function teamLinked(): boolean {
  return existsSync(join(globalRootPath(), "team", "links.json"));
}

export interface TeamTaskContext {
  knowledgeRoot: string;
  taskId: string;
  projectId: string;
  clientId: string;
  issueKey: string;
  serverUrl: string;
  projectKey: string;
  /** Team's status as this machine knows it (binding.teamStatus). */
  teamStatus?: string;
}

/** The binding of a task in the project at `knowledgeRoot`, if the project is linked and bound. */
export async function teamTaskContext(
  knowledgeRoot: string,
  taskId: string,
): Promise<TeamTaskContext | undefined> {
  if (!teamLinked()) return undefined;
  const store = await import("./store.ts");
  const link = store.findLink(knowledgeRoot);
  if (!link) return undefined;
  const binding = store.bindingFor(link.projectId, taskId);
  if (!binding) return undefined;
  return {
    knowledgeRoot,
    taskId,
    projectId: link.projectId,
    clientId: link.clientId,
    issueKey: binding.issueKey,
    serverUrl: link.link.serverUrl,
    projectKey: link.link.projectKey,
    ...(binding.teamStatus !== undefined && { teamStatus: binding.teamStatus }),
  };
}

export class TeamOwnedFieldError extends Error {
  override readonly name = "TeamOwnedFieldError";
  constructor(
    readonly issueKey: string,
    readonly fields: string[],
  ) {
    super(
      `${fields.join(", ")} ${fields.length === 1 ? "is" : "are"} owned by Knowns Team issue ${issueKey} and read-only here. Change ${fields.length === 1 ? "it" : "them"} on Team, then run \`knowns team pull ${issueKey}\`.`,
    );
  }
}

interface OwnedFields {
  title: string;
  description?: string;
  priority: string;
  assignee?: string;
  acceptanceCriteria?: readonly { text: string }[] | null;
}

/** FR-20: refuses a change to a Team-owned field of a bound task. AC completion stays local. */
export function assertTeamOwnedUnchanged(
  issueKey: string,
  before: OwnedFields,
  after: OwnedFields,
): void {
  const changed: string[] = [];
  if (before.title !== after.title) changed.push("title");
  if ((before.description ?? "") !== (after.description ?? "")) changed.push("description");
  if (before.priority !== after.priority) changed.push("priority");
  if ((before.assignee ?? "") !== (after.assignee ?? "")) changed.push("assignee");
  const texts = (t: OwnedFields) => (t.acceptanceCriteria ?? []).map((c) => c.text);
  const a = texts(before);
  const b = texts(after);
  if (a.length !== b.length || a.some((t, i) => t !== b[i])) {
    changed.push("acceptance criteria");
  }
  if (changed.length > 0) throw new TeamOwnedFieldError(issueKey, changed);
}

/** After an opportunistic drain failed to reach Team, edits skip draining for this long. */
const DRAIN_BACKOFF_MS = 30_000;

export interface TeamUpdateOutcome {
  queued: number;
  delivered: number;
  rejected: string[];
  /** Status changes the agent rule (D4) forbids: kept locally, never queued. */
  refused: string[];
  pending: number;
}

/**
 * Queues the pushes a committed edit of a bound task produced, then drains best effort. Never
 * throws: the local edit already succeeded (NFR-2), and a Team problem is reported, not raised.
 */
export async function teamAfterUpdate(
  ctx: TeamTaskContext,
  before: Parameters<typeof import("./push.ts").pushView>[0],
  after: Parameters<typeof import("./push.ts").pushView>[0],
  now: Date = new Date(),
): Promise<TeamUpdateOutcome | undefined> {
  try {
    const [{ buildPushes, pushView }, queue, store] = await Promise.all([
      import("./push.ts"),
      import("./queue.ts"),
      import("./store.ts"),
    ]);
    const { gateStatusDrafts } = await import("./gate.ts");
    const built = buildPushes(ctx.issueKey, pushView(before), pushView(after), now);
    const gated = gateStatusDrafts(ctx.issueKey, ctx.teamStatus, before.status, built);
    const drafts = gated.drafts;
    if (after.status !== before.status) {
      store.updateBinding(ctx.projectId, ctx.taskId, {
        lastStatus: after.status,
        ...(gated.teamStatus !== undefined && { teamStatus: gated.teamStatus }),
      });
    }
    if (drafts.length === 0) {
      if (gated.refused.length === 0) return undefined;
      return { queued: 0, delivered: 0, rejected: [], refused: gated.refused, pending: 0 };
    }
    const link = store.findLink(ctx.knowledgeRoot);
    if (!link) return undefined;
    const queued = await queue.enqueue(link, drafts, now);
    const state = store.readState(ctx.projectId);
    const lastErrorAt = state.lastError ? Date.parse(state.lastError.at) : Number.NaN;
    if (!Number.isNaN(lastErrorAt) && now.getTime() - lastErrorAt < DRAIN_BACKOFF_MS) {
      return {
        queued: queued.length,
        delivered: 0,
        rejected: [],
        refused: gated.refused,
        pending: queue.loadQueue(ctx.projectId).pending.length,
      };
    }
    const result = await queue.drain(link);
    return {
      queued: queued.length,
      delivered: result.applied,
      rejected: result.rejected.map(
        (r) => `${r.push.issueKey} ${r.push.type} push #${r.push.sequence}: ${r.message}`,
      ),
      refused: gated.refused,
      pending: result.pending,
    };
  } catch {
    return undefined;
  }
}

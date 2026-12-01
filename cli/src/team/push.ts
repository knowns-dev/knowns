// Builds link pushes from a change to a bound root task (FR-21, D3).
//
// The builder sees only a projection of the task: its status, the completed flags of its
// acceptance criteria, and its implementation notes. Subtasks, the plan, time entries and memory
// are not in the projection, so they cannot leave the machine through this path (Scenario 3).
import { mapCliStatus } from "./contract/issues.ts";
import type { PushDraft } from "./queue.ts";

export interface PushView {
  status: string;
  criteria: readonly boolean[];
  notes: string;
}

/** The only task fields a push may be built from. */
export function pushView(task: {
  status: string;
  acceptanceCriteria?: readonly { completed: boolean }[] | null;
  implementationNotes?: string;
}): PushView {
  return {
    status: task.status,
    criteria: (task.acceptanceCriteria ?? []).map((c) => c.completed),
    notes: task.implementationNotes ?? "",
  };
}

export const DEFAULT_BLOCKED_REASON = "Blocked in Knowns CLI";
const MAX_BLOCKED_REASON = 500;
const MAX_NOTES = 20000;

/** The blocked reason: the last non-empty line of the notes, else a fixed fallback. */
export function blockedReason(notes: string): string {
  const lines = notes
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const last = lines.at(-1);
  return last ? last.slice(0, MAX_BLOCKED_REASON) : DEFAULT_BLOCKED_REASON;
}

function statusDraft(issueKey: string, before: PushView, after: PushView, sentAt: string) {
  if (after.status === before.status) return undefined;
  const mapped = mapCliStatus(after.status);
  const wasBlocked = before.status === "blocked";
  if (mapped.blocked) {
    return {
      type: "status" as const,
      issueKey,
      sentAt,
      blocked: { blocked: true, reason: blockedReason(after.notes) },
    };
  }
  if (mapped.status === null && !wasBlocked) return undefined;
  return {
    type: "status" as const,
    issueKey,
    sentAt,
    ...(mapped.status !== null && { status: mapped.status }),
    ...(wasBlocked && { blocked: { blocked: false, reason: null } }),
  };
}

export function buildPushes(
  issueKey: string,
  before: PushView,
  after: PushView,
  now: Date = new Date(),
): PushDraft[] {
  const sentAt = now.toISOString();
  const drafts: PushDraft[] = [];
  const status = statusDraft(issueKey, before, after, sentAt);
  if (status) drafts.push(status);

  const done = (v: PushView) => v.criteria.filter(Boolean).length;
  if (done(before) !== done(after) || before.criteria.length !== after.criteria.length) {
    drafts.push({
      type: "progress",
      issueKey,
      sentAt,
      progress: { completed: done(after), total: after.criteria.length },
    });
  }

  if (after.notes !== before.notes && after.notes.trim() !== "") {
    drafts.push({ type: "notes", issueKey, sentAt, notes: after.notes.slice(0, MAX_NOTES) });
  }
  return drafts;
}

/** `pull-request` for a GitHub, GitLab or Bitbucket pull request URL, `evidence` otherwise. */
export function evidenceKind(url: string): "pull-request" | "evidence" {
  return /\/(pull|pulls|merge_requests|pull-requests)\/\d+/.test(url) ? "pull-request" : "evidence";
}

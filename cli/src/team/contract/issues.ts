// Vendored from knowns-team packages/contract/src/issues.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { agentOwnerSchema } from "./actors.ts";

/**
 * The five fixed statuses in workflow order (FR-8). `backlog` is first: work that is not planned
 * yet. A new issue starts in `todo` unless its creator picks `backlog`. `blocked` is a flag, never
 * a status.
 *
 * Consumers (the CLI, the web app, anything reading the API) must treat a status they do not know
 * as `todo` rather than fail (FR-25): a later minor version may add one. `parseIssueStatus` does it.
 */
export const ISSUE_STATUSES = ["backlog", "todo", "in-progress", "in-review", "done"] as const;
export const issueStatusSchema = z.enum(ISSUE_STATUSES);
export type IssueStatus = z.infer<typeof issueStatusSchema>;

/** A status read from outside: a known one as is, anything else as `todo` (FR-25). */
export function parseIssueStatus(value: unknown): IssueStatus {
  const parsed = issueStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "todo";
}

/** Same three values as Knowns CLI task priority, so a pull maps one to one. */
export const ISSUE_PRIORITIES = ["low", "medium", "high"] as const;
export const issuePrioritySchema = z.enum(ISSUE_PRIORITIES);
export type IssuePriority = z.infer<typeof issuePrioritySchema>;

/**
 * `<PROJECT-PREFIX>-<number>`, for example `TEAM-12` (FR-7).
 *
 * An issue key is never a CLI task id. The CLI keeps its own task ids (for example `TEAM-AV9C07`
 * or a bare `4f7q2m`), and the two can look alike (`TEAM-123456`). The CLI's binding table, which
 * records issue key plus last pulled version per local task, is the only mapping between them;
 * never infer one from the shape of the other.
 */
export const ISSUE_KEY_PATTERN = "^[A-Z][A-Z0-9]{1,7}-[0-9]+$";
export const issueKeySchema = z.string().regex(new RegExp(ISSUE_KEY_PATTERN));
export type IssueKey = z.infer<typeof issueKeySchema>;

export const projectKeySchema = z.string().regex(/^[A-Z][A-Z0-9]{1,7}$/);
export type ProjectKey = z.infer<typeof projectKeySchema>;

/** A time the CLI sends: RFC 3339 with `Z` or a numeric offset such as `+07:00`. */
export const clientTimestampSchema = z.iso.datetime({ offset: true });

/** A time Team emits: always UTC with a trailing `Z`. */
export const serverTimestampSchema = z.iso.datetime();

/** Mirrors the CLI task acceptance criterion shape (`text`, `completed`). */
export const acceptanceCriterionSchema = z.strictObject({
  text: z.string().min(1),
  completed: z.boolean(),
});
export type AcceptanceCriterion = z.infer<typeof acceptanceCriterionSchema>;

/** Blocked is a flag with a reason, not a status (spec decision 2026-11-15). */
export const blockedFlagSchema = z
  .strictObject({
    blocked: z.boolean(),
    reason: z.string().min(1).nullable(),
  })
  .refine((v) => (v.blocked ? v.reason !== null : v.reason === null), {
    message: "reason is required when blocked, and must be null when not blocked",
    path: ["reason"],
  });
export type BlockedFlag = z.infer<typeof blockedFlagSchema>;

/**
 * One assignee in the MVP (FR-8). `removed` is true when an Admin removed that person from the
 * workspace: the issue stays assigned to them until an Admin reassigns it (Scenario 8). Absent
 * means false.
 */
export const issueAssigneeSchema = agentOwnerSchema.extend({ removed: z.boolean().optional() });
export type IssueAssignee = z.infer<typeof issueAssigneeSchema>;

/** What an evidence link points at: a pull request, or any other evidence (FR-21). */
export const EVIDENCE_KINDS = ["pull-request", "evidence"] as const;

/** The latest progress summary an agent pushed for the issue (FR-21). */
export const issueProgressSchema = z.object({
  completed: z.number().int().min(0),
  total: z.number().int().min(0),
  text: z.string().optional(),
  updatedAt: serverTimestampSchema,
});
export type IssueProgress = z.infer<typeof issueProgressSchema>;

/** The latest summary notes an agent pushed for the issue; each notes push replaces them. */
export const issueAgentNotesSchema = z.object({
  text: z.string(),
  updatedAt: serverTimestampSchema,
});
export type IssueAgentNotes = z.infer<typeof issueAgentNotesSchema>;

/** Evidence and pull request links pushed for the issue, one per URL, oldest first. */
export const issueEvidenceSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS),
  url: z.string(),
  title: z.string().optional(),
});
export type IssueEvidence = z.infer<typeof issueEvidenceSchema>;

/**
 * An issue as the CLI pulls it (FR-18). `version` increases on every Team-side change and is
 * recorded in the bound local task. Subtasks, plans and time never appear here (D3).
 */
/** Response shape: unknown fields are ignored, so Team can add fields without breaking old CLIs. */
export const issueSnapshotSchema = z.object({
  key: issueKeySchema,
  projectKey: projectKeySchema,
  version: z.number().int().min(1),
  title: z.string().min(1),
  description: z.string(),
  status: issueStatusSchema,
  blocked: blockedFlagSchema,
  priority: issuePrioritySchema,
  assignee: issueAssigneeSchema.nullable(),
  /** Never null from Team. The CLI may hold `null`; see `normalizeLabels`. */
  labels: z.array(z.string().min(1)),
  acceptanceCriteria: z.array(acceptanceCriterionSchema),
  updatedAt: serverTimestampSchema,
  /** When Team created the issue. Sent by Team's own API; absent in older payloads. */
  createdAt: serverTimestampSchema.optional(),
  /** Set once an agent pushed a progress summary (FR-21); absent before that. */
  progress: issueProgressSchema.optional(),
  /** Set once an agent pushed summary notes (FR-21); absent before that. */
  notes: issueAgentNotesSchema.optional(),
  /** Set once an agent pushed evidence links (FR-21); absent while there are none. */
  evidence: z.array(issueEvidenceSchema).optional(),
});
export type IssueSnapshot = z.infer<typeof issueSnapshotSchema>;

/**
 * One page of `GET /api/projects/:id/issues`. `nextCursor` is opaque; pass it back as `cursor`
 * with the same filters and sort to get the next page, and it is null on the last page.
 */
export const issueListResponseSchema = z.object({
  items: z.array(issueSnapshotSchema),
  nextCursor: z.string().nullable(),
});
export type IssueListResponse = z.infer<typeof issueListResponseSchema>;

/**
 * One board column: `count` is every issue in the column under the board's filters, `items` is the
 * first page (priority order). `nextCursor` continues it through the list endpoint with
 * `status=<column>&sort=priority`.
 */
export const issueBoardColumnSchema = z.object({
  status: issueStatusSchema,
  count: z.number().int().min(0),
  items: z.array(issueSnapshotSchema),
  nextCursor: z.string().nullable(),
});
export type IssueBoardColumn = z.infer<typeof issueBoardColumnSchema>;

/** `GET /api/projects/:id/board`: one column per status, always all five (backlog first), in workflow order. */
export const issueBoardResponseSchema = z.object({
  columns: z.array(issueBoardColumnSchema),
});
export type IssueBoardResponse = z.infer<typeof issueBoardResponseSchema>;

/** The project a workspace issue group is about: enough to name it and mark it private. */
export const workspaceIssueGroupProjectSchema = z.object({
  id: z.uuid(),
  key: projectKeySchema,
  name: z.string(),
  private: z.boolean(),
});

/**
 * One group of `GET /api/issues`: a project the caller may read and how many of its issues match
 * the filters. Counted in SQL over readable projects only, so a private project the caller cannot
 * read never shows up here, not even as a zero.
 */
export const workspaceIssueGroupSchema = z.object({
  project: workspaceIssueGroupProjectSchema,
  count: z.number().int().min(1),
});
export type WorkspaceIssueGroup = z.infer<typeof workspaceIssueGroupSchema>;

/**
 * `GET /api/issues`: issues across every project the caller may read. `items` is one page ordered
 * by project key, then the sort, then the issue number; `nextCursor` continues it with the same
 * filters and sort, and is null on the last page. `groups` lists every project with at least one
 * matching issue (by key) and `total` is their sum; neither depends on the page or the cursor.
 */
export const workspaceIssueListResponseSchema = z.object({
  items: z.array(issueSnapshotSchema),
  nextCursor: z.string().nullable(),
  groups: z.array(workspaceIssueGroupSchema),
  total: z.number().int().min(0),
});
export type WorkspaceIssueListResponse = z.infer<typeof workspaceIssueListResponseSchema>;

/** The CLI stores labels as `null` when empty; this turns that into the `[]` Team uses. */
export function normalizeLabels(labels: readonly string[] | null | undefined): string[] {
  return labels ? [...labels] : [];
}

/**
 * Maps a Knowns CLI task status to what Team stores (FR-21). `blocked` becomes the flag and keeps
 * the Team status unchanged (`status: null`); `on-hold` and `urgent` are CLI-only and push nothing.
 * CLI statuses are lowercase and hyphenated; any other value (unknown, `backlog`, or `Done`) maps to no change.
 */
export function mapCliStatus(cliStatus: string): { status: IssueStatus | null; blocked: boolean } {
  if (cliStatus === "blocked") return { status: null, blocked: true };
  // The CLI has no backlog (FR-18): only a human puts an issue there, from the web.
  if (cliStatus === "backlog") return { status: null, blocked: false };
  const parsed = issueStatusSchema.safeParse(cliStatus);
  return { status: parsed.success ? parsed.data : null, blocked: false };
}

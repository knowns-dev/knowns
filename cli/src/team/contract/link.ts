// Vendored from knowns-team packages/contract/src/link.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { actorSchema } from "./actors.ts";
import { errorEnvelopeSchema } from "./errors.ts";
import {
  blockedFlagSchema,
  clientTimestampSchema,
  EVIDENCE_KINDS,
  issueKeySchema,
  issueSnapshotSchema,
  issueStatusSchema,
  projectKeySchema,
  serverTimestampSchema,
} from "./issues.ts";

/**
 * Payloads between a Knowns CLI install and Team. All objects are strict: a field that is not in
 * the contract (a subtask, a plan, time entries) is rejected, so local-only data cannot ride along
 * by accident (D3, FR-21). Request objects are strict; response objects ignore unknown fields so
 * Team can add fields without breaking older CLIs.
 *
 * Timestamps: a time the CLI sends is RFC 3339 and may carry an offset (`+07:00`); a time Team
 * emits is always UTC with a trailing `Z`.
 */

/** Opaque id of one CLI install; makes pushes and proposals idempotent. */
export const clientIdSchema = z.string().min(1).max(128);

// Pull and bind (D5, FR-18, FR-19)

export const pullRequestSchema = z.strictObject({
  issueKey: issueKeySchema,
  /** Version the local bound task already holds, if any; lets Team answer `changed: false`. */
  knownVersion: z.number().int().min(1).optional(),
});
export type PullRequest = z.infer<typeof pullRequestSchema>;

export const pullResponseSchema = z.object({
  issue: issueSnapshotSchema,
  changed: z.boolean(),
});
export type PullResponse = z.infer<typeof pullResponseSchema>;

/** Posted after the CLI created or updated the one root task; this is the anchor (FR-23). */
export const bindRequestSchema = z.strictObject({
  issueKey: issueKeySchema,
  version: z.number().int().min(1),
  clientId: clientIdSchema,
});
export type BindRequest = z.infer<typeof bindRequestSchema>;

export const bindResponseSchema = z.object({
  issueKey: issueKeySchema,
  version: z.number().int().min(1),
  boundAt: serverTimestampSchema,
});
export type BindResponse = z.infer<typeof bindResponseSchema>;

// Pushes from the CLI (FR-21, NFR-2)

const pushBase = {
  issueKey: issueKeySchema,
  clientId: clientIdSchema,
  /** Per client and issue, starts at 1 and grows by 1; Team applies pushes in this order. */
  sequence: z.number().int().min(1),
  sentAt: clientTimestampSchema,
};

export const statusPushSchema = z
  .strictObject({
    ...pushBase,
    type: z.literal("status"),
    status: issueStatusSchema.optional(),
    blocked: blockedFlagSchema.optional(),
  })
  .refine((v) => v.status !== undefined || v.blocked !== undefined, {
    message: "a status push needs status, blocked, or both",
    path: ["status"],
  });
export type StatusPush = z.infer<typeof statusPushSchema>;

export const progressSummarySchema = z
  .strictObject({
    completed: z.number().int().min(0),
    total: z.number().int().min(0),
    text: z.string().max(2000).optional(),
  })
  .refine((v) => v.completed <= v.total, {
    message: "completed cannot exceed total",
    path: ["completed"],
  });
export type ProgressSummary = z.infer<typeof progressSummarySchema>;

export const progressPushSchema = z.strictObject({
  ...pushBase,
  type: z.literal("progress"),
  progress: progressSummarySchema,
});
export type ProgressPush = z.infer<typeof progressPushSchema>;

export const notesPushSchema = z.strictObject({
  ...pushBase,
  type: z.literal("notes"),
  notes: z.string().min(1).max(20000),
});
export type NotesPush = z.infer<typeof notesPushSchema>;

export const evidenceLinkSchema = z.strictObject({
  kind: z.enum(EVIDENCE_KINDS),
  url: z.url(),
  title: z.string().max(200).optional(),
});
export type EvidenceLink = z.infer<typeof evidenceLinkSchema>;

export const evidencePushSchema = z.strictObject({
  ...pushBase,
  type: z.literal("evidence"),
  links: z.array(evidenceLinkSchema).min(1).max(50),
});
export type EvidencePush = z.infer<typeof evidencePushSchema>;

export const linkPushSchema = z.discriminatedUnion("type", [
  statusPushSchema,
  progressPushSchema,
  notesPushSchema,
  evidencePushSchema,
]);
export type LinkPush = z.infer<typeof linkPushSchema>;

/**
 * Team's answer to an applied push. Delivery is exactly once per `(clientId, issueKey, sequence)`
 * (scoped to the token owner, so a rotated token of the same person continues the sequence).
 * Per `(clientId, issueKey)` the sequence starts at 1 and Team keeps the next expected one:
 *
 * - the next expected sequence is applied, and its outcome is stored;
 * - an already processed sequence returns the stored original outcome unchanged (this response,
 *   or the stored rejection) and applies nothing, so a CLI may resend a queued push after a lost
 *   reply;
 * - a higher sequence is rejected with `sequence_out_of_order` (`sequenceOutOfOrderErrorSchema`)
 *   and consumes nothing; the CLI resends from `expectedSequence`.
 *
 * Consumption rule: any 4xx outcome of a well-formed push at the expected sequence (a status
 * authority rejection, a business-rule validation failure, an issue that is unreadable or not
 * bound, answered 404) CONSUMES that sequence. Team stores the rejection as that sequence's
 * response and replays it on redelivery; the error body carries `sequence`. The CLI drops the push,
 * reports the rejection and continues with the next sequence. A 401 or 403 for a missing or
 * revoked token consumes nothing, and neither does a body that fails the schema (400
 * `validation_failed`, not well-formed) or a 5xx. A push that changes nothing (the status the
 * issue already has) is applied and consumes its sequence without bumping `version`.
 */
export const pushResponseSchema = z.object({
  issueKey: issueKeySchema,
  /** The sequence Team applied; a redelivered push returns the same value. */
  sequence: z.number().int().min(1),
  version: z.number().int().min(1),
});
export type PushResponse = z.infer<typeof pushResponseSchema>;

/** Most pushes one `POST /api/link/pushes` may carry. */
export const MAX_PUSH_BATCH = 50;

/** 1 to 50 pushes, applied in order; Team stops at the first one that fails. */
export const linkPushBatchSchema = z.array(linkPushSchema).min(1).max(MAX_PUSH_BATCH);
export type LinkPushBatch = z.infer<typeof linkPushBatchSchema>;

/** The body of `POST /api/link/pushes`: one push, or a batch of them. */
export const pushRequestSchema = z.union([linkPushSchema, linkPushBatchSchema]);
export type PushRequest = z.infer<typeof pushRequestSchema>;

/**
 * One batch item's outcome. `ok: false` carries the sequence and the standard error object (the
 * `error` member of the error envelope, as a single push would be answered). A stored rejection
 * that is replayed comes back exactly as it was first answered.
 */
export const pushResultSchema = z.discriminatedUnion("ok", [
  pushResponseSchema.extend({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    sequence: z.number().int().min(1),
    error: errorEnvelopeSchema.shape.error,
  }),
]);
export type PushResult = z.infer<typeof pushResultSchema>;

/**
 * The answer to a batch: one result per push attempted, in order. Items after the first failure
 * are not attempted and are omitted; the CLI resends them.
 */
export const pushBatchResponseSchema = z.object({
  results: z.array(pushResultSchema),
});
export type PushBatchResponse = z.infer<typeof pushBatchResponseSchema>;

// Proposals from an agent (FR-22)

const proposalBase = {
  clientId: clientIdSchema,
  /** Idempotency key chosen by the CLI; a retry with the same key creates nothing new. */
  proposalKey: z.string().min(1).max(128),
  /**
   * The project the proposal belongs to. Left out: the project of `issueKey`, and with neither
   * the proposal is a workspace one.
   */
  projectKey: projectKeySchema.optional(),
  issueKey: issueKeySchema.optional(),
  title: z.string().min(1).max(300),
  tags: z.array(z.string().min(1)),
};

export const decisionProposalSchema = z.strictObject({
  ...proposalBase,
  kind: z.literal("decision"),
  context: z.string().min(1),
  decision: z.string().min(1),
  consequences: z.string().optional(),
});
export type DecisionProposal = z.infer<typeof decisionProposalSchema>;

export const docProposalSchema = z.strictObject({
  ...proposalBase,
  kind: z.literal("doc"),
  content: z.string().min(1),
});
export type DocProposal = z.infer<typeof docProposalSchema>;

export const proposalRequestSchema = z.discriminatedUnion("kind", [
  decisionProposalSchema,
  docProposalSchema,
]);
export type ProposalRequest = z.infer<typeof proposalRequestSchema>;

export const proposalResponseSchema = z.object({
  proposalId: z.string().min(1),
  kind: z.enum(["decision", "doc"]),
  /** A decision enters as proposed, a doc as draft; neither reaches other agents until a human acts. */
  state: z.enum(["proposed", "draft"]),
  actor: actorSchema,
});
export type ProposalResponse = z.infer<typeof proposalResponseSchema>;

// Hook signal (D5, FR-23)

export const issueAssignedSignalSchema = z.object({
  type: z.literal("issue-assigned"),
  issueKey: issueKeySchema,
  projectKey: projectKeySchema,
  title: z.string().min(1),
  version: z.number().int().min(1),
  assignedAt: serverTimestampSchema,
});
export type IssueAssignedSignal = z.infer<typeof issueAssignedSignalSchema>;

export const hookSignalSchema = z.discriminatedUnion("type", [issueAssignedSignalSchema]);
export type HookSignal = z.infer<typeof hookSignalSchema>;

/**
 * `GET /api/link/signals?project=KEY`, answered with an `ETag`; sending it back as
 * `If-None-Match` gets 304 while nothing changed. An `issue-assigned` signal is listed for each
 * issue of the project assigned to the token's owner, out of backlog and not done, that no agent
 * of that owner has bound since it was assigned to them. Binding it (`POST /api/link/bind`) stops
 * it; reassigning the issue to someone else and back raises it again.
 */
export const signalsResponseSchema = z.object({
  signals: z.array(hookSignalSchema),
});
export type SignalsResponse = z.infer<typeof signalsResponseSchema>;

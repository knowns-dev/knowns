// Vendored from knowns-team packages/contract/src/decisions.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { actorSchema } from "./actors.ts";
import { serverTimestampSchema } from "./issues.ts";

/**
 * Decisions (FR-11, FR-12, FR-22). A decision belongs to a project or to the workspace
 * (`projectId: null`) and moves proposed -> accepted -> superseded, or proposed -> rejected.
 * Anyone with write may propose; only a person with Member role or above accepts, rejects or
 * supersedes. Agents see accepted and superseded decisions and only the proposals they wrote;
 * everything else is a 404 for them, exactly like a missing decision.
 */
export const DECISION_STATES = ["proposed", "accepted", "superseded", "rejected"] as const;
export const decisionStateSchema = z.enum(DECISION_STATES);
export type DecisionState = z.infer<typeof decisionStateSchema>;

export const DECISION_TITLE_MAX = 200;
export const DECISION_TEXT_MAX = 50_000;
export const DECISION_NOTE_MAX = 2_000;
export const DECISION_MAX_TAGS = 20;
export const decisionTagsSchema = z.array(z.string().trim().min(1).max(40)).max(DECISION_MAX_TAGS);

const text = z.string().max(DECISION_TEXT_MAX);

/** Who reviewed it and when (set by accept, reject and supersede). */
export const decisionReviewSchema = z.object({
  by: actorSchema,
  at: serverTimestampSchema,
  /** The reviewer's remark, empty when none was given. */
  note: z.string(),
});
export type DecisionReview = z.infer<typeof decisionReviewSchema>;

export const decisionViewSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid().nullable(),
  projectKey: z.string().nullable(),
  title: z.string().min(1),
  /** Markdown. */
  context: z.string(),
  /** Markdown. */
  decision: z.string(),
  /** Markdown. */
  consequences: z.string(),
  tags: z.array(z.string()),
  state: decisionStateSchema,
  /** Set when state is `superseded`: the accepted decision that replaces this one. */
  supersededBy: z.object({ id: z.uuid(), title: z.string() }).nullable(),
  /** Decisions this one replaced (newest first). */
  supersedes: z.array(z.object({ id: z.uuid(), title: z.string() })),
  proposedBy: actorSchema,
  proposedByDisplay: z.string().min(1),
  review: decisionReviewSchema.nullable(),
  /** Bumps on every change. Use it as `If-Match`. */
  version: z.number().int().min(1),
  createdAt: serverTimestampSchema,
  updatedAt: serverTimestampSchema,
});
export type DecisionView = z.infer<typeof decisionViewSchema>;

/** A list row: the same, without the long texts. */
export const decisionSummarySchema = decisionViewSchema.omit({
  context: true,
  decision: true,
  consequences: true,
  supersedes: true,
});
export type DecisionSummary = z.infer<typeof decisionSummarySchema>;

/** Newest first. `total` counts only decisions the caller may see. */
export const decisionListResponseSchema = z.object({
  items: z.array(decisionSummarySchema),
  total: z.number().int().min(0),
  nextCursor: z.string().nullable(),
});
export type DecisionListResponse = z.infer<typeof decisionListResponseSchema>;

/** Anyone with write, people and agents alike. The new decision is always `proposed`. */
export const proposeDecisionRequestSchema = z.object({
  /** A project id or key prefix; null (or omitted) proposes a workspace decision. */
  project: z.string().min(1).max(64).nullable().default(null),
  title: z.string().trim().min(1).max(DECISION_TITLE_MAX),
  context: text.default(""),
  decision: text.min(1),
  consequences: text.default(""),
  tags: decisionTagsSchema.default([]),
});
export type ProposeDecisionRequest = z.infer<typeof proposeDecisionRequestSchema>;

/** Edits a proposal only; an accepted, superseded or rejected decision is immutable. */
export const updateDecisionRequestSchema = z.object({
  title: z.string().trim().min(1).max(DECISION_TITLE_MAX).optional(),
  context: text.optional(),
  decision: text.min(1).optional(),
  consequences: text.optional(),
  tags: decisionTagsSchema.optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type UpdateDecisionRequest = z.infer<typeof updateDecisionRequestSchema>;

/** accept and reject: people with Member role or above only (agents get `agent_not_allowed`). */
export const reviewDecisionRequestSchema = z.object({
  note: z.string().trim().max(DECISION_NOTE_MAX).default(""),
  expectedVersion: z.number().int().min(1).optional(),
});
export type ReviewDecisionRequest = z.infer<typeof reviewDecisionRequestSchema>;

/** supersede: points at an accepted decision of the same scope that replaces this one. */
export const supersedeDecisionRequestSchema = reviewDecisionRequestSchema.extend({
  replacementId: z.uuid(),
});
export type SupersedeDecisionRequest = z.infer<typeof supersedeDecisionRequestSchema>;

/** How a similar decision matched, for display. */
export const similarDecisionSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  state: z.enum(["accepted", "superseded"]),
  projectKey: z.string().nullable(),
  /** 0 to 1: the blend of title and text trigram similarity and full-text rank. */
  score: z.number().min(0).max(1),
  /** The decision text, trimmed to a short excerpt. */
  excerpt: z.string(),
});
export type SimilarDecision = z.infer<typeof similarDecisionSchema>;

export const similarDecisionsResponseSchema = z.object({
  /** `fulltext` today; `embedding` when an Admin has configured an embedding provider. */
  method: z.enum(["fulltext", "embedding"]),
  items: z.array(similarDecisionSchema),
});
export type SimilarDecisionsResponse = z.infer<typeof similarDecisionsResponseSchema>;

/** Longest text compared for similarity; longer input is refused with 400, not truncated. */
export const SIMILAR_TEXT_MAX = 2_000;

/** POST /api/decisions/similar: what is being typed, before it is proposed. */
export const similarDecisionsRequestSchema = z.object({
  project: z.string().min(1).max(64).nullable().default(null),
  title: z.string().max(DECISION_TITLE_MAX).default(""),
  text: z.string().max(SIMILAR_TEXT_MAX).default(""),
  limit: z.number().int().min(1).max(20).default(5),
});
export type SimilarDecisionsRequest = z.infer<typeof similarDecisionsRequestSchema>;

// Vendored from knowns-team packages/contract/src/docs.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { actorSchema, agentOwnerSchema } from "./actors.ts";
import { serverTimestampSchema } from "./issues.ts";

/**
 * Wiki docs (FR-10). A doc belongs to one project or to the workspace (`projectId: null`), is
 * written in Markdown, keeps a revision per save, and carries the coordination core's `audience`
 * and `ai_access`. Clients render `body` as Markdown without raw HTML.
 */

/** Coordination core FR-10 and FR-28 to FR-30: what an agent may see of a doc. */
export const AI_ACCESS_LEVELS = ["allow", "metadata_only", "deny"] as const;
export const aiAccessSchema = z.enum(AI_ACCESS_LEVELS);
export type AiAccess = z.infer<typeof aiAccessSchema>;

/**
 * Who may read the doc, on top of normal permissions. `workspace`: everyone who can read its
 * project. `members`: the listed members, its owner and Admins. `owner`: its owner and Admins.
 * (The core's `repos[]` audience needs a linked repository; it is not offered here.)
 */
export const docAudienceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workspace") }),
  z.object({ kind: z.literal("members"), memberIds: z.array(z.string().min(1)).min(1).max(100) }),
  z.object({ kind: z.literal("owner") }),
]);
export type DocAudience = z.infer<typeof docAudienceSchema>;

/** Lowercase path-like slug, a display label, not required to be unique. */
export const DOC_SLUG_PATTERN = "^[a-z0-9]+(?:[-/][a-z0-9]+)*$";
export const docSlugSchema = z.string().min(1).max(120).regex(new RegExp(DOC_SLUG_PATTERN));
export const DOC_TITLE_MAX = 200;
export const DOC_BODY_MAX = 200_000;
export const DOC_MAX_TAGS = 20;
export const docTagsSchema = z.array(z.string().trim().min(1).max(40)).max(DOC_MAX_TAGS);

const ownerSchema = agentOwnerSchema;

/** The doc as a person (or an agent allowed full access) sees it. */
export const docFullSchema = z.object({
  access: z.literal("full"),
  id: z.uuid(),
  projectId: z.uuid().nullable(),
  projectKey: z.string().nullable(),
  slug: docSlugSchema,
  title: z.string().min(1),
  /** Markdown. */
  body: z.string().max(DOC_BODY_MAX),
  tags: z.array(z.string()),
  audience: docAudienceSchema,
  aiAccess: aiAccessSchema,
  owner: ownerSchema,
  /** Bumps on every change (content, tags, audience, ai_access). Use it as `If-Match`. */
  version: z.number().int().min(1),
  /** Number of saved revisions; the latest is `revisionCount`. */
  revisionCount: z.number().int().min(1),
  /**
   * True for a doc an agent proposed (FR-22) that no human has published yet. A draft is shown
   * only to people with Member role or above, never to an agent (it is held at `ai_access: deny`
   * until published), and is listed with `GET /api/docs?draft=true`. Absent means false.
   */
  draft: z.boolean().optional(),
  createdAt: serverTimestampSchema,
  updatedAt: serverTimestampSchema,
});
export type DocFull = z.infer<typeof docFullSchema>;

/**
 * What an agent gets for a doc at `ai_access: metadata_only` (FR-29): title, owner, tags and a
 * restriction marker, plus the id needed to reference it. Never the body, slug, project, audience,
 * version or timestamps.
 */
export const docMetadataSchema = z.object({
  access: z.literal("metadata"),
  id: z.uuid(),
  title: z.string().min(1),
  tags: z.array(z.string()),
  owner: ownerSchema,
  restricted: z.literal(true),
});
export type DocMetadata = z.infer<typeof docMetadataSchema>;

export const docViewSchema = z.discriminatedUnion("access", [docFullSchema, docMetadataSchema]);
export type DocView = z.infer<typeof docViewSchema>;

/** A list row: the same, without the body. */
export const docSummarySchema = z.discriminatedUnion("access", [
  docFullSchema.omit({ body: true }),
  docMetadataSchema,
]);
export type DocSummary = z.infer<typeof docSummarySchema>;

/** Ordered by slug. `total` counts only docs the caller may see. */
export const docListResponseSchema = z.object({
  items: z.array(docSummarySchema),
  total: z.number().int().min(0),
  nextCursor: z.string().nullable(),
});
export type DocListResponse = z.infer<typeof docListResponseSchema>;

/** Which docs a list covers: one project, the workspace's own docs, or all the caller can read. */
export const createDocRequestSchema = z.object({
  /** A project id or key prefix; null (or omitted) creates a workspace doc. */
  project: z.string().min(1).max(64).nullable().default(null),
  slug: docSlugSchema,
  title: z.string().trim().min(1).max(DOC_TITLE_MAX),
  body: z.string().max(DOC_BODY_MAX).default(""),
  tags: docTagsSchema.default([]),
  /** People only; an agent that sends it is refused with `agent_not_allowed`. */
  audience: docAudienceSchema.optional(),
  /** People only; an agent that sends it is refused with `agent_not_allowed`. Default allow. */
  aiAccess: aiAccessSchema.optional(),
});
export type CreateDocRequest = z.infer<typeof createDocRequestSchema>;

/** A save: at least one of title, slug, body, tags. `expectedVersion` or `If-Match` guards it. */
export const updateDocRequestSchema = z.object({
  title: z.string().trim().min(1).max(DOC_TITLE_MAX).optional(),
  slug: docSlugSchema.optional(),
  body: z.string().max(DOC_BODY_MAX).optional(),
  tags: docTagsSchema.optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type UpdateDocRequest = z.infer<typeof updateDocRequestSchema>;

/** Human-only (agents get `agent_not_allowed`); recorded in the doc's activity. */
export const setAiAccessRequestSchema = z.object({
  aiAccess: aiAccessSchema,
  expectedVersion: z.number().int().min(1).optional(),
});
export type SetAiAccessRequest = z.infer<typeof setAiAccessRequestSchema>;

/** Human-only (agents get `agent_not_allowed`); recorded in the doc's activity. */
export const setAudienceRequestSchema = z.object({
  audience: docAudienceSchema,
  expectedVersion: z.number().int().min(1).optional(),
});
export type SetAudienceRequest = z.infer<typeof setAudienceRequestSchema>;

/**
 * `POST /api/docs/{id}/publish`: a person with Member role or above publishes a draft doc, which
 * from then on is an ordinary doc at the chosen `aiAccess` (default allow). Agents get
 * `agent_not_allowed`; a doc that is not a draft answers 409 `not_a_draft`.
 */
export const publishDocRequestSchema = z.object({
  aiAccess: aiAccessSchema.default("allow"),
  expectedVersion: z.number().int().min(1).optional(),
});
export type PublishDocRequest = z.infer<typeof publishDocRequestSchema>;

export const docRevisionSummarySchema = z.object({
  number: z.number().int().min(1),
  title: z.string().min(1),
  author: actorSchema,
  /** displayActor(author): the name, or "<agent> of <owner>". */
  display: z.string().min(1),
  at: serverTimestampSchema,
  /** Characters in the body of this revision. */
  size: z.number().int().min(0),
});
export type DocRevisionSummary = z.infer<typeof docRevisionSummarySchema>;

export const docRevisionSchema = docRevisionSummarySchema.extend({
  docId: z.uuid(),
  body: z.string(),
});
export type DocRevision = z.infer<typeof docRevisionSchema>;

/** Newest first. */
export const docRevisionListResponseSchema = z.object({
  items: z.array(docRevisionSummarySchema),
});
export type DocRevisionListResponse = z.infer<typeof docRevisionListResponseSchema>;

export const docDiffLineSchema = z.object({
  op: z.enum(["same", "add", "del"]),
  text: z.string(),
  /** 1-based line in the `from` revision; null for an added line. */
  fromLine: z.number().int().min(1).nullable(),
  /** 1-based line in the `to` revision; null for a removed line. */
  toLine: z.number().int().min(1).nullable(),
});
export type DocDiffLine = z.infer<typeof docDiffLineSchema>;

/** A line diff between two revisions of one doc, computed on the server. */
export const docDiffResponseSchema = z.object({
  docId: z.uuid(),
  from: z.object({ number: z.number().int().min(1), title: z.string() }),
  to: z.object({ number: z.number().int().min(1), title: z.string() }),
  titleChanged: z.boolean(),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
  lines: z.array(docDiffLineSchema),
});
export type DocDiffResponse = z.infer<typeof docDiffResponseSchema>;

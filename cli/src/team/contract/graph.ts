// Vendored from knowns-team packages/contract/src/graph.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { actorSchema } from "./actors.ts";
import { serverTimestampSchema } from "./issues.ts";

/**
 * The knowledge graph (FR-31 to FR-34). A node is an issue (its key), a wiki doc (its id), a
 * decision (its id), a comment, an attachment or a repository binding. An edge is either extracted
 * from a ref written in content or declared by a member.
 *
 * Refs are plain tokens, written by hand or by an editor: `@issue/<KEY>`, `@doc/<uuid>`,
 * `@decision/<uuid>`. A token inside code (a fence, an indented block or an inline span) is text,
 * not a ref.
 */
export const graphNodeTypeSchema = z.enum([
  "issue",
  "doc",
  "decision",
  "comment",
  "attachment",
  "binding",
]);
export type GraphNodeType = z.infer<typeof graphNodeTypeSchema>;

/** Relations a member can declare between issues, docs and decisions. */
export const declaredRelationSchema = z.enum([
  "implements",
  "supersedes",
  "relates",
  "blocked-by",
  "governed-by",
]);
export type DeclaredRelation = z.infer<typeof declaredRelationSchema>;

/**
 * `references` comes from a ref written in content; `comments-on` and `attached-to` join a comment
 * or an attachment to the object it hangs on.
 */
export const graphRelationSchema = z.enum([
  "references",
  "implements",
  "supersedes",
  "relates",
  "blocked-by",
  "governed-by",
  "comments-on",
  "attached-to",
]);
export type GraphRelation = z.infer<typeof graphRelationSchema>;

export const graphOriginSchema = z.enum(["extracted", "declared"]);
export type GraphOrigin = z.infer<typeof graphOriginSchema>;

export const graphNodeRefSchema = z.object({
  type: graphNodeTypeSchema,
  id: z.string().min(1).max(200),
});
export type GraphNodeRef = z.infer<typeof graphNodeRefSchema>;

/** A node the caller may read. Nodes the caller may not read never appear. */
export const graphNodeSchema = z.object({
  type: graphNodeTypeSchema,
  id: z.string().min(1),
  title: z.string(),
  projectId: z.string().nullable(),
  /** For a comment or an attachment: the object it hangs on (visible whenever the node is). */
  parent: graphNodeRefSchema.optional(),
});
export type GraphNode = z.infer<typeof graphNodeSchema>;

export const graphEdgeSchema = z.object({
  id: z.uuid(),
  source: graphNodeRefSchema,
  target: graphNodeRefSchema,
  relation: graphRelationSchema,
  origin: graphOriginSchema,
  /** True for an edge Team maintains itself (a decision's supersede); it cannot be removed. */
  locked: z.boolean(),
  createdBy: actorSchema,
  createdAt: serverTimestampSchema,
});
export type GraphEdge = z.infer<typeof graphEdgeSchema>;

/**
 * A ref to an issue that does not exist yet. Shown as the text the author wrote, and only when its
 * source is visible; it becomes a normal edge by itself when the issue is created.
 */
export const graphUnresolvedSchema = z.object({
  edgeId: z.uuid(),
  source: graphNodeRefSchema,
  /** The token as written, for example `@issue/WEB-99`. */
  ref: z.string().min(1),
  relation: graphRelationSchema,
});
export type GraphUnresolved = z.infer<typeof graphUnresolvedSchema>;

export const GRAPH_DEFAULT_LIMIT = 100;
export const GRAPH_MAX_LIMIT = 500;
export const GRAPH_MAX_DEPTH = 3;

export const graphDirectionSchema = z.enum(["outbound", "inbound", "both"]);
export type GraphDirection = z.infer<typeof graphDirectionSchema>;

/**
 * Query of `GET /api/graph`. `relation` and `nodeType` are comma-separated lists. The start node
 * must be readable by the caller or the answer is the 404 of a missing object.
 */
export const traversalRequestSchema = z.object({
  type: graphNodeTypeSchema,
  id: z.string().min(1).max(200),
  direction: graphDirectionSchema.default("both"),
  depth: z.coerce.number().int().min(1).max(GRAPH_MAX_DEPTH).default(1),
  relation: z.string().max(200).optional(),
  nodeType: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(GRAPH_MAX_LIMIT).default(GRAPH_DEFAULT_LIMIT),
});
export type TraversalRequest = z.infer<typeof traversalRequestSchema>;

export const traversalResponseSchema = z.object({
  start: graphNodeSchema,
  /** The start node first, then the nodes reached, nearest first. */
  nodes: z.array(graphNodeSchema),
  edges: z.array(graphEdgeSchema),
  unresolved: z.array(graphUnresolvedSchema),
  /** True when more readable nodes exist than `limit` (or the per-level cap) allowed. */
  truncated: z.boolean(),
});
export type TraversalResponse = z.infer<typeof traversalResponseSchema>;

/** Query of `GET /api/graph/overview`: the newest edges whose both ends the caller may read. */
export const overviewRequestSchema = z.object({
  relation: z.string().max(200).optional(),
  nodeType: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(GRAPH_MAX_LIMIT).default(GRAPH_DEFAULT_LIMIT),
});
export type OverviewRequest = z.infer<typeof overviewRequestSchema>;

export const overviewResponseSchema = z.object({
  nodes: z.array(graphNodeSchema),
  edges: z.array(graphEdgeSchema),
  unresolved: z.array(graphUnresolvedSchema),
  truncated: z.boolean(),
});
export type OverviewResponse = z.infer<typeof overviewResponseSchema>;

/** Body of `POST /api/graph/relations`. The source needs write; the target needs read. */
export const declareRelationRequestSchema = z.object({
  source: graphNodeRefSchema.extend({ type: z.enum(["issue", "doc", "decision"]) }),
  target: graphNodeRefSchema.extend({ type: z.enum(["issue", "doc", "decision"]) }),
  relation: declaredRelationSchema,
});
export type DeclareRelationRequest = z.infer<typeof declareRelationRequestSchema>;

/** Most refs one `POST /api/refs/resolve` takes; a longer list is refused, not trimmed. */
export const REF_RESOLVE_LIMIT = 100;

export const refTypeSchema = z.enum(["issue", "doc", "decision"]);
export type RefType = z.infer<typeof refTypeSchema>;

/** Body of `POST /api/refs/resolve`: the refs a page shows as chips, an issue key or a uuid each. */
export const resolveRefsRequestSchema = z.object({
  refs: z
    .array(z.object({ type: refTypeSchema, id: z.string().min(1).max(64) }))
    .min(1)
    .max(REF_RESOLVE_LIMIT),
});
export type ResolveRefsRequest = z.infer<typeof resolveRefsRequestSchema>;

/**
 * What a chip shows for one ref: its title, and for an issue its status and whether it is blocked,
 * for a decision its state. `id` is the canonical id (an issue key in upper case, a lower-case uuid).
 */
export const resolvedRefSchema = z.object({
  type: refTypeSchema,
  id: z.string().min(1),
  title: z.string(),
  /** An issue's status or a decision's state; absent for a doc. */
  status: z.string().optional(),
  /** An issue only. */
  blocked: z.boolean().optional(),
});
export type ResolvedRef = z.infer<typeof resolvedRefSchema>;

/**
 * The refs the caller may read, in request order. A ref the caller may not read is absent, exactly
 * as one that does not exist is, so the answer never tells the two apart.
 */
export const resolveRefsResponseSchema = z.object({ items: z.array(resolvedRefSchema) });
export type ResolveRefsResponse = z.infer<typeof resolveRefsResponseSchema>;

// Vendored from knowns-team packages/contract/src/agent-context.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { decisionStateSchema } from "./decisions.ts";
import { ISSUE_KEY_PATTERN, issueKeySchema, issueStatusSchema } from "./issues.ts";

/**
 * Agent context: what bears on one issue, in one call, so an agent does not search and guess.
 * Everything in it is something the caller may read; the rest is left out entirely.
 */

/**
 * Query of `GET /api/agent/context`. The key is matched in any case and normalized to the
 * canonical upper-case key, as `/api/issues/{key}` does.
 */
export const agentContextRequestSchema = z.object({
  issue: z
    .string()
    .toUpperCase()
    .regex(new RegExp(ISSUE_KEY_PATTERN), "must be an issue key such as TEAM-12"),
});
export type AgentContextRequest = z.infer<typeof agentContextRequestSchema>;

/** How a decision reached the issue, strongest first. */
export const AGENT_CONTEXT_DECISION_VIA = ["governed-by", "ref", "project", "workspace"] as const;
export const agentContextDecisionViaSchema = z.enum(AGENT_CONTEXT_DECISION_VIA);
export type AgentContextDecisionVia = z.infer<typeof agentContextDecisionViaSchema>;

/** How a doc reached the issue, strongest first. */
export const AGENT_CONTEXT_DOC_VIA = ["implements", "relates", "ref"] as const;
export const agentContextDocViaSchema = z.enum(AGENT_CONTEXT_DOC_VIA);
export type AgentContextDocVia = z.infer<typeof agentContextDocViaSchema>;

/** Project and workspace decisions in one answer, at most. */
export const AGENT_CONTEXT_SCOPE_LIMIT = 20;
/** About how much of a doc body the excerpt carries, as plain text. */
export const AGENT_CONTEXT_EXCERPT_CHARS = 300;

export const agentContextDecisionSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** Proposed and rejected decisions never appear. */
  state: decisionStateSchema.extract(["accepted", "superseded"]),
  /** The Decision section of the decision. */
  decision: z.string(),
  via: agentContextDecisionViaSchema,
  supersededBy: z.object({ id: z.string(), title: z.string() }).nullable(),
  /** Set exactly when the decision is superseded: the agent should stop and ask. */
  warning: z.string().nullable(),
});
export type AgentContextDecision = z.infer<typeof agentContextDecisionSchema>;

export const agentContextDocSchema = z.object({
  id: z.string(),
  title: z.string(),
  via: agentContextDocViaSchema,
  /** The start of the body as plain text. */
  excerpt: z.string(),
});
export type AgentContextDoc = z.infer<typeof agentContextDocSchema>;

export const agentContextBlockerSchema = z.object({
  key: issueKeySchema,
  title: z.string(),
  status: issueStatusSchema,
});
export type AgentContextBlocker = z.infer<typeof agentContextBlockerSchema>;

/** Body of `GET /api/agent/context`. */
export const agentContextResponseSchema = z.object({
  issue: z.object({
    key: issueKeySchema,
    title: z.string(),
    status: issueStatusSchema,
    projectKey: z.string(),
  }),
  decisions: z.array(agentContextDecisionSchema),
  docs: z.array(agentContextDocSchema),
  /** Open blockers only: an issue that is done no longer blocks. */
  blockedBy: z.array(agentContextBlockerSchema),
  generatedAt: z.iso.datetime(),
});
export type AgentContextResponse = z.infer<typeof agentContextResponseSchema>;

/** The warning a superseded decision carries. */
export function supersededWarning(replacementTitle: string | null): string {
  return replacementTitle === null
    ? "This decision was replaced. Stop and ask before continuing work that depends on it."
    : `This decision was replaced by "${replacementTitle}". Stop and ask before continuing work that depends on it.`;
}

// Vendored from knowns-team packages/contract/src/authority.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import type { ActorKind } from "./actors.ts";
import type { IssueStatus } from "./issues.ts";

/** Stable rule names; the server returns one in `error.rule` and the CLI can match on it. */
export const STATUS_AUTHORITY_RULES = {
  /** FR-15: only a human may move an issue to done or out of done. */
  humanOnlyCompletion: "human-only-completion",
  /** FR-16: an agent may only move todo to in-progress and in-progress to in-review. */
  agentForwardOnly: "agent-forward-only",
  /** FR-16: only a human may move an issue into or out of backlog. */
  humanOnlyBacklog: "human-only-backlog",
} as const;
export const statusAuthorityRuleSchema = z.enum([
  STATUS_AUTHORITY_RULES.humanOnlyCompletion,
  STATUS_AUTHORITY_RULES.agentForwardOnly,
  STATUS_AUTHORITY_RULES.humanOnlyBacklog,
]);
export type StatusAuthorityRule = z.infer<typeof statusAuthorityRuleSchema>;

export type StatusAuthorityResult =
  | { ok: true }
  | { ok: false; rule: StatusAuthorityRule; message: string };

const AGENT_ALLOWED: ReadonlyArray<readonly [IssueStatus, IssueStatus]> = [
  ["todo", "in-progress"],
  ["in-progress", "in-review"],
];

/**
 * The status authority rule (D4, FR-15, FR-16), shared by server and CLI. A human may make any
 * transition. An agent may only advance todo to in-progress and in-progress to in-review, and may
 * never move an issue into or out of backlog. Setting
 * the status an issue already has is not a transition and always passes, so a re-delivered queued
 * push is harmless.
 */
export function checkStatusTransition(
  actor: ActorKind,
  from: IssueStatus,
  to: IssueStatus,
): StatusAuthorityResult {
  if (from === to || actor === "human") return { ok: true };
  if (from === "done" || to === "done") {
    return {
      ok: false,
      rule: STATUS_AUTHORITY_RULES.humanOnlyCompletion,
      message: "Only a human may complete or reopen an issue.",
    };
  }
  if (from === "backlog" || to === "backlog") {
    return {
      ok: false,
      rule: STATUS_AUTHORITY_RULES.humanOnlyBacklog,
      message: "Only a human may move an issue into or out of backlog.",
    };
  }
  if (AGENT_ALLOWED.some(([a, b]) => a === from && b === to)) return { ok: true };
  return {
    ok: false,
    rule: STATUS_AUTHORITY_RULES.agentForwardOnly,
    message: `An agent may only move an issue from todo to in-progress and from in-progress to in-review, not from ${from} to ${to}.`,
  };
}

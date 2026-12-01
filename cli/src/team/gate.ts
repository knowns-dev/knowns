// The agent status rule (D4, FR-15, FR-16), checked before a status push is queued. A push Team
// would reject is never queued, so it neither consumes a sequence nor waits in the queue; the
// local status change stays, and the caller reports the rule.
import { checkStatusTransition } from "./contract/authority.ts";
import { type IssueStatus, mapCliStatus, parseIssueStatus } from "./contract/issues.ts";
import type { PushDraft } from "./queue.ts";

export interface GateResult {
  drafts: PushDraft[];
  /** One line per refused change, naming the issue, the rule and Team's message. */
  refused: string[];
  /** Team's status after the queued status push, when one is queued. */
  teamStatus?: IssueStatus;
}

/** Team's status as known locally: the binding's, else what the previous CLI status maps to. */
export function knownTeamStatus(teamStatus: string | undefined, cliStatus: string): IssueStatus {
  if (teamStatus !== undefined) return parseIssueStatus(teamStatus);
  return mapCliStatus(cliStatus).status ?? "todo";
}

export function refusalText(
  issueKey: string,
  from: IssueStatus,
  to: IssueStatus,
): string | undefined {
  const verdict = checkStatusTransition("agent", from, to);
  if (verdict.ok) return undefined;
  return `${issueKey} ${from} -> ${to}: ${verdict.message} (${verdict.rule}). The status stays local and is not sent to Team.`;
}

export function gateStatusDrafts(
  issueKey: string,
  teamStatus: string | undefined,
  previousCliStatus: string,
  drafts: PushDraft[],
): GateResult {
  const from = knownTeamStatus(teamStatus, previousCliStatus);
  const out: PushDraft[] = [];
  const refused: string[] = [];
  let next: IssueStatus | undefined;
  for (const draft of drafts) {
    if (draft.type !== "status" || draft.status === undefined) {
      out.push(draft);
      continue;
    }
    if (draft.status === from) {
      // Team already holds it (for example back from a local-only done): nothing to send.
      if (draft.blocked) {
        const { status: _same, ...rest } = draft;
        out.push(rest);
      }
      continue;
    }
    const refusal = refusalText(issueKey, from, draft.status);
    if (refusal === undefined) {
      out.push(draft);
      next = draft.status;
      continue;
    }
    refused.push(refusal);
    // An unblock riding on the refused status still goes up on its own.
    if (draft.blocked) {
      const { status: _dropped, ...rest } = draft;
      out.push(rest);
    }
  }
  return { drafts: out, refused, ...(next !== undefined && { teamStatus: next }) };
}

// The MCP `team` tool (knowns-team spec FR-18, FR-21, FR-22, D4): pull, status, propose, context
// and onboarding for the project's Knowns Team link. Registered only when a link exists.
import { createHash } from "node:crypto";
import { newCLITaskLifecycleService } from "../../cli/commands/task-lifecycle.ts";
import type { TeamUpdateOutcome } from "../../team/seam.ts";
import { mcpActor } from "../agent-client.ts";
import { errMsg, noProjectError, stringArg, stringSliceArg } from "../args.ts";
import type { McpState } from "../state.ts";
import {
  argsOf,
  type CallToolRequest,
  type CallToolResult,
  errorResult,
  requireString,
  textResult,
} from "../tool.ts";

const json = (value: unknown): CallToolResult => textResult(JSON.stringify(value, null, 2));

export async function handle(
  state: McpState,
  _ctx: unknown,
  req: CallToolRequest,
): Promise<CallToolResult> {
  const a = requireString(req, "action");
  if (!a.ok) return errorResult("action is required");
  const project = state.getProject();
  if (!project) return noProjectError();
  try {
    switch (a.value) {
      case "pull":
        return await pull(state, project.storage, req);
      case "status":
        return await status(state, project.storage, req);
      case "propose":
        return await propose(project.storage, req);
      case "context":
        return await context(project.storage, req);
      case "onboarding":
        return await onboarding(project.storage);
      default:
        return errorResult(`unknown team action: ${a.value}`);
    }
  } catch (e) {
    return errorResult(errMsg(e));
  }
}

type Storage = NonNullable<ReturnType<McpState["getProject"]>>["storage"];

/** The issue key named by issueKey, or by a bound taskId. */
async function issueRef(storage: Storage, req: CallToolRequest): Promise<string> {
  const args = argsOf(req);
  const [issueKey] = stringArg(args, "issueKey");
  const [taskId] = stringArg(args, "taskId");
  const ref = issueKey.trim() !== "" ? issueKey : taskId;
  if (ref.trim() === "") throw new Error("issueKey or taskId is required");
  const { linkedContext, resolveIssueRef } = await import("../../team/ops.ts");
  return resolveIssueRef(linkedContext(storage).link, ref);
}

async function pull(state: McpState, storage: Storage, req: CallToolRequest) {
  const [issueKey] = stringArg(argsOf(req), "issueKey");
  if (issueKey.trim() === "") return errorResult("issueKey is required");
  const { pullIssue } = await import("../../team/ops.ts");
  const r = await pullIssue(storage, issueKey, mcpActor(state.clientInfo));
  return json(r);
}

async function status(state: McpState, storage: Storage, req: CallToolRequest) {
  const [target] = stringArg(argsOf(req), "status");
  if (!["in-progress", "in-review", "done"].includes(target)) {
    return errorResult("status must be in-progress, in-review or done");
  }
  const { linkedContext } = await import("../../team/ops.ts");
  const store = await import("../../team/store.ts");
  const { link } = linkedContext(storage);
  const issueKey = await issueRef(storage, req);
  const bound = store.findBindingByIssue(link.projectId, issueKey);
  if (!bound) {
    return errorResult(`${issueKey} is not bound on this machine; run team pull first`);
  }
  // D4 first: a move the agent may not make changes nothing and queues nothing.
  const { knownTeamStatus, refusalText } = await import("../../team/gate.ts");
  const { parseIssueStatus } = await import("../../team/contract/issues.ts");
  const from = knownTeamStatus(bound.binding.teamStatus, bound.binding.lastStatus);
  const refusal = refusalText(issueKey, from, parseIssueStatus(target));
  if (refusal) return errorResult(refusal);

  let outcome: TeamUpdateOutcome | undefined;
  const task = await newCLITaskLifecycleService(storage).updateTask(bound.taskId, {
    actor: mcpActor(state.clientInfo),
    mutate: (t) => {
      t.status = target;
    },
    onTeamPush: (o) => {
      outcome = o;
    },
  });
  return json({
    taskId: task.id,
    issueKey,
    status: task.status,
    delivered: (outcome?.delivered ?? 0) > 0,
    queued: outcome?.pending ?? 0,
    rejected: outcome?.rejected ?? [],
    refused: outcome?.refused ?? [],
  });
}

async function propose(storage: Storage, req: CallToolRequest) {
  const args = argsOf(req);
  const str = (k: string) => stringArg(args, k)[0];
  const kind = str("kind");
  if (kind !== "decision" && kind !== "doc") return errorResult("kind must be decision or doc");
  const { linkedContext } = await import("../../team/ops.ts");
  const { link, client } = linkedContext(storage);
  const hasRef = str("issueKey").trim() !== "" || str("taskId").trim() !== "";
  const issueKey = hasRef ? await issueRef(storage, req) : undefined;
  const [tags] = stringSliceArg(args, "tags");
  const body =
    kind === "decision"
      ? {
          kind,
          context: str("context"),
          decision: str("decision"),
          ...(str("consequences") !== "" && { consequences: str("consequences") }),
        }
      : { kind, content: str("content") };
  const keyOf = () =>
    `p-${createHash("sha256")
      .update(JSON.stringify([kind, str("title"), issueKey ?? "", body]))
      .digest("hex")
      .slice(0, 32)}`;
  const { proposalRequestSchema } = await import("../../team/contract/link.ts");
  const parsed = proposalRequestSchema.safeParse({
    clientId: link.clientId,
    proposalKey: str("proposalKey") !== "" ? str("proposalKey") : keyOf(),
    projectKey: link.link.projectKey,
    ...(issueKey && { issueKey }),
    title: str("title"),
    tags,
    ...body,
  });
  if (!parsed.success) {
    return errorResult(
      `invalid proposal: ${parsed.error.issues.map((i) => `${i.path.join(".") || "proposal"}: ${i.message}`).join("; ")}`,
    );
  }
  const r = await client.proposal(parsed.data);
  return json({ ...r.response, proposalKey: parsed.data.proposalKey, created: r.created });
}

async function context(storage: Storage, req: CallToolRequest) {
  const { linkedContext } = await import("../../team/ops.ts");
  const { client } = linkedContext(storage);
  return json(await client.agentContext(await issueRef(storage, req)));
}

async function onboarding(storage: Storage) {
  const { linkedContext } = await import("../../team/ops.ts");
  const { link, client } = linkedContext(storage);
  return json(await client.onboarding(link.link.projectKey));
}

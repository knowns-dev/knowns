// Team link operations shared by `knowns team` and the MCP `team` tool. Each throws an Error whose
// message is fit for the user; callers decide how to show it.
import type { Task } from "../models/task.ts";
import type { Storage } from "../storage/adapters.ts";
import { COMMAND_TIMEOUT_MS, TeamClient } from "./client.ts";
import type { IssueSnapshot } from "./contract/issues.ts";
import { issueKeySchema } from "./contract/issues.ts";
import { drain } from "./queue.ts";
import * as store from "./store.ts";

export const NOT_LINKED =
  "this project is not linked to Knowns Team. Run `knowns team link` first.";

export interface LinkedContext {
  link: store.ResolvedLink;
  token: string;
  client: TeamClient;
}

/** The project's link, its token and a client with the command deadline. */
export function linkedContext(storage: Storage, timeoutMs = COMMAND_TIMEOUT_MS): LinkedContext {
  const link = store.findLink(storage.store.root);
  if (!link) throw new Error(NOT_LINKED);
  const token = store.readToken(link.projectId);
  if (!token) throw new Error("no agent token stored; run `knowns team link` again");
  return {
    link,
    token,
    client: new TeamClient({ serverUrl: link.link.serverUrl, token, timeoutMs }),
  };
}

/** An issue key, or a bound task id resolved to its issue key. */
export function resolveIssueRef(link: store.ResolvedLink, ref: string): string {
  const trimmed = ref.trim();
  const binding = store.bindingFor(link.projectId, trimmed);
  if (binding) return binding.issueKey;
  const key = trimmed.toUpperCase();
  if (!issueKeySchema.safeParse(key).success) {
    throw new Error(
      `${JSON.stringify(ref)} is neither a Team issue key such as TEAM-12 nor a bound task`,
    );
  }
  return key;
}

/** The local status a pulled issue starts in: backlog becomes todo (FR-18), a blocked issue blocked. */
export function initialStatus(issue: IssueSnapshot): string {
  if (issue.blocked.blocked) return "blocked";
  return issue.status === "backlog" ? "todo" : issue.status;
}

/** Writes the Team-owned fields. Criteria are matched by position (Scenario 4). */
export function applySnapshot(task: Task, issue: IssueSnapshot): void {
  task.title = issue.title;
  if (issue.description === "") delete task.description;
  else task.description = issue.description;
  task.priority = issue.priority;
  if (issue.assignee) task.assignee = issue.assignee.name;
  else delete task.assignee;
  const local = task.acceptanceCriteria ?? [];
  const criteria = issue.acceptanceCriteria.map((c, i) => {
    const mine = local[i];
    // Local completion survives a re-pull while the criterion's text is unchanged.
    return { text: c.text, completed: mine && mine.text === c.text ? mine.completed : c.completed };
  });
  task.acceptanceCriteria = criteria.length > 0 ? criteria : null;
}

function existingTask(storage: Storage, id: string): Task | undefined {
  try {
    const t = storage.tasks.get(id);
    return t.archived ? undefined : t;
  } catch {
    return undefined;
  }
}

async function createPulledTask(storage: Storage, issue: IssueSnapshot, actor: string) {
  const { applyStatusTransition } = await import("../domain/tasklifecycle/index.ts");
  const now = new Date();
  const task: Task = {
    id: "",
    title: issue.title,
    status: "todo",
    priority: issue.priority,
    labels: issue.labels.length > 0 ? [...issue.labels] : null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    archived: false,
    acceptanceCriteria: null,
    timeSpent: 0,
  };
  applySnapshot(task, issue);
  applyStatusTransition(task, initialStatus(issue), now);
  const { createTaskWithHistory } = await import("../storage/history/index.ts");
  await createTaskWithHistory(storage.ctx, task, {
    author: actor,
    changes: storage.versions.trackChanges(null, task),
  });
  try {
    const { taskLifecycleSeams } = await import("../cli/commands/task-lifecycle.ts");
    await taskLifecycleSeams.indexTask?.(storage, task.id);
  } catch {
    // Best effort.
  }
  return task;
}

export interface PullOutcome {
  issueKey: string;
  taskId: string;
  version: number;
  action: "created" | "updated" | "unchanged";
  changed: boolean;
  anchored: boolean;
  anchorError?: string;
}

/** FR-18, FR-19: create or update the one root task bound to the issue, then post the anchor. */
export async function pullIssue(
  storage: Storage,
  issueRef: string,
  actor: string,
): Promise<PullOutcome> {
  const { link, client } = linkedContext(storage);
  const issueKey = resolveIssueRef(link, issueRef);
  if (!issueKey.startsWith(`${link.link.projectKey}-`)) {
    throw new Error(`${issueKey} is not in the linked project ${link.link.projectKey}`);
  }
  const bound = store.findBindingByIssue(link.projectId, issueKey);
  const local = bound ? existingTask(storage, bound.taskId) : undefined;
  const res = await client.pull({
    issueKey,
    ...(local && bound && { knownVersion: bound.binding.version }),
  });
  const issue = res.issue;
  let taskId: string;
  let action: PullOutcome["action"];
  if (local && bound && !res.changed) {
    taskId = local.id;
    action = "unchanged";
  } else if (local) {
    const { newCLITaskLifecycleService } = await import("../cli/commands/task-lifecycle.ts");
    await newCLITaskLifecycleService(storage).updateTask(local.id, {
      actor,
      teamSync: true,
      mutate: (t) => applySnapshot(t, issue),
    });
    taskId = local.id;
    action = "updated";
  } else {
    taskId = (await createPulledTask(storage, issue, actor)).id;
    action = "created";
  }
  const lastStatus = existingTask(storage, taskId)?.status ?? initialStatus(issue);
  const anchoredAlready =
    action === "unchanged" && bound?.binding.anchored && bound.binding.version === issue.version;
  store.saveBinding(link.projectId, taskId, {
    issueKey,
    version: issue.version,
    lastStatus,
    teamStatus: issue.status,
    anchored: Boolean(anchoredAlready),
  });
  let anchorError: string | undefined;
  if (!anchoredAlready) {
    try {
      await client.bind({ issueKey, version: issue.version, clientId: link.clientId });
      store.updateBinding(link.projectId, taskId, { anchored: true });
    } catch (e) {
      anchorError = (e as Error).message;
    }
  }
  // Deliver whatever an earlier outage left queued, now that Team answered.
  await drain(link).catch(() => undefined);
  return {
    issueKey,
    taskId,
    version: issue.version,
    action,
    changed: res.changed,
    anchored: anchorError === undefined,
    ...(anchorError !== undefined && { anchorError }),
  };
}

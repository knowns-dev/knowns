// `knowns team`: the Knowns CLI side of the Knowns Team link (knowns-team spec 2026-11-14,
// FR-17 to FR-21, NFR-1, NFR-2).
//
// The root command is hidden: with no link nothing in the CLI mentions Team (Scenario 9), and root
// help stays the 0.34.1 listing. `knowns team --help` lists the group.
import type { Task } from "../../models/task.ts";
import type { Storage } from "../../storage/adapters.ts";
import { exactArgs, noArgs } from "../core/args.ts";
import { type CommandContext, defineCommand } from "../core/define.ts";
import { renderSuccess, StyleDim, StyleWarning } from "../core/plainoutput.ts";
import { cliLifecycleActor, newCLITaskLifecycleService, openStorage } from "./task-lifecycle.ts";

/** Seams for tests. */
export const teamIO = {
  readStdin: async (): Promise<string> => {
    try {
      return await Bun.stdin.text();
    } catch {
      return "";
    }
  },
  fetch: undefined as typeof fetch | undefined,
};

const NOT_LINKED = "this project is not linked to Knowns Team. Run `knowns team link` first.";

async function linkedProject(ctx: CommandContext) {
  const storage = await openStorage(ctx);
  const store = await import("../../team/store.ts");
  const link = store.findLink(storage.store.root);
  if (!link) throw new Error(NOT_LINKED);
  const token = store.readToken(link.projectId);
  return { storage, store, link, token };
}

async function clientFor(serverUrl: string, token: string) {
  const { TeamClient, COMMAND_TIMEOUT_MS } = await import("../../team/client.ts");
  return new TeamClient({
    serverUrl,
    token,
    timeoutMs: COMMAND_TIMEOUT_MS,
    ...(teamIO.fetch && { fetch: teamIO.fetch }),
  });
}

function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid Team URL ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Team URL must be http or https, got ${url.protocol}`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

// --- link / unlink ---------------------------------------------------------------------------

const teamLink = defineCommand({
  use: "link <url>",
  short: "Link this project to a Knowns Team project",
  long: "Links this project to a project on a Knowns Team server. The agent token is read from stdin and checked against the server, then stored with the link in machine-level config under ~/.knowns/team. Nothing is written into the repository.",
  example:
    "  # Link to project TEAM, reading the agent token from a file\n  knowns team link https://team.example.com --project TEAM --token-stdin < token.txt",
  args: exactArgs(1),
  flags: [
    { type: "string", name: "project", usage: "Team project key, for example TEAM" },
    { type: "bool", name: "token-stdin", usage: "Read the agent token from stdin" },
  ],
  async run(ctx) {
    const serverUrl = normalizeServerUrl(ctx.args[0] as string);
    const projectKey = ctx.flags.string("project").trim().toUpperCase();
    const { projectKeySchema } = await import("../../team/contract/issues.ts");
    if (!projectKeySchema.safeParse(projectKey).success) {
      throw new Error("--project needs a Team project key such as TEAM");
    }
    if (!ctx.flags.bool("token-stdin")) {
      throw new Error("pass the agent token on stdin with --token-stdin");
    }
    const token = (await teamIO.readStdin()).trim();
    if (token === "") throw new Error("no agent token on stdin");
    const storage = await openStorage(ctx);
    const client = await clientFor(serverUrl, token);
    const me = await client.me();
    const project = await client.projectByKey(projectKey);
    const store = await import("../../team/store.ts");
    const saved = store.saveLink(
      storage.store.root,
      { serverUrl, projectKey, ...(me.name && { owner: me.name }) },
      token,
    );
    if (ctx.json) {
      ctx.printJSON({
        linked: true,
        serverUrl,
        projectKey,
        projectName: project.project.name,
        owner: me.name ?? null,
        clientId: saved.clientId,
      });
      return;
    }
    ctx.print(
      `${renderSuccess(`Linked to ${projectKey} (${project.project.name}) on ${serverUrl}${me.name ? ` as ${me.name}` : ""}`)}\n`,
    );
  },
});

const teamUnlink = defineCommand({
  use: "unlink",
  short: "Remove this project's link to Knowns Team",
  long: "Removes the link, its stored token, the task bindings and the push queue for this project. Local tasks stay as they are.",
  args: noArgs,
  async run(ctx) {
    const { store, link } = await linkedProject(ctx);
    const { loadQueue } = await import("../../team/queue.ts");
    const dropped = loadQueue(link.projectId).pending.length;
    store.removeLink(link.projectId, dropped);
    if (ctx.json) {
      ctx.printJSON({ unlinked: true, droppedPushes: dropped });
      return;
    }
    ctx.print(
      `${renderSuccess(`Unlinked from ${link.link.projectKey} on ${link.link.serverUrl}`)}\n`,
    );
    if (dropped > 0) {
      ctx.print(`${StyleWarning.render(`${dropped} undelivered push(es) were dropped.`)}\n`);
    }
  },
});

// --- status ----------------------------------------------------------------------------------

const teamStatus = defineCommand({
  use: "status",
  short: "Show the Team link, bound tasks and the push queue",
  args: noArgs,
  async run(ctx) {
    const storage = await openStorage(ctx);
    const store = await import("../../team/store.ts");
    const link = store.findLink(storage.store.root);
    if (!link) {
      if (ctx.json) ctx.printJSON({ linked: false });
      else ctx.print("Not linked to Knowns Team.\n");
      return;
    }
    const { loadQueue } = await import("../../team/queue.ts");
    const bindings = store.readBindings(link.projectId);
    const pending = loadQueue(link.projectId).pending;
    const state = store.readState(link.projectId);
    const hasToken = store.readToken(link.projectId) !== undefined;
    if (ctx.json) {
      ctx.printJSON({
        linked: true,
        serverUrl: link.link.serverUrl,
        projectKey: link.link.projectKey,
        owner: link.link.owner ?? null,
        clientId: link.clientId,
        linkedAt: link.link.linkedAt,
        token: hasToken,
        bound: Object.entries(bindings).map(([taskId, b]) => ({ taskId, ...b })),
        queue: {
          pending: pending.length,
          paused: state.paused ?? null,
          lastRejection: state.lastRejection ?? null,
          lastError: state.lastError ?? null,
          lastDrainAt: state.lastDrainAt ?? null,
        },
      });
      return;
    }
    let out = `Server:   ${link.link.serverUrl}\n`;
    out += `Project:  ${link.link.projectKey}\n`;
    if (link.link.owner) out += `Agent of: ${link.link.owner}\n`;
    if (!hasToken) out += `Token:    missing; run \`knowns team link\` again\n`;
    const entries = Object.entries(bindings);
    out += `Bound:    ${entries.length} task(s)\n`;
    for (const [taskId, b] of entries) {
      out += `  ${taskId} -> ${b.issueKey} v${b.version}${b.anchored ? "" : " (anchor not posted yet)"}\n`;
    }
    out += `Queue:    ${pending.length} push(es) pending\n`;
    if (state.paused) out += `Paused:   ${state.paused.reason}\n`;
    if (state.lastError && pending.length > 0) {
      out += `Last error: ${state.lastError.message} (${state.lastError.at})\n`;
    }
    if (state.lastRejection) {
      const r = state.lastRejection;
      out += `Last rejected push: ${r.issueKey} ${r.type} #${r.sequence}: ${r.code}: ${r.message} (${r.at})\n`;
    }
    ctx.print(out);
  },
});

// --- pull ------------------------------------------------------------------------------------

type Snapshot = import("../../team/contract/issues.ts").IssueSnapshot;

/** The local status a pulled issue starts in: backlog becomes todo (FR-18), a blocked issue blocked. */
function initialStatus(issue: Snapshot): string {
  if (issue.blocked.blocked) return "blocked";
  return issue.status === "backlog" ? "todo" : issue.status;
}

/** Writes the Team-owned fields. Criteria are matched by position (Scenario 4). */
function applySnapshot(task: Task, issue: Snapshot): void {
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

async function createPulledTask(ctx: CommandContext, storage: Storage, issue: Snapshot) {
  const { applyStatusTransition } = await import("../../domain/tasklifecycle/index.ts");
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
  const { createTaskWithHistory } = await import("../../storage/history/index.ts");
  await createTaskWithHistory(storage.ctx, task, {
    author: cliLifecycleActor(ctx.env),
    changes: storage.versions.trackChanges(null, task),
  });
  try {
    const { taskLifecycleSeams } = await import("./task-lifecycle.ts");
    await taskLifecycleSeams.indexTask?.(storage, task.id);
  } catch {
    // Best effort.
  }
  return task;
}

const teamPull = defineCommand({
  use: "pull <issue>",
  short: "Create or update the one local task bound to a Team issue",
  long: "Pulls a Team issue into exactly one local root task and binds it on this machine. Pulling again updates the Team-owned fields (title, description, priority, assignee, acceptance criteria) and creates no second task.",
  example: "  knowns team pull TEAM-12",
  args: exactArgs(1),
  async run(ctx) {
    const issueKey = (ctx.args[0] as string).trim().toUpperCase();
    const { issueKeySchema } = await import("../../team/contract/issues.ts");
    if (!issueKeySchema.safeParse(issueKey).success) {
      throw new Error(`${JSON.stringify(ctx.args[0])} is not a Team issue key such as TEAM-12`);
    }
    const { storage, store, link, token } = await linkedProject(ctx);
    if (!token) throw new Error("no agent token stored; run `knowns team link` again");
    if (!issueKey.startsWith(`${link.link.projectKey}-`)) {
      throw new Error(`${issueKey} is not in the linked project ${link.link.projectKey}`);
    }
    const client = await clientFor(link.link.serverUrl, token);
    const bound = store.findBindingByIssue(link.projectId, issueKey);
    const local = bound ? existingTask(storage, bound.taskId) : undefined;
    const res = await client.pull({
      issueKey,
      ...(local && bound && { knownVersion: bound.binding.version }),
    });
    const issue = res.issue;
    let taskId: string;
    let action: "created" | "updated" | "unchanged";
    if (local && bound && !res.changed) {
      taskId = local.id;
      action = "unchanged";
    } else if (local) {
      const service = newCLITaskLifecycleService(storage);
      await service.updateTask(local.id, {
        actor: cliLifecycleActor(ctx.env),
        teamSync: true,
        mutate: (t) => applySnapshot(t, issue),
      });
      taskId = local.id;
      action = "updated";
    } else {
      const created = await createPulledTask(ctx, storage, issue);
      taskId = created.id;
      action = "created";
    }
    const lastStatus = existingTask(storage, taskId)?.status ?? initialStatus(issue);
    const anchoredAlready =
      action === "unchanged" && bound?.binding.anchored && bound.binding.version === issue.version;
    store.saveBinding(link.projectId, taskId, {
      issueKey,
      version: issue.version,
      lastStatus,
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
    const { drain } = await import("../../team/queue.ts");
    await drain(link, { ...(teamIO.fetch && { fetch: teamIO.fetch }) }).catch(() => undefined);

    if (ctx.json) {
      ctx.printJSON({
        issueKey,
        taskId,
        version: issue.version,
        action,
        changed: res.changed,
        anchored: anchorError === undefined,
      });
    } else {
      const verb =
        action === "created"
          ? `Created task ${taskId} from ${issueKey}`
          : action === "updated"
            ? `Updated task ${taskId} from ${issueKey}`
            : `Task ${taskId} is up to date with ${issueKey}`;
      ctx.print(`${renderSuccess(`${verb} (v${issue.version})`)}\n`);
    }
    if (anchorError) {
      ctx.printErr(
        `${StyleWarning.render(`Could not post the anchor for ${issueKey}: ${anchorError}. Pull again to retry.`)}\n`,
      );
    }
  },
});

// --- evidence --------------------------------------------------------------------------------

const teamEvidence = defineCommand({
  use: "evidence <task> <url>",
  short: "Push an evidence or pull request link for a bound task",
  example: "  knowns team evidence KN-1A2B3C https://github.com/acme/app/pull/42",
  args: exactArgs(2),
  flags: [
    { type: "string", name: "title", usage: "Link title" },
    { type: "string", name: "kind", usage: "pull-request or evidence (default: from the URL)" },
  ],
  async run(ctx) {
    const [taskId, url] = ctx.args as [string, string];
    const { store, link } = await linkedProject(ctx);
    const binding = store.bindingFor(link.projectId, taskId);
    if (!binding) {
      throw new Error(
        `task ${taskId} is not bound to a Team issue; run \`knowns team pull\` first`,
      );
    }
    const { evidenceKind } = await import("../../team/push.ts");
    const { evidenceLinkSchema } = await import("../../team/contract/link.ts");
    const kindFlag = ctx.flags.string("kind");
    const title = ctx.flags.string("title");
    const parsed = evidenceLinkSchema.safeParse({
      kind: kindFlag === "" ? evidenceKind(url) : kindFlag,
      url,
      ...(title !== "" && { title }),
    });
    if (!parsed.success) {
      throw new Error(
        `invalid evidence link: ${parsed.error.issues.map((i) => `${i.path.join(".") || "link"}: ${i.message}`).join("; ")}`,
      );
    }
    const { enqueue, drain } = await import("../../team/queue.ts");
    const [push] = await enqueue(link, [
      {
        type: "evidence",
        issueKey: binding.issueKey,
        sentAt: new Date().toISOString(),
        links: [parsed.data],
      },
    ]);
    const result = await drain(link, { ...(teamIO.fetch && { fetch: teamIO.fetch }) });
    const rejected = result.rejected.find((r) => r.push.sequence === push?.sequence);
    if (ctx.json) {
      ctx.printJSON({
        issueKey: binding.issueKey,
        sequence: push?.sequence,
        delivered: result.applied > 0 && !rejected,
        rejected: rejected ? { code: rejected.code, message: rejected.message } : null,
        pending: result.pending,
      });
      return;
    }
    if (rejected) {
      throw new Error(
        `Team rejected the evidence push for ${binding.issueKey}: ${rejected.message}`,
      );
    }
    if (result.pending > 0) {
      ctx.print(
        `${StyleDim.render(`Queued evidence for ${binding.issueKey}; ${result.pending} push(es) wait for Team.`)}\n`,
      );
      return;
    }
    ctx.print(`${renderSuccess(`Pushed ${parsed.data.kind} link to ${binding.issueKey}`)}\n`);
  },
});

export default defineCommand({
  use: "team",
  short: "Link this project to Knowns Team",
  hidden: true,
  subcommands: [teamLink, teamUnlink, teamStatus, teamPull, teamEvidence],
});

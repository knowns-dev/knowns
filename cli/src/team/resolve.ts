// The Team section of `resolve` (knowns-team TEAM-Y4F2BX): when the resolved ref is a task bound to
// a Team issue, the graph around that issue (decisions, docs, other issues) is added after the
// local result. Team failure is a one-line note; the local result never changes. An unbound task
// or an unlinked project gets no section at all, so its output stays byte-identical.
import { DRAIN_TIMEOUT_MS, TeamClient } from "./client.ts";
import type { GraphNode } from "./contract/graph.ts";
import * as store from "./store.ts";

export interface TeamResolveSection {
  issueKey: string;
  /** The issue node, then the nodes around it by kind. Absent when Team could not be read. */
  issue?: GraphNode;
  decisions?: GraphNode[];
  docs?: GraphNode[];
  issues?: GraphNode[];
  edges?: number;
  truncated?: boolean;
  /** Nodes and edges left out because the contract schemas rejected them. */
  dropped?: number;
  /** Why Team could not be read; the local result above is complete without it. */
  error?: string;
}

/** The task id a resolution points at, if it points at a task. */
export function resolvedTaskId(result: unknown): string | undefined {
  const r = result as {
    entity?: { type?: string; id?: string };
    root?: { kind?: string; id?: string };
  };
  if (r?.entity?.type === "task" && r.entity.id) return r.entity.id;
  if (r?.root?.kind === "task" && r.root.id) return r.root.id;
  return undefined;
}

/** The Team section for a bound task, or undefined (unlinked, unbound, not a task). */
export async function teamSectionFor(
  knowledgeRoot: string,
  taskId: string | undefined,
  depth: number,
  timeoutMs: number = DRAIN_TIMEOUT_MS,
): Promise<TeamResolveSection | undefined> {
  if (!taskId) return undefined;
  const link = store.findLink(knowledgeRoot);
  if (!link) return undefined;
  const binding = store.bindingFor(link.projectId, taskId);
  if (!binding) return undefined;
  const issueKey = binding.issueKey;
  const token = store.readToken(link.projectId);
  if (!token) return { issueKey, error: "no agent token stored; run `knowns team link` again" };
  try {
    const client = new TeamClient({ serverUrl: link.link.serverUrl, token, timeoutMs });
    const g = await client.graph(issueKey, depth);
    const around = g.nodes.filter((n) => !(n.type === g.start.type && n.id === g.start.id));
    return {
      issueKey,
      issue: g.start,
      decisions: around.filter((n) => n.type === "decision"),
      docs: around.filter((n) => n.type === "doc"),
      issues: around.filter((n) => n.type === "issue"),
      edges: g.edges.length,
      truncated: g.truncated,
      dropped: g.dropped,
    };
  } catch (e) {
    return { issueKey, error: (e as Error).message };
  }
}

/** The text block printed after a plain or pretty resolve. */
export function renderTeamSection(s: TeamResolveSection): string {
  if (s.error !== undefined || !s.issue) {
    return `Team: ${s.issueKey} not available (${s.error ?? "no answer"})\n`;
  }
  let out = `Team Issue: ${s.issueKey} ${s.issue.title}\n`;
  const list = (label: string, nodes: GraphNode[] | undefined) => {
    if (!nodes || nodes.length === 0) return;
    out += `Team ${label}: ${nodes.length}\n`;
    for (const n of nodes) out += `  - ${n.id} ${n.title}\n`;
  };
  list("Decisions", s.decisions);
  list("Docs", s.docs);
  list("Issues", s.issues);
  if (s.truncated) out += "Team Truncated: true\n";
  return out;
}

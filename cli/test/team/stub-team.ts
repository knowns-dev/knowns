// A stub Knowns Team server for the link tests. It validates every request body with the vendored
// contract schemas and answers with bodies that parse under them, and it implements the push
// sequence rules of link.ts: per (clientId, issueKey) the next expected sequence is applied, a
// lower one replays the stored outcome, a higher one is `sequence_out_of_order`, and a 4xx
// rejection at the expected sequence consumes it.
import type { Server } from "bun";
import {
  agentContextRequestSchema,
  agentContextResponseSchema,
} from "../../src/team/contract/agent-context.ts";
import { checkStatusTransition } from "../../src/team/contract/authority.ts";
import { ERROR_CODES } from "../../src/team/contract/errors.ts";
import { traversalRequestSchema } from "../../src/team/contract/graph.ts";
import type { IssueSnapshot } from "../../src/team/contract/issues.ts";
import { issueSnapshotSchema } from "../../src/team/contract/issues.ts";
import {
  bindRequestSchema,
  type HookSignal,
  type LinkPush,
  type ProposalResponse,
  type PushResult,
  proposalRequestSchema,
  proposalResponseSchema,
  pullRequestSchema,
  pushBatchResponseSchema,
  pushRequestSchema,
  signalsResponseSchema,
} from "../../src/team/contract/link.ts";
import { linkOnboardingResponseSchema } from "../../src/team/contract/onboarding.ts";
import { projectResponseSchema } from "../../src/team/contract/projects.ts";

export const STUB_TOKEN = "kt_stub_token_for_tests";

const T0 = "2026-11-30T09:00:00.000Z";

export function makeIssue(key: string, overrides: Partial<IssueSnapshot> = {}): IssueSnapshot {
  return issueSnapshotSchema.parse({
    key,
    projectKey: key.split("-")[0],
    version: 1,
    title: `Issue ${key}`,
    description: "Build the thing.",
    status: "todo",
    blocked: { blocked: false, reason: null },
    priority: "high",
    assignee: { memberId: "m-duy", name: "Duy" },
    labels: ["backend"],
    acceptanceCriteria: [
      { text: "First outcome", completed: false },
      { text: "Second outcome", completed: false },
      { text: "Third outcome", completed: false },
    ],
    updatedAt: T0,
    ...overrides,
  });
}

export interface StubTeam {
  url: string;
  port: number;
  issues: Map<string, IssueSnapshot>;
  /** Every request received, in order, with its parsed body. */
  requests: { method: string; path: string; body: unknown }[];
  /** Every push Team applied or rejected, in order. */
  delivered: LinkPush[];
  binds: unknown[];
  /** Signals served by GET /api/link/signals; the ETag changes with them. */
  signals: HookSignal[];
  proposals: Map<string, ProposalResponse>;
  /** Delay every answer by this many milliseconds. */
  delayMs?: number;
  /** Answer every request with this status (401, 503, ...) when set. */
  failWith?: number;
  /** Reject the push at the expected sequence when this returns an error code. */
  rejectPush?: (push: LinkPush) => { code: string; message: string; status: number } | undefined;
  /** Stop serving: the port then refuses connections. */
  stop(): void;
  /** Serve again on the same port (an outage ends). */
  restart(): void;
}

interface Stored {
  result: PushResult;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(status: number, code: string, message: string, extra: object = {}): Response {
  return json({ error: { code, message, ...extra } }, status);
}

export function startStubTeam(opts: { port?: number } = {}): StubTeam {
  const issues = new Map<string, IssueSnapshot>();
  const expected = new Map<string, number>();
  const stored = new Map<string, Stored>();
  const stub: StubTeam = {
    url: "",
    port: 0,
    issues,
    requests: [],
    delivered: [],
    binds: [],
    signals: [],
    proposals: new Map(),
    stop: () => {},
    restart: () => {},
  };

  const applyPush = (push: LinkPush): PushResult => {
    const seqKey = `${push.clientId}|${push.issueKey}`;
    const next = expected.get(seqKey) ?? 1;
    if (push.sequence < next) {
      const prior = stored.get(`${seqKey}|${push.sequence}`);
      if (prior) return prior.result;
    }
    if (push.sequence > next) {
      return {
        ok: false,
        sequence: push.sequence,
        error: {
          code: ERROR_CODES.sequenceOutOfOrder,
          message: `expected sequence ${next}`,
          // Carried through as an extra key of the error object.
          ...({ expectedSequence: next, receivedSequence: push.sequence } as object),
        },
      } as PushResult;
    }
    const issue = issues.get(push.issueKey);
    let result: PushResult;
    const rejection = stub.rejectPush?.(push);
    if (!issue) {
      result = {
        ok: false,
        sequence: push.sequence,
        error: { code: ERROR_CODES.issueNotFound, message: "not found", sequence: push.sequence },
      };
    } else if (rejection) {
      result = {
        ok: false,
        sequence: push.sequence,
        error: { code: rejection.code, message: rejection.message, sequence: push.sequence },
      };
    } else if (push.type === "status" && push.status) {
      const verdict = checkStatusTransition("agent", issue.status, push.status);
      if (!verdict.ok) {
        result = {
          ok: false,
          sequence: push.sequence,
          error: {
            code: ERROR_CODES.statusAuthority,
            message: verdict.message,
            rule: verdict.rule,
            sequence: push.sequence,
          },
        };
      } else {
        const changed = issue.status !== push.status;
        issue.status = push.status;
        if (push.blocked) issue.blocked = push.blocked;
        if (changed) issue.version++;
        result = {
          ok: true,
          issueKey: push.issueKey,
          sequence: push.sequence,
          version: issue.version,
        };
      }
    } else {
      if (push.type === "status" && push.blocked) issue.blocked = push.blocked;
      if (push.type === "progress") issue.progress = { ...push.progress, updatedAt: T0 };
      if (push.type === "notes") issue.notes = { text: push.notes, updatedAt: T0 };
      if (push.type === "evidence") issue.evidence = [...(issue.evidence ?? []), ...push.links];
      issue.version++;
      result = {
        ok: true,
        issueKey: push.issueKey,
        sequence: push.sequence,
        version: issue.version,
      };
    }
    expected.set(seqKey, next + 1);
    stored.set(`${seqKey}|${push.sequence}`, { result });
    stub.delivered.push(push);
    return result;
  };

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await req.json();
      } catch {
        return error(400, ERROR_CODES.validation, "body is not JSON");
      }
    }
    stub.requests.push({ method: req.method, path: `${url.pathname}${url.search}`, body });
    if (stub.delayMs) await Bun.sleep(stub.delayMs);
    if (stub.failWith) return error(stub.failWith, "stub_failure", `stub answers ${stub.failWith}`);
    if (req.headers.get("authorization") !== `Bearer ${STUB_TOKEN}`) {
      return error(401, "unauthorized", "missing or invalid token");
    }

    if (req.method === "GET" && url.pathname === "/api/me") {
      return json({ id: "m-duy", name: "Duy", email: "duy@example.test", role: "member" });
    }
    const byKey = /^\/api\/projects\/by-key\/([A-Z0-9]+)$/.exec(url.pathname);
    if (req.method === "GET" && byKey) {
      if (byKey[1] !== "TEAM") return error(404, "project_not_found", "no such project");
      return json(
        projectResponseSchema.parse({
          project: {
            id: "00000000-0000-4000-8000-000000000001",
            workspaceId: "00000000-0000-4000-8000-000000000002",
            key: "TEAM",
            name: "Team project",
            description: "",
            private: false,
            createdBy: "m-lan",
            createdAt: T0,
            updatedAt: T0,
          },
          effectiveRole: "member",
        }),
      );
    }
    if (req.method === "POST" && url.pathname === "/api/link/pull") {
      const parsed = pullRequestSchema.safeParse(body);
      if (!parsed.success) return error(400, ERROR_CODES.validation, parsed.error.message);
      const issue = issues.get(parsed.data.issueKey);
      if (!issue) return error(404, ERROR_CODES.issueNotFound, "issue not found");
      return json({
        issue: structuredClone(issue),
        changed: parsed.data.knownVersion !== issue.version,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/link/bind") {
      const parsed = bindRequestSchema.safeParse(body);
      if (!parsed.success) return error(400, ERROR_CODES.validation, parsed.error.message);
      stub.binds.push(parsed.data);
      return json({ issueKey: parsed.data.issueKey, version: parsed.data.version, boundAt: T0 });
    }
    if (req.method === "POST" && url.pathname === "/api/link/pushes") {
      const parsed = pushRequestSchema.safeParse(body);
      if (!parsed.success) return error(400, ERROR_CODES.validation, parsed.error.message);
      if (!Array.isArray(parsed.data)) {
        const r = applyPush(parsed.data);
        if (r.ok) return json({ issueKey: r.issueKey, sequence: r.sequence, version: r.version });
        return json({ error: r.error }, 409);
      }
      const results: PushResult[] = [];
      for (const push of parsed.data) {
        const r = applyPush(push);
        results.push(r);
        if (!r.ok) break;
      }
      // Proves the answer itself parses under the contract.
      pushBatchResponseSchema.parse({ results });
      return json({ results });
    }
    if (req.method === "POST" && url.pathname === "/api/link/proposals") {
      const parsed = proposalRequestSchema.safeParse(body);
      if (!parsed.success) return error(400, ERROR_CODES.validation, parsed.error.message);
      const key = `${parsed.data.clientId}|${parsed.data.proposalKey}`;
      const prior = stub.proposals.get(key);
      if (prior) return json(prior, 200);
      const created = proposalResponseSchema.parse({
        proposalId: `prop-${stub.proposals.size + 1}`,
        kind: parsed.data.kind,
        state: parsed.data.kind === "decision" ? "proposed" : "draft",
        actor: { kind: "agent", agentName: "Grok", owner: { memberId: "m-duy", name: "Duy" } },
      });
      stub.proposals.set(key, created);
      return json(created, 201);
    }
    if (req.method === "GET" && url.pathname === "/api/agent/context") {
      const parsed = agentContextRequestSchema.safeParse({ issue: url.searchParams.get("issue") });
      if (!parsed.success) return error(400, ERROR_CODES.validation, parsed.error.message);
      const issue = issues.get(parsed.data.issue);
      if (!issue) return error(404, ERROR_CODES.issueNotFound, "issue not found");
      return json(
        agentContextResponseSchema.parse({
          issue: {
            key: issue.key,
            title: issue.title,
            status: issue.status,
            projectKey: issue.projectKey,
          },
          decisions: [
            {
              id: "dec-1",
              title: "Use pgvector",
              state: "accepted",
              decision: "Standardise on pgvector.",
              via: "project",
              supersededBy: null,
              warning: null,
            },
          ],
          docs: [],
          blockedBy: [],
          generatedAt: T0,
        }),
      );
    }
    if (req.method === "GET" && url.pathname === "/api/graph") {
      const parsed = traversalRequestSchema.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) return error(400, ERROR_CODES.validation, parsed.error.message);
      const issue = issues.get(parsed.data.id);
      if (parsed.data.type !== "issue" || !issue) {
        return error(404, ERROR_CODES.issueNotFound, "issue not found");
      }
      const actor = { kind: "human", memberId: "m-lan", name: "Lan" };
      const start = { type: "issue", id: issue.key, title: issue.title, projectId: "p-1" };
      const nodes = [
        start,
        { type: "decision", id: "dec-1", title: "Use pgvector", projectId: "p-1" },
        { type: "doc", id: "doc-1", title: "Storage design", projectId: "p-1" },
        { type: "issue", id: "TEAM-3", title: "Blocking work", projectId: "p-1" },
        // A node a later Team might send: an unknown type the vendored schema rejects.
        { type: "whiteboard", id: "wb-1", title: "Sketch", projectId: "p-1" },
      ];
      const edge = (target: { type: string; id: string }, relation: string, n: number) => ({
        id: `00000000-0000-4000-8000-00000000000${n}`,
        source: { type: "issue", id: issue.key },
        target,
        relation,
        origin: "declared",
        locked: false,
        createdBy: actor,
        createdAt: T0,
      });
      return json({
        start,
        nodes,
        edges: [
          edge({ type: "decision", id: "dec-1" }, "governed-by", 1),
          edge({ type: "doc", id: "doc-1" }, "implements", 2),
          { broken: true },
        ],
        unresolved: [],
        truncated: false,
        depth: parsed.data.depth,
      });
    }
    if (req.method === "GET" && url.pathname === "/api/link/onboarding") {
      if (url.searchParams.get("project") !== "TEAM") return error(404, "not_found", "no project");
      return json(linkOnboardingResponseSchema.parse({ doc: null, scope: null }));
    }
    if (req.method === "GET" && url.pathname === "/api/link/signals") {
      const body = signalsResponseSchema.parse({ signals: stub.signals });
      const etag = `"${Bun.hash(JSON.stringify(body)).toString(16)}"`;
      if (req.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json", etag },
      });
    }
    return error(404, "not_found", `no route ${req.method} ${url.pathname}`);
  };

  let server: Server<undefined> = Bun.serve({ port: opts.port ?? 0, fetch: handler });
  stub.port = server.port as number;
  stub.url = `http://127.0.0.1:${stub.port}`;
  stub.stop = () => {
    server.stop(true);
  };
  stub.restart = () => {
    server = Bun.serve({ port: stub.port, fetch: handler });
  };
  return stub;
}

// HTTP client for the Team link routes. Every call has a short deadline (NFR-2): a command never
// waits long on Team. The deadline is a setTimeout-driven AbortController, because
// AbortSignal.timeout never fires on Bun for Windows under listener churn.
//
// Responses are parsed with the vendored contract schemas; a body that does not parse is a
// TeamHttpError like any other failure, never a crash.
import type { z } from "zod";
import { type AgentContextResponse, agentContextResponseSchema } from "./contract/agent-context.ts";
import { errorEnvelopeSchema } from "./contract/errors.ts";
import {
  GRAPH_MAX_DEPTH,
  type GraphEdge,
  type GraphNode,
  graphEdgeSchema,
  graphNodeSchema,
} from "./contract/graph.ts";
import {
  type BindRequest,
  type BindResponse,
  bindResponseSchema,
  type LinkPush,
  type ProposalRequest,
  type ProposalResponse,
  type PullRequest,
  type PullResponse,
  type PushBatchResponse,
  proposalResponseSchema,
  pullResponseSchema,
  pushBatchResponseSchema,
  type SignalsResponse,
  signalsResponseSchema,
} from "./contract/link.ts";
import {
  type LinkOnboardingResponse,
  linkOnboardingResponseSchema,
} from "./contract/onboarding.ts";
import { type ProjectResponse, projectResponseSchema } from "./contract/projects.ts";

/** Deadline for a drain that runs at the end of an ordinary task edit. */
export const DRAIN_TIMEOUT_MS = 1500;
/** Deadline for an explicit `knowns team` command. */
export const COMMAND_TIMEOUT_MS = 5000;

export class TeamHttpError extends Error {
  override readonly name = "TeamHttpError";
  constructor(
    message: string,
    /** HTTP status; 0 when Team was not reached (network error or timeout). */
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface TeamClientOptions {
  serverUrl: string;
  token: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface MeResponse {
  id?: string;
  name?: string;
  email?: string;
  role?: string;
}

export class TeamClient {
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: TeamClientOptions) {
    this.base = opts.serverUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? COMMAND_TIMEOUT_MS;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown; headers?: Headers }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${this.opts.token}`,
            accept: "application/json",
            ...(body !== undefined && { "content-type": "application/json" }),
            ...extraHeaders,
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          signal: controller.signal,
        });
      } catch (e) {
        const reason = controller.signal.aborted
          ? `timed out after ${this.timeoutMs} ms`
          : (e as Error).message;
        throw new TeamHttpError(`Team is unreachable at ${this.base}: ${reason}`, 0);
      }
      let json: unknown;
      const text = await res.text();
      try {
        json = text === "" ? undefined : JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: res.status, json, headers: res.headers };
    } catch (e) {
      if (e instanceof TeamHttpError) throw e;
      const reason = controller.signal.aborted
        ? `timed out after ${this.timeoutMs} ms`
        : (e as Error).message;
      throw new TeamHttpError(`Team is unreachable at ${this.base}: ${reason}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }

  private parse<T>(
    schema: z.ZodType<T>,
    path: string,
    res: { status: number; json: unknown },
    ok = 200,
  ): T {
    if (res.status !== ok) throw errorFrom(path, res);
    const parsed = schema.safeParse(res.json);
    if (!parsed.success) {
      throw new TeamHttpError(`Team answered ${path} with an unexpected body`, res.status);
    }
    return parsed.data;
  }

  async me(): Promise<MeResponse> {
    const res = await this.request("GET", "/api/me");
    if (res.status !== 200) throw errorFrom("/api/me", res);
    const body = (res.json ?? {}) as Record<string, unknown>;
    // The route documents "the member", possibly wrapped as {member}.
    const member = (
      typeof body.member === "object" && body.member !== null ? body.member : body
    ) as MeResponse;
    return member;
  }

  async projectByKey(key: string): Promise<ProjectResponse> {
    const path = `/api/projects/by-key/${encodeURIComponent(key)}`;
    return this.parse(projectResponseSchema, path, await this.request("GET", path));
  }

  async pull(req: PullRequest): Promise<PullResponse> {
    const path = "/api/link/pull";
    return this.parse(pullResponseSchema, path, await this.request("POST", path, req));
  }

  async bind(req: BindRequest): Promise<BindResponse> {
    const path = "/api/link/bind";
    return this.parse(bindResponseSchema, path, await this.request("POST", path, req));
  }

  async proposal(req: ProposalRequest): Promise<{ created: boolean; response: ProposalResponse }> {
    const path = "/api/link/proposals";
    const res = await this.request("POST", path, req);
    // 201 for a new proposal, 200 when the proposalKey was already used (the original answer).
    const ok = res.status === 200 ? 200 : 201;
    return {
      created: res.status === 201,
      response: this.parse(proposalResponseSchema, path, res, ok),
    };
  }

  async agentContext(issueKey: string): Promise<AgentContextResponse> {
    const path = `/api/agent/context?issue=${encodeURIComponent(issueKey)}`;
    return this.parse(agentContextResponseSchema, path, await this.request("GET", path));
  }

  async onboarding(projectKey: string): Promise<LinkOnboardingResponse> {
    const path = `/api/link/onboarding?project=${encodeURIComponent(projectKey)}`;
    return this.parse(linkOnboardingResponseSchema, path, await this.request("GET", path));
  }

  /**
   * `GET /api/graph` from an issue. The start node must parse; every other node and edge is parsed
   * on its own and dropped (counted in `dropped`) when the vendored schemas reject it, so a field
   * Team added in a later version never costs the whole answer.
   */
  async graph(issueKey: string, depth: number): Promise<TeamGraph> {
    const d = Math.min(Math.max(Math.trunc(depth) || 1, 1), GRAPH_MAX_DEPTH);
    const path = `/api/graph?type=issue&id=${encodeURIComponent(issueKey)}&depth=${d}`;
    const res = await this.request("GET", path);
    if (res.status !== 200) throw errorFrom(path, res);
    const body = (res.json ?? {}) as Record<string, unknown>;
    const start = graphNodeSchema.safeParse(body.start);
    if (!start.success) {
      throw new TeamHttpError(`Team answered ${path} with an unexpected body`, res.status);
    }
    let dropped = 0;
    const keep = <T>(items: unknown, schema: z.ZodType<T>): T[] => {
      if (!Array.isArray(items)) return [];
      const out: T[] = [];
      for (const item of items) {
        const r = schema.safeParse(item);
        if (r.success) out.push(r.data);
        else dropped++;
      }
      return out;
    };
    const nodes = keep(body.nodes, graphNodeSchema);
    const edges = keep(body.edges, graphEdgeSchema);
    return { start: start.data, nodes, edges, truncated: body.truncated === true, dropped };
  }

  async signals(projectKey: string, etag?: string): Promise<SignalsAnswer> {
    const path = `/api/link/signals?project=${encodeURIComponent(projectKey)}`;
    const res = await this.request("GET", path, undefined, etag ? { "if-none-match": etag } : {});
    if (res.status === 304) return { modified: false, signals: [], ...(etag && { etag }) };
    const body = this.parse(signalsResponseSchema, path, res);
    const fresh = res.headers?.get("etag") ?? undefined;
    return { modified: true, signals: body.signals, ...(fresh && { etag: fresh }) };
  }

  /**
   * Sends a batch. A 200 is the per-item results; any other status is the whole request's
   * failure (401/403 token, 400 malformed, 5xx) and is thrown.
   */
  async pushes(batch: LinkPush[]): Promise<{ response: PushBatchResponse; raw: unknown }> {
    const path = "/api/link/pushes";
    const res = await this.request("POST", path, batch);
    // The raw body too: the error object schema drops `expectedSequence` of an out-of-order item.
    return { response: this.parse(pushBatchResponseSchema, path, res), raw: res.json };
  }
}

export interface TeamGraph {
  start: GraphNode;
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  /** Nodes and edges left out because they did not parse. */
  dropped: number;
}

export interface SignalsAnswer {
  /** False on a 304: the cached list is still current. */
  modified: boolean;
  signals: SignalsResponse["signals"];
  etag?: string;
}

function errorFrom(path: string, res: { status: number; json: unknown }): TeamHttpError {
  const env = errorEnvelopeSchema.safeParse(res.json);
  if (env.success) {
    return new TeamHttpError(
      `Team refused ${path} (${res.status} ${env.data.error.code}): ${env.data.error.message}`,
      res.status,
      env.data.error.code,
    );
  }
  return new TeamHttpError(`Team refused ${path} with HTTP ${res.status}`, res.status);
}

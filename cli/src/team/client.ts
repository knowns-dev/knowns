// HTTP client for the Team link routes. Every call has a short deadline (NFR-2): a command never
// waits long on Team. The deadline is a setTimeout-driven AbortController, because
// AbortSignal.timeout never fires on Bun for Windows under listener churn.
//
// Responses are parsed with the vendored contract schemas; a body that does not parse is a
// TeamHttpError like any other failure, never a crash.
import type { z } from "zod";
import { errorEnvelopeSchema } from "./contract/errors.ts";
import {
  type BindRequest,
  type BindResponse,
  bindResponseSchema,
  type LinkPush,
  type PullRequest,
  type PullResponse,
  type PushBatchResponse,
  pullResponseSchema,
  pushBatchResponseSchema,
} from "./contract/link.ts";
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
  ): Promise<{ status: number; json: unknown }> {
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
      return { status: res.status, json };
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

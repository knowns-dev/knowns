// The push queue (NFR-2): queue/<projectId>.jsonl, one JSON record per line.
//
//   {"op":"push","push":LinkPush,"queuedAt":...}   a push waiting for Team
//   {"op":"ack","issueKey","sequence","ok",...}    Team answered it (applied, replayed or rejected)
//   {"op":"seq","issueKey","next"}                 the next sequence, kept across a compaction
//
// Records are appended under a short lock (`<id>.lock`). A drain runs under its own try-lock
// (`<id>.drain.lock`), so an edit never waits for another process's network call: if a drain is
// already running, the new one is skipped and the running one or the next command picks the push
// up. The file is rewritten only to compact it (every push acknowledged) or to renumber after
// `sequence_out_of_order`, both under the append lock.
//
// Sequences are per (clientId, issueKey) and start at 1; Team applies them in order. Contract rules
// (link.ts, pushResponseSchema):
// - ok, or a replayed duplicate: acknowledged.
// - a 4xx rejection of a well-formed push at the expected sequence consumes it: acknowledged as
//   rejected, reported in `team status`, and the drain continues.
// - sequence_out_of_order: nothing consumed; the issue's pending pushes are renumbered from
//   `expectedSequence` and resent.
// - 401/403 for the whole request: the queue pauses until `team link` gives a new token.
// - 400 for the whole request, 5xx, network failure, timeout: nothing consumed; retried later.
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { acquireFileLock, tryAcquireFileLock } from "../storage/core/locks.ts";
import { atomicWrite } from "../storage/core/util.ts";
import { DRAIN_TIMEOUT_MS, TeamClient, TeamHttpError } from "./client.ts";
import { ERROR_CODES } from "./contract/errors.ts";
import { type LinkPush, linkPushSchema, MAX_PUSH_BATCH } from "./contract/link.ts";
import {
  drainLockPath,
  patchState,
  queueLockPath,
  queuePath,
  type ResolvedLink,
  readState,
  readToken,
} from "./store.ts";

/** A push without its sequence and client id; the queue assigns both. */
export type PushDraft = LinkPush extends infer P
  ? P extends LinkPush
    ? Omit<P, "sequence" | "clientId">
    : never
  : never;

interface PushRecord {
  op: "push";
  push: LinkPush;
  queuedAt: string;
}
interface AckRecord {
  op: "ack";
  issueKey: string;
  sequence: number;
  ok: boolean;
  code?: string;
  at: string;
}
interface SeqRecord {
  op: "seq";
  issueKey: string;
  next: number;
}
type QueueRecord = PushRecord | AckRecord | SeqRecord;

export interface QueueSnapshot {
  pending: LinkPush[];
  /** Next sequence per issue. */
  next: Map<string, number>;
}

const APPEND_LOCK_TIMEOUT_MS = 2000;

const ackKey = (issueKey: string, sequence: number) => `${issueKey}#${sequence}`;

function readRecords(projectId: string): QueueRecord[] {
  const path = queuePath(projectId);
  if (!existsSync(path)) return [];
  const out: QueueRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line) as QueueRecord);
    } catch {
      // A torn last line from a crash mid-append: the push it held was never acknowledged
      // to the caller as queued, so dropping it loses nothing that was promised.
    }
  }
  return out;
}

export function loadQueue(projectId: string): QueueSnapshot {
  const records = readRecords(projectId);
  const acked = new Set<string>();
  const next = new Map<string, number>();
  for (const r of records) {
    if (r.op === "ack") acked.add(ackKey(r.issueKey, r.sequence));
    if (r.op === "seq") next.set(r.issueKey, Math.max(next.get(r.issueKey) ?? 1, r.next));
    if (r.op === "push") {
      const after = r.push.sequence + 1;
      next.set(r.push.issueKey, Math.max(next.get(r.push.issueKey) ?? 1, after));
    }
  }
  const pending = records
    .filter((r): r is PushRecord => r.op === "push")
    .filter((r) => !acked.has(ackKey(r.push.issueKey, r.push.sequence)))
    .map((r) => r.push);
  return { pending, next };
}

function endsMidLine(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

function append(projectId: string, records: QueueRecord[]): void {
  if (records.length === 0) return;
  const path = queuePath(projectId);
  // A torn last line from a crash must not swallow the first new record.
  const lead = endsMidLine(path) ? "\n" : "";
  appendFileSync(path, lead + records.map((r) => `${JSON.stringify(r)}\n`).join(""), {
    mode: 0o600,
  });
}

function rewrite(projectId: string, snapshot: QueueSnapshot, now: Date): void {
  const records: QueueRecord[] = [];
  for (const [issueKey, next] of snapshot.next) records.push({ op: "seq", issueKey, next });
  for (const push of snapshot.pending) {
    records.push({ op: "push", push, queuedAt: now.toISOString() });
  }
  atomicWrite(queuePath(projectId), records.map((r) => `${JSON.stringify(r)}\n`).join(""));
}

async function withAppendLock<T>(projectId: string, fn: () => T): Promise<T> {
  const lock = await acquireFileLock(queueLockPath(projectId), {
    timeoutMs: APPEND_LOCK_TIMEOUT_MS,
  });
  try {
    return fn();
  } finally {
    lock.release();
  }
}

/** Assigns sequences, validates against the contract and appends. Returns the queued pushes. */
export async function enqueue(
  link: ResolvedLink,
  drafts: PushDraft[],
  now: Date = new Date(),
): Promise<LinkPush[]> {
  if (drafts.length === 0) return [];
  return withAppendLock(link.projectId, () => {
    const { next } = loadQueue(link.projectId);
    const pushes: LinkPush[] = [];
    for (const draft of drafts) {
      const sequence = next.get(draft.issueKey) ?? 1;
      next.set(draft.issueKey, sequence + 1);
      // Validated with the vendored schema: a push Team would reject as malformed (400, which
      // consumes nothing and would wedge the queue) is never queued.
      pushes.push(linkPushSchema.parse({ ...draft, clientId: link.clientId, sequence }));
    }
    append(
      link.projectId,
      pushes.map((push) => ({ op: "push", push, queuedAt: now.toISOString() })),
    );
    return pushes;
  });
}

export interface DrainResult {
  /** Why the drain did not run at all. */
  skipped?: "paused" | "busy" | "empty" | "no-token";
  sent: number;
  applied: number;
  rejected: { push: LinkPush; code: string; message: string }[];
  /** The failure that stopped the drain with pushes still pending. */
  stoppedBy?: string;
  pending: number;
}

export interface DrainOptions {
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Upper bound on batches per drain, so a drain always ends. */
  maxBatches?: number;
}

export async function drain(link: ResolvedLink, opts: DrainOptions = {}): Promise<DrainResult> {
  const now = opts.now ?? (() => new Date());
  const result: DrainResult = { sent: 0, applied: 0, rejected: [], pending: 0 };
  const { projectId } = link;
  if (readState(projectId).paused) {
    result.skipped = "paused";
    result.pending = loadQueue(projectId).pending.length;
    return result;
  }
  if (loadQueue(projectId).pending.length === 0) {
    result.skipped = "empty";
    return result;
  }
  const token = readToken(projectId);
  if (!token) {
    result.skipped = "no-token";
    result.pending = loadQueue(projectId).pending.length;
    return result;
  }
  const held = tryAcquireFileLock(drainLockPath(projectId));
  if (!held) {
    result.skipped = "busy";
    result.pending = loadQueue(projectId).pending.length;
    return result;
  }
  try {
    const client = new TeamClient({
      serverUrl: link.link.serverUrl,
      token,
      timeoutMs: opts.timeoutMs ?? DRAIN_TIMEOUT_MS,
      ...(opts.fetch && { fetch: opts.fetch }),
    });
    const maxBatches = opts.maxBatches ?? 20;
    for (let round = 0; round < maxBatches; round++) {
      const snapshot = loadQueue(projectId);
      if (snapshot.pending.length === 0) break;
      const batch = snapshot.pending.slice(0, MAX_PUSH_BATCH);
      result.sent += batch.length;
      let response: Awaited<ReturnType<TeamClient["pushes"]>>;
      try {
        response = await client.pushes(batch);
      } catch (e) {
        const err = e instanceof TeamHttpError ? e : new TeamHttpError(String(e), 0);
        result.stoppedBy = err.message;
        if (err.status === 401 || err.status === 403) {
          patchState(projectId, (s) => {
            s.paused = {
              reason:
                err.status === 401
                  ? "Team rejected the agent token (401). Run `knowns team link` again with a valid token."
                  : "Team refused the agent token (403). Check the token's owner and project role, then run `knowns team link` again.",
              status: err.status,
              at: now().toISOString(),
            };
          });
        } else {
          patchState(projectId, (s) => {
            s.lastError = { message: err.message, at: now().toISOString() };
          });
        }
        break;
      }
      const acks: AckRecord[] = [];
      let renumber: { issueKey: string; expected: number } | undefined;
      const rawResults = (response.raw as { results?: unknown[] } | undefined)?.results ?? [];
      response.response.results.forEach((item, i) => {
        const push = batch[i];
        if (!push) return;
        if (item.ok) {
          acks.push(ackRecord(push, true, now()));
          result.applied++;
          return;
        }
        if (item.error.code === ERROR_CODES.sequenceOutOfOrder) {
          const raw = (rawResults[i] as { error?: { expectedSequence?: unknown } } | undefined)
            ?.error?.expectedSequence;
          if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
            renumber = { issueKey: push.issueKey, expected: raw };
          }
          return;
        }
        // Any other rejection of a well-formed push consumed its sequence (contract rule).
        acks.push({ ...ackRecord(push, false, now()), code: item.error.code });
        result.rejected.push({ push, code: item.error.code, message: item.error.message });
        patchState(projectId, (s) => {
          s.lastRejection = {
            issueKey: push.issueKey,
            sequence: push.sequence,
            type: push.type,
            code: item.error.code,
            message: item.error.message,
            at: now().toISOString(),
          };
        });
      });
      await withAppendLock(projectId, () => append(projectId, acks));
      if (renumber) {
        const { issueKey, expected } = renumber;
        await withAppendLock(projectId, () => {
          const fresh = loadQueue(projectId);
          let seq = expected;
          fresh.pending = fresh.pending.map((p) =>
            p.issueKey === issueKey ? { ...p, sequence: seq++ } : p,
          );
          fresh.next.set(issueKey, seq);
          rewrite(projectId, fresh, now());
        });
        continue;
      }
      if (response.response.results.length === 0) {
        result.stoppedBy = "Team answered the batch with no results";
        break;
      }
    }
    await withAppendLock(projectId, () => {
      const fresh = loadQueue(projectId);
      result.pending = fresh.pending.length;
      if (fresh.pending.length === 0) rewrite(projectId, fresh, now());
    });
    patchState(projectId, (s) => {
      s.lastDrainAt = now().toISOString();
      if (result.pending === 0 || result.applied > 0) delete s.lastError;
    });
    return result;
  } finally {
    held.release();
  }
}

function ackRecord(push: LinkPush, ok: boolean, at: Date): AckRecord {
  return { op: "ack", issueKey: push.issueKey, sequence: push.sequence, ok, at: at.toISOString() };
}

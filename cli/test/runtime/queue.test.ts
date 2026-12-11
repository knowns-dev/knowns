// Unit tests for the runtime queue state machine: coalescing, reindex validation, and dead-letter release.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as q from "../../src/runtime/queue.ts";
import { setProcessHome } from "../helpers/process-env.ts";

const home = mkdtempSync(join(tmpdir(), "knowns-queue-"));
const root = join(home, "proj", ".knowns");
const saved = { INLINE: process.env.KNOWNS_RUNTIME_INLINE };
let restoreHome: () => void = () => {};

beforeAll(() => {
  restoreHome = setProcessHome(home);
  process.env.KNOWNS_RUNTIME_INLINE = "1";
  mkdirSync(root, { recursive: true });
});
afterAll(() => {
  restoreHome();
  if (saved.INLINE === undefined) delete process.env.KNOWNS_RUNTIME_INLINE;
  else process.env.KNOWNS_RUNTIME_INLINE = saved.INLINE;
  rmSync(home, { recursive: true, force: true });
});

describe("runtime queue", () => {
  test("enqueue coalesces by key and refuses a full reindex through enqueueJob", () => {
    const a = q.enqueueJob(root, "index-memory", "m1");
    const b = q.enqueueJob(root, "index-memory", "m1");
    expect(b.id).toBe(a.id);
    expect(() => q.enqueueJob(root, "reindex-search", "")).toThrow(
      "full search reindex requires EnqueueReindex",
    );
    expect(q.enqueueReindex(root).kind).toBe("reindex-search");
  });

  test("dead-letter jobs are listed and released by retryJob", () => {
    const job = q.enqueueJob(root, "index-doc", "docs/test.md");
    q.updateQueue(root, (state) => {
      const target = state.jobs.find((j) => j.id === job.id);
      if (target) {
        target.deadLetter = true;
        target.attempts = 3;
        target.lastError = "temporary failure";
      }
    });
    expect(q.listDeadLetters(root).map((d) => d.id)).toContain(job.id);
    expect(q.nextReadyJob([root])?.job.id).not.toBe(job.id);
    const released = q.retryJob(root, job.id);
    expect(released.deadLetter).toBeFalsy();
    expect(released.attempts ?? 0).toBe(0);
    expect(() => q.retryJob(root, "missing")).toThrow("not found");
    expect(() => q.retryJob(root, q.enqueueJob(root, "index-doc", "d").id)).toThrow(
      "not a dead letter",
    );
  });

  test("retired reconcile-qdrant jobs are never listed, retried, or counted, and housekeeping prunes them while preserving unknown future kinds", () => {
    const proj = join(home, "retired-proj", ".knowns");
    mkdirSync(proj, { recursive: true });
    const qPath = q.queuePath(proj);
    const queuesDir = join(q.runtimeRoot(), "queues");
    mkdirSync(queuesDir, { recursive: true });
    writeFileSync(join(q.runtimeRoot(), "projects.json"), JSON.stringify([proj]));

    const now = Date.now();
    const ts = q.nowString(now - 60_000);
    writeFileSync(
      qPath,
      JSON.stringify(
        {
          jobs: [
            {
              id: "qdrant-dead",
              key: "qdrant:doc:d1",
              kind: "reconcile-qdrant",
              target: "doc:d1",
              requestedAt: ts,
              runAfter: ts,
              attempts: 8,
              lastError: "qdrant down",
              deadLetter: true,
            },
            {
              id: "qdrant-queued",
              key: "qdrant:doc:d2",
              kind: "reconcile-qdrant",
              target: "doc:d2",
              requestedAt: ts,
              runAfter: ts,
            },
            {
              id: "doc-dead",
              key: "index-doc::docs/a.md",
              kind: "index-doc",
              target: "docs/a.md",
              requestedAt: ts,
              runAfter: ts,
              attempts: 3,
              lastError: "temporary failure",
              deadLetter: true,
            },
            {
              id: "future-job",
              key: "future-kind::x",
              kind: "future-kind",
              target: "x",
              requestedAt: ts,
              runAfter: ts,
              extraFutureField: 42,
            },
            {
              id: "live-reindex",
              key: "reindex-search::",
              kind: "reindex-search",
              requestedAt: ts,
              runAfter: ts,
            },
          ],
          recent: [
            {
              jobId: "qdrant-recent",
              key: "qdrant:doc:d1",
              kind: "reconcile-qdrant",
              success: false,
              error: "qdrant down",
              completedAt: ts,
              requestedAt: ts,
              startedAt: ts,
              attemptCount: 8,
              deadLetter: true,
            },
            {
              jobId: "reindex-recent",
              key: "reindex-search::",
              kind: "reindex-search",
              success: true,
              completedAt: ts,
              requestedAt: ts,
              startedAt: ts,
              attemptCount: 1,
            },
          ],
          updatedAt: ts,
        },
        null,
        2,
      ),
    );

    // Before housekeeping: retired jobs are never releasable, never retried, and never counted in status.
    expect(q.listDeadLetters(proj).map((j) => j.id)).toEqual(["doc-dead"]);
    expect(() => q.retryJob(proj, "qdrant-dead")).toThrow("not a dead letter");
    const statusBefore = q.loadStatus().projects.find((p) => p.projectRoot === proj);
    expect(statusBefore?.queuedJobs).toBe(3); // doc-dead, future-job, live-reindex (not the 2 qdrant jobs)

    // Also seed an old orphan queue containing only reconcile-qdrant jobs, plus stale/fresh .json.tmp files.
    const oldOrphanQdrant = join(queuesDir, "orphan-qdrant-only.json");
    writeFileSync(
      oldOrphanQdrant,
      JSON.stringify({
        jobs: [
          {
            id: "orphan-q1",
            key: "qdrant:doc:z",
            kind: "reconcile-qdrant",
            requestedAt: ts,
            runAfter: ts,
            deadLetter: true,
          },
        ],
      }),
    );
    const eightDaysAgo = (now - 8 * 24 * 3_600_000) / 1000;
    utimesSync(oldOrphanQdrant, eightDaysAgo, eightDaysAgo);

    const staleTmp = join(queuesDir, "orphan-stale.json.tmp");
    const freshTmp = join(queuesDir, "active-fresh.json.tmp");
    writeFileSync(staleTmp, "stale");
    const tenMinAgo = (now - 10 * 60_000) / 1000;
    utimesSync(staleTmp, tenMinAgo, tenMinAgo);
    writeFileSync(freshTmp, "fresh");

    // Housekeeping prunes retired reconcile-qdrant entries while keeping future-kind and known jobs intact.
    q.pruneRuntimeFiles(now);

    const after = JSON.parse(readFileSync(qPath, "utf8")) as {
      jobs: Array<{ id: string; kind: string; extraFutureField?: number }>;
      recent?: Array<{ jobId: string; kind: string }>;
    };
    expect(after.jobs.map((j) => j.id)).toEqual(["doc-dead", "future-job", "live-reindex"]);
    expect(after.jobs.find((j) => j.id === "future-job")?.extraFutureField).toBe(42);
    expect(after.recent?.map((r) => r.jobId)).toEqual(["reindex-recent"]);

    expect(existsSync(oldOrphanQdrant)).toBe(false);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
  });
});

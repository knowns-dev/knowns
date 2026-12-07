// Unit tests for the runtime queue state machine: coalescing, reindex validation, and dead-letter release.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
});

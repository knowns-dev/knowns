import { afterEach, describe, expect, test } from "bun:test";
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
import { runLegacyCleanup } from "../../src/domain/cleanup/legacy-cleanup.ts";
import { searchLocksDir, tryAcquireFileLock } from "../../src/storage/core/locks.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runLegacyCleanup", () => {
  test("preview reports legacy qdrant, models, semantic-requests, locks, tmp and marker without deleting anything", () => {
    const fakeHome = makeTempDir("knowns-clean-home-");
    const globalRoot = join(fakeHome, ".knowns");
    const projectRoot = makeTempDir("knowns-clean-proj-");
    const storeRoot = join(projectRoot, ".knowns");

    mkdirSync(join(globalRoot, "runtime", "qdrant", "storage"), { recursive: true });
    writeFileSync(join(globalRoot, "runtime", "qdrant", "storage", "data.bin"), "x".repeat(4096));
    mkdirSync(join(globalRoot, "models", "Xenova"), { recursive: true });
    writeFileSync(join(globalRoot, "models", "Xenova", "model.onnx"), "m".repeat(2048));
    mkdirSync(join(globalRoot, "runtime", "semantic-requests"), { recursive: true });
    writeFileSync(join(globalRoot, "runtime", "semantic-requests", "req-1.json"), "{}");
    const globalMemLocksDir = join(searchLocksDir(globalRoot), "memories");
    mkdirSync(globalMemLocksDir, { recursive: true });
    writeFileSync(join(globalMemLocksDir, "legacy-mem-1.lock"), "");
    writeFileSync(join(globalMemLocksDir, "shard-00.lock"), "");

    mkdirSync(join(storeRoot, "history", "locks"), { recursive: true });
    writeFileSync(join(storeRoot, "history", "locks", "doc-old.lock"), "");
    mkdirSync(join(storeRoot, "history", "state"), { recursive: true });
    const oldTmp = join(storeRoot, "history", "state", ".lifecycle-durable-123.tmp");
    writeFileSync(oldTmp, "stale");
    const past = new Date(Date.now() - 10 * 60_000);
    utimesSync(oldTmp, past, past);
    const freshTmp = join(storeRoot, "history", "state", ".lifecycle-durable-fresh.tmp");
    writeFileSync(freshTmp, "fresh");
    writeFileSync(join(projectRoot, ".qdrant-initialized"), "");
    mkdirSync(join(storeRoot, "tasks"), { recursive: true });
    writeFileSync(join(storeRoot, "tasks", "task-keep.md"), "# keep");

    const preview = runLegacyCleanup({
      globalRoot,
      projectStoreRoots: [storeRoot],
      apply: false,
    });

    expect(preview.mode).toBe("preview");
    expect(preview.freedFiles).toBe(0);
    expect(preview.items.map((i) => i.kind).sort()).toEqual([
      "legacy-global-memory-locks",
      "legacy-history-locks",
      "legacy-models",
      "legacy-qdrant",
      "legacy-qdrant-marker",
      "legacy-semantic-requests",
      "orphan-state-tmp",
    ]);
    expect(existsSync(join(globalRoot, "runtime", "qdrant"))).toBe(true);
    expect(existsSync(join(globalRoot, "models"))).toBe(true);
    expect(existsSync(join(storeRoot, "history", "locks", "doc-old.lock"))).toBe(true);

    const applied = runLegacyCleanup({
      globalRoot,
      projectStoreRoots: [storeRoot],
      apply: true,
    });

    expect(applied.mode).toBe("apply");
    expect(applied.freedFiles).toBeGreaterThanOrEqual(7);
    expect(applied.freedBytes).toBeGreaterThanOrEqual(6144);
    expect(existsSync(join(globalRoot, "runtime", "qdrant"))).toBe(false);
    expect(existsSync(join(globalRoot, "models"))).toBe(false);
    expect(existsSync(join(globalRoot, "runtime", "semantic-requests"))).toBe(false);
    expect(existsSync(join(globalMemLocksDir, "legacy-mem-1.lock"))).toBe(false);
    // Sharded lock, fresh tmp, and actual project knowledge must be preserved.
    expect(existsSync(join(globalMemLocksDir, "shard-00.lock"))).toBe(true);
    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(join(storeRoot, "tasks", "task-keep.md"))).toBe(true);
    expect(existsSync(join(projectRoot, ".qdrant-initialized"))).toBe(false);
    expect(existsSync(join(storeRoot, "history", "locks"))).toBe(false);
  });

  test("respects projectOnly and never removes actively locked files", () => {
    const fakeHome = makeTempDir("knowns-clean-home2-");
    const globalRoot = join(fakeHome, ".knowns");
    const projectRoot = makeTempDir("knowns-clean-proj2-");
    const storeRoot = join(projectRoot, ".knowns");

    mkdirSync(join(globalRoot, "runtime", "qdrant"), { recursive: true });
    writeFileSync(join(globalRoot, "runtime", "qdrant", "keep.bin"), "1234");
    mkdirSync(join(storeRoot, "history", "locks"), { recursive: true });
    const busyLock = join(storeRoot, "history", "locks", "busy.lock");
    const freeLock = join(storeRoot, "history", "locks", "free.lock");
    writeFileSync(busyLock, "");
    writeFileSync(freeLock, "");

    const held = tryAcquireFileLock(busyLock);
    expect(held).not.toBeNull();
    try {
      const report = runLegacyCleanup({
        globalRoot,
        projectStoreRoots: [storeRoot],
        projectOnly: true,
        apply: true,
      });

      expect(report.items.some((i) => i.scope === "global")).toBe(false);
      expect(existsSync(join(globalRoot, "runtime", "qdrant", "keep.bin"))).toBe(true);
      expect(existsSync(freeLock)).toBe(false);
      expect(existsSync(busyLock)).toBe(true);
    } finally {
      held?.release();
    }
  });

  test("prunes retired reconcile-qdrant queue entries and stale queue tmp/lock files while preserving other jobs", () => {
    const fakeHome = makeTempDir("knowns-clean-queues-");
    const globalRoot = join(fakeHome, ".knowns");
    const queuesDir = join(globalRoot, "runtime", "queues");
    mkdirSync(queuesDir, { recursive: true });

    const mixedPath = join(queuesDir, "mixed-11111111.json");
    const qdrantOnlyPath = join(queuesDir, "qdrant-only-22222222.json");
    const cleanPath = join(queuesDir, "clean-33333333.json");

    const mixedInitial = JSON.stringify(
      {
        jobs: [
          {
            id: "q-dead-1",
            key: "qdrant:doc:d1",
            kind: "reconcile-qdrant",
            target: "doc:d1",
            requestedAt: "2026-12-04T07:10:10.085Z",
            runAfter: "2026-12-05T09:51:32.426Z",
            attempts: 8,
            lastError:
              'embed targeted chunks: Post "http://localhost:11434/v1/embeddings": socket closed',
            deadLetter: true,
          },
          {
            id: "q-dead-2",
            key: "qdrant:task:t1",
            kind: "reconcile-qdrant",
            target: "task:t1",
            requestedAt: "2026-12-04T07:10:11.085Z",
            runAfter: "2026-12-05T09:51:33.426Z",
            attempts: 8,
            lastError: "qdrant reconciliation job has no intent",
            deadLetter: true,
          },
          {
            id: "keep-reindex",
            key: "reindex-search::",
            kind: "reindex-search",
            requestedAt: "2026-12-10T01:00:00Z",
            runAfter: "2026-12-10T01:00:00Z",
          },
          {
            id: "keep-reconcile",
            key: "reconcile-knowledge::",
            kind: "reconcile-knowledge",
            requestedAt: "2026-12-10T01:00:01Z",
            runAfter: "2026-12-10T01:00:01Z",
          },
          {
            id: "keep-future",
            key: "future-kind::x",
            kind: "future-kind",
            requestedAt: "2026-12-10T01:00:02Z",
            runAfter: "2026-12-10T01:00:02Z",
            futurePayload: { v: 2 },
          },
        ],
        recent: [
          {
            jobId: "q-rec-1",
            key: "qdrant:doc:d1",
            kind: "reconcile-qdrant",
            success: false,
            error: "qdrant down",
            completedAt: "2026-12-05T09:51:32.426Z",
            requestedAt: "2026-12-04T07:10:10.085Z",
            startedAt: "2026-12-05T09:51:30.000Z",
            attemptCount: 8,
            deadLetter: true,
          },
          {
            jobId: "keep-rec-1",
            key: "reindex-search::",
            kind: "reindex-search",
            success: true,
            completedAt: "2026-12-10T01:05:00Z",
            requestedAt: "2026-12-10T01:00:00Z",
            startedAt: "2026-12-10T01:00:01Z",
            attemptCount: 1,
          },
        ],
        updatedAt: "2026-12-10T01:05:00Z",
      },
      null,
      2,
    );
    writeFileSync(mixedPath, `${mixedInitial}\n`);

    const qdrantOnlyInitial = JSON.stringify(
      {
        jobs: [
          {
            id: "q-only-1",
            key: "qdrant:doc:d2",
            kind: "reconcile-qdrant",
            requestedAt: "2026-12-04T07:10:10.085Z",
            runAfter: "2026-12-05T09:51:32.426Z",
            attempts: 8,
            lastError: "qdrant reconciliation job has no intent",
            deadLetter: true,
          },
          {
            id: "q-only-2",
            key: "qdrant:doc:d3",
            kind: "reconcile-qdrant",
            requestedAt: "2026-12-04T07:10:12.085Z",
            runAfter: "2026-12-05T09:51:35.426Z",
            attempts: 8,
            lastError: "qdrant down",
            deadLetter: true,
          },
        ],
        recent: [
          {
            jobId: "q-rec-2",
            key: "qdrant:doc:d2",
            kind: "reconcile-qdrant",
            success: false,
            error: "qdrant down",
            completedAt: "2026-12-05T09:51:32.426Z",
            requestedAt: "2026-12-04T07:10:10.085Z",
            startedAt: "2026-12-05T09:51:30.000Z",
            attemptCount: 8,
          },
        ],
        updatedAt: "2026-12-05T09:51:35.426Z",
      },
      null,
      2,
    );
    writeFileSync(qdrantOnlyPath, `${qdrantOnlyInitial}\n`);

    const cleanInitial = `${JSON.stringify(
      {
        jobs: [
          {
            id: "clean-1",
            key: "index-doc::a.md",
            kind: "index-doc",
            requestedAt: "2026-12-10T01:00:00Z",
            runAfter: "2026-12-10T01:00:00Z",
          },
        ],
        updatedAt: "2026-12-10T01:00:00Z",
      },
      null,
      2,
    )}\n`;
    writeFileSync(cleanPath, cleanInitial);

    const past = new Date(Date.now() - 10 * 60_000);
    const staleTmp = join(queuesDir, "orphan-old.json.tmp");
    const freshTmp = join(queuesDir, "active-write.json.tmp");
    writeFileSync(staleTmp, "partial-json-bytes");
    utimesSync(staleTmp, past, past);
    writeFileSync(freshTmp, "fresh-write");

    const staleLock = join(queuesDir, "orphan-old.json.lock");
    const activeLock = join(queuesDir, "active-proc.json.lock");
    writeFileSync(staleLock, "999999");
    utimesSync(staleLock, past, past);
    writeFileSync(activeLock, String(process.pid));
    utimesSync(activeLock, past, past);

    const preview = runLegacyCleanup({ globalRoot, apply: false });
    expect(preview.mode).toBe("preview");
    expect(preview.freedFiles).toBe(0);
    expect(preview.items.map((i) => i.kind).sort()).toEqual([
      "legacy-qdrant-queue-jobs",
      "orphan-runtime-queue-locks",
      "orphan-runtime-queue-tmp",
    ]);
    const qItem = preview.items.find((i) => i.kind === "legacy-qdrant-queue-jobs");
    expect(qItem?.files).toBe(2);
    expect(qItem?.bytes).toBeGreaterThan(0);
    expect(qItem?.label).toContain("4 job(s)");
    expect(qItem?.label).toContain("2 recent");
    // Preview must not mutate disk.
    expect(readFileSync(mixedPath, "utf8")).toBe(`${mixedInitial}\n`);
    expect(readFileSync(qdrantOnlyPath, "utf8")).toBe(`${qdrantOnlyInitial}\n`);
    expect(existsSync(staleTmp)).toBe(true);
    expect(existsSync(staleLock)).toBe(true);

    const applied = runLegacyCleanup({ globalRoot, apply: true });
    expect(applied.mode).toBe("apply");
    const appliedQ = applied.items.find((i) => i.kind === "legacy-qdrant-queue-jobs");
    expect(appliedQ?.files).toBe(2);
    expect(appliedQ?.bytes).toBeGreaterThan(0);
    expect(appliedQ?.removed).toBe(true);

    const mixedAfter = JSON.parse(readFileSync(mixedPath, "utf8")) as {
      jobs: Array<{ id: string; kind: string; futurePayload?: { v: number } }>;
      recent?: Array<{ jobId: string; kind: string }>;
    };
    expect(mixedAfter.jobs.map((j) => j.id)).toEqual([
      "keep-reindex",
      "keep-reconcile",
      "keep-future",
    ]);
    expect(mixedAfter.jobs.find((j) => j.id === "keep-future")?.futurePayload).toEqual({ v: 2 });
    expect(mixedAfter.recent?.map((r) => r.jobId)).toEqual(["keep-rec-1"]);

    const qdrantOnlyAfter = JSON.parse(readFileSync(qdrantOnlyPath, "utf8")) as {
      jobs: unknown[];
      recent?: unknown[];
      updatedAt?: string;
    };
    expect(qdrantOnlyAfter.jobs).toEqual([]);
    expect(qdrantOnlyAfter.recent).toBeUndefined();
    expect(typeof qdrantOnlyAfter.updatedAt).toBe("string");

    // Clean queue file is untouched; stale tmp/lock removed; fresh tmp and live-PID lock preserved.
    expect(readFileSync(cleanPath, "utf8")).toBe(cleanInitial);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(staleLock)).toBe(false);
    expect(existsSync(activeLock)).toBe(true);

    // Subsequent preview reports nothing left to clean.
    const secondPreview = runLegacyCleanup({ globalRoot, apply: false });
    expect(secondPreview.items).toEqual([]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
});

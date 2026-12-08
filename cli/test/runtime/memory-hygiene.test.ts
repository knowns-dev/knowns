import { beforeEach, describe, expect, test } from "bun:test";
import {
  currentRssBytes,
  daemonMaxRssBytes,
  resetGcClockForTests,
  shouldRecycleIdleDaemon,
  triggerDeferredGc,
} from "../../src/runtime/memory-hygiene.ts";

describe("runtime memory hygiene", () => {
  beforeEach(() => {
    resetGcClockForTests();
  });

  test("uses OS-appropriate default RSS cap and respects KNOWNS_DAEMON_MAX_RSS_MB", () => {
    expect(daemonMaxRssBytes({}, "win32")).toBe(350 * 1024 * 1024);
    expect(daemonMaxRssBytes({}, "darwin")).toBe(450 * 1024 * 1024);
    expect(daemonMaxRssBytes({ KNOWNS_DAEMON_MAX_RSS_MB: "256" }, "win32")).toBe(256 * 1024 * 1024);
    expect(daemonMaxRssBytes({ KNOWNS_DAEMON_MAX_RSS_MB: "0" }, "win32")).toBe(0);
    expect(daemonMaxRssBytes({ KNOWNS_DAEMON_MAX_RSS_MB: "invalid" }, "win32")).toBe(0);
  });

  test("shouldRecycleIdleDaemon triggers only when cap > 0 and RSS exceeds cap", () => {
    const cap = 300 * 1024 * 1024;
    expect(shouldRecycleIdleDaemon(250 * 1024 * 1024, cap)).toBe(false);
    expect(shouldRecycleIdleDaemon(300 * 1024 * 1024, cap)).toBe(false);
    expect(shouldRecycleIdleDaemon(301 * 1024 * 1024, cap)).toBe(true);
    expect(shouldRecycleIdleDaemon(900 * 1024 * 1024, 0)).toBe(false);
  });

  test("triggerDeferredGc rate-limits within cooldown window", () => {
    const t0 = 100_000;
    expect(triggerDeferredGc(t0, 15_000)).toBe(true);
    expect(triggerDeferredGc(t0 + 5_000, 15_000)).toBe(false);
    expect(triggerDeferredGc(t0 + 15_000, 15_000)).toBe(true);
  });

  test("currentRssBytes returns a positive number", () => {
    expect(currentRssBytes()).toBeGreaterThan(0);
  });
});

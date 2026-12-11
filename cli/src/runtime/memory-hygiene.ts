// Lightweight memory hygiene for the long-lived shared runtime daemon.
//
// Bun/JavaScriptCore on Windows holds onto freed heap pages aggressively across
// idle periods and closed MCP sessions. Combining debounced generational GC with
// an idle RSS recycle cap keeps the shared daemon lean without ever interrupting
// an active MCP session or UI listener.

const DEFAULT_WINDOWS_MAX_RSS_MB = 350;
const DEFAULT_POSIX_MAX_RSS_MB = 450;
const DEFAULT_GC_COOLDOWN_MS = 15_000;
const MB = 1024 * 1024;

let lastGcAt = 0;

function bunGc(): ((sync?: boolean) => void) | undefined {
  const g = globalThis as { Bun?: { gc?: (sync?: boolean) => void } };
  return typeof g.Bun?.gc === "function" ? g.Bun.gc.bind(g.Bun) : undefined;
}

/**
 * Schedules a non-blocking generational GC pass when running under Bun, rate-limited
 * so hot bursts never spend CPU thrashing GC.
 */
export function triggerDeferredGc(
  nowMs: number = Date.now(),
  cooldownMs: number = DEFAULT_GC_COOLDOWN_MS,
): boolean {
  if (nowMs - lastGcAt < cooldownMs) return false;
  const gc = bunGc();
  if (!gc) return false;
  lastGcAt = nowMs;
  try {
    gc(false);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs a synchronous full GC sweep when RSS grows well past the soft target while
 * no MCP sessions or UI listeners are active.
 */
export function triggerFullGc(nowMs: number = Date.now()): boolean {
  const gc = bunGc();
  if (!gc) return false;
  lastGcAt = nowMs;
  try {
    gc(true);
    return true;
  } catch {
    return false;
  }
}

/**
 * Maximum resident set size (bytes) above which a completely idle daemon recycles
 * itself cleanly. Configured via `KNOWNS_DAEMON_MAX_RSS_MB`; `"0"` disables it.
 */
export function daemonMaxRssBytes(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): number {
  const raw = env.KNOWNS_DAEMON_MAX_RSS_MB?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.round(parsed * MB);
  }
  const defaultMb = platform === "win32" ? DEFAULT_WINDOWS_MAX_RSS_MB : DEFAULT_POSIX_MAX_RSS_MB;
  return defaultMb * MB;
}

export function shouldRecycleIdleDaemon(rssBytes: number, maxBytes: number): boolean {
  return maxBytes > 0 && rssBytes > maxBytes;
}

/** Current process RSS in bytes (best-effort; returns 0 if unavailable). */
export function currentRssBytes(): number {
  try {
    return typeof process.memoryUsage.rss === "function"
      ? process.memoryUsage.rss()
      : process.memoryUsage().rss;
  } catch {
    return 0;
  }
}

/** Test-only helper to reset the GC debounce clock. */
export function resetGcClockForTests(): void {
  lastGcAt = 0;
}

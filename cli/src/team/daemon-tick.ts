// Team work on the runtime daemon's idle tick: drain every linked project's push queue and refresh
// its signal cache (NFR-2, FR-23), so pushes queued during an outage go out and the prompt hook
// finds a fresh list without waiting on the network itself.
//
// No link, no change (NFR-1): `teamTick` is an in-memory check until something marks the daemon
// as linked. The mark comes from the one check at daemon start and from the check every MCP
// session already makes before registering its `team` tool, so an unlinked daemon does no Team
// I/O on any tick. A link made while the daemon runs is picked up by the next MCP session or the
// next daemon start; until then CLI edits and `team pull` still drain on their own.
export const TEAM_TICK_INTERVAL_MS = 60_000;

let linked = false;
let nextAt = 0;
let inFlight: Promise<void> | undefined;

/** Called when a Team link was seen on this machine. */
export function markTeamLinked(): void {
  linked = true;
}

export function teamTickMarked(): boolean {
  return linked;
}

/** For tests: forget the mark and the schedule. */
export function resetTeamTick(): void {
  linked = false;
  nextAt = 0;
  inFlight = undefined;
}

/**
 * Runs the Team work at most once per TEAM_TICK_INTERVAL_MS, in the background, never two at a
 * time. Returns the run it started, or undefined when it did nothing. Never throws.
 */
export function teamTick(now: number = Date.now()): Promise<void> | undefined {
  if (!linked || inFlight || now < nextAt) return undefined;
  nextAt = now + TEAM_TICK_INTERVAL_MS;
  const run = (async () => {
    try {
      const store = await import("./store.ts");
      const file = store.readLinks();
      const links = Object.entries(file?.links ?? {});
      if (links.length === 0) {
        // Unlinked since: stop until something marks it again.
        linked = false;
        return;
      }
      const [{ drain }, { refreshSignals }] = await Promise.all([
        import("./queue.ts"),
        import("./signals.ts"),
      ]);
      for (const [projectId, link] of links) {
        const resolved = { projectId, clientId: link.clientId, link };
        await drain(resolved).catch(() => undefined);
        await refreshSignals(resolved).catch(() => undefined);
      }
    } catch {
      // The daemon must never fail on Team.
    } finally {
      inFlight = undefined;
    }
  })();
  inFlight = run;
  return run;
}

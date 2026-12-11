import { describe, expect, test } from "bun:test";
import { stopMcpClients } from "../../src/cli/commands/runtime.ts";

describe("stopMcpClients", () => {
  test("stops deduplicated live mcp client PIDs while ignoring self, non-mcp, and dead PIDs", async () => {
    const alive = new Set<number>([101, 202, 303]);
    const killed: Array<{ pid: number; signal?: NodeJS.Signals }> = [];

    const result = await stopMcpClients({
      selfPid: 101,
      loadClients: () => [
        { clientKind: "mcp", pid: 101 }, // self — must be skipped
        { clientKind: "browser", pid: 303 }, // non-mcp — must be skipped
        { clientKind: "mcp", pid: 202 },
        { clientKind: "mcp", pid: 202 }, // duplicate — signal once
        { clientKind: "mcp", pid: 404 }, // already dead
      ],
      isAlive: (pid) => alive.has(pid),
      kill: (pid, signal) => {
        killed.push({ pid, signal });
        alive.delete(pid);
      },
      timeoutMs: 200,
      sleep: async () => {},
    });

    expect(killed).toEqual([{ pid: 202, signal: "SIGTERM" }]);
    expect(result).toEqual({ stopped: [202], stillRunning: [] });
    expect(alive.has(303)).toBe(true);
  });

  test("reports stillRunning PIDs when a process does not exit before timeout", async () => {
    const result = await stopMcpClients({
      selfPid: 999,
      loadClients: () => [{ clientKind: "mcp", pid: 555 }],
      isAlive: () => true,
      kill: () => {},
      timeoutMs: 20,
      sleep: async (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    });

    expect(result).toEqual({ stopped: [], stillRunning: [555] });
  });
});

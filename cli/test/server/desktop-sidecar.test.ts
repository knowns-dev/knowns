import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathsForProject } from "../../src/lspdaemon/identity.ts";
import { applyCors, corsPreflight, TAURI_ORIGINS, trustedOrigin } from "../../src/server/cors.ts";
import { VERSION } from "../../src/version.ts";
import { testEnv } from "./harness.ts";

const MAIN = join(import.meta.dir, "..", "..", "src", "main.ts");

describe("CORS Tauri origin allowlist", () => {
  const prevDesktopMode = process.env.KNOWNS_DESKTOP_MODE;

  afterEach(() => {
    if (prevDesktopMode === undefined) delete process.env.KNOWNS_DESKTOP_MODE;
    else process.env.KNOWNS_DESKTOP_MODE = prevDesktopMode;
  });

  const makeReq = (host: string, origin?: string) =>
    new Request("http://127.0.0.1/api/health", {
      headers: { host, ...(origin ? { origin } : {}) },
    });

  test("rejects Tauri origins when desktop mode is off", () => {
    delete process.env.KNOWNS_DESKTOP_MODE;
    for (const origin of TAURI_ORIGINS) {
      expect(
        trustedOrigin(makeReq("127.0.0.1:45123", origin), () => false)?.status,
        `expected ${origin} rejected when desktop mode is off`,
      ).toBe(403);
    }
  });

  test("allows exact Tauri origins when KNOWNS_DESKTOP_MODE=1 or opts.desktopMode is true", () => {
    process.env.KNOWNS_DESKTOP_MODE = "1";
    for (const origin of TAURI_ORIGINS) {
      expect(
        trustedOrigin(makeReq("127.0.0.1:45123", origin), () => false),
        `expected ${origin} allowed via env`,
      ).toBeUndefined();
      expect(
        trustedOrigin(makeReq("localhost:45123", origin), () => false),
        `expected ${origin} allowed for localhost`,
      ).toBeUndefined();
    }

    // Explicit option overrides env
    expect(
      trustedOrigin(makeReq("127.0.0.1:45123", "tauri://localhost"), () => false, [], {
        desktopMode: false,
      })?.status,
    ).toBe(403);

    delete process.env.KNOWNS_DESKTOP_MODE;
    for (const origin of TAURI_ORIGINS) {
      expect(
        trustedOrigin(makeReq("127.0.0.1:45123", origin), () => false, [], {
          desktopMode: true,
        }),
      ).toBeUndefined();
    }
  });

  test("still rejects untrusted origins, wildcards, and lookalike Tauri origins in desktop mode", () => {
    process.env.KNOWNS_DESKTOP_MODE = "1";
    const badOrigins = [
      "https://evil.example",
      "http://evil.tauri.localhost",
      "https://tauri.localhost.evil.com",
      "http://tauri.localhost:9999",
      "tauri://evil",
      "tauri://localhost:1234",
      "http://localhost:5173",
      "*",
    ];
    for (const origin of badOrigins) {
      expect(
        trustedOrigin(makeReq("127.0.0.1:45123", origin), () => false)?.status,
        `expected ${origin} rejected even in desktop mode`,
      ).toBe(403);
    }

    // Non-loopback host still rejected for Tauri origins
    expect(trustedOrigin(makeReq("example.com", "tauri://localhost"), () => true)?.status).toBe(
      403,
    );

    // Explicit KNOWNS_ALLOWED_ORIGINS still works alongside desktop mode
    expect(
      trustedOrigin(makeReq("127.0.0.1:45123", "http://localhost:5173"), () => false, [
        "http://localhost:5173",
      ]),
    ).toBeUndefined();
  });

  test("preflight and actual response mirror trusted Tauri origin", () => {
    const pre = corsPreflight(
      new Request("http://127.0.0.1:45123/api/workspaces/init", {
        method: "OPTIONS",
        headers: {
          Origin: "tauri://localhost",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type",
        },
      }),
    );
    expect(pre?.status).toBe(204);
    expect(pre?.headers.get("access-control-allow-origin")).toBe("tauri://localhost");

    const res = new Response("{}", { status: 200 });
    applyCors(
      new Request("http://127.0.0.1:45123/api/health", {
        headers: { Origin: "https://tauri.localhost" },
      }),
      res,
    );
    expect(res.headers.get("access-control-allow-origin")).toBe("https://tauri.localhost");
  });
});

/** Read stdout chunks until a line matching KNOWNS_SERVER_URL=... arrives. */
async function waitForServerUrl(
  stdout: ReadableStream<Uint8Array>,
  timeoutMs = 15_000,
): Promise<string> {
  const reader = stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (next.value) {
        buf += dec.decode(next.value, { stream: true });
        for (const line of buf.split("\n")) {
          const m = /^KNOWNS_SERVER_URL=(http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim());
          if (m) return m[1] as string;
        }
      }
      if (next.done) break;
    }
    throw new Error(`timed out waiting for KNOWNS_SERVER_URL; stdout was:\n${buf}`);
  } finally {
    reader.releaseLock();
  }
}

describe("knowns browser --desktop-sidecar integration", () => {
  test("binds ephemeral 127.0.0.1 port != 6420, prints KNOWNS_SERVER_URL, answers /api/health & Tauri CORS, and shuts down cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "knowns-sidecar-"));
    const home = join(root, "home");
    const cwd = join(root, "empty-cwd");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const proc = Bun.spawn(["bun", MAIN, "browser", "--desktop-sidecar"], {
      cwd,
      env: testEnv(home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const serverUrl = await waitForServerUrl(proc.stdout);
      const parsed = new URL(serverUrl);
      const port = Number(parsed.port);
      expect(parsed.hostname).toBe("127.0.0.1");
      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(6420);

      // /api/health returns 200 with desktopMode: true and actual port
      const healthRes = await fetch(`${serverUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        status: "ok",
        version: VERSION,
        desktopMode: true,
        port,
      });

      // Tauri origins are accepted; untrusted origins are refused
      for (const origin of TAURI_ORIGINS) {
        const res = await fetch(`${serverUrl}/api/health`, { headers: { Origin: origin } });
        expect(res.status, `expected 200 for ${origin}`).toBe(200);
        expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      }
      const evilRes = await fetch(`${serverUrl}/api/health`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(evilRes.status).toBe(403);

      // Clean shutdown via POST /api/shutdown (the server may close the socket while stopping)
      try {
        const shutRes = await fetch(`${serverUrl}/api/shutdown`, { method: "POST" });
        expect(shutRes.status).toBe(200);
      } catch {
        // Expected when bun.stop(true) closes the connection before the response flushes.
      }
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("shuts down cleanly on SIGTERM", async () => {
    const root = mkdtempSync(join(tmpdir(), "knowns-sidecar-sigterm-"));
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });

    const proc = Bun.spawn(["bun", MAIN, "browser", "--desktop-sidecar"], {
      cwd: root,
      env: testEnv(home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const serverUrl = await waitForServerUrl(proc.stdout);
      const res = await fetch(`${serverUrl}/api/health`);
      expect(res.status).toBe(200);

      proc.kill("SIGTERM");
      const exitCode = await proc.exited;
      if (process.platform === "win32") expect([0, 143]).toContain(exitCode);
      else expect(exitCode).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("desktop sidecar does not auto-spawn __lsp-daemon when opening or switching workspaces", async () => {
    const root = mkdtempSync(join(tmpdir(), "knowns-sidecar-nolsp-"));
    const home = join(root, "home");
    const projA = join(root, "proj-a");
    const projB = join(root, "proj-b");
    mkdirSync(home, { recursive: true });
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    // Put a TypeScript file in each workspace so LSP language detection sees an active language
    writeFileSync(join(projA, "tsconfig.json"), "{}");
    writeFileSync(join(projA, "index.ts"), "export const a = 1;\n");
    writeFileSync(join(projB, "tsconfig.json"), "{}");
    writeFileSync(join(projB, "index.ts"), "export const b = 2;\n");

    const env = testEnv(home);
    // Explicitly clear KNOWNS_LSP_DAEMON_DISABLED so we prove KNOWNS_DESKTOP_MODE=1 itself prevents auto-spawn
    delete env.KNOWNS_LSP_DAEMON_DISABLED;

    const proc = Bun.spawn(["bun", MAIN, "browser", "--desktop-sidecar"], {
      cwd: projA,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const serverUrl = await waitForServerUrl(proc.stdout);

      // Initialize & switch between workspaces, querying /api/status, /api/runtime/services, /api/lsp/languages
      const initA = await fetch(`${serverUrl}/api/workspaces/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: projA, name: "Proj A" }),
      });
      expect(initA.status).toBe(200);
      expect((await fetch(`${serverUrl}/api/status`)).status).toBe(200);
      expect((await fetch(`${serverUrl}/api/runtime/services`)).status).toBe(200);

      const initB = await fetch(`${serverUrl}/api/workspaces/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: projB, name: "Proj B" }),
      });
      expect(initB.status).toBe(200);
      expect((await fetch(`${serverUrl}/api/status`)).status).toBe(200);
      expect((await fetch(`${serverUrl}/api/runtime/services`)).status).toBe(200);

      // Neither project should have had an LSP daemon directory or socket created
      const savedHome = process.env.HOME;
      process.env.HOME = home;
      try {
        expect(existsSync(pathsForProject(projA).statePath)).toBe(false);
        expect(existsSync(pathsForProject(projA).socketPath)).toBe(false);
        expect(existsSync(pathsForProject(projB).statePath)).toBe(false);
        expect(existsSync(pathsForProject(projB).socketPath)).toBe(false);
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
      }

      // Also verify opt-in SQLite search status & settings endpoints work with zero external deps
      const statusRes = await fetch(`${serverUrl}/api/search/status`);
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({
        enabled: false,
        backend: "sqlite",
        indexedCount: 0,
        configured: false,
      });

      const putRes = await fetch(`${serverUrl}/api/search/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          apiBase: "https://api.example.test/v1",
          apiKey: "sk-test-1234567890",
          model: "text-embedding-3-small",
          dimensions: 1536,
        }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as Record<string, unknown>;
      expect(putJson).toMatchObject({
        enabled: true,
        backend: "sqlite",
        configured: true,
        hasApiKey: true,
        apiBase: "https://api.example.test/v1",
        model: "text-embedding-3-small",
        dimensions: 1536,
      });
      // API key is masked and never returned in plaintext
      expect(String(putJson.apiKey)).not.toContain("1234567890");
      expect(String(putJson.apiKey)).toContain("••••");

      // Re-saving without apiKey preserves the stored key
      const putRes2 = await fetch(`${serverUrl}/api/search/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: false,
          apiKey: putJson.apiKey,
        }),
      });
      expect(putRes2.status).toBe(200);
      expect(await putRes2.json()).toMatchObject({
        enabled: false,
        hasApiKey: true,
        configured: true,
      });

      proc.kill("SIGTERM");
      const exitCode = await proc.exited;
      if (process.platform === "win32") expect([0, 143]).toContain(exitCode);
      else expect(exitCode).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });
});

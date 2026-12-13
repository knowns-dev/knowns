import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ALL_INTEGRATION_IDS,
  type IntegrationEnv,
  type IntegrationInfo,
  resolveToolConfigPath,
} from "../../src/integrations/index.ts";
import { makeCtx, Router } from "../../src/server/http.ts";
import { Server } from "../../src/server/index.ts";
import { registerIntegrations } from "../../src/server/routes/integrations.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "knowns-srv-int-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createRouteHarness(env: IntegrationEnv) {
  const router = new Router();
  const fakeApp = {
    projectRoot: env.projectRoot ?? env.homeDir,
    manager: { getStore: () => undefined },
  };
  registerIntegrations(router, fakeApp as never, { resolveEnv: () => env });

  return async (method: string, path: string): Promise<Response> => {
    const hit = router.resolve(method, path);
    if ("status" in hit) {
      return new Response(null, { status: hit.status });
    }
    const req = new Request(`http://127.0.0.1:6420${path}`, { method });
    return await hit.handler(makeCtx(req, "127.0.0.1", hit.params));
  };
}

describe("integrations HTTP routes", () => {
  test("GET /api/integrations returns all registered tools and syncedBinaryPath", async () => {
    const homeDir = makeTempDir();
    mkdirSync(join(homeDir, ".cursor"), { recursive: true });
    const syncedBinaryPath = "/Users/vibe/.knowns/bin/knowns";

    const send = createRouteHarness({
      platform: "darwin",
      homeDir,
      syncedBinaryPath,
    });

    const res = await send("GET", "/api/integrations");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      integrations: IntegrationInfo[];
      syncedBinaryPath: string;
    };
    expect(body.syncedBinaryPath).toBe(syncedBinaryPath);
    expect(body.integrations.length).toBe(ALL_INTEGRATION_IDS.length);
    expect(body.integrations[0]?.id).toBe("cursor");
    expect(body.integrations[0]?.status).toBe("ready");
  });

  test("POST connect and disconnect update config files and return updated IntegrationInfo", async () => {
    const homeDir = makeTempDir();
    const syncedBinaryPath = "/Users/vibe/.knowns/bin/knowns";
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath,
    };

    const cursorPath = resolveToolConfigPath("cursor", env);
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(
      cursorPath,
      JSON.stringify(
        {
          mcpServers: {
            filesystem: { command: "npx", args: ["-y", "fs-server"] },
          },
        },
        null,
        2,
      ),
    );

    const send = createRouteHarness(env);

    const connectRes = await send("POST", "/api/integrations/cursor/connect");
    expect(connectRes.status).toBe(200);
    const connectBody = (await connectRes.json()) as {
      ok: boolean;
      integration: IntegrationInfo;
      restartHint?: string;
    };
    expect(connectBody.ok).toBe(true);
    expect(connectBody.restartHint).toBeTruthy();
    expect(connectBody.integration.connected).toBe(true);
    expect(connectBody.integration.status).toBe("connected");
    expect(connectBody.integration.binaryPath).toBe(syncedBinaryPath);

    const savedAfterConnect = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(savedAfterConnect.mcpServers.filesystem).toEqual({
      command: "npx",
      args: ["-y", "fs-server"],
    });
    expect(savedAfterConnect.mcpServers.knowns).toEqual({
      command: syncedBinaryPath,
      args: ["mcp"],
    });

    const disconnectRes = await send("POST", "/api/integrations/cursor/disconnect");
    expect(disconnectRes.status).toBe(200);
    const disconnectBody = (await disconnectRes.json()) as {
      ok: boolean;
      integration: IntegrationInfo;
    };
    expect(disconnectBody.ok).toBe(true);
    expect(disconnectBody.integration.connected).toBe(false);
    expect(disconnectBody.integration.status).toBe("ready");

    const savedAfterDisconnect = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(savedAfterDisconnect.mcpServers.knowns).toBeUndefined();
    expect(savedAfterDisconnect.mcpServers.filesystem).toEqual({
      command: "npx",
      args: ["-y", "fs-server"],
    });
  });

  test("returns 404 for unknown tool id on connect and disconnect", async () => {
    const homeDir = makeTempDir();
    const send = createRouteHarness({
      platform: "darwin",
      homeDir,
      syncedBinaryPath: "/Users/vibe/.knowns/bin/knowns",
    });

    const resConnect = await send("POST", "/api/integrations/unknown-ide/connect");
    expect(resConnect.status).toBe(404);
    const errConnect = (await resConnect.json()) as { error: string };
    expect(errConnect.error).toContain("unknown-ide");

    const resDisconnect = await send("POST", "/api/integrations/unknown-ide/disconnect");
    expect(resDisconnect.status).toBe(404);
    const errDisconnect = (await resDisconnect.json()) as { error: string };
    expect(errDisconnect.error).toContain("unknown-ide");
  });

  test("returns 400 and preserves file when config contains malformed JSON", async () => {
    const homeDir = makeTempDir();
    const env: IntegrationEnv = {
      platform: "darwin",
      homeDir,
      syncedBinaryPath: "/Users/vibe/.knowns/bin/knowns",
    };

    const configPath = resolveToolConfigPath("claude-desktop", env);
    mkdirSync(dirname(configPath), { recursive: true });
    const badJson = "{ not valid json";
    writeFileSync(configPath, badJson);

    const send = createRouteHarness(env);
    const res = await send("POST", "/api/integrations/claude-desktop/connect");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("invalid JSON");
    expect(readFileSync(configPath, "utf8")).toBe(badJson);
  });

  test("Server mounts /api/integrations routes and works without an active project", async () => {
    const homeDir = makeTempDir();
    const prevHome = process.env.HOME;
    const prevBin = process.env.KNOWNS_SYNCED_BIN;
    process.env.HOME = homeDir;
    process.env.KNOWNS_SYNCED_BIN = "/tmp/fake-knowns-bin";

    const server = new Server(undefined, homeDir, 0);
    try {
      const getRes = await server.handle(
        new Request("http://127.0.0.1:6420/api/integrations", {
          method: "GET",
          headers: { host: "127.0.0.1:6420" },
        }),
      );
      expect(getRes.status).toBe(200);
      const listBody = (await getRes.json()) as {
        integrations: IntegrationInfo[];
        syncedBinaryPath: string;
      };
      expect(listBody.syncedBinaryPath).toBe("/tmp/fake-knowns-bin");
      expect(listBody.integrations.length).toBe(ALL_INTEGRATION_IDS.length);

      const unknownRes = await server.handle(
        new Request("http://127.0.0.1:6420/api/integrations/nope/connect", {
          method: "POST",
          headers: { host: "127.0.0.1:6420" },
        }),
      );
      expect(unknownRes.status).toBe(404);

      const badMethodRes = await server.handle(
        new Request("http://127.0.0.1:6420/api/integrations/cursor/connect", {
          method: "GET",
          headers: { host: "127.0.0.1:6420" },
        }),
      );
      expect(badMethodRes.status).toBe(405);
    } finally {
      server.close();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevBin === undefined) delete process.env.KNOWNS_SYNCED_BIN;
      else process.env.KNOWNS_SYNCED_BIN = prevBin;
    }
  });
});

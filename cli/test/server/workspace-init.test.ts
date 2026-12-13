import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "../../src/server/index.ts";
import { validateProjectInitPath } from "../../src/server/workspace-init.ts";

describe("validateProjectInitPath", () => {
  describe("macOS paths", () => {
    const opts = { homeDir: "/Users/alice", platform: "darwin" as const };

    test("blocks root, home, top-level personal folders, and OS system directories", () => {
      const blocked = [
        "/",
        "~",
        "~/",
        "/Users",
        "/Users/alice",
        "/Users/alice/",
        "~/Desktop",
        "~/Desktop/",
        "/Users/alice/desktop",
        "~/Downloads",
        "~/Documents",
        "/Users/alice/Desktop/..",
        "/Applications",
        "/Applications/Cursor.app",
        "/System",
        "/System/Library",
        "/Library",
        "/Library/Preferences",
        "/usr",
        "/usr/local",
        "/etc",
        "/private/etc",
        "/var",
        "/private/var",
        "/tmp",
        "/private/tmp",
        "/bin",
        "/sbin",
      ];
      for (const p of blocked) {
        const res = validateProjectInitPath(p, opts);
        expect(res.ok, `expected ${p} to be blocked`).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("BLOCKED_SYSTEM_DIRECTORY");
          expect(res.message.length).toBeGreaterThan(20);
        }
      }
    });

    test("allows dedicated project subfolders including subfolders inside Desktop/Documents/tmp", () => {
      const allowed = [
        "~/Projects/my-saas",
        "/Users/alice/Projects/my-saas",
        "~/Desktop/my-app",
        "/Users/alice/Desktop/my-app",
        "~/Documents/client-work/portal",
        "~/Downloads/starter-kit",
        "/tmp/knowns-test/demo",
        "/var/folders/xx/knowns-test/proj",
      ];
      for (const p of allowed) {
        expect(validateProjectInitPath(p, opts), `expected ${p} to be allowed`).toEqual({
          ok: true,
        });
      }
    });
  });

  describe("Linux paths", () => {
    const opts = { homeDir: "/home/alice", platform: "linux" as const };

    test("blocks root, home, top-level personal dirs, and system dirs", () => {
      const blocked = [
        "/",
        "~",
        "/home",
        "/home/alice",
        "~/Desktop",
        "~/Downloads",
        "~/Documents",
        "/usr",
        "/usr/bin",
        "/etc",
        "/etc/nginx",
        "/var",
        "/tmp",
        "/bin",
        "/sbin",
      ];
      for (const p of blocked) {
        const res = validateProjectInitPath(p, opts);
        expect(res.ok, `expected ${p} to be blocked`).toBe(false);
        if (!res.ok) expect(res.code).toBe("BLOCKED_SYSTEM_DIRECTORY");
      }
    });

    test("allows nested project paths", () => {
      for (const p of [
        "~/Projects/my-saas",
        "/home/alice/Desktop/my-app",
        "/tmp/workspace/app",
        "/opt/projects/demo",
      ]) {
        expect(validateProjectInitPath(p, opts), `expected ${p} to be allowed`).toEqual({
          ok: true,
        });
      }
    });
  });

  describe("Windows paths", () => {
    const opts = { homeDir: "C:\\Users\\Alice", platform: "win32" as const };

    test("blocks drive roots, system directories, and user home/top-level dirs case-insensitively", () => {
      const blocked = [
        "C:\\",
        "c:/",
        "D:\\",
        "C:\\Windows",
        "c:\\windows\\system32",
        "C:/Windows/Temp",
        "C:\\Program Files",
        "c:\\program files\\Common Files",
        "C:\\Program Files (x86)",
        "C:\\ProgramData",
        "C:\\Users",
        "C:\\Users\\Alice",
        "c:\\users\\alice\\",
        "~",
        "~\\Desktop",
        "C:\\Users\\Alice\\Desktop",
        "c:\\users\\alice\\downloads",
        "C:\\Users\\Alice\\Documents",
        "C:\\Users\\OtherUser",
      ];
      for (const p of blocked) {
        const res = validateProjectInitPath(p, opts);
        expect(res.ok, `expected ${p} to be blocked`).toBe(false);
        if (!res.ok) expect(res.code).toBe("BLOCKED_SYSTEM_DIRECTORY");
      }
    });

    test("allows nested project subfolders on Windows", () => {
      for (const p of [
        "C:\\Users\\Alice\\Projects\\my-saas",
        "C:\\Users\\Alice\\Desktop\\my-app",
        "D:\\code\\knowns-demo",
        "~\\Projects\\vibe-app",
      ]) {
        expect(validateProjectInitPath(p, opts), `expected ${p} to be allowed`).toEqual({
          ok: true,
        });
      }
    });
  });

  test("rejects empty paths as INVALID_PATH", () => {
    const res = validateProjectInitPath("   ", { homeDir: "/Users/alice", platform: "darwin" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("INVALID_PATH");
  });
});

describe("POST /api/workspaces/init", () => {
  let root: string;
  let fakeHome: string;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  const openServers: Server[] = [];

  function createTestServer(): Server {
    const server = new Server(undefined, "", 41234, {});
    openServers.push(server);
    return server;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "knowns-ws-init-"));
    fakeHome = join(root, "home");
    mkdirSync(fakeHome, { recursive: true });
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
  });

  afterEach(async () => {
    for (const s of openServers.splice(0)) {
      s.close();
    }
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    await new Promise((r) => setTimeout(r, 25));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function postInit(server: Server, payload: unknown): Promise<Response> {
    return server.handle(
      new Request("http://127.0.0.1:41234/api/workspaces/init", {
        method: "POST",
        headers: {
          host: "127.0.0.1:41234",
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
    );
  }

  test("initializes a new folder offline, registers it, and switches active workspace", async () => {
    const projDir = join(fakeHome, "Projects", "my-saas");
    mkdirSync(projDir, { recursive: true });

    const server = createTestServer();
    const res = await postInit(server, { path: projDir, name: "My SaaS" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      alreadyInitialized: boolean;
      project: { id: string; name: string; path: string };
    };
    expect(body.ok).toBe(true);
    expect(body.alreadyInitialized).toBe(false);
    expect(body.project.id).toBeTruthy();

    // .knowns/ structure created cleanly with custom name
    const configPath = join(projDir, ".knowns", "config.json");
    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(join(projDir, ".knowns", "tasks"))).toBe(true);
    expect(existsSync(join(projDir, ".knowns", "docs"))).toBe(true);
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as { name: string };
    expect(cfg.name).toBe("My SaaS");

    // Active workspace switched on server and registered in registry
    expect(server.manager.getStore()).toBeDefined();
    const listRes = await server.handle(
      new Request("http://127.0.0.1:41234/api/workspaces", {
        headers: { host: "127.0.0.1:41234" },
      }),
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { id: string }[];
    expect(listed.some((p) => p.id === body.project.id)).toBe(true);
  });

  test("is idempotent for an already-initialized folder and preserves existing config", async () => {
    const projDir = join(fakeHome, "Projects", "existing-app");
    mkdirSync(projDir, { recursive: true });

    const server = createTestServer();
    const first = await postInit(server, { path: projDir, name: "Original Name" });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      alreadyInitialized: boolean;
      project: { id: string };
    };
    expect(firstBody.alreadyInitialized).toBe(false);

    const second = await postInit(server, { path: projDir, name: "Different Name" });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      ok: boolean;
      alreadyInitialized: boolean;
      project: { id: string };
    };
    expect(secondBody.ok).toBe(true);
    expect(secondBody.alreadyInitialized).toBe(true);
    expect(secondBody.project.id).toBe(firstBody.project.id);

    // Existing config was not overwritten
    const cfg = JSON.parse(readFileSync(join(projDir, ".knowns", "config.json"), "utf8")) as {
      name: string;
    };
    expect(cfg.name).toBe("Original Name");
  });

  test("rejects blocked system and personal root directories with HTTP 400", async () => {
    const desktopDir = join(fakeHome, "Desktop");
    mkdirSync(desktopDir, { recursive: true });

    const server = createTestServer();
    for (const bad of ["~", fakeHome, desktopDir, "/"]) {
      const res = await postInit(server, { path: bad });
      expect(res.status, `expected 400 for ${bad}`).toBe(400);
      const body = (await res.json()) as { error: string; code: string; message: string };
      expect(body.code).toBe("BLOCKED_SYSTEM_DIRECTORY");
      expect(body.message).toBeTruthy();
      expect(body.error).toBeTruthy();
      expect(existsSync(join(desktopDir, ".knowns"))).toBe(false);
    }
  });

  test("rejects non-existent paths and files with HTTP 400", async () => {
    const missing = join(fakeHome, "Projects", "does-not-exist");
    const filePath = join(fakeHome, "Projects", "readme.txt");
    mkdirSync(join(fakeHome, "Projects"), { recursive: true });
    writeFileSync(filePath, "hello");

    const server = createTestServer();
    for (const bad of [missing, filePath]) {
      const res = await postInit(server, { path: bad });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; message: string };
      expect(body.code).toBe("INVALID_DIRECTORY");
      expect(body.message).toBeTruthy();
    }
  });

  test("supports gitTrackingMode, taskPrefix, syncAgentFiles, createIfMissing, and initGit", async () => {
    const newProjDir = join(fakeHome, "Projects", "brand-new-app");
    expect(existsSync(newProjDir)).toBe(false);

    const server = createTestServer();
    const res = await postInit(server, {
      path: newProjDir,
      name: "Brand New App",
      gitTrackingMode: "git-ignored",
      taskPrefix: "bna",
      syncAgentFiles: true,
      createIfMissing: true,
      initGit: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      alreadyInitialized: boolean;
      project: { id: string; name: string; path: string };
      syncedAgentFiles: string[];
      gitInitialized: boolean;
    };

    expect(body.ok).toBe(true);
    expect(body.alreadyInitialized).toBe(false);
    expect(body.project.id).toBeTruthy();
    expect(existsSync(newProjDir)).toBe(true);

    // Config honors gitTrackingMode and normalized taskPrefix
    const cfg = JSON.parse(readFileSync(join(newProjDir, ".knowns", "config.json"), "utf8")) as {
      name: string;
      settings: { gitTrackingMode?: string; defaultTaskIdPrefix?: string };
    };
    expect(cfg.name).toBe("Brand New App");
    expect(cfg.settings.gitTrackingMode).toBe("git-ignored");
    expect(cfg.settings.defaultTaskIdPrefix).toBe("BNA");

    // .knowns/.gitignore written in git-ignored mode
    const gitignore = readFileSync(join(newProjDir, ".knowns", ".gitignore"), "utf8");
    expect(gitignore).toContain("# Ignore everything by default");

    // Agent instruction files created & reported
    expect(body.syncedAgentFiles).toContain("AGENTS.md");
    expect(body.syncedAgentFiles).toContain("CLAUDE.md");
    expect(existsSync(join(newProjDir, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(newProjDir, "CLAUDE.md"))).toBe(true);

    // Git initialized cleanly (when git is available on machine)
    if (body.gitInitialized) {
      expect(existsSync(join(newProjDir, ".git"))).toBe(true);
    }
  });

  test("honors syncAgentFiles=false and still rejects blocked system dirs even when createIfMissing=true", async () => {
    const noAgentsDir = join(fakeHome, "Projects", "quiet-app");
    const server = createTestServer();

    const res = await postInit(server, {
      path: noAgentsDir,
      gitTrackingMode: "none",
      syncAgentFiles: false,
      createIfMissing: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      syncedAgentFiles: string[];
      gitInitialized: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.syncedAgentFiles).toEqual([]);
    expect(body.gitInitialized).toBe(false);
    expect(existsSync(join(noAgentsDir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(noAgentsDir, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(noAgentsDir, ".knowns", ".gitignore"))).toBe(false);

    // Blocked directories MUST STILL be rejected even with createIfMissing=true!
    const blockedSystemPath =
      process.platform === "win32"
        ? "C:\\Windows\\knowns-blocked-test"
        : "/etc/knowns-blocked-test";
    for (const blocked of [join(fakeHome, "Desktop"), fakeHome, blockedSystemPath]) {
      const badRes = await postInit(server, {
        path: blocked,
        createIfMissing: true,
      });
      expect(badRes.status, `expected 400 for blocked ${blocked}`).toBe(400);
      const badBody = (await badRes.json()) as { code: string };
      expect(badBody.code).toBe("BLOCKED_SYSTEM_DIRECTORY");
    }
  });

  test("POST /api/workspaces/auto-scan discovers projects inside ~/Workspaces and ~/workspaces", async () => {
    const wsProj = join(fakeHome, "Workspaces", "alpha-repo");
    mkdirSync(wsProj, { recursive: true });
    const server = createTestServer();

    // Initialize workspace first, then create a fresh server with empty registry to test auto-scan
    const initRes = await postInit(server, { path: wsProj, name: "Alpha Repo" });
    expect(initRes.status).toBe(200);
    // Clear registry file and re-scan
    const regFile = join(fakeHome, ".knowns", "registry.json");
    if (existsSync(regFile)) rmSync(regFile);

    const server2 = createTestServer();
    const scanRes = await server2.handle(
      new Request("http://127.0.0.1:41234/api/workspaces/auto-scan", {
        method: "POST",
        headers: { host: "127.0.0.1:41234" },
      }),
    );
    expect(scanRes.status).toBe(200);
    const scanned = (await scanRes.json()) as Array<{ name: string; path: string }>;
    expect(scanned.some((p) => p.name === "alpha-repo")).toBe(true);
  });
});

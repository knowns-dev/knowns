// Worktree Shared Knowledge (@doc/specs/2026-12-01/worktree-shared-knowledge): a linked git
// worktree resolves its knowledge to the main checkout and keeps itself as the code root.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { basename, join } from "node:path";
import {
  detectWorktree,
  locateProject,
  locateProjectAt,
  locationWarnings,
  mainCheckoutOf,
  parseGitdirLine,
  resolveGitPath,
  WORKTREE_SHARE_ENV,
  worktreeShareDisabledByEnv,
} from "../../src/storage/core/index.ts";
import { setProcessHome } from "../helpers/process-env.ts";

let base: string;
let home: string;
let restoreHome: () => void;
let savedShare: string | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "knowns-wtloc-")));
  home = join(base, "home");
  mkdirSync(home);
  restoreHome = setProcessHome(home);
  savedShare = process.env[WORKTREE_SHARE_ENV];
  delete process.env[WORKTREE_SHARE_ENV];
});

afterEach(() => {
  if (savedShare === undefined) delete process.env[WORKTREE_SHARE_ENV];
  else process.env[WORKTREE_SHARE_ENV] = savedShare;
  restoreHome();
  rmSync(base, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

function initKnowns(dir: string, name = basename(dir), settings: object = {}) {
  mkdirSync(join(dir, ".knowns"), { recursive: true });
  writeFileSync(join(dir, ".knowns", "config.json"), JSON.stringify({ name, settings }));
}

/** A repo at <base>/repo with an initialized .knowns committed, and a worktree at <base>/wt. */
function repoWithWorktree(opts: { knowns?: boolean; settings?: object } = {}) {
  const repo = join(base, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  if (opts.knowns !== false) initKnowns(repo, "repo", opts.settings ?? {});
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(base, "wt");
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  return { repo, wt };
}

describe("detectWorktree", () => {
  test("finds the main checkout of a linked worktree", () => {
    const { repo, wt } = repoWithWorktree();
    const det = detectWorktree(wt);
    expect(det?.kind).toBe("worktree");
    if (det?.kind !== "worktree") return;
    expect(realpathSync(det.mainCheckout)).toBe(repo);
    expect(det.root).toBe(wt);
  });

  test("a main checkout is not a worktree", () => {
    const { repo } = repoWithWorktree();
    expect(detectWorktree(repo)).toBeUndefined();
  });

  test("a submodule-style .git file without commondir is not a worktree", () => {
    const dir = join(base, "sub");
    const modules = join(base, "super", ".git", "modules", "sub");
    mkdirSync(modules, { recursive: true });
    mkdirSync(dir);
    writeFileSync(join(dir, ".git"), `gitdir: ${modules}\n`);
    expect(detectWorktree(dir)).toBeUndefined();
  });
});

describe("parseGitdirLine (pure, every OS)", () => {
  test("POSIX absolute and relative forms", () => {
    expect(parseGitdirLine("gitdir: /src/repo/.git/worktrees/wt\n", "/src/wt", path.posix)).toBe(
      "/src/repo/.git/worktrees/wt",
    );
    expect(parseGitdirLine("gitdir: ../repo/.git/worktrees/wt\n", "/src/wt", path.posix)).toBe(
      "/src/repo/.git/worktrees/wt",
    );
    expect(parseGitdirLine("\uFEFFgitdir: /a/.git/worktrees/b\r\n", "/x", path.posix)).toBe(
      "/a/.git/worktrees/b",
    );
    expect(parseGitdirLine("not a gitdir file", "/x", path.posix)).toBeUndefined();
    expect(parseGitdirLine("", "/x", path.posix)).toBeUndefined();
  });

  test("Windows forward slashes, backslashes, drive letter case and relative paths", () => {
    const want = "C:\\src\\repo\\.git\\worktrees\\wt";
    expect(
      parseGitdirLine("gitdir: C:/src/repo/.git/worktrees/wt\n", "C:\\src\\wt", path.win32),
    ).toBe(want);
    expect(
      parseGitdirLine("gitdir: C:\\src\\repo\\.git\\worktrees\\wt\r\n", "C:\\src\\wt", path.win32),
    ).toBe(want);
    expect(
      parseGitdirLine("gitdir: c:/src/repo/.git/worktrees/wt", "c:\\src\\wt", path.win32),
    ).toBe(want);
    expect(parseGitdirLine("gitdir: ../repo/.git/worktrees/wt", "C:\\src\\wt", path.win32)).toBe(
      want,
    );
    // 8.3 short names survive parsing unchanged; canonicalPath expands them on disk.
    expect(parseGitdirLine("gitdir: C:/PROGRA~1/repo/.git/worktrees/wt", "C:\\x", path.win32)).toBe(
      "C:\\PROGRA~1\\repo\\.git\\worktrees\\wt",
    );
    // UNC share
    expect(
      parseGitdirLine("gitdir: //server/share/repo/.git/worktrees/wt", "C:\\x", path.win32),
    ).toBe("\\\\server\\share\\repo\\.git\\worktrees\\wt");
  });

  test("commondir resolves relative to the per-worktree git dir", () => {
    expect(resolveGitPath("../..", "/src/repo/.git/worktrees/wt", path.posix)).toBe(
      "/src/repo/.git",
    );
    expect(resolveGitPath("../..", "C:\\src\\repo\\.git\\worktrees\\wt", path.win32)).toBe(
      "C:\\src\\repo\\.git",
    );
  });

  test("mainCheckoutOf: .git parent, bare repositories have none", () => {
    expect(mainCheckoutOf("/src/repo/.git", "[core]\n\tbare = false\n", path.posix)).toBe(
      "/src/repo",
    );
    expect(mainCheckoutOf("C:\\src\\repo\\.GIT", undefined, path.win32)).toBe("C:\\src\\repo");
    expect(mainCheckoutOf("/src/repo.git", "[core]\n\tbare = true\n", path.posix)).toBeUndefined();
    expect(mainCheckoutOf("/src/repo/.git", "[core]\n\tbare = true\n", path.posix)).toBeUndefined();
  });
});

describe("locateProject in a worktree", () => {
  test("shares the main checkout's knowledge root and keeps the worktree as project root", () => {
    const { repo, wt } = repoWithWorktree();
    const loc = locateProject(wt);
    expect(loc.knowledgeRoot).toBe(join(repo, ".knowns"));
    expect(loc.projectRoot).toBe(wt);
    expect(loc.worktree).toEqual({ root: wt, mainCheckout: repo });
    expect(locationWarnings(loc)).toEqual([]);
  });

  test("from a subdirectory of the worktree", () => {
    const { repo, wt } = repoWithWorktree();
    const sub = join(wt, "a", "b");
    mkdirSync(sub, { recursive: true });
    const loc = locateProject(sub);
    expect(loc.knowledgeRoot).toBe(join(repo, ".knowns"));
    expect(loc.projectRoot).toBe(wt);
  });

  test("works when the worktree has no .knowns of its own (untracked knowledge)", () => {
    const { repo, wt } = repoWithWorktree({ knowns: false });
    initKnowns(repo); // initialized after the commit: never checked out into the worktree
    expect(existsSync(join(wt, ".knowns"))).toBe(false);
    const loc = locateProject(wt);
    expect(loc.knowledgeRoot).toBe(join(repo, ".knowns"));
    expect(loc.projectRoot).toBe(wt);
  });

  test("locateProjectAt on a worktree root shares too", () => {
    const { repo, wt } = repoWithWorktree();
    const loc = locateProjectAt(wt);
    expect(loc.knowledgeRoot).toBe(join(repo, ".knowns"));
    expect(loc.projectRoot).toBe(wt);
  });

  test("an explicit main checkout path resolves the main checkout", () => {
    const { repo } = repoWithWorktree();
    const loc = locateProjectAt(repo);
    expect(loc.knowledgeRoot).toBe(join(repo, ".knowns"));
    expect(loc.projectRoot).toBe(repo);
    expect(loc.worktree).toBeUndefined();
  });

  test("the main checkout itself resolves exactly as before", () => {
    const { repo } = repoWithWorktree();
    const loc = locateProject(repo);
    expect(loc).toEqual({ knowledgeRoot: join(repo, ".knowns"), projectRoot: repo });
  });

  test("a store-linked main checkout makes the worktree use the same store clone", () => {
    const { repo, wt } = repoWithWorktree();
    const folder = join(home, ".knowns", "stores", "team", "repo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "config.json"), `{"name":"repo"}`);
    writeFileSync(
      join(home, ".knowns", "registry.json"),
      JSON.stringify([
        {
          id: "p0",
          name: "repo",
          path: repo,
          lastUsed: "2026-12-01T00:00:00Z",
          store: { name: "team", project: "repo" },
        },
      ]),
    );
    const main = locateProject(repo);
    const loc = locateProject(wt);
    expect(realpathSync(loc.knowledgeRoot)).toBe(realpathSync(main.knowledgeRoot));
    expect(realpathSync(loc.knowledgeRoot)).toBe(realpathSync(folder));
    expect(loc.projectRoot).toBe(wt);
    expect(loc.store?.name).toBe("team");
  });
});

describe("opt-out", () => {
  test("KNOWNS_WORKTREE_SHARE=0 resolves the worktree's own .knowns", () => {
    const { wt } = repoWithWorktree();
    process.env[WORKTREE_SHARE_ENV] = "0";
    const loc = locateProject(wt);
    expect(loc).toEqual({ knowledgeRoot: join(wt, ".knowns"), projectRoot: wt });
    expect(locateProjectAt(wt)).toEqual({ knowledgeRoot: join(wt, ".knowns"), projectRoot: wt });
  });

  test("env values", () => {
    for (const v of ["0", "false", "OFF", " no "]) {
      expect(worktreeShareDisabledByEnv({ [WORKTREE_SHARE_ENV]: v })).toBe(true);
    }
    for (const v of ["", "1", "true", "yes"]) {
      expect(worktreeShareDisabledByEnv({ [WORKTREE_SHARE_ENV]: v })).toBe(false);
    }
  });

  test("settings.worktree.shareKnowledge=false in the main checkout's config", () => {
    const { wt } = repoWithWorktree({ settings: { worktree: { shareKnowledge: false } } });
    const loc = locateProject(wt);
    expect(loc).toEqual({ knowledgeRoot: join(wt, ".knowns"), projectRoot: wt });
  });

  test("settings.worktree.shareKnowledge=true keeps sharing", () => {
    const { repo, wt } = repoWithWorktree({ settings: { worktree: { shareKnowledge: true } } });
    expect(locateProject(wt).knowledgeRoot).toBe(join(repo, ".knowns"));
  });
});

describe("fallback", () => {
  test("main checkout without an initialized Knowns project uses the worktree's own and says why", () => {
    const { repo, wt } = repoWithWorktree();
    // The worktree keeps its checked-out .knowns; the main checkout loses its config.
    rmSync(join(repo, ".knowns"), { recursive: true, force: true });
    const loc = locateProject(wt);
    expect(loc.knowledgeRoot).toBe(join(wt, ".knowns"));
    expect(loc.projectRoot).toBe(wt);
    expect(loc.worktree).toBeUndefined();
    expect(loc.worktreeFallback).toContain("has no initialized Knowns project");
    expect(locationWarnings(loc).join("\n")).toContain("this git worktree uses its own");
  });

  test("main checkout removed", () => {
    const { repo, wt } = repoWithWorktree();
    rmSync(repo, { recursive: true, force: true });
    const loc = locateProject(wt);
    expect(loc.knowledgeRoot).toBe(join(wt, ".knowns"));
    expect(loc.worktreeFallback).toContain("is missing");
  });

  test("worktree of a bare repository", () => {
    const seed = join(base, "seed");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    initKnowns(seed, "seed");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    const bare = join(base, "bare.git");
    git(base, "clone", "-q", "--bare", seed, bare);
    const wt = join(base, "bwt");
    git(bare, "worktree", "add", "-q", wt, "main");
    const loc = locateProject(wt);
    expect(loc.knowledgeRoot).toBe(join(wt, ".knowns"));
    expect(loc.worktreeFallback).toContain("bare repository");
    expect(locationWarnings(loc).length).toBe(1);
  });

  test("no project anywhere: the error names the fallback reason", () => {
    const { repo, wt } = repoWithWorktree({ knowns: false });
    expect(existsSync(join(repo, ".knowns"))).toBe(false);
    expect(() => locateProject(wt)).toThrow(/has no initialized Knowns project/);
  });
});

describe("non-worktree projects", () => {
  test("a project without git resolves as before", () => {
    const dir = join(base, "plain");
    initKnowns(dir);
    expect(locateProject(dir)).toEqual({ knowledgeRoot: join(dir, ".knowns"), projectRoot: dir });
  });

  test("the config setting survives a schema round trip", async () => {
    const { projectSchema } = await import("../../src/models/config.ts");
    const parsed = projectSchema.parse({
      name: "x",
      id: "x",
      createdAt: "2026-12-01T00:00:00Z",
      settings: { worktree: { shareKnowledge: false } },
    });
    expect(parsed.settings.worktree?.shareKnowledge).toBe(false);
    expect(() =>
      projectSchema.parse({
        name: "x",
        id: "x",
        createdAt: "2026-12-01T00:00:00Z",
        settings: { worktree: { shareKnowledge: "no" } },
      }),
    ).toThrow();
  });
});

describe.skipIf(process.platform !== "win32")("Windows paths on disk", () => {
  test("a gitdir with a lower-case drive letter and backslashes resolves the main checkout", () => {
    const { repo, wt } = repoWithWorktree();
    const gitFile = join(wt, ".git");
    const original = readFileSync(gitFile, "utf8");
    const gitdir = original.replace(/^gitdir:\s*/, "").trim();
    const lowered = gitdir
      .replace(/^([A-Z]):/, (_, d: string) => `${d.toLowerCase()}:`)
      .replace(/\//g, "\\");
    writeFileSync(gitFile, `gitdir: ${lowered}\r\n`);
    const loc = locateProject(wt);
    expect(realpathSync.native(loc.knowledgeRoot).toLowerCase()).toBe(
      realpathSync.native(join(repo, ".knowns")).toLowerCase(),
    );
    expect(loc.worktree).toBeDefined();
  });

  test("an 8.3 short main checkout path resolves to the long spelling", () => {
    const longDir = join(base, "Long Directory Name For Short");
    mkdirSync(longDir);
    const r = Bun.spawnSync(["cmd", "/c", "for %I in (.) do @echo %~sI"], {
      cwd: longDir,
      stdout: "pipe",
    });
    const short = r.stdout.toString().trim();
    if (!short || short.toLowerCase() === longDir.toLowerCase()) return; // 8.3 names disabled on this volume
    git(longDir, "init", "-q", "-b", "main");
    initKnowns(longDir, "long");
    git(longDir, "add", "-A");
    git(longDir, "commit", "-q", "-m", "init");
    const wt = join(base, "wt83");
    git(longDir, "worktree", "add", "-q", "-b", "f", wt);
    const gitdir = readFileSync(join(wt, ".git"), "utf8")
      .replace(/^gitdir:\s*/, "")
      .trim();
    const viaShort = path.win32.join(
      short,
      path.win32.relative(longDir, gitdir.replace(/\//g, "\\")),
    );
    writeFileSync(join(wt, ".git"), `gitdir: ${viaShort}\n`);
    const loc = locateProject(wt);
    expect(loc.worktree?.mainCheckout).toBe(realpathSync.native(longDir));
  });
});

describe("projects below the repository root (monorepo)", () => {
  function monorepo(trackKnowns: boolean) {
    const repo = join(base, "mono");
    mkdirSync(join(repo, "pkg", "app"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "pkg", "app", "index.ts"), "export {};\n");
    if (trackKnowns) initKnowns(join(repo, "pkg", "app"), "app");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    if (!trackKnowns) initKnowns(join(repo, "pkg", "app"), "app");
    const wt = join(base, "mono-wt");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    return { repo, wt };
  }

  test("a tracked pkg/app/.knowns resolves to the main checkout's, not the stale copy", () => {
    const { repo, wt } = monorepo(true);
    expect(existsSync(join(wt, "pkg", "app", ".knowns", "config.json"))).toBe(true);
    const loc = locateProject(join(wt, "pkg", "app"));
    expect(loc.knowledgeRoot).toBe(join(repo, "pkg", "app", ".knowns"));
    expect(loc.projectRoot).toBe(join(wt, "pkg", "app"));
    expect(loc.worktree?.mainCheckout).toBe(join(repo, "pkg", "app"));
  });

  test("an untracked pkg/app/.knowns is found through the mapped path", () => {
    const { repo, wt } = monorepo(false);
    const loc = locateProject(join(wt, "pkg", "app"));
    expect(loc.knowledgeRoot).toBe(join(repo, "pkg", "app", ".knowns"));
    expect(loc.projectRoot).toBe(join(wt, "pkg", "app"));
    expect(locateProjectAt(join(wt, "pkg", "app")).knowledgeRoot).toBe(
      join(repo, "pkg", "app", ".knowns"),
    );
  });

  test("a project that exists only in the worktree stays the worktree's own", () => {
    const { repo, wt } = repoWithWorktree();
    const sub = join(wt, "tools");
    initKnowns(sub, "tools");
    expect(existsSync(join(repo, "tools"))).toBe(false);
    const loc = locateProject(sub);
    expect(loc).toEqual({ knowledgeRoot: join(sub, ".knowns"), projectRoot: sub });
  });
});

describe("configCodeRoot", () => {
  test("a worktree of a store-linked main checkout keys personal settings by the main checkout", async () => {
    const { configCodeRoot, Store } = await import("../../src/storage/core/index.ts");
    const { repo, wt } = repoWithWorktree();
    const folder = join(home, ".knowns", "stores", "team", "repo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "config.json"), `{"name":"repo"}`);
    writeFileSync(
      join(home, ".knowns", "registry.json"),
      JSON.stringify([
        {
          id: "p0",
          name: "repo",
          path: repo,
          lastUsed: "2026-12-01T00:00:00Z",
          store: { name: "team", project: "repo" },
        },
      ]),
    );
    const loc = locateProject(wt);
    expect(configCodeRoot(new Store(loc.knowledgeRoot, loc.projectRoot))).toBe(repo);
    expect(configCodeRoot(new Store(join(repo, ".knowns"), repo))).toBe(repo);
  });
});

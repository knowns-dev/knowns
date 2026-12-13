import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_WORKER_PROFILES,
  getHubPrefs,
  getWorkerPrefs,
  mergeUserPrefs,
  UserPrefsStore,
} from "../../src/storage/stores/user-prefs-store.ts";
import {
  buildAgentCommand,
  createWorkerWorktree,
  detectWorkerAgents,
  getGitDiffSummary,
  getGitRepoRoot,
  HerdrCoreRunner,
  isGitRepo,
  isKnownsManagedTerminal,
  mapTerminalState,
  mapTerminalToWorkerRecord,
  parseAgyModelsOutput,
  parseCommandArgv,
  removeWorkerWorktree,
  resolveExecutableOnPath,
  WorkerError,
} from "../../src/workers/index.ts";

function runGit(cwd: string, args: string[]): void {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

function initTempGitRepo(root: string): string {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  runGit(repo, ["init", "-b", "main"]);
  runGit(repo, ["config", "user.email", "test@knowns.local"]);
  runGit(repo, ["config", "user.name", "Knowns Test"]);
  writeFileSync(join(repo, "README.md"), "# Test Repo\nline 2\nline 3\n");
  writeFileSync(join(repo, "keep.txt"), "keep\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-m", "initial commit"]);
  return repo;
}

describe("Worker agents, worktree helpers, user prefs, and HerdrCoreRunner unit tests", () => {
  const temps: string[] = [];
  const makeTemp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    temps.push(dir);
    return dir;
  };

  afterEach(() => {
    while (temps.length > 0) {
      const dir = temps.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detectWorkerAgents finds executables on synthetic PATH without shell interpolation", () => {
    const root = makeTemp("knowns-agents-");
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });

    const claudeBin = join(binDir, "claude");
    const codexBin = join(binDir, "codex");
    writeFileSync(claudeBin, "#!/bin/sh\necho claude\n");
    writeFileSync(codexBin, "#!/bin/sh\necho codex\n");
    chmodSync(claudeBin, 0o755);
    chmodSync(codexBin, 0o755);

    const agents = detectWorkerAgents({ pathEnv: binDir, platform: "darwin" });
    expect(agents.map((a) => a.id)).toEqual([
      "claude",
      "codex",
      "agy",
      "opencode",
      "pi",
      "kiro",
      "grok",
      "devin",
      "custom",
    ]);

    const claude = agents.find((a) => a.id === "claude");
    expect(claude?.installed).toBe(true);
    expect(claude?.resolvedPath).toBe(claudeBin);

    const codex = agents.find((a) => a.id === "codex");
    expect(codex?.installed).toBe(true);
    expect(codex?.resolvedPath).toBe(codexBin);
    expect(codex?.defaultArgs).toEqual(["--no-daemon"]);

    const agy = agents.find((a) => a.id === "agy");
    expect(agy?.installed).toBe(false);
    expect(agy?.resolvedPath).toBeUndefined();

    const custom = agents.find((a) => a.id === "custom");
    expect(custom?.installed).toBe(true);

    // Non-executable files should not be resolved on POSIX (Windows NTFS ignores chmod execute bits)
    if (process.platform !== "win32") {
      const nonExec = join(binDir, "agy");
      writeFileSync(nonExec, "not executable");
      chmodSync(nonExec, 0o644);
      expect(
        resolveExecutableOnPath("agy", { pathEnv: binDir, platform: "darwin" }),
      ).toBeUndefined();
    }

    // Alternate command fallback (e.g. `kiro` when `kiro-cli` is absent, `grok-cli` when `grok` is absent)
    const kiroFallback = join(binDir, "kiro");
    const grokFallback = join(binDir, "grok-cli");
    writeFileSync(kiroFallback, "#!/bin/sh\necho kiro\n");
    writeFileSync(grokFallback, "#!/bin/sh\necho grok\n");
    chmodSync(kiroFallback, 0o755);
    chmodSync(grokFallback, 0o755);

    const detectedWithAlts = detectWorkerAgents({ pathEnv: binDir, platform: "darwin" });
    const kiro = detectedWithAlts.find((a) => a.id === "kiro");
    expect(kiro?.installed).toBe(true);
    expect(kiro?.resolvedPath).toBe(kiroFallback);
    const grok = detectedWithAlts.find((a) => a.id === "grok");
    expect(grok?.installed).toBe(true);
    expect(grok?.resolvedPath).toBe(grokFallback);
  });

  test("parseCommandArgv and buildAgentCommand split quoted args safely without shell", () => {
    expect(parseCommandArgv(`python3 -c "print('hello world')" --flag 'a b'`)).toEqual([
      "python3",
      "-c",
      "print('hello world')",
      "--flag",
      "a b",
    ]);

    expect(
      buildAgentCommand("custom", {
        customCommand: `node -e "console.log(1)"`,
        prompt: "run checks",
      }),
    ).toEqual(["node", "-e", "console.log(1)", "run checks"]);

    expect(
      buildAgentCommand("codex", {
        prompt: "fix bug",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["codex", "--no-daemon", "fix bug"]);

    expect(
      buildAgentCommand("agy", {
        prompt: "implement task",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["agy", "--prompt-interactive", "implement task"]);

    expect(
      buildAgentCommand("agy", {
        prompt: "",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["agy"]);

    expect(
      buildAgentCommand("agy", {
        prompt: "fix bug",
        model: "gemini-4-neon-high",
        autoApprove: true,
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual([
      "agy",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-4-neon-high",
      "--prompt-interactive",
      "fix bug",
    ]);

    expect(
      buildAgentCommand("opencode", {
        prompt: "build feature",
        model: "anthropic/claude-sonnet-4-6",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["opencode", "--model", "anthropic/claude-sonnet-4-6", "build feature"]);

    expect(
      buildAgentCommand("kiro", {
        prompt: "review spec",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["kiro-cli", "chat", "review spec"]);

    expect(
      buildAgentCommand("pi", {
        prompt: "fix tests",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["pi", "fix tests"]);

    expect(
      buildAgentCommand("grok", {
        prompt: "debug issue",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["grok", "debug issue"]);

    expect(
      buildAgentCommand("devin", {
        prompt: "refactor module",
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["devin", "refactor module"]);

    expect(
      buildAgentCommand("claude", {
        prompt: "ship it",
        model: "claude-sonnet-4-6",
        autoApprove: true,
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual([
      "claude",
      "--dangerously-skip-permissions",
      "--model",
      "claude-sonnet-4-6",
      "ship it",
    ]);

    expect(
      buildAgentCommand("codex", {
        prompt: "refactor",
        model: "gpt-5.4",
        autoApprove: true,
        pathLookup: { pathEnv: "", platform: "darwin" },
      }),
    ).toEqual(["codex", "--no-daemon", "--full-auto", "--model", "gpt-5.4", "refactor"]);

    expect(
      parseAgyModelsOutput(
        [
          "Fetching available models...",
          "gemini-4-neon-high\tGemini 4 Neon (High)",
          "claude-sonnet-4-6\tClaude Sonnet 4.6",
          "invalid line without tab",
        ].join("\n"),
      ),
    ).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    ]);
  });

  test("isGitRepo, createWorkerWorktree, getGitDiffSummary, and removeWorkerWorktree lifecycle", () => {
    const root = makeTemp("knowns-wt-");
    const nonGit = join(root, "plain-folder");
    mkdirSync(nonGit, { recursive: true });
    expect(isGitRepo(nonGit)).toBe(false);
    expect(getGitRepoRoot(nonGit)).toBeNull();
    expect(getGitDiffSummary(nonGit)).toBeUndefined();

    const repo = initTempGitRepo(root);
    expect(isGitRepo(repo)).toBe(true);
    expect(getGitRepoRoot(repo)).toBeTruthy();

    const wtBase = join(root, "worktrees");
    const wt = createWorkerWorktree({
      repoRoot: repo,
      projectId: "proj-alpha",
      taskId: "KN-QFT1ZD",
      worktreeBaseDir: wtBase,
    });
    expect(wt.isWorktree).toBe(true);
    expect(wt.branch).toMatch(/^knowns\/worker-kn-qft1zd-[0-9a-f]{6}$/);
    expect(existsSync(wt.cwd)).toBe(true);
    expect(isGitRepo(wt.cwd)).toBe(true);

    // Clean worktree diff summary
    const cleanSummary = getGitDiffSummary(wt.cwd);
    expect(cleanSummary).toEqual({
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      changedFiles: [],
    });

    // Modify existing file, delete one, add untracked file
    writeFileSync(join(wt.cwd, "README.md"), "# Test Repo\nline 2 modified\nline 3\nline 4\n");
    rmSync(join(wt.cwd, "keep.txt"));
    writeFileSync(join(wt.cwd, "new-file.ts"), "export const a = 1;\nexport const b = 2;\n");

    const dirtySummary = getGitDiffSummary(wt.cwd);
    expect(dirtySummary).toBeDefined();
    expect(dirtySummary?.filesChanged).toBe(3);
    expect((dirtySummary?.insertions ?? 0) >= 4).toBe(true);
    expect((dirtySummary?.deletions ?? 0) >= 2).toBe(true);
    expect(dirtySummary?.changedFiles.map((f) => f.path).sort()).toEqual([
      "README.md",
      "keep.txt",
      "new-file.ts",
    ]);

    // Refuse removing dirty worktree when force is false
    expect(() =>
      removeWorkerWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.cwd,
        branch: wt.branch,
        force: false,
      }),
    ).toThrow(WorkerError);

    try {
      removeWorkerWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.cwd,
        branch: wt.branch,
      });
    } catch (e) {
      expect((e as WorkerError).code).toBe("WORKTREE_DIRTY");
      expect((e as WorkerError).statusCode).toBe(409);
    }

    // Force remove succeeds and cleans up branch
    const removed = removeWorkerWorktree({
      repoRoot: wt.repoRoot,
      worktreePath: wt.cwd,
      branch: wt.branch,
      force: true,
    });
    expect(removed.removed).toBe(true);
    expect(removed.branchDeleted).toBe(true);
    expect(existsSync(wt.cwd)).toBe(false);
  });

  test("UserPrefsStore persists workers prefs cleanly alongside hub prefs", () => {
    const root = makeTemp("knowns-prefs-");
    const prefsPath = join(root, "preferences.json");
    const store = new UserPrefsStore(prefsPath);

    // Defaults include starter worker profiles, autoStartOnInProgress = true, and autoStopOnDone = true
    expect(getWorkerPrefs(store.load())).toEqual({
      onboardingCompleted: false,
      defaultExecutionMode: "worktree",
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: [...DEFAULT_WORKER_PROFILES],
    });

    // Save hub prefs first, then merge workers prefs
    store.save({ hub: { pinnedProjectIds: ["p1"], hiddenProjectIds: ["p2"] } });
    const merged = mergeUserPrefs(store.load(), {
      workers: {
        onboardingCompleted: true,
        defaultExecutionMode: "direct",
        defaultAgent: "claude",
        defaultModels: { agy: "gemini-4-neon-high", claude: "claude-sonnet-4-6" },
        autoApprove: true,
        worktreeBaseDir: "/tmp/wt",
      },
    });
    store.save(merged);

    const reloaded = store.load();
    expect(getHubPrefs(reloaded)).toEqual({
      pinnedProjectIds: ["p1"],
      hiddenProjectIds: ["p2"],
    });
    expect(getWorkerPrefs(reloaded)).toEqual({
      onboardingCompleted: true,
      defaultExecutionMode: "direct",
      defaultAgent: "claude",
      defaultModels: { agy: "gemini-4-neon-high", claude: "claude-sonnet-4-6" },
      autoApprove: true,
      worktreeBaseDir: "/tmp/wt",
      autoStartOnInProgress: true,
      autoStopOnDone: true,
      profiles: [...DEFAULT_WORKER_PROFILES],
    });

    // Saving custom profiles normalizes leading "@" and preserves autoStartOnInProgress=false
    const withCustomProfiles = mergeUserPrefs(store.load(), {
      workers: {
        autoStartOnInProgress: false,
        profiles: [
          {
            id: "qa-bot",
            name: "QA Bot",
            assignee: "qa-bot",
            agent: "custom",
            mode: "direct",
            autoApprove: true,
            autoStartOnInProgress: true,
            instructions: "Run full test suite",
            customCommand: "echo qa",
          },
        ],
      },
    });
    store.save(withCustomProfiles);
    const customReloaded = getWorkerPrefs(store.load());
    expect(customReloaded.autoStartOnInProgress).toBe(false);
    expect(customReloaded.profiles).toEqual([
      {
        id: "qa-bot",
        name: "QA Bot",
        assignee: "@qa-bot",
        agent: "custom",
        mode: "direct",
        autoApprove: true,
        autoStartOnInProgress: true,
        instructions: "Run full test suite",
        customCommand: "echo qa",
      },
    ]);

    // Explicitly saving profiles: [] honors empty array (does NOT revert to starter defaults)
    const withEmptyProfiles = mergeUserPrefs(store.load(), {
      workers: { profiles: [] },
    });
    store.save(withEmptyProfiles);
    expect(getWorkerPrefs(store.load()).profiles).toEqual([]);
  });

  test("HerdrCoreRunner lazy startup never spawns daemon on status/list/get and maps states strictly", async () => {
    const root = makeTemp("knowns-hc-lazy-");
    const logFile = join(root, "invocations.log");
    const isWin = process.platform === "win32";
    const fakeBin = join(root, isWin ? "fake-hc.cmd" : "fake-hc");
    writeFileSync(
      fakeBin,
      isWin
        ? `@echo off\r\necho %*>> "${logFile}"\r\nif "%~1"=="--version" (\r\n  echo hc 0.1.20\r\n  exit /b 0\r\n)\r\necho UNEXPECTED DAEMON CALL: %* 1>&2\r\nexit /b 99\r\n`
        : `#!/bin/sh
echo "$@" >> "${logFile}"
if [ "$1" = "--version" ]; then
  echo "hc 0.1.20"
  exit 0
fi
echo "UNEXPECTED DAEMON CALL: $@" >&2
exit 99
`,
    );
    if (!isWin) chmodSync(fakeBin, 0o755);

    const runner = new HerdrCoreRunner({
      binaryPath: fakeBin,
      session: "knowns-lazy-test",
      env: { ...process.env, XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: "" },
      homeDir: root,
    });

    const st = await runner.status();
    expect(st.available).toBe(true);
    expect(st.running).toBe(false);
    expect(st.version).toBe("0.1.20");
    expect(st.pinnedVersion).toBe("0.1.20");
    expect(st.session).toBe("knowns-lazy-test");
    expect(st.activeCount).toBe(0);

    expect(await runner.list()).toEqual([]);
    expect(await runner.get("t1")).toBeNull();

    // Verify ONLY --version was invoked (never server start/status/ls/get)
    const calls = readFileSync(logFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "");
    expect(calls).toEqual(["--version"]);

    // Verify strict knowns.managed=true check and state mapping
    expect(isKnownsManagedTerminal({ labels: { "knowns.managed": "true" } })).toBe(true);
    expect(isKnownsManagedTerminal({ labels: { "knowns.managed": "false" } })).toBe(false);
    expect(isKnownsManagedTerminal({ labels: {} })).toBe(false);

    expect(
      mapTerminalState({
        address: "t1",
        argv: ["claude"],
        cwd: "/tmp",
        state: "live",
        status: { state: "blocked", kind: "permission" },
      }),
    ).toBe("waiting_approval");

    expect(
      mapTerminalState({
        address: "t2",
        argv: ["claude"],
        cwd: "/tmp",
        state: "finished",
        exit_code: 0,
      }),
    ).toBe("done");

    expect(
      mapTerminalState({
        address: "t3",
        argv: ["claude"],
        cwd: "/tmp",
        state: "finished",
        exit_code: 1,
      }),
    ).toBe("error");

    // Intentionally stopped/killed workers (e.g. manual stop or auto-stop on task done) map to "done"
    expect(
      mapTerminalState({
        address: "t4",
        argv: ["claude"],
        cwd: "/tmp",
        state: "finished",
        exit_code: null,
        reason: "killed",
      }),
    ).toBe("done");

    expect(
      mapTerminalState({
        address: "t5",
        argv: ["claude"],
        cwd: "/tmp",
        state: "finished",
        exit_code: null,
        reason: "stopped",
      }),
    ).toBe("done");

    // A live terminal whose agent finished a turn is still interactive ("idle"), not exited ("done")
    expect(
      mapTerminalState({
        address: "t6",
        argv: ["agy"],
        cwd: "/tmp",
        state: "live",
        status: { state: "done" },
      }),
    ).toBe("idle");

    const rec = mapTerminalToWorkerRecord(
      {
        address: "t7",
        argv: ["claude", "fix"],
        cwd: "/tmp/wt",
        state: "live",
        labels: {
          "knowns.managed": "true",
          "knowns.project": "p1",
          "knowns.task": "KN-1",
          "knowns.agent": "claude",
          "knowns.mode": "worktree",
          "knowns.branch": "knowns/worker-kn-1-abc123",
        },
        created_ms: 1_700_000_000_000,
        turn: 2,
      },
      "knowns-v0.1.20",
    );
    expect(rec.attachCommand).toBe("HC_SESSION=knowns-v0.1.20 hc attach t7");
    expect(rec.mode).toBe("worktree");
    expect(rec.branch).toBe("knowns/worker-kn-1-abc123");
    expect(rec.taskId).toBe("KN-1");
  });
});

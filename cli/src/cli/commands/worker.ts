// `knowns worker`: launch and manage local CLI agent workers sharing the same `herdr-core`
// session (`knowns-v0.1.20`) as Knowns Desktop App.
import { join } from "node:path";
import { createStorage } from "../../storage/adapters.ts";
import { UserPrefsStore } from "../../storage/stores/user-prefs-store.ts";
import {
  computeWorkerCounts,
  detectWorkerAgents,
  filterAndSortWorkers,
  getWorkerDetail,
  HerdrCoreRunner,
  loadWorkerPreferences,
  type PathLookupOptions,
  removeProjectWorker,
  startProjectWorker,
  type WorkerRecord,
  type WorkerRunner,
} from "../../workers/index.ts";
import { exactArgs, minimumNArgs, noArgs } from "../core/args.ts";
import { type CommandContext, defineCommand } from "../core/define.ts";
import { SilentExit } from "../core/exit.ts";
import { splitCSV } from "../core/helpers.ts";
import {
  renderError,
  renderHint,
  renderSuccess,
  renderWarning,
  StyleBold,
  StyleDim,
  StyleError,
  StyleID,
  StyleInfo,
  StyleSuccess,
  StyleWarning,
} from "../core/plainoutput.ts";

let runnerFactoryOverride: ((ctx: CommandContext) => WorkerRunner) | undefined;

/** Test seam for injecting a mock WorkerRunner into `knowns worker` CLI subcommands. */
export function setWorkerCliRunnerFactory(
  factory: ((ctx: CommandContext) => WorkerRunner) | undefined,
): void {
  runnerFactoryOverride = factory;
}

function createRunner(ctx: CommandContext): WorkerRunner {
  if (runnerFactoryOverride) return runnerFactoryOverride(ctx);
  return new HerdrCoreRunner({
    env: ctx.env,
    homeDir: ctx.env.HOME,
  });
}

function createPrefsStore(ctx: CommandContext): UserPrefsStore {
  return ctx.env.HOME
    ? new UserPrefsStore(join(ctx.env.HOME, ".knowns", "preferences.json"))
    : new UserPrefsStore();
}

function pathLookupFor(ctx: CommandContext): PathLookupOptions {
  if (ctx.env.PATH !== undefined && ctx.env.PATH !== process.env.PATH) {
    return { pathEnv: ctx.env.PATH, pathExtEnv: ctx.env.PATHEXT };
  }
  return {};
}

async function withRunner<T>(
  ctx: CommandContext,
  fn: (runner: WorkerRunner) => Promise<T>,
): Promise<T> {
  const runner = createRunner(ctx);
  try {
    return await fn(runner);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (ctx.json) {
      ctx.printJSON({ error: msg });
    } else if (ctx.plain) {
      ctx.printErr(`error: ${msg}\n`);
    } else {
      ctx.printErr(`${renderError(msg)}\n`);
    }
    throw new SilentExit(1);
  } finally {
    // HerdrCoreRunner.close() only releases local PTY/event handles, never stops the daemon.
    runner.close();
  }
}

function styleWorkerState(state: WorkerRecord["state"]): string {
  switch (state) {
    case "running":
      return StyleInfo.render(state);
    case "waiting_approval":
      return StyleWarning.render(state);
    case "done":
      return StyleSuccess.render(state);
    case "error":
      return StyleError.render(state);
    case "idle":
      return StyleDim.render(state);
  }
}

const statusCmd = defineCommand({
  use: "status",
  short: "Show local worker runner status and saved preferences",
  args: noArgs,
  async run(ctx) {
    await withRunner(ctx, async (runner) => {
      const status = await runner.status();
      const preferences = loadWorkerPreferences(createPrefsStore(ctx));
      const payload = { ...status, preferences };

      if (ctx.json) {
        ctx.printJSON(payload);
        return;
      }

      if (ctx.plain) {
        ctx.print(
          `available=${status.available}\trunning=${status.running}\tsession=${status.session}\tactive=${status.activeCount}\tversion=${status.version ?? "none"}\tdefaultMode=${preferences.defaultExecutionMode}\tdefaultAgent=${preferences.defaultAgent ?? ""}\n`,
        );
        return;
      }

      ctx.print(`${StyleBold.render("Worker Runner Status")}\n`);
      ctx.print(
        `  Available: ${status.available ? StyleSuccess.render("yes") : StyleError.render("no")}\n`,
      );
      ctx.print(
        `  Daemon:    ${status.running ? StyleSuccess.render("running") : StyleDim.render("stopped (lazy)")}\n`,
      );
      ctx.print(`  Session:   ${StyleID.render(status.session)}\n`);
      ctx.print(
        `  Version:   ${status.version ?? "unknown"} ${StyleDim.render(`(pinned ${status.pinnedVersion})`)}\n`,
      );
      if (status.binaryPath) ctx.print(`  Binary:    ${StyleDim.render(status.binaryPath)}\n`);
      ctx.print(`  Active:    ${status.activeCount}\n`);
      ctx.print(
        `  Prefs:     mode=${preferences.defaultExecutionMode}` +
          `${preferences.defaultAgent ? ` agent=${preferences.defaultAgent}` : ""}` +
          `${preferences.autoApprove ? " autoApprove=true" : ""}\n`,
      );
    });
  },
});

const agentsCmd = defineCommand({
  use: "agents",
  short: "List detected CLI coding agents and supported models",
  args: noArgs,
  async run(ctx) {
    const agents = detectWorkerAgents(pathLookupFor(ctx));

    if (ctx.json) {
      ctx.printJSON({ agents });
      return;
    }

    if (ctx.plain) {
      for (const a of agents) {
        const models = (a.models ?? []).map((m) => m.id).join(",");
        ctx.print(
          `${a.id}\t${a.installed ? "installed" : "missing"}\t${a.resolvedPath ?? ""}\tautoApprove=${Boolean(a.supportsAutoApprove)}\t${models}\n`,
        );
      }
      return;
    }

    ctx.print(`${StyleBold.render("Worker Agents")}\n`);
    for (const a of agents) {
      const badge = a.installed ? StyleSuccess.render("installed") : StyleDim.render("missing");
      const auto = a.supportsAutoApprove ? StyleDim.render(" [auto-approve]") : "";
      ctx.print(`  ${StyleID.render(a.id)} (${a.name}) — ${badge}${auto}\n`);
      if (a.resolvedPath) ctx.print(`    Path:   ${StyleDim.render(a.resolvedPath)}\n`);
      if (a.models && a.models.length > 0) {
        ctx.print(`    Models: ${a.models.map((m) => m.id).join(", ")}\n`);
      }
    }
  },
});

const listCmd = defineCommand({
  use: "list",
  short: "List Knowns-managed local workers",
  args: noArgs,
  flags: [
    {
      type: "bool",
      name: "active",
      usage: "Show only live (active) workers",
      default: false,
    },
    {
      type: "string",
      name: "project",
      usage: "Filter by project ID",
      default: "",
    },
    {
      type: "string",
      name: "task",
      usage: "Filter by task ID",
      default: "",
    },
    {
      type: "string",
      name: "state",
      usage: "Filter by comma-separated states (running,waiting_approval,idle,done,error)",
      default: "",
    },
  ],
  async run(ctx) {
    const includeFinished = !ctx.flags.bool("active");
    const projectId = ctx.flags.string("project").trim();
    const taskId = ctx.flags.string("task").trim();
    const stateParts = splitCSV(ctx.flags.string("state")).map((s) => s.toLowerCase());
    const states = stateParts.length > 0 ? new Set(stateParts) : undefined;

    await withRunner(ctx, async (runner) => {
      const all = await runner.list({ includeFinished });
      const workers = filterAndSortWorkers(all, {
        includeFinished,
        projectId,
        taskId,
        states,
      });
      const counts = computeWorkerCounts(workers);

      if (ctx.json) {
        ctx.printJSON({ workers, counts });
        return;
      }

      if (ctx.plain) {
        if (workers.length === 0) {
          ctx.print("none\n");
          return;
        }
        for (const w of workers) {
          ctx.print(
            `${w.id}\t${w.state}\t${w.agent}\t${w.mode}\t${w.projectId}\t${w.taskId ?? ""}\t${w.cwd}\n`,
          );
        }
        return;
      }

      if (workers.length === 0) {
        ctx.print(`${StyleDim.render("No workers found.")}\n`);
        return;
      }

      ctx.print(
        `${StyleBold.render(`Workers (${counts.total})`)} ` +
          `${StyleDim.render(`running=${counts.running} approval=${counts.waitingApproval} done=${counts.done} error=${counts.error}`)}\n`,
      );
      for (const w of workers) {
        const taskPart = w.taskId ? ` task=${StyleID.render(w.taskId)}` : "";
        const branchPart = w.branch ? ` branch=${StyleDim.render(w.branch)}` : "";
        ctx.print(
          `  ${StyleID.render(w.id)} [${styleWorkerState(w.state)}] ${w.agent} (${w.mode}) project=${w.projectId}${taskPart}${branchPart}\n`,
        );
      }
    });
  },
});

const startCmd = defineCommand({
  use: "start",
  short: "Launch a local CLI agent worker for the current project",
  args: noArgs,
  flags: [
    { type: "string", name: "task", usage: "Task ID to work on", default: "" },
    { type: "string", name: "spec", usage: "Spec doc path to reference", default: "" },
    {
      type: "string",
      name: "agent",
      usage: "Agent to launch (claude|codex|agy|custom)",
      default: "",
    },
    { type: "string", name: "model", usage: "Model ID override", default: "" },
    { type: "string", name: "mode", usage: "Execution mode (worktree|direct)", default: "" },
    {
      type: "bool",
      name: "auto-approve",
      usage: "Enable unattended tool permission auto-approval",
      default: false,
    },
    {
      type: "bool",
      name: "no-assign",
      usage: "Do not auto-assign the linked task to the launched worker",
      default: false,
    },
    {
      type: "string",
      name: "prompt",
      usage: "Additional instructions for the worker",
      default: "",
    },
    {
      type: "string",
      name: "custom-command",
      usage: "Command to run when --agent custom is selected",
      default: "",
    },
  ],
  async run(ctx) {
    const store = await ctx.getStore();
    const storage = createStorage(store);
    const taskId = ctx.flags.string("task").trim() || undefined;
    const specPath = ctx.flags.string("spec").trim() || undefined;
    const agent = ctx.flags.string("agent").trim() || undefined;
    const model = ctx.flags.string("model").trim() || undefined;
    const mode = ctx.flags.string("mode").trim() || undefined;
    const autoApprove = ctx.flags.changed("auto-approve")
      ? ctx.flags.bool("auto-approve")
      : undefined;
    const assignTask = !ctx.flags.bool("no-assign");
    const prompt = ctx.flags.string("prompt") || undefined;
    const customCommand = ctx.flags.string("custom-command").trim() || undefined;

    await withRunner(ctx, async (runner) => {
      const result = await startProjectWorker({
        runner,
        storage,
        agent,
        taskId,
        specPath,
        prompt,
        model,
        mode,
        autoApprove,
        assignTask,
        customCommand,
        prefsStore: createPrefsStore(ctx),
        pathLookup: pathLookupFor(ctx),
      });

      if (ctx.json) {
        ctx.printJSON(result);
        return;
      }

      if (ctx.plain) {
        const assigned = result.taskAssignment?.assigned
          ? `${result.taskAssignment.assignee ?? ""}:${result.taskAssignment.status ?? ""}`
          : "";
        ctx.print(
          `${result.worker.id}\t${result.worker.agent}\t${result.worker.mode}\t${result.worker.cwd}\t${assigned}\n`,
        );
        return;
      }

      ctx.print(
        `${renderSuccess(`Started worker ${StyleID.render(result.worker.id)} (${result.worker.agent}, ${result.worker.mode})`)}\n`,
      );
      ctx.print(`  CWD:    ${StyleDim.render(result.worker.cwd)}\n`);
      if (result.worker.branch) {
        ctx.print(`  Branch: ${StyleDim.render(result.worker.branch)}\n`);
      }
      if (result.worktreeFallback) {
        ctx.print(
          `${renderWarning("Project is not a git repository; fell back to direct mode.")}\n`,
        );
      }
      if (result.taskAssignment?.assigned) {
        ctx.print(
          `  Task:   assigned ${StyleID.render(taskId ?? "")} to ${result.taskAssignment.assignee}` +
            ` (${result.taskAssignment.previousStatus} -> ${result.taskAssignment.status})\n`,
        );
      }
      ctx.print(`${renderHint(`Attach: ${result.worker.attachCommand}`)}\n`);
    });
  },
});

const getCmd = defineCommand({
  use: "get <id>",
  short: "Show worker metadata, git diff summary, and recent output",
  args: exactArgs(1),
  flags: [
    {
      type: "int",
      name: "lines",
      usage: "Number of recent terminal lines to include",
      default: 200,
    },
  ],
  async run(ctx) {
    const id = (ctx.args[0] ?? "").trim();
    const lines = ctx.flags.int("lines");

    await withRunner(ctx, async (runner) => {
      const detail = await getWorkerDetail(runner, id, lines);

      if (ctx.json) {
        ctx.printJSON(detail);
        return;
      }

      const { worker, output, diffSummary } = detail;
      if (ctx.plain) {
        ctx.print(
          `id=${worker.id}\tstate=${worker.state}\tagent=${worker.agent}\tmode=${worker.mode}\tproject=${worker.projectId}\ttask=${worker.taskId ?? ""}\tcwd=${worker.cwd}\n`,
        );
        if (diffSummary) {
          ctx.print(
            `diff\tfiles=${diffSummary.filesChanged}\t+${diffSummary.insertions}\t-${diffSummary.deletions}\n`,
          );
        }
        if (output !== "") ctx.print(`${output}${output.endsWith("\n") ? "" : "\n"}`);
        return;
      }

      ctx.print(`${StyleBold.render(`Worker ${worker.id}`)} [${styleWorkerState(worker.state)}]\n`);
      ctx.print(`  Agent:   ${worker.agent}${worker.model ? ` (${worker.model})` : ""}\n`);
      ctx.print(`  Mode:    ${worker.mode}\n`);
      ctx.print(
        `  Project: ${worker.projectId}${worker.projectName ? ` (${worker.projectName})` : ""}\n`,
      );
      if (worker.taskId) ctx.print(`  Task:    ${StyleID.render(worker.taskId)}\n`);
      if (worker.specPath) ctx.print(`  Spec:    ${worker.specPath}\n`);
      if (worker.branch) ctx.print(`  Branch:  ${worker.branch}\n`);
      ctx.print(`  CWD:     ${StyleDim.render(worker.cwd)}\n`);
      ctx.print(`  Attach:  ${StyleDim.render(worker.attachCommand)}\n`);
      if (diffSummary) {
        ctx.print(
          `  Diff:    ${diffSummary.filesChanged} file(s), +${diffSummary.insertions}/-${diffSummary.deletions}\n`,
        );
      }
      if (output !== "") {
        ctx.print(`\n${StyleBold.render("Output")}\n${output}${output.endsWith("\n") ? "" : "\n"}`);
      }
    });
  },
});

const readCmd = defineCommand({
  use: "read <id>",
  short: "Read recent output from a worker",
  args: exactArgs(1),
  flags: [
    {
      type: "int",
      name: "lines",
      usage: "Number of recent terminal lines to read",
      default: 200,
    },
  ],
  async run(ctx) {
    const id = (ctx.args[0] ?? "").trim();
    const lines = ctx.flags.int("lines");

    await withRunner(ctx, async (runner) => {
      const result = await runner.read(id, lines);

      if (ctx.json) {
        ctx.printJSON(result);
        return;
      }

      if (result.text !== "") {
        ctx.print(`${result.text}${result.text.endsWith("\n") ? "" : "\n"}`);
      }
    });
  },
});

const sendCmd = defineCommand({
  use: "send <id> <text>",
  short: "Send a steering message or reply to a live worker",
  args: minimumNArgs(2),
  async run(ctx) {
    const id = (ctx.args[0] ?? "").trim();
    const text = ctx.args.slice(1).join(" ");

    await withRunner(ctx, async (runner) => {
      const result = await runner.send(id, text);

      if (ctx.json) {
        ctx.printJSON({ ok: true, workerId: id, ...result });
        return;
      }

      if (ctx.plain) {
        ctx.print(`sent\t${id}\tturn=${result.turn}\n`);
        return;
      }

      ctx.print(
        `${renderSuccess(`Sent message to ${StyleID.render(id)} (turn ${result.turn})`)}\n`,
      );
    });
  },
});

const keysCmd = defineCommand({
  use: "keys <id> <key...>",
  short: "Send raw key inputs (e.g. enter, esc, ctrl+c) to a live worker",
  args: minimumNArgs(2),
  async run(ctx) {
    const id = (ctx.args[0] ?? "").trim();
    const keys = ctx.args.slice(1).filter((k) => k.trim() !== "");

    await withRunner(ctx, async (runner) => {
      const result = await runner.keys(id, keys);

      if (ctx.json) {
        ctx.printJSON({ ok: true, workerId: id, keys, ...result });
        return;
      }

      if (ctx.plain) {
        ctx.print(`keys\t${id}\t${keys.join(",")}\tturn=${result.turn}\n`);
        return;
      }

      ctx.print(
        `${renderSuccess(`Sent keys [${keys.join(", ")}] to ${StyleID.render(id)} (turn ${result.turn})`)}\n`,
      );
    });
  },
});

const interruptCmd = defineCommand({
  use: "interrupt <id>",
  short: "Interrupt a live worker (Esc / Ctrl+C)",
  args: exactArgs(1),
  async run(ctx) {
    const id = (ctx.args[0] ?? "").trim();

    await withRunner(ctx, async (runner) => {
      const result = await runner.interrupt(id);

      if (ctx.json) {
        ctx.printJSON({ ok: true, workerId: id, ...result });
        return;
      }

      if (ctx.plain) {
        ctx.print(`interrupted\t${id}\t${result.outcome}\t${result.key}\n`);
        return;
      }

      ctx.print(
        `${renderSuccess(`Interrupted ${StyleID.render(id)} (${result.outcome}, key=${result.key})`)}\n`,
      );
    });
  },
});

const stopCmd = defineCommand({
  use: "stop <id>",
  short: "Stop a live worker cleanly",
  args: exactArgs(1),
  async run(ctx) {
    const id = (ctx.args[0] ?? "").trim();

    await withRunner(ctx, async (runner) => {
      const worker = await runner.stop(id);

      if (ctx.json) {
        ctx.printJSON({ worker });
        return;
      }

      if (ctx.plain) {
        ctx.print(`stopped\t${worker.id}\t${worker.state}\n`);
        return;
      }

      ctx.print(
        `${renderSuccess(`Stopped worker ${StyleID.render(worker.id)} (${worker.state})`)}\n`,
      );
    });
  },
});

const removeCmd = defineCommand({
  use: "remove <id>",
  short: "Remove a finished worker and optionally its git worktree",
  args: exactArgs(1),
  flags: [
    {
      type: "bool",
      name: "remove-worktree",
      usage: "Also remove the worker's git worktree and branch",
      default: false,
    },
    {
      type: "bool",
      name: "force",
      usage: "Stop a running worker and/or force-remove a dirty worktree",
      default: false,
    },
  ],
  async run(ctx) {
    const id = (ctx.args[0] ?? "").trim();
    const removeWorktree = ctx.flags.bool("remove-worktree");
    const force = ctx.flags.bool("force");

    await withRunner(ctx, async (runner) => {
      const result = await removeProjectWorker(runner, id, { removeWorktree, force });

      if (ctx.json) {
        ctx.printJSON(result);
        return;
      }

      if (ctx.plain) {
        ctx.print(`removed\t${id}\tworktreeRemoved=${result.worktreeRemoved}\n`);
        return;
      }

      const wtNote = result.worktreeRemoved ? " and its worktree" : "";
      ctx.print(`${renderSuccess(`Removed worker ${StyleID.render(id)}${wtNote}`)}\n`);
    });
  },
});

export default defineCommand({
  use: "worker",
  short: "Launch and manage local CLI agent workers (shared with Desktop App)",
  long:
    "Launch, inspect, read, steer, interrupt, stop, and remove local CLI agent workers.\n" +
    "Shares the same `herdr-core` session (`knowns-v0.1.20`) with Knowns Desktop App and\n" +
    "automatically assigns linked tasks to the launched worker agent.",
  hidden: true,
  subcommands: [
    statusCmd,
    agentsCmd,
    listCmd,
    startCmd,
    getCmd,
    readCmd,
    sendCmd,
    keysCmd,
    interruptCmd,
    stopCmd,
    removeCmd,
  ],
});

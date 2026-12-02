// `knowns worktree`: knowledge of git worktrees that share their main checkout's knowledge root
// (@doc/specs/2026-12-01/worktree-shared-knowledge FR-7). TS-only; not in the 0.34.1 manifest.
import { noArgs } from "../core/args.ts";
import { type CommandContext, defineCommand } from "../core/define.ts";
import { SilentExit } from "../core/exit.ts";

const adoptCmd = defineCommand({
  use: "adopt",
  short: "Copy a worktree's own tasks, time entries and memories into the shared project",
  long: `A git worktree uses its main checkout's knowledge. Tasks, time entries and
memories that were recorded in the worktree's own .knowns/ before that (or
while sharing was turned off) are no longer read.

adopt copies them into the shared project through the normal stores, keeping
every ID and recording each task's history as a creation. Files git tracks in
the worktree are checked-out copies and are left alone. If any task ID already
exists in the shared project the whole run is refused and nothing is copied.

The worktree's own .knowns/ is never modified or deleted; remove it yourself
once you no longer need it.`,
  args: noArgs,
  flags: [
    {
      type: "bool",
      name: "dry-run",
      usage: "Show what would be copied without copying anything",
      default: false,
    },
  ],
  async run(ctx) {
    await runAdopt(ctx);
  },
});

async function runAdopt(ctx: CommandContext): Promise<void> {
  const { locateProject } = await import("../../storage/core/project-location.ts");
  const { planAdoption, adopt, AdoptRefusedError } = await import("../../domain/worktree/index.ts");
  const dryRun = ctx.flags.bool("dry-run");

  let plan: ReturnType<typeof planAdoption>;
  let loc: ReturnType<typeof locateProject>;
  try {
    loc = locateProject(ctx.cwd);
    plan = planAdoption(loc);
  } catch (e) {
    ctx.printErr(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    throw new SilentExit(1);
  }

  const lines: string[] = [];
  const list = (label: string, ids: string[]) => {
    if (ids.length > 0) lines.push(`  ${label}: ${ids.join(", ")}`);
  };
  list(
    "tasks",
    plan.tasks.map((t) => t.id),
  );
  if (plan.timeEntries.length > 0) lines.push(`  time entries: ${plan.timeEntries.length}`);
  list(
    "memories",
    plan.memories.map((m) => m.id),
  );

  if (plan.collisions.length > 0) {
    ctx.printErr(
      `Error: refusing to adopt: the shared project ${plan.sharedRoot} already has task ${plan.collisions.length === 1 ? "id" : "ids"} ${plan.collisions.join(", ")}; nothing was copied.\n`,
    );
    throw new SilentExit(1);
  }
  if (lines.length === 0) {
    ctx.print(
      `Nothing to adopt: ${plan.ownKnowns} holds no tasks, time entries or memories missing from ${plan.sharedRoot}.\n`,
    );
    for (const s of plan.skipped) ctx.print(`Skipped: ${s}\n`);
    return;
  }

  if (dryRun) {
    ctx.print(`Would copy from ${plan.ownKnowns} into ${plan.sharedRoot}:\n${lines.join("\n")}\n`);
    for (const s of plan.skipped) ctx.print(`Skipped: ${s}\n`);
    ctx.print("Dry run: nothing was copied.\n");
    return;
  }

  let result: Awaited<ReturnType<typeof adopt>>;
  try {
    result = await adopt(loc, plan);
  } catch (e) {
    if (e instanceof AdoptRefusedError) {
      ctx.printErr(`Error: ${e.message}\n`);
      throw new SilentExit(1);
    }
    throw e;
  }
  ctx.print(`Copied from ${plan.ownKnowns} into ${plan.sharedRoot}:\n`);
  if (result.tasks.length > 0) ctx.print(`  tasks: ${result.tasks.join(", ")}\n`);
  if (result.timeEntries > 0) ctx.print(`  time entries: ${result.timeEntries}\n`);
  if (result.memories.length > 0) ctx.print(`  memories: ${result.memories.join(", ")}\n`);
  for (const s of plan.skipped) ctx.print(`Skipped: ${s}\n`);
  ctx.print(`${plan.ownKnowns} was left untouched; remove it once you no longer need it.\n`);
  if (result.failed.length > 0) {
    for (const f of result.failed) ctx.printErr(`Error: could not copy ${f}\n`);
    throw new SilentExit(1);
  }
}

export default defineCommand({
  use: "worktree",
  short: "Manage knowledge of git worktrees that share the main checkout's project",
  subcommands: [adoptCmd],
});

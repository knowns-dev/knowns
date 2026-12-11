// `knowns clean`: safely preview or remove legacy Qdrant/local-model caches, orphaned history
// temp files, and legacy per-entity lock files left behind by older Knowns versions.
import { noArgs } from "../core/args.ts";
import { defineCommand } from "../core/define.ts";
import { getStore } from "../core/helpers.ts";
import { renderCmd, renderHint, renderSuccess, StyleBold, StyleDim } from "../core/plainoutput.ts";

export default defineCommand({
  use: "clean",
  short: "Clean up legacy Qdrant/model caches and orphaned lock or temp files",
  long:
    "Preview or remove legacy artifacts left behind by older Knowns versions:\n" +
    "  - Managed Qdrant runtime & vector data (~/.knowns/runtime/qdrant)\n" +
    "  - Legacy local ONNX/HuggingFace embedding models (~/.knowns/models)\n" +
    "  - Legacy semantic indexing queues (~/.knowns/runtime/semantic-requests)\n" +
    "  - Retired reconcile-qdrant queue jobs and orphaned runtime queue .tmp/.lock files (~/.knowns/runtime/queues)\n" +
    "  - Unbounded per-entity lock files (.knowns/history/locks/*.lock, ~/.knowns/.search/locks/memories/)\n" +
    "  - Orphaned history state .tmp files and .qdrant-initialized markers\n\n" +
    "Runs in dry-run preview mode by default. Pass --apply to delete the detected files.\n" +
    "Active tasks, docs, memories, decisions, and system Ollama installations are never touched.",
  hidden: true,
  args: noArgs,
  flags: [
    {
      type: "bool",
      name: "apply",
      shorthand: "y",
      usage: "Delete detected legacy junk (default is dry-run preview)",
      default: false,
    },
    {
      type: "bool",
      name: "all",
      usage: "Scan and clean all Knowns projects registered on this machine",
      default: false,
    },
    {
      type: "bool",
      name: "project-only",
      usage: "Clean only project-level lock/temp/marker files (skip global ~/.knowns caches)",
      default: false,
    },
  ],
  async run(ctx) {
    const apply = ctx.flags.bool("apply");
    const all = ctx.flags.bool("all");
    const projectOnly = ctx.flags.bool("project-only");

    const { discoverRegisteredStoreRoots, formatBytes, runLegacyCleanup } = await import(
      "../../domain/cleanup/legacy-cleanup.ts"
    );

    const storeRoots: string[] = [];
    const currentStore = await getStore(ctx.cmd);
    if (currentStore) {
      storeRoots.push(currentStore.root);
    }
    if (all) {
      for (const root of discoverRegisteredStoreRoots()) {
        if (!storeRoots.includes(root)) storeRoots.push(root);
      }
    }

    const report = runLegacyCleanup({
      projectStoreRoots: storeRoots,
      projectOnly,
      apply,
    });

    if (ctx.json) {
      ctx.printJSON(report);
      return;
    }

    if (ctx.plain) {
      for (const item of report.items) {
        const status = apply ? (item.removed ? "removed" : "skipped") : "would-remove";
        ctx.print(`${status}\t${item.kind}\t${item.files}\t${item.bytes}\t${item.path}\n`);
      }
      if (report.items.length === 0) {
        ctx.print("clean\t0\t0\n");
      }
      return;
    }

    if (report.items.length === 0) {
      ctx.print(
        `${renderSuccess("Already clean — no legacy Qdrant, model, or lock junk found.")}\n`,
      );
      for (const hint of report.hints) {
        ctx.print(`${renderHint(hint)}\n`);
      }
      return;
    }

    const heading = apply
      ? `Cleaned ${report.freedFiles} file(s), reclaimed ${formatBytes(report.freedBytes)}:`
      : `Found ${report.totalFiles} legacy file(s) (${formatBytes(report.totalBytes)}) to clean:`;
    ctx.print(`${StyleBold.render(heading)}\n\n`);

    for (const item of report.items) {
      const marker = apply ? (item.removed ? "✓" : "–") : "•";
      ctx.print(
        `  ${marker} ${item.label} ${StyleDim.render(`(${item.files} file(s), ${formatBytes(item.bytes)})`)}\n`,
      );
      ctx.print(`    ${StyleDim.render(item.path)}\n`);
    }

    if (report.hints.length > 0) {
      ctx.print("\n");
      for (const hint of report.hints) {
        ctx.print(`${renderHint(hint)}\n`);
      }
    }

    if (!apply) {
      ctx.print("\n");
      const cmd = all ? "knowns clean --all --apply" : "knowns clean --apply";
      ctx.print(`${renderHint(`Dry-run only. Run ${renderCmd(cmd)} to delete these files.`)}\n`);
    }
  },
});

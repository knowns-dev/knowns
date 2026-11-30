// `knowns resolve <semantic-ref>` (internal/cli/resolve.go).
import {
  isStructural,
  type SemanticResolution,
  type StructuralResult,
} from "../../models/index.ts";
import { exactArgs } from "../core/args.ts";
import { defineCommand } from "../core/define.ts";
import { getStoreErr, splitCSV } from "../core/helpers.ts";
import {
  plainResolution,
  plainStructuralResult,
  prettyResolution,
  prettyStructuralResult,
} from "./resolve-support.ts";

export default defineCommand({
  use: "resolve <semantic-ref>",
  short: "Resolve a semantic reference",
  args: exactArgs(1),
  flags: [
    {
      type: "string",
      name: "direction",
      usage: "Traversal direction: outbound (default), inbound, or both",
      default: "",
    },
    { type: "int", name: "depth", usage: "Max traversal hops (1-3, default 1)", default: 0 },
    {
      type: "string",
      name: "relation",
      usage: "Filter by relation kinds (comma-separated)",
      default: "",
    },
    {
      type: "string",
      name: "type",
      usage: "Filter result entities by kind (comma-separated)",
      default: "",
    },
  ],
  async run(ctx) {
    const { createStorage } = await import("../../storage/adapters.ts");
    const { resolveRaw, resolveStructural } = await import("./resolve-support.ts");
    const storage = createStorage(await getStoreErr(ctx.cmd));

    const relation = ctx.flags.string("relation");
    const entityType = ctx.flags.string("type");
    const params = {
      direction: ctx.flags.string("direction"),
      depth: ctx.flags.int("depth"),
      ...(relation !== "" && { relationTypes: splitCSVFlag(relation) }),
      ...(entityType !== "" && { entityTypes: splitCSVFlag(entityType) }),
    };
    const ref = ctx.args[0] as string;
    // Go writes straight to the command's stdout: no pager, no --page footer.
    const structural = isStructural(params);
    const result = structural
      ? await resolveStructural(storage, ref, params)
      : await resolveRaw(storage, ref);
    const team = await teamSection(storage.store.root, result, params.depth);
    if (ctx.json) {
      ctx.printJSON(team ? { ...result, team } : result);
      return;
    }
    let out = structural
      ? ctx.plain
        ? plainStructuralResult(result as StructuralResult)
        : prettyStructuralResult(result as StructuralResult)
      : ctx.plain
        ? plainResolution(result as SemanticResolution)
        : prettyResolution(result as SemanticResolution);
    if (team) {
      const { renderTeamSection } = await import("../../team/resolve.ts");
      out += `\n${renderTeamSection(team)}`;
    }
    ctx.print(out);
  },
});

/**
 * The Team section for a ref that resolved to a bound task (TEAM-Y4F2BX). Without a Team link this
 * is one existsSync and returns undefined, so the output is exactly what it was.
 */
async function teamSection(knowledgeRoot: string, result: unknown, depth: number) {
  const { teamLinked } = await import("../../team/seam.ts");
  if (!teamLinked()) return undefined;
  const { resolvedTaskId, teamSectionFor } = await import("../../team/resolve.ts");
  return teamSectionFor(knowledgeRoot, resolvedTaskId(result), depth);
}

/** splitCSVFlag: trimmed non-empty parts (same as the shared splitCSV except for the empty string). */
function splitCSVFlag(s: string): string[] {
  return splitCSV(s);
}

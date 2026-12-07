// The interactive `knowns init` wizard, written against the Prompter seam:
//   1. Project name (required) and Default Task ID prefix (2-8 alphanumerics, blank allowed)
//   2. Git tracking mode, only when a git repository or git itself is available and neither
//      --git-tracked nor --git-ignored was given
//   3. Knowns sections to track in git, skipped when the mode is "none"
//   4. Project instruction files (at least one)
// Semantic search is opt-in (off by default — zero Ollama or Qdrant probes during init).
import { basename } from "node:path";
import type { Env } from "../../domain/setup/env.ts";
import type { GlobalProjectDefaults, InitConfig } from "../../domain/setup/init-config.ts";
import { type GitTracking, gitTrackingDefaults, type Project } from "../../models/config.ts";
import { normalizeTaskIdPrefix } from "../../models/id.ts";
import { semanticGuidance } from "../../storage/stores/embedding-registry-defaults.ts";
import { StyleDim, StyleTitle } from "../core/plainoutput.ts";
import { gitTrackingFromSelectedSections, gitTrackingSelectedSections } from "./git-sections.ts";
import {
  gitTrackingSections,
  instructionPlatformOptions,
  normalizeInstructionPlatforms,
} from "./labels.ts";
import type { Prompter } from "./prompter.ts";

export interface WizardInput {
  cwd: string;
  gitTracked: boolean;
  gitIgnored: boolean;
  gitAvailable: boolean;
  /** isGitRepo(cwd). */
  inGitRepo: boolean;
  existingName: string;
  existingTaskIdPrefix: string;
  existingGitTrackingMode: string;
  existingGitTracking: GitTracking | undefined;
  existingSemanticEnabled: boolean | undefined;
  existingSemanticModel: string;
  existingPlatforms: readonly string[];
  env?: Env;
  /** Where the banner goes (stdout). */
  print: (text: string) => void;
}

const prefixProblem = (s: string): string | undefined => {
  try {
    normalizeTaskIdPrefix(s);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
};

/** runWizard: ask the questions and return the answers. Throws UserAborted on cancel. */
export async function runWizard(prompter: Prompter, input: WizardInput): Promise<InitConfig> {
  const defaultName = input.existingName !== "" ? input.existingName : basename(input.cwd);
  const guidance = semanticGuidance();

  input.print("\n");
  input.print(`${StyleTitle.render("🚀 Knowns Project Setup")}\n`);
  input.print(`${StyleDim.render("   Quick configuration")}\n`);
  input.print("\n");

  // Group 1: name and prefix.
  const name = await prompter.input({
    title: "Project name",
    value: defaultName,
    placeholder: defaultName,
    validate: (s) => (s.trim() === "" ? "project name is required" : undefined),
  });
  const taskIdPrefix = await prompter.input({
    title: "Default Task ID prefix",
    description: "2-8 alphanumeric characters, e.g. KN. Leave blank for legacy IDs.",
    value: input.existingTaskIdPrefix,
    placeholder: input.existingTaskIdPrefix,
    validate: prefixProblem,
  });

  // Group 1b: git tracking mode.
  let gitTrackingMode = "";
  if ((input.inGitRepo || input.gitAvailable) && !input.gitTracked && !input.gitIgnored) {
    gitTrackingMode = await prompter.select({
      title: "Git tracking mode",
      description: "Choose what Knowns data is committed to git.",
      options: [
        { label: "Git Tracked  · tasks, docs, templates", value: "git-tracked" },
        { label: "Git Ignored  · docs, templates only", value: "git-ignored" },
        { label: "None  · manage tracking manually", value: "none" },
      ],
      value: input.existingGitTrackingMode !== "" ? input.existingGitTrackingMode : "git-tracked",
    });
  } else if (input.gitTracked) gitTrackingMode = "git-tracked";
  else if (input.gitIgnored) gitTrackingMode = "git-ignored";

  // Group 2: semantic search, shown only when explicitly pre-enabled from existing/global config.
  let enableSemantic = input.existingSemanticEnabled === true;
  let semanticModel = input.existingSemanticModel;
  if (enableSemantic) {
    enableSemantic = await prompter.confirm({
      title: "Enable Semantic Search",
      description: guidance.description,
      value: enableSemantic,
    });
    if (enableSemantic) {
      semanticModel = await prompter.input({
        title: "Embedding model",
        description: "OpenAI-compatible embedding model name (e.g. text-embedding-3-small).",
        value: semanticModel,
      });
    }
  }

  // Group 3: sections to track, skipped for "none".
  let gitTracking: GitTracking = input.existingGitTracking
    ? { ...input.existingGitTracking }
    : gitTrackingDefaults();
  if (gitTrackingMode !== "none") {
    const preselected = gitTrackingSelectedSections(gitTracking);
    const picked = await prompter.multiselect({
      title: "Knowns sections to track in git",
      description: "Choose sections under .knowns/ that should be committed.",
      options: gitTrackingSections.map((s) => ({
        label: s.label,
        value: s.id,
        selected: preselected.includes(s.id),
      })),
    });
    gitTracking = gitTrackingFromSelectedSections(picked);
  }

  // Group 4: instruction files.
  const platforms = await prompter.multiselect({
    title: "Project instruction files",
    description: "Instruction files for agents that read project files.",
    options: instructionPlatformOptions(normalizeInstructionPlatforms(input.existingPlatforms)),
    validate: (s) => (s.length === 0 ? "select at least one instruction file" : undefined),
  });

  return {
    name,
    taskIdPrefix,
    gitTrackingMode,
    gitTracking,
    enableSemantic,
    semanticModel,
    embeddingSource: "",
    platforms,
    semanticGuidance: guidance,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export type WizardDefaults = Pick<
  WizardInput,
  | "existingName"
  | "existingTaskIdPrefix"
  | "existingGitTrackingMode"
  | "existingGitTracking"
  | "existingSemanticEnabled"
  | "existingSemanticModel"
  | "existingPlatforms"
> & { existingEmbeddingSource: string };

/** Pre-filled answers: global defaults, then existing project config on top of them. */
export function wizardDefaults(
  cwd: string,
  globalDefaults: GlobalProjectDefaults | undefined,
  existing: Project | undefined,
): WizardDefaults {
  let name = basename(cwd);
  let taskIdPrefix = "";
  let gitMode = "";
  let gitTracking: GitTracking | undefined;
  let semanticEnabled: boolean | undefined;
  let semanticModel = "";
  let platforms: string[] = ["claude-code", "agents"];
  let source = "";

  if (globalDefaults) {
    const s = globalDefaults.settings;
    if (globalDefaults.projectName) name = globalDefaults.projectName;
    taskIdPrefix = typeof s.defaultTaskIdPrefix === "string" ? s.defaultTaskIdPrefix : "";
    gitMode = typeof s.gitTrackingMode === "string" ? s.gitTrackingMode : "";
    if (isObj(s.gitTracking)) gitTracking = s.gitTracking as GitTracking;
    if (isObj(s.semanticSearch)) {
      semanticEnabled = s.semanticSearch.enabled === true;
      semanticModel = typeof s.semanticSearch.model === "string" ? s.semanticSearch.model : "";
      if (typeof s.semanticSearch.provider === "string") source = s.semanticSearch.provider;
    }
    if (Array.isArray(s.platforms) && s.platforms.length > 0) {
      platforms = s.platforms.filter((p): p is string => typeof p === "string");
    }
  }
  if (existing) {
    const s = existing.settings;
    name = existing.name;
    taskIdPrefix = s.defaultTaskIdPrefix ?? "";
    gitMode = s.gitTrackingMode ?? "";
    if (s.gitTracking) gitTracking = s.gitTracking;
    if (s.semanticSearch) {
      semanticEnabled = s.semanticSearch.enabled === true;
      semanticModel = s.semanticSearch.model ?? "";
      if (s.semanticSearch.provider) source = s.semanticSearch.provider;
    }
    if (s.platforms && s.platforms.length > 0) platforms = [...s.platforms];
  }
  return {
    existingName: name,
    existingTaskIdPrefix: taskIdPrefix,
    existingGitTrackingMode: gitMode,
    existingGitTracking: gitTracking,
    existingSemanticEnabled: semanticEnabled,
    existingSemanticModel: semanticModel,
    existingPlatforms: platforms,
    existingEmbeddingSource: source,
  };
}

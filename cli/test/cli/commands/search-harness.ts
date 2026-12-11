// Differential harness for search, retrieve, resolve, config, status and quickstart: the same argv
// runs against the Go oracle and the TypeScript CLI in two copies of one fixture project, then
// stdout, stderr, exit code and the resulting .knowns tree are compared.
//
// Built on doc-harness (projects, tree snapshots, timestamp / hash / temp-root normalisation). It
// differs in two ways: both binaries run with KNOWNS_RUNTIME_INLINE=1 (Go would otherwise spawn
// its runtime daemon) and a per-step extra environment, and `home` stays isolated per side.
//
// Normalised, and only because the sides legitimately differ: the oracle reports itself as `dev`
// where the TypeScript CLI reports its package version, the update banner Go adds around runs, and
// whatever doc-harness already rewrites (timestamps, generated ids, hashes, the temp root).
import { join } from "node:path";
import { VERSION } from "../../../src/version.ts";
import { GO_BIN, hasGoBin, normalizeGo, type Result, runTs } from "../oracle.ts";
import {
  makeProject,
  normalize,
  type Project,
  snapshot,
  stripUpdateNotice,
} from "./doc-harness.ts";

export {
  dispose,
  hasGoBin,
  type Project,
  treeContentDiff,
  writeText as writeFixtureText,
} from "./doc-harness.ts";

export interface Step {
  args: string[];
  /** Extra environment for this step, both sides. */
  env?: Record<string, string>;
  /** Run the TS side as a real process (needed when the command reads stdin). */
  stdin?: string;
}

// Only require the legacy Go 0.34.1 oracle when explicitly opted in via KNOWNS_REQUIRE_GO_ORACLE=1.
if (process.env.KNOWNS_REQUIRE_GO_ORACLE === "1" && !hasGoBin) {
  throw new Error(
    "KNOWNS_GO_BIN is not set (or does not exist) and KNOWNS_REQUIRE_GO_ORACLE=1: the differential suites cannot be skipped",
  );
}

const baseEnv = (p: Project, extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: p.home,
  USERPROFILE: p.home,
  NO_UPDATE_CHECK: "1",
  CI: "1",
  KNOWNS_RUNTIME_INLINE: "1",
  ...extra,
});

export function runGo(p: Project, step: Step): Result {
  if (!GO_BIN) throw new Error("KNOWNS_GO_BIN is not set");
  const r = Bun.spawnSync([GO_BIN, ...step.args], {
    cwd: p.dir,
    env: baseEnv(p, step.env),
    stdin: Buffer.from(step.stdin ?? ""),
  });
  return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

export async function runTsStep(p: Project, step: Step): Promise<Result> {
  if (step.stdin !== undefined) {
    const main = join(import.meta.dir, "..", "..", "..", "src", "main.ts");
    const r = Bun.spawnSync(["bun", main, ...step.args], {
      cwd: p.dir,
      env: baseEnv(p, step.env),
      stdin: Buffer.from(step.stdin),
    });
    return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  }
  // The storage layer reads the machine root from process.env.HOME and the runtime queue reads
  // its knobs (KNOWNS_RUNTIME_INLINE, the semantic overrides) from process.env, so the in-process
  // run needs the whole sandbox env there (a real binary gets it from its environment). Without
  // it a queued reindex tries to start a real daemon from the test process.
  const env = baseEnv(p, step.env);
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === "PATH") continue;
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    // configWarning: the real binary tells you when the project config needs `knowns migrate`.
    return await runTs(step.args, { cwd: p.dir, env, configWarning: true });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Go reports `dev`; the TS CLI reports VERSION. Only the places a version is printed. */
export function normalizeVersion(text: string): string {
  return (
    text
      .replace(/("version": ")dev(")/g, `$1${VERSION}$2`)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI styling is part of the output
      .replace(/(Version:(?:\x1b\[m)? )dev$/gm, `$1${VERSION}`)
  );
}

/** A private copy of a fixture (no Go or TS run), for tests of the libraries. */
export function makeFixtureProject(fixture: string, setup?: (dir: string) => void): Project {
  return makeProject(fixture, setup);
}

/** Steps that cannot change anything: `<group> get|list|view|show ...` and help. */
export function isReadOnlyStep(step: Step): boolean {
  if (step.stdin !== undefined) return false;
  if (step.args.includes("--help") || step.args[0] === "help") return true;
  const words = step.args.filter((a) => !a.startsWith("-"));
  return ["get", "list", "view", "show"].includes(words[1] ?? "");
}

/**
 * A Go capture of exit 0 with nothing on stdout or stderr, next to a TS run that printed
 * something, has been seen once on a macOS runner for a 1-byte output (Bun.spawnSync lost it; Go
 * prints "\n" there). For a read-only step that capture is taken again, once. A write step is
 * never run twice, and a second capture that still differs is compared as it is.
 */
export function retryLostCapture(
  step: Step,
  go: Result,
  ts: Result,
  rerun: () => Result,
): { result: Result; retried: boolean } {
  const lost = go.code === 0 && go.stdout === "" && go.stderr === "";
  if (!lost || ts.stdout === "" || !isReadOnlyStep(step)) return { result: go, retried: false };
  return { result: rerun(), retried: true };
}

export interface Compared {
  /** Indexes of the steps whose Go capture was taken a second time (see retryLostCapture). */
  retried: number[];
  go: Result[];
  ts: Result[];
  goTree: Map<string, string>;
  tsTree: Map<string, string>;
  goP: Project;
  tsP: Project;
}

export interface CompareOptions {
  setup?: (dir: string) => void;
  /** Maps the text of each result before comparison (both sides). */
  map?: (text: string) => string;
}

export async function compare(
  fixture: string,
  steps: Step[],
  opts: CompareOptions = {},
): Promise<Compared> {
  const goP = makeProject(fixture, opts.setup);
  const tsP = makeProject(fixture, opts.setup);
  const map = opts.map ?? ((t: string) => t);
  const go: Result[] = [];
  const ts: Result[] = [];
  const retried: number[] = [];
  const goResult = (g: Result): Result => ({
    code: g.code,
    stdout: map(normalize(normalizeVersion(stripUpdateNotice(normalizeGo(g.stdout))), goP)),
    stderr: map(normalize(normalizeVersion(stripUpdateNotice(normalizeGo(g.stderr))), goP)),
  });
  for (const s of steps) {
    let g = goResult(runGo(goP, s));
    const t = await runTsStep(tsP, s);
    const tsRes: Result = {
      code: t.code,
      stdout: map(normalize(t.stdout, tsP)),
      stderr: map(normalize(t.stderr, tsP)),
    };
    const again = retryLostCapture(s, g, tsRes, () => goResult(runGo(goP, s)));
    if (again.retried) {
      retried.push(go.length);
      g = again.result;
    }
    go.push(g);
    ts.push(tsRes);
  }
  return { retried, go, ts, goTree: snapshot(goP), tsTree: snapshot(tsP), goP, tsP };
}

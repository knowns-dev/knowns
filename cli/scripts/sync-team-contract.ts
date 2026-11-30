// Vendors the parts of the Knowns Team link contract the CLI needs (@knowns-team/contract, in the
// knowns-team repository) into src/team/contract/, and checks that the copy has not drifted.
//
// The contract is not published to npm, so the CLI carries a copy (owner decision 2026-11-30).
// Each vendored file is the source file byte for byte under a fixed header, and SOURCE.json records
// the source commit, the contract version and a sha256 of every source file.
//
// Usage (from cli/):
//   bun scripts/sync-team-contract.ts [--commit <sha>] [--repo <path>]   write the copy
//   bun scripts/sync-team-contract.ts --check                            fail on drift; write nothing
//
// --check always verifies the copy against SOURCE.json, so it works in CI without the knowns-team
// repository. When that repository is present (default ../../knowns-team, or --repo), it also
// verifies the recorded commit's files.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "..");
const OUT = join(CLI, "src/team/contract");
const MANIFEST = join(OUT, "SOURCE.json");
const SOURCE_DIR = "packages/contract/src";

/** The contract files the link needs, closed under their imports. */
export const VENDORED_FILES = [
  "actors.ts",
  "agent-context.ts",
  "authority.ts",
  "decisions.ts",
  "docs.ts",
  "errors.ts",
  "graph.ts",
  "issues.ts",
  "link.ts",
  "onboarding.ts",
  "projects.ts",
] as const;

export interface SourceManifest {
  repository: string;
  path: string;
  commit: string;
  version: string;
  files: Record<string, string>;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function vendoredHeader(file: string, commit: string, version: string): string {
  return (
    `// Vendored from knowns-team ${SOURCE_DIR}/${file} at commit ${commit} (contract ${version}).\n` +
    "// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.\n"
  );
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(msg: string): never {
  process.stderr.write(`sync-team-contract: ${msg}\n`);
  process.exit(1);
}

function gitShow(repo: string, commit: string, path: string): string {
  const r = Bun.spawnSync(["git", "-C", repo, "show", `${commit}:${path}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) {
    throw new Error(`git show ${commit}:${path}: ${r.stderr.toString().trim()}`);
  }
  return r.stdout.toString();
}

function readManifest(): SourceManifest {
  if (!existsSync(MANIFEST)) fail(`${MANIFEST} is missing; run the sync first`);
  return JSON.parse(readFileSync(MANIFEST, "utf8")) as SourceManifest;
}

/** Problems with the vendored copy as recorded in SOURCE.json; empty when it matches. */
export function checkVendored(outDir: string, manifest: SourceManifest): string[] {
  const problems: string[] = [];
  const listed = Object.keys(manifest.files).sort();
  const expected = [...VENDORED_FILES].sort();
  if (listed.join(",") !== expected.join(",")) {
    problems.push(`SOURCE.json lists ${listed.join(", ")}, expected ${expected.join(", ")}`);
  }
  for (const file of VENDORED_FILES) {
    const path = join(outDir, file);
    if (!existsSync(path)) {
      problems.push(`${file} is missing`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    const header = vendoredHeader(file, manifest.commit, manifest.version);
    if (!text.startsWith(header)) {
      problems.push(`${file} does not carry the header for commit ${manifest.commit}`);
      continue;
    }
    if (sha256(text.slice(header.length)) !== manifest.files[file]) {
      problems.push(`${file} differs from the recorded source (edited by hand?)`);
    }
  }
  return problems;
}

function main(): void {
  const repo = resolve(argValue("--repo") ?? join(CLI, "../../knowns-team"));
  if (process.argv.includes("--check")) {
    const manifest = readManifest();
    const problems = checkVendored(OUT, manifest);
    if (existsSync(join(repo, ".git"))) {
      for (const file of VENDORED_FILES) {
        let source: string;
        try {
          source = gitShow(repo, manifest.commit, `${SOURCE_DIR}/${file}`);
        } catch (e) {
          problems.push((e as Error).message);
          continue;
        }
        if (sha256(source) !== manifest.files[file]) {
          problems.push(`${file}: SOURCE.json does not match ${manifest.commit} in ${repo}`);
        }
      }
    }
    if (problems.length > 0) {
      fail(`vendored contract drifted:\n  ${problems.join("\n  ")}`);
    }
    process.stdout.write(
      `sync-team-contract: ${VENDORED_FILES.length} files match ${manifest.commit}\n`,
    );
    return;
  }

  if (!existsSync(join(repo, ".git"))) fail(`no knowns-team repository at ${repo}; pass --repo`);
  const commit = argValue("--commit") ?? readManifest().commit;
  const resolved = Bun.spawnSync(["git", "-C", repo, "rev-parse", "--short", commit], {
    stdout: "pipe",
  });
  if (resolved.exitCode !== 0) fail(`unknown commit ${commit} in ${repo}`);
  const shortCommit = resolved.stdout.toString().trim();
  const pkg = JSON.parse(gitShow(repo, shortCommit, "packages/contract/package.json")) as {
    version: string;
  };
  mkdirSync(OUT, { recursive: true });
  const files: Record<string, string> = {};
  for (const file of VENDORED_FILES) {
    const source = gitShow(repo, shortCommit, `${SOURCE_DIR}/${file}`);
    files[file] = sha256(source);
    writeFileSync(join(OUT, file), vendoredHeader(file, shortCommit, pkg.version) + source);
  }
  const manifest: SourceManifest = {
    repository: "knowns-team",
    path: SOURCE_DIR,
    commit: shortCommit,
    version: pkg.version,
    files,
  };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(
    `sync-team-contract: vendored ${VENDORED_FILES.length} files at ${shortCommit} (${pkg.version})\n`,
  );
}

if (import.meta.main) main();

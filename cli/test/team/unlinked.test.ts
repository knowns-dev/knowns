// No link, no change (NFR-1, Scenario 9): in a project with no Team link, no top-level command's
// help mentions Team, root help does not list `team`, and ordinary task work never touches the
// Team folder.
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandLoaders } from "../../src/cli/commands/index.ts";
import { runTs } from "../cli/oracle.ts";

const FIXTURE_CONFIG = join(import.meta.dir, "..", "fixtures", "full", ".knowns", "config.json");

function unlinkedProject() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "knowns-team-unlinked-")));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(project, ".knowns"), { recursive: true });
  mkdirSync(home);
  copyFileSync(FIXTURE_CONFIG, join(project, ".knowns", "config.json"));
  return { project, home, env: { HOME: home, USERPROFILE: home } };
}

const TEAM_WORD = /\bteam\b/i;

describe("an unlinked project never mentions Team", () => {
  const p = unlinkedProject();
  const visible = Object.entries(commandLoaders)
    .filter(([name, l]) => name !== "team" && !l.hidden && !name.startsWith("__"))
    .map(([name]) => name);

  test("root help does not list team", async () => {
    const r = await runTs(["--help"], { env: p.env, cwd: p.project });
    expect(r.code).toBe(0);
    expect(r.stdout).not.toMatch(TEAM_WORD);
  });

  test("the sweep covers the command registry", () => {
    expect(visible).toEqual(expect.arrayContaining(["task", "doc", "status", "doctor", "search"]));
  });

  for (const name of visible) {
    test(`${name} --help`, async () => {
      const r = await runTs([name, "--help"], { env: p.env, cwd: p.project });
      expect(`${r.stdout}${r.stderr}`).not.toMatch(TEAM_WORD);
    });
  }

  test("task work in an unlinked project creates no Team files", async () => {
    const created = await runTs(["task", "create", "Plain task", "--ac", "one"], {
      env: p.env,
      cwd: p.project,
    });
    expect(created.code).toBe(0);
    const id = /Created task (\S+):/.exec(created.stdout)?.[1] as string;
    for (const args of [
      ["-s", "in-progress"],
      ["--check-ac", "1"],
      ["--append-notes", "n"],
      ["-t", "renamed"],
    ]) {
      const r = await runTs(["task", "edit", id, ...args], { env: p.env, cwd: p.project });
      expect(r.code).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout).not.toMatch(TEAM_WORD);
    }
    expect(existsSync(join(p.home, ".knowns", "team"))).toBe(false);
  });

  test("team itself still works and says the project is not linked", async () => {
    const help = await runTs(["team", "--help"], { env: p.env, cwd: p.project });
    expect(help.stdout).toContain("pull");
    const status = await runTs(["team", "status"], { env: p.env, cwd: p.project });
    expect(status.stdout).toBe("Not linked to Knowns Team.\n");
    const pull = await runTs(["team", "pull", "TEAM-1"], { env: p.env, cwd: p.project });
    expect(pull.code).toBe(1);
    expect(pull.stderr).toContain("not linked");
    expect(existsSync(join(p.home, ".knowns", "team"))).toBe(false);
  });
});

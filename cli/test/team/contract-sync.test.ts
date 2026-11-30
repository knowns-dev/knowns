// The vendored contract copy matches its SOURCE.json record, and the check catches a hand edit.
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkVendored,
  type SourceManifest,
  VENDORED_FILES,
} from "../../scripts/sync-team-contract.ts";

const DIR = join(import.meta.dir, "..", "..", "src", "team", "contract");
const manifest = JSON.parse(readFileSync(join(DIR, "SOURCE.json"), "utf8")) as SourceManifest;

describe("vendored Team contract", () => {
  test("matches the recorded source", () => {
    expect(manifest.version).toBe("0.9.0");
    expect(Object.keys(manifest.files).sort()).toEqual([...VENDORED_FILES].sort());
    expect(checkVendored(DIR, manifest)).toEqual([]);
  });

  test("a hand edit is drift", () => {
    const copy = mkdtempSync(join(tmpdir(), "knowns-contract-"));
    cpSync(DIR, copy, { recursive: true });
    const file = join(copy, "link.ts");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nexport const extra = 1;\n`);
    expect(checkVendored(copy, manifest)).toEqual([
      "link.ts differs from the recorded source (edited by hand?)",
    ]);
  });

  test("the check script passes", () => {
    const r = Bun.spawnSync(["bun", "scripts/sync-team-contract.ts", "--check"], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  });
});

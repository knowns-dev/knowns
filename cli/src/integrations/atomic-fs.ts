import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Writes `content` to `filePath` atomically by writing to a sibling temp file
 * in the same directory and renaming it into place (NFR-2).
 */
export function atomicWriteFile(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o755 });

  let mode = 0o644;
  try {
    mode = statSync(filePath).mode & 0o777;
  } catch {
    // New file: use 0o644
  }

  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = join(dir, `.${basename(filePath)}.${nonce}.tmp`);

  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Shared test utilities for repository automation, workflow, and documentation test suites.
 */
import { afterEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Reads a repository file as UTF-8 regardless of host shell defaults.
export function readRepoUtf8(...segments: string[]): string {
  return readFileSync(join(REPO_ROOT, ...segments), "utf8");
}

// Writes one fixture file under `rootDir`, creating parent directories as needed.
export function writeFixture(
  rootDir: string,
  relPosix: string,
  content: string | Buffer,
): string {
  const full = join(rootDir, ...relPosix.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return relPosix;
}

// Registers an `afterEach` cleanup hook and returns a factory for tracked temporary directories.
export function useTempDirFactory(
  defaultPrefix: string,
): (prefix?: string) => string {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });
  return (prefix = defaultPrefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}

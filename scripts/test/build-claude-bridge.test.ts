/**
 * Unit tests for `scripts/build-claude-bridge.mjs` verifying Tauri staging sync
 * and fail-closed rejection of missing or 0-byte Claude bridge bundles.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { stageBridgeBundle } from "#scripts/build-claude-bridge.mjs";

const tempDirs: string[] = [];

// Creates a temporary repository root cleaned up after each test.
function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pamu-bridge-test-"));
  tempDirs.push(dir);
  return dir;
}

// Writes a UTF-8 file relative to `root`, creating intermediate directories as needed.
function writeRepoFile(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("build-claude-bridge.mjs", () => {
  test("stages built bundle into apps/desktop/.stage/providers/claude-bridge.mjs and fails closed on missing or empty output", () => {
    const root = makeTempRepo();
    const bridgeDir = join(root, "packages", "claude-bridge");
    expect(() => stageBridgeBundle(bridgeDir, root)).toThrow(
      /Missing or empty Claude bridge bundle/,
    );

    writeRepoFile(root, "packages/claude-bridge/dist/claude-bridge.mjs", "");
    expect(() => stageBridgeBundle(bridgeDir, root)).toThrow(
      /Missing or empty Claude bridge bundle/,
    );

    writeRepoFile(
      root,
      "packages/claude-bridge/dist/claude-bridge.mjs",
      "console.log('bridge');",
    );
    const staged = stageBridgeBundle(bridgeDir, root);
    expect(staged).toBe(
      join(root, "apps", "desktop", ".stage", "providers", "claude-bridge.mjs"),
    );
    expect(readFileSync(staged, "utf8")).toBe("console.log('bridge');");
  });
});

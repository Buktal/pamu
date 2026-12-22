/**
 * Unit tests for `scripts/build-claude-bridge.mjs` verifying `@pamu/contracts` and workspace
 * lockfile freshness tracking, 0-byte stub rejection, equal-mtime invalidation, and staging sync.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  isBridgeBundleFresh,
  stageBridgeBundle,
} from "#scripts/build-claude-bridge.mjs";

const tempDirs: string[] = [];

// Creates a temporary repository root cleaned up after each test.
function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pamu-bridge-test-"));
  tempDirs.push(dir);
  return dir;
}

// Writes a UTF-8 file relative to `root` and sets a deterministic timestamp in seconds.
function writeTimedFile(
  root: string,
  relPath: string,
  content: string,
  epochSec: number,
): string {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  utimesSync(full, epochSec, epochSec);
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("build-claude-bridge.mjs", () => {
  test("rejects missing, 0-byte, equal-mtime, lockfile-stale, and contract-stale bundles while accepting strictly newer non-empty bundles", () => {
    const root = makeTempRepo();
    const bridgeDir = join(root, "packages", "claude-bridge");
    const tOld = 1_700_000_000;
    const tBundle = 1_700_000_100;
    const tNewer = 1_700_000_200;

    writeTimedFile(root, "packages/claude-bridge/package.json", "{}", tOld);
    writeTimedFile(root, "packages/claude-bridge/tsconfig.json", "{}", tOld);
    writeTimedFile(
      root,
      "packages/claude-bridge/src/index.ts",
      "export {};",
      tOld,
    );
    writeTimedFile(root, "bun.lock", "v1", tOld);
    writeTimedFile(root, "packages/tsconfig/base.json", "{}", tOld);
    writeTimedFile(
      root,
      "packages/contracts/index.ts",
      "export type A = string;",
      tOld,
    );
    utimesSync(join(bridgeDir, "src"), tOld, tOld);
    utimesSync(join(root, "packages", "contracts"), tOld, tOld);

    // Missing bundle -> stale.
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(false);

    // 0-byte stub bundle -> stale even when newer.
    writeTimedFile(
      root,
      "packages/claude-bridge/dist/claude-bridge.mjs",
      "",
      tBundle,
    );
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(false);

    // Non-empty strictly newer bundle -> fresh.
    writeTimedFile(
      root,
      "packages/claude-bridge/dist/claude-bridge.mjs",
      "console.log('ok');",
      tBundle,
    );
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(true);

    // Equal mtime on input -> stale.
    writeTimedFile(
      root,
      "packages/claude-bridge/src/index.ts",
      "export const x = 1;",
      tBundle,
    );
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(false);

    // Restore src older than bundle, then touch packages/contracts -> stale.
    writeTimedFile(
      root,
      "packages/claude-bridge/src/index.ts",
      "export const x = 1;",
      tOld,
    );
    utimesSync(join(bridgeDir, "src"), tOld, tOld);
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(true);

    writeTimedFile(
      root,
      "packages/contracts/provider.ts",
      "export type B = number;",
      tNewer,
    );
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(false);
  });

  test("stages built bundle into apps/desktop/.stage/providers/claude-bridge.mjs and fails closed on missing or empty output", () => {
    const root = makeTempRepo();
    const bridgeDir = join(root, "packages", "claude-bridge");
    expect(() => stageBridgeBundle(bridgeDir, root)).toThrow(
      /Missing or empty Claude bridge bundle/,
    );

    writeTimedFile(
      root,
      "packages/claude-bridge/dist/claude-bridge.mjs",
      "",
      100,
    );
    expect(() => stageBridgeBundle(bridgeDir, root)).toThrow(
      /Missing or empty Claude bridge bundle/,
    );

    writeTimedFile(
      root,
      "packages/claude-bridge/dist/claude-bridge.mjs",
      "export const bridge = true;\n",
      100,
    );
    const stagedPath = stageBridgeBundle(bridgeDir, root);
    expect(stagedPath).toBe(
      join(root, "apps", "desktop", ".stage", "providers", "claude-bridge.mjs"),
    );
    expect(readFileSync(stagedPath, "utf8")).toBe(
      "export const bridge = true;\n",
    );
  });
});

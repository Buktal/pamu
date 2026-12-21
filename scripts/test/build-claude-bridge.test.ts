/**
 * Unit tests for `scripts/build-claude-bridge.mjs` verifying fail-closed manifest hashing,
 * `@pamu/contracts` freshness tracking, 0-byte stub rejection, and equal-mtime invalidation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  computeBridgeManifestHash,
  isBridgeBundleFresh,
  isBridgeInstallCurrent,
} from "../build-claude-bridge.mjs";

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
  test("treats node_modules as current only when its stamp matches the manifest hash", () => {
    const root = makeTempRepo();
    const bridgeDir = join(root, "core", "adapters", "claude", "bridge");
    writeTimedFile(root, "core/adapters/claude/bridge/package.json", "{}", 100);
    writeTimedFile(root, "core/adapters/claude/bridge/bun.lock", "v1", 100);
    expect(isBridgeInstallCurrent(bridgeDir)).toBe(false);

    const stamp =
      "core/adapters/claude/bridge/node_modules/.pamu-install.sha256";
    writeTimedFile(
      root,
      stamp,
      `${computeBridgeManifestHash(bridgeDir)}\n`,
      100,
    );
    expect(isBridgeInstallCurrent(bridgeDir)).toBe(true);

    writeTimedFile(root, "core/adapters/claude/bridge/bun.lock", "v2", 100);
    expect(isBridgeInstallCurrent(bridgeDir)).toBe(false);
  });

  test("computes deterministic manifest hash including bunfig.toml and fails closed when manifests are missing", () => {
    const root = makeTempRepo();
    const bridgeDir = join(root, "core", "adapters", "claude", "bridge");

    expect(() => computeBridgeManifestHash(bridgeDir)).toThrow(
      /Missing required Claude bridge manifest/,
    );

    writeTimedFile(root, "core/adapters/claude/bridge/package.json", "{}", 100);
    writeTimedFile(root, "core/adapters/claude/bridge/bun.lock", "v1", 100);
    const hashA = computeBridgeManifestHash(bridgeDir);
    const hashB = computeBridgeManifestHash(bridgeDir);
    expect(hashA).toBe(hashB);

    // Root bunfig.toml only holds test preloads and must not invalidate bridge installs.
    writeTimedFile(root, "bunfig.toml", "[test]\n", 100);
    expect(computeBridgeManifestHash(bridgeDir)).toBe(hashA);

    writeTimedFile(
      root,
      "core/adapters/claude/bridge/bunfig.toml",
      "[install]\noptional = false\n",
      100,
    );
    const hashWithBridgeBunfig = computeBridgeManifestHash(bridgeDir);
    expect(hashWithBridgeBunfig).not.toBe(hashA);
  });

  test("rejects missing, 0-byte, equal-mtime, and contract-stale bundles while accepting strictly newer non-empty bundles", () => {
    const root = makeTempRepo();
    const bridgeDir = join(root, "core", "adapters", "claude", "bridge");
    const tOld = 1_700_000_000;
    const tBundle = 1_700_000_100;
    const tNewer = 1_700_000_200;

    writeTimedFile(
      root,
      "core/adapters/claude/bridge/package.json",
      "{}",
      tOld,
    );
    writeTimedFile(root, "core/adapters/claude/bridge/bun.lock", "v1", tOld);
    writeTimedFile(
      root,
      "core/adapters/claude/bridge/tsconfig.json",
      "{}",
      tOld,
    );
    writeTimedFile(
      root,
      "core/adapters/claude/bridge/src/index.ts",
      "export {};",
      tOld,
    );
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
      "core/adapters/claude/bridge/dist/claude-bridge.mjs",
      "",
      tBundle,
    );
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(false);

    // Non-empty strictly newer bundle -> fresh.
    writeTimedFile(
      root,
      "core/adapters/claude/bridge/dist/claude-bridge.mjs",
      "console.log('ok');",
      tBundle,
    );
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(true);

    // Equal mtime on input -> stale.
    writeTimedFile(
      root,
      "core/adapters/claude/bridge/src/index.ts",
      "export const x = 1;",
      tBundle,
    );
    expect(isBridgeBundleFresh(bridgeDir, root)).toBe(false);

    // Restore src older than bundle, then touch packages/contracts -> stale.
    writeTimedFile(
      root,
      "core/adapters/claude/bridge/src/index.ts",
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
});

/**
 * Unit tests for `scripts/build-claude-bridge.ts` verifying Tauri staging sync
 * and fail-closed rejection of missing or 0-byte Claude bridge bundles.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stageBridgeBundle } from "#scripts/build-claude-bridge.ts";
import { useTempDirFactory, writeFixture } from "./support";

const makeTempRepo = useTempDirFactory("pamu-bridge-test-");

describe("build-claude-bridge.ts", () => {
  test("stages built bundle into apps/desktop/.stage/providers/claude-bridge.mjs and fails closed on missing or empty output", () => {
    const root = makeTempRepo();
    const bridgeDir = join(root, "packages", "claude-bridge");
    expect(() => stageBridgeBundle(bridgeDir, root)).toThrow(
      /Missing or empty Claude bridge bundle/,
    );

    writeFixture(root, "packages/claude-bridge/dist/claude-bridge.mjs", "");
    expect(() => stageBridgeBundle(bridgeDir, root)).toThrow(
      /Missing or empty Claude bridge bundle/,
    );

    writeFixture(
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

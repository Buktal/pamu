/**
 * Unit tests for `scripts/check-ci.mjs` helper exports covering `cargo-nextest` step selection,
 * `PAMU_CI_NO_NEXTEST` opt-out, and cross-platform command resolution.
 */
import { describe, expect, test } from "bun:test";

import {
  buildRustTestSteps,
  hasCargoNextest,
  resolveCommand,
} from "../check-ci.mjs";

describe("check-ci.mjs", () => {
  test("selects cargo-nextest plus doc tests when nextest is enabled and falls back to cargo test otherwise", () => {
    const nextestSteps = buildRustTestSteps(true);
    expect(nextestSteps).toHaveLength(2);
    expect(nextestSteps[0]?.command).toBe("cargo");
    expect(nextestSteps[0]?.args.slice(0, 2)).toEqual(["nextest", "run"]);
    expect(nextestSteps[1]?.args).toContain("--doc");

    const fallbackSteps = buildRustTestSteps(false);
    expect(fallbackSteps).toHaveLength(1);
    expect(fallbackSteps[0]?.command).toBe("cargo");
    expect(fallbackSteps[0]?.args).toEqual([
      "test",
      "--locked",
      "--workspace",
      "--no-fail-fast",
    ]);
  });

  test("respects PAMU_CI_NO_NEXTEST=1 opt-out", () => {
    expect(hasCargoNextest({ PAMU_CI_NO_NEXTEST: "1" })).toBe(false);
  });

  test("resolves non-bun commands directly on every platform", () => {
    const resolved = resolveCommand("cargo", ["fmt", "--all", "--check"]);
    expect(resolved.executable).toBe("cargo");
    expect(resolved.spawnArgs).toEqual(["fmt", "--all", "--check"]);
  });
});

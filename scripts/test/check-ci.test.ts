/**
 * Unit tests for `scripts/check-ci.mjs` helper exports covering `cargo-nextest` step selection,
 * `PAMU_CI_NO_NEXTEST` opt-out, parallel stage composition, and cross-platform command resolution.
 */
import { describe, expect, test } from "bun:test";

import {
  buildRustTestSteps,
  hasCargoNextest,
  RUST_CLIPPY_PROD_STEP,
  resolveCommand,
  runStepAsync,
  STAGE1_STATIC_STEPS,
  STAGE2_CONTRACT_STEPS,
  STAGE3_TS_TEST_STEP,
  STAGE3_TYPECHECK_STEPS,
} from "../check-ci.mjs";

describe("check-ci.mjs", () => {
  test("selects cargo-nextest plus doc tests when nextest is enabled and falls back to cargo test otherwise", () => {
    const nextestSteps = buildRustTestSteps(true);
    expect(nextestSteps).toHaveLength(2);
    expect(nextestSteps.every((s) => s.index === 15)).toBe(true);
    expect(nextestSteps[0]?.command).toBe("cargo");
    expect(nextestSteps[0]?.args.slice(0, 2)).toEqual(["nextest", "run"]);
    expect(nextestSteps[1]?.args).toContain("--doc");

    const fallbackSteps = buildRustTestSteps(false);
    expect(fallbackSteps).toHaveLength(1);
    expect(fallbackSteps[0]?.index).toBe(15);
    expect(fallbackSteps[0]?.command).toBe("cargo");
    expect(fallbackSteps[0]?.args).toEqual([
      "test",
      "--locked",
      "--workspace",
      "--no-fail-fast",
    ]);

    expect(RUST_CLIPPY_PROD_STEP.index).toBe(14);
    expect(RUST_CLIPPY_PROD_STEP.command).toBe("cargo");
    expect(RUST_CLIPPY_PROD_STEP.args).toContain("--lib");
    expect(RUST_CLIPPY_PROD_STEP.args).toContain("--bins");
    expect(RUST_CLIPPY_PROD_STEP.args).toContain("clippy::too_many_lines");
  });

  test("respects PAMU_CI_NO_NEXTEST=1 opt-out", () => {
    expect(hasCargoNextest({ PAMU_CI_NO_NEXTEST: "1" })).toBe(false);
  });

  test("exposes fast static gates, 3-way parallel type-checks, and separate TS test step", () => {
    expect(STAGE1_STATIC_STEPS.slice(0, 3).map((s) => s.index)).toEqual([
      1, 2, 3,
    ]);
    expect(STAGE3_TYPECHECK_STEPS.map((s) => s.index)).toEqual([9, 10, 11]);
    expect(
      STAGE3_TYPECHECK_STEPS.some(
        (s) => s.args.includes("build:claude") || s.args.includes("test"),
      ),
    ).toBe(false);
    expect(STAGE3_TS_TEST_STEP.index).toBe(12);
    expect(STAGE3_TS_TEST_STEP.command).toBe("bun");
    expect(STAGE3_TS_TEST_STEP.args).toEqual(["test"]);
  });

  test("resolves non-bun commands directly on every platform", () => {
    const resolved = resolveCommand("cargo", ["fmt", "--all", "--check"]);
    expect(resolved.executable).toBe("cargo");
    expect(resolved.spawnArgs).toEqual(["fmt", "--all", "--check"]);
  });

  test("verifies contracts cleanliness with git status --porcelain and runs cleanly under bun", async () => {
    const verifyStep = STAGE2_CONTRACT_STEPS.find((s) => s.index === 6);
    expect(verifyStep).toBeDefined();
    expect(verifyStep?.command).toBe("bun");
    expect(verifyStep?.args[0]).toBe("-e");
    expect(verifyStep?.args[1]).toContain("status");
    expect(verifyStep?.args[1]).toContain("--porcelain");
    expect(verifyStep?.args[1]).toContain("packages/contracts");

    if (!verifyStep) throw new Error("Expected contract verify step");
    const result = await runStepAsync(verifyStep);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
  });
});

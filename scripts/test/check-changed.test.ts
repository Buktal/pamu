/**
 * Unit tests for `scripts/check-changed.mjs` verifying affected-scope classification,
 * staged dependency ordering (bridge -> contracts + clean-diff -> parallel/Cargo checks),
 * CLI flag validation, and reverse-dependency Cargo crate mapping.
 */
import { describe, expect, test } from "bun:test";

import {
  classifyChangedScopes,
  collectChangedFiles,
  parseChangedArgs,
  planChangedChecks,
} from "../check-changed.mjs";

describe("check-changed.mjs", () => {
  test("runs only fast docs tests when only documentation files change", () => {
    const { scopes, steps } = planChangedChecks([
      "docs/README.md",
      "docs/architecture/overview.md",
    ]);
    expect(scopes.docsTests).toBe(true);
    expect(scopes.frontendTypecheck).toBe(false);
    expect(scopes.rustFmt).toBe(false);
    expect(steps.map((s) => s.name)).toEqual([
      "Verify docs and release invariants",
    ]);
  });

  test("skips Rust completely for frontend UI changes", () => {
    const { scopes, preSteps, steps } = planChangedChecks([
      "apps/desktop/ui/components/Button.tsx",
    ]);
    expect(scopes.fastStatic).toBe(true);
    expect(scopes.frontendTypecheck).toBe(true);
    expect(scopes.frontendTests).toBe(true);
    expect(scopes.rustFmt).toBe(false);
    expect(scopes.rustFullWorkspace).toBe(false);
    expect(preSteps).toHaveLength(0);
    expect(steps.some((s) => s.command === "cargo")).toBe(false);
    expect(steps.map((s) => s.name)).toEqual([
      "Fast static gates",
      "Type-check desktop app and tests",
      "Run desktop TypeScript tests",
    ]);
  });

  test("targets affected crates including acp -> antigravity reverse dependency", () => {
    const { scopes, cargoSteps } = planChangedChecks([
      "core/adapters/acp/src/lib.rs",
    ]);
    expect(scopes.rustFullWorkspace).toBe(false);
    expect([...scopes.rustPackages].sort()).toEqual([
      "pamu-adapter-acp",
      "pamu-adapter-antigravity",
      "pamu-adapters",
    ]);
    const clippy = cargoSteps.find((s) => s.name === "Check Rust lints");
    expect(clippy?.args).toContain("pamu-adapter-antigravity");
    expect(clippy?.args).toContain("--keep-going");
    expect(clippy?.args).not.toContain("--workspace");
  });

  test("stages build:claude before contracts + clean-diff check and escalates runtime/provider-api/Cargo.lock to full workspace", () => {
    const rtPlan = planChangedChecks(["core/runtime/src/lib.rs"]);
    expect(rtPlan.scopes.rustFullWorkspace).toBe(true);
    expect(rtPlan.scopes.contractsSync).toBe(true);
    expect(rtPlan.preSteps.map((s) => s.name)).toEqual([
      "Build Claude bridge",
      "Build generated TypeScript contracts",
      "Verify generated TypeScript contracts are clean",
    ]);

    const lockPlan = planChangedChecks(["Cargo.lock"]);
    expect(lockPlan.scopes.rustFullWorkspace).toBe(true);
    expect(lockPlan.scopes.licenses).toBe(true);
    const nextest = lockPlan.cargoSteps.find((s) =>
      s.name.includes("cargo-nextest"),
    );
    expect(nextest?.args).toContain("--workspace");
  });

  test("runs Claude bridge build & bridge TS tests on bridge or contracts edits", () => {
    const bridgePlan = planChangedChecks([
      "core/adapters/claude/bridge/src/index.ts",
    ]);
    expect(bridgePlan.preSteps[0]?.name).toBe("Build Claude bridge");
    expect(
      bridgePlan.parallelSteps.some(
        (s) => s.name === "Run Claude bridge TypeScript tests",
      ),
    ).toBe(true);

    const contractsPlan = planChangedChecks(["packages/contracts/provider.ts"]);
    expect(contractsPlan.preSteps[0]?.name).toBe("Build Claude bridge");
    expect(contractsPlan.scopes.bridgeTests).toBe(true);
  });

  test("validates CLI arguments and fails closed on invalid --base ref", () => {
    expect(parseChangedArgs(["--pre-push"])).toEqual({
      baseRef: null,
      prePush: true,
    });
    expect(parseChangedArgs(["--base", "origin/main"])).toEqual({
      baseRef: "origin/main",
      prePush: false,
    });
    expect(parseChangedArgs(["--base=HEAD~1", "--pre-push"])).toEqual({
      baseRef: "HEAD~1",
      prePush: true,
    });
    expect(() => parseChangedArgs(["--base"])).toThrow(/Missing Git ref/);
    expect(() => parseChangedArgs(["--unknown"])).toThrow(/Unknown/);
    expect(() =>
      collectChangedFiles(process.cwd(), {
        baseRef: "nonexistent-ref-99999999",
      }),
    ).toThrow(/Invalid --base Git ref/);
  });

  test("classifies bunfig.toml as global frontend/test config", () => {
    const scopes = classifyChangedScopes(["bunfig.toml"]);
    expect(scopes.frontendTests).toBe(true);
    expect(scopes.scriptsTests).toBe(true);
  });
});

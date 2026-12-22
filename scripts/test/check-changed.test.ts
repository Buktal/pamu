/**
 * Unit tests for `scripts/check-changed.mjs` verifying affected-scope classification,
 * staged dependency ordering (bridge -> contracts + clean-diff -> parallel/Cargo checks),
 * CLI flag validation, and reverse-dependency Cargo crate mapping.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  classifyChangedScopes,
  collectChangedFiles,
  parseChangedArgs,
  planChangedChecks,
} from "#scripts/check-changed.mjs";

describe("check-changed.mjs", () => {
  test("runs fast static gates and docs invariant tests when only documentation files change", () => {
    const { scopes, steps } = planChangedChecks([
      "docs/README.md",
      "docs/architecture/overview.md",
    ]);
    expect(scopes.fastStatic).toBe(true);
    expect(scopes.docsTests).toBe(true);
    expect(scopes.frontendTypecheck).toBe(false);
    expect(scopes.rustFmt).toBe(false);
    expect(steps.map((s) => s.name)).toEqual([
      "Fast static gates",
      "Verify docs and release invariants",
    ]);
    const docsStep = steps.find(
      (s) => s.name === "Verify docs and release invariants",
    );
    expect(docsStep?.args).toEqual(["run", "test:docs"]);
    const pkg = JSON.parse(
      readFileSync(
        resolve(import.meta.dir, "..", "..", "package.json"),
        "utf8",
      ),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["test:docs"]).toContain(
      "scripts/test/early-preview-docs.test.ts",
    );
    expect(pkg.scripts?.["test:docs"]).toContain(
      "scripts/test/docs-reference-sync.test.ts",
    );
    expect(pkg.scripts?.["test:docs"]).toContain(
      "scripts/test/release-notes-and-templates.test.ts",
    );
    expect(pkg.scripts?.["test:docs"]).not.toContain(
      "scripts/test/release-scripts.test.ts",
    );
  });

  test("classifies cliff.toml changes into fastStatic, docsTests, and scriptsTests", () => {
    const scopes = classifyChangedScopes(["cliff.toml"]);
    expect(scopes.fastStatic).toBe(true);
    expect(scopes.docsTests).toBe(true);
    expect(scopes.scriptsTests).toBe(true);
    expect(scopes.rustFmt).toBe(false);
    expect(scopes.rustFullWorkspace).toBe(false);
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
      "Type-check workspace projects",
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
    const nextest = lockPlan.cargoSteps.find((s) =>
      s.name.includes("cargo-nextest"),
    );
    expect(nextest?.args).toContain("--workspace");
  });

  test("runs Claude bridge build, bridge type-check & bridge TS tests on bridge or contracts edits", () => {
    const bridgePlan = planChangedChecks([
      "packages/claude-bridge/src/index.ts",
    ]);
    expect(bridgePlan.preSteps[0]?.name).toBe("Build Claude bridge");
    expect(
      bridgePlan.parallelSteps.some(
        (s) => s.name === "Type-check workspace projects",
      ),
    ).toBe(true);
    expect(
      bridgePlan.parallelSteps.some(
        (s) => s.name === "Run Claude bridge TypeScript tests",
      ),
    ).toBe(true);

    const contractsPlan = planChangedChecks(["packages/contracts/provider.ts"]);
    expect(contractsPlan.preSteps[0]?.name).toBe("Build Claude bridge");
    expect(
      contractsPlan.parallelSteps.some(
        (s) => s.name === "Type-check workspace projects",
      ),
    ).toBe(true);
    expect(contractsPlan.scopes.bridgeTests).toBe(true);

    for (const rootManifest of ["package.json", "bun.lock"]) {
      const manifestPlan = planChangedChecks([rootManifest]);
      expect(manifestPlan.scopes.buildClaudeBridge).toBe(true);
      expect(manifestPlan.scopes.bridgeTests).toBe(true);
      expect(manifestPlan.preSteps[0]?.name).toBe("Build Claude bridge");
    }
  });

  test("runs path-anchoring invariants when child Cargo.toml, production Rust, or tsconfig files change", () => {
    for (const file of [
      "core/runtime/Cargo.toml",
      "core/adapters/acp/src/lib.rs",
      "apps/desktop/tsconfig.json",
      "packages/claude-bridge/tsconfig.json",
    ]) {
      const plan = planChangedChecks([file]);
      expect(plan.scopes.pathAnchoringTests).toBe(true);
      expect(
        plan.parallelSteps.some(
          (s) =>
            s.args.includes("scripts/test/path-anchoring.test.ts") ||
            s.name === "Run TypeScript tests",
        ),
      ).toBe(true);
    }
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

  test("classifies bunfig.toml and commitlint.config.mjs as global frontend/test config and triggers docsTests on reference single-source edits", () => {
    for (const file of ["bunfig.toml", "commitlint.config.mjs"]) {
      const scopes = classifyChangedScopes([file]);
      expect(scopes.frontendTests).toBe(true);
      expect(scopes.scriptsTests).toBe(true);
    }
    for (const sourceFile of [
      "apps/desktop/ui/lib/shortcuts.ts",
      "packages/contracts/constants.ts",
      "core/runtime/src/host_contracts/settings.rs",
    ]) {
      const scopes = classifyChangedScopes([sourceFile]);
      expect(scopes.docsTests).toBe(true);
    }
  });
});

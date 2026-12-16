/**
 * Unit tests for `scripts/check-changed.mjs` verifying affected-scope classification
 * across docs-only, frontend-only, scripts-only, single-adapter Rust, and shared foundation edits.
 */
import { describe, expect, test } from "bun:test";

import { classifyChangedScopes, planChangedChecks } from "../check-changed.mjs";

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
    const { scopes, steps } = planChangedChecks([
      "apps/desktop/ui/components/Button.tsx",
    ]);
    expect(scopes.fastStatic).toBe(true);
    expect(scopes.frontendTypecheck).toBe(true);
    expect(scopes.frontendTests).toBe(true);
    expect(scopes.rustFmt).toBe(false);
    expect(scopes.rustFullWorkspace).toBe(false);
    expect(steps.some((s) => s.command === "cargo")).toBe(false);
    expect(steps.map((s) => s.name)).toEqual([
      "Fast static gates",
      "Type-check desktop app and tests",
      "Run desktop TypeScript tests",
    ]);
  });

  test("targets only affected crates when a single adapter changes", () => {
    const { scopes, steps } = planChangedChecks([
      "core/adapters/codex/src/lib.rs",
    ]);
    expect(scopes.rustFullWorkspace).toBe(false);
    expect([...scopes.rustPackages].sort()).toEqual([
      "pamu-adapter-codex",
      "pamu-adapters",
    ]);
    const clippy = steps.find((s) => s.name === "Check Rust lints");
    expect(clippy?.args).toContain("-p");
    expect(clippy?.args).toContain("pamu-adapter-codex");
    expect(clippy?.args).toContain("pamu-adapters");
    expect(clippy?.args).toContain("--keep-going");
    expect(clippy?.args).not.toContain("--workspace");
  });

  test("escalates to full Rust workspace + contracts when shared provider-api or Cargo.lock changes", () => {
    const apiScopes = classifyChangedScopes(["core/provider-api/src/turn.rs"]);
    expect(apiScopes.rustFullWorkspace).toBe(true);
    expect(apiScopes.contractsSync).toBe(true);

    const lockPlan = planChangedChecks(["Cargo.lock"]);
    expect(lockPlan.scopes.rustFullWorkspace).toBe(true);
    expect(lockPlan.scopes.licenses).toBe(true);
    const nextest = lockPlan.steps.find((s) =>
      s.name.includes("cargo-nextest"),
    );
    expect(nextest?.args).toContain("--workspace");
  });

  test("scopes scripts/ changes without running Rust or full frontend app type-check", () => {
    const { scopes, steps } = planChangedChecks(["scripts/check-fast.mjs"]);
    expect(scopes.fastStatic).toBe(true);
    expect(scopes.scriptsTypecheck).toBe(true);
    expect(scopes.scriptsTests).toBe(true);
    expect(scopes.frontendTypecheck).toBe(false);
    expect(steps.some((s) => s.command === "cargo")).toBe(false);
  });
});

/**
 * Unit tests for `scripts/check-licenses.mjs` covering SPDX expression evaluation,
 * reviewed non-SPDX exception staleness detection, deterministic notice generation,
 * and repository compliance doc existence (`PRIVACY.md` + `THIRD-PARTY-NOTICES.md`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  collectJsProductionDeps,
  isAllowedLicenseExpression,
  NOTICES_FILENAME,
  renderThirdPartyNotices,
  runCargoDenyLicenses,
  validateDependencies,
} from "../check-licenses.mjs";

const tempDirs: string[] = [];

// Creates an isolated temporary workspace cleaned up after each test.
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

describe("check-licenses.mjs", () => {
  test("evaluates single, OR/slash, AND, WITH, and parenthesized SPDX expressions accurately", () => {
    expect(isAllowedLicenseExpression("MIT")).toBe(true);
    expect(isAllowedLicenseExpression("apache-2.0")).toBe(true);
    expect(isAllowedLicenseExpression("MIT OR Apache-2.0")).toBe(true);
    expect(isAllowedLicenseExpression("MIT/Apache-2.0")).toBe(true);
    expect(
      isAllowedLicenseExpression("MIT OR Apache-2.0 OR LGPL-2.1-or-later"),
    ).toBe(true);
    expect(
      isAllowedLicenseExpression("(MIT OR Apache-2.0) AND Unicode-3.0"),
    ).toBe(true);
    expect(isAllowedLicenseExpression("Apache-2.0 WITH LLVM-exception")).toBe(
      true,
    );
    expect(isAllowedLicenseExpression("MPL-2.0")).toBe(true);
    expect(isAllowedLicenseExpression("BSL-1.0")).toBe(true);

    // Reject strong copyleft, missing, malformed, and mixed disallowed AND clauses.
    expect(isAllowedLicenseExpression("")).toBe(false);
    expect(isAllowedLicenseExpression("GPL-3.0-only")).toBe(false);
    expect(isAllowedLicenseExpression("BUSL-1.1")).toBe(false);
    expect(isAllowedLicenseExpression("AGPL-3.0-or-later")).toBe(false);
    expect(isAllowedLicenseExpression("MIT AND GPL-3.0-only")).toBe(false);
    expect(isAllowedLicenseExpression("(MIT OR Apache-2.0")).toBe(false);
    expect(isAllowedLicenseExpression("SEE LICENSE IN README.md")).toBe(false);
  });

  test("validates reviewed exceptions and rejects stale or mutated exceptions", () => {
    const validEntries = [
      {
        ecosystem: "rust",
        name: "serde",
        version: "1.0.0",
        license: "MIT OR Apache-2.0",
        source: "https://github.com/serde-rs/serde",
      },
      {
        ecosystem: "js",
        name: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.321",
        license: "SEE LICENSE IN README.md",
        source: "https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk",
      },
      {
        ecosystem: "js",
        name: "khroma",
        version: "2.1.0",
        license: "",
        source: "https://github.com/fabiospampinato/khroma",
      },
    ];
    expect(validateDependencies(validEntries)).toEqual({
      ok: true,
      violations: [],
    });

    // Missing reviewed package must trigger staleness violation.
    const missingException = validateDependencies([validEntries[0]]);
    expect(missingException.ok).toBe(false);
    expect(missingException.violations[0]).toContain("Stale reviewed license");

    // Disallowed license must be flagged.
    const disallowed = validateDependencies([
      ...validEntries,
      {
        ecosystem: "rust",
        name: "bad-crate",
        version: "0.1.0",
        license: "AGPL-3.0-only",
        source: "https://crates.io/crates/bad-crate",
      },
    ]);
    expect(disallowed.ok).toBe(false);
    expect(disallowed.violations[0]).toContain("bad-crate@0.1.0");
  });

  test("renders deterministic THIRD-PARTY-NOTICES.md with normalized SPDX labels", () => {
    const output = renderThirdPartyNotices(
      [
        {
          ecosystem: "rust",
          name: "alpha",
          version: "1.0.0",
          license: "MIT/Apache-2.0",
          source: "https://crates.io/crates/alpha",
        },
      ],
      [
        {
          ecosystem: "js",
          name: "beta",
          version: "2.0.0",
          license: "apache-2.0",
          source: "https://www.npmjs.com/package/beta",
        },
      ],
    );

    expect(output).toContain("- **Rust production crates**: 1");
    expect(output).toContain("- **JavaScript production packages**: 1");
    expect(output).toContain("| `alpha` | `1.0.0` | MIT OR Apache-2.0 |");
    expect(output).toContain("| `beta` | `2.0.0` | Apache-2.0 |");
    expect(output.includes("\r\n")).toBe(false);
  });

  test("PRIVACY.md and THIRD-PARTY-NOTICES.md exist at repository root with required sections", () => {
    const privacyPath = join(REPO_ROOT, "PRIVACY.md");
    const noticesPath = join(REPO_ROOT, NOTICES_FILENAME);
    expect(existsSync(privacyPath)).toBe(true);
    expect(existsSync(noticesPath)).toBe(true);

    const privacy = readFileSync(privacyPath, "utf8");
    expect(privacy).toContain("零遥测");
    expect(privacy).toContain("agent.sqlite3");
    expect(privacy).toContain("THIRD-PARTY-NOTICES.md");
    expect(privacy).toContain("worktrees/");
  });

  test("traverses installed optionalDependencies while skipping uninstalled platform optional dependencies", () => {
    const root = makeTempDir("pamu-license-opt-");
    const appDir = join(root, "apps", "desktop");
    const nodeModules = join(appDir, "node_modules");
    mkdirSync(join(nodeModules, "req-pkg"), { recursive: true });
    mkdirSync(join(nodeModules, "installed-opt"), { recursive: true });
    mkdirSync(join(nodeModules, "opt-child"), { recursive: true });

    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify({
        name: "fixture-desktop",
        dependencies: { "req-pkg": "1.0.0" },
        optionalDependencies: {
          "installed-opt": "2.0.0",
          "uninstalled-darwin-opt": "3.0.0",
        },
      }),
    );
    writeFileSync(
      join(nodeModules, "req-pkg", "package.json"),
      JSON.stringify({ name: "req-pkg", version: "1.0.0", license: "MIT" }),
    );
    writeFileSync(
      join(nodeModules, "installed-opt", "package.json"),
      JSON.stringify({
        name: "installed-opt",
        version: "2.0.0",
        license: "ISC",
        dependencies: { "opt-child": "0.1.0" },
      }),
    );
    writeFileSync(
      join(nodeModules, "opt-child", "package.json"),
      JSON.stringify({
        name: "opt-child",
        version: "0.1.0",
        license: "Apache-2.0",
      }),
    );

    const collected = collectJsProductionDeps(root);
    expect(collected.map((entry) => entry.name).sort()).toEqual([
      "installed-opt",
      "opt-child",
      "req-pkg",
    ]);

    // Missing required dependency still fails closed.
    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify({
        name: "fixture-desktop",
        dependencies: { "missing-req-pkg": "1.0.0" },
        optionalDependencies: { "uninstalled-darwin-opt": "3.0.0" },
      }),
    );
    expect(() => collectJsProductionDeps(root)).toThrow(/missing-req-pkg/);
  });

  test("fails closed when cargo-deny is missing instead of silently skipping license checks", () => {
    expect(() =>
      runCargoDenyLicenses(REPO_ROOT, {
        runProbe: () => ({ status: 1, error: new Error("ENOENT") }),
        runCheck: () => {
          throw new Error(
            "should not invoke cargo deny check when probe fails",
          );
        },
      }),
    ).toThrow(/Missing required tool `cargo-deny`/);

    let invokedArgs: string[] | null = null;
    runCargoDenyLicenses(REPO_ROOT, {
      runProbe: () => ({ status: 0 }),
      runCheck: (_cmd, args) => {
        invokedArgs = args;
      },
    });
    expect(invokedArgs as string[] | null).toEqual([
      "deny",
      "--locked",
      "check",
      "licenses",
    ]);
  });
});

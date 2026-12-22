/**
 * Unit tests for `scripts/check-structure.mjs`, covering test physical isolation,
 * production file-size caps, flat directory caps, generated-code exemptions, and
 * UI/Rust unidirectional dependency boundaries.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  checkProviderApiManifest,
  countProductionLines,
  extractTsImports,
  MAX_DIR_PROD_FILES,
  MAX_FN_LINES,
  MAX_PROD_FILE_LINES,
  MAX_UI_INDEX_FN_LINES,
  validateStructure,
} from "#scripts/check-structure.mjs";

const tempDirs: string[] = [];

// Creates an isolated temporary directory cleaned up after each test.
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Writes a UTF-8 fixture file inside a temporary workspace, creating parent directories.
function writeFixture(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

// Generates a string with an exact line count ending in a trailing newline.
function repeatLines(count: number, line = "export const x = 1;"): string {
  return `${Array.from({ length: count }, () => line).join("\n")}\n`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-structure.mjs", () => {
  test("passes at exactly 800 production lines and fails at 801 lines across TS, TSX, RS, JS, MJS, and CSS", () => {
    const passRoot = makeTempDir("pamu-struct-lines-pass-");
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/demo/exact.ts",
      repeatLines(MAX_PROD_FILE_LINES),
    );
    writeFixture(
      passRoot,
      "apps/desktop/ui/App.css",
      repeatLines(MAX_PROD_FILE_LINES, ".token { color: inherit; }"),
    );
    writeFixture(
      passRoot,
      "scripts/release/helper.mjs",
      repeatLines(MAX_PROD_FILE_LINES, "export const step = 1;"),
    );
    writeFixture(
      passRoot,
      "core/adapters/pi/src/extension.js",
      repeatLines(MAX_PROD_FILE_LINES, "const ext = 1;"),
    );
    const passResult = validateStructure(passRoot);
    expect(passResult.ok).toBe(true);
    expect(passResult.violations).toEqual([]);
    expect(passResult.stats.scannedFiles).toBe(4);

    const failRoot = makeTempDir("pamu-struct-lines-fail-");
    writeFixture(
      failRoot,
      "apps/desktop/ui/features/demo/over.ts",
      repeatLines(MAX_PROD_FILE_LINES + 1),
    );
    writeFixture(
      failRoot,
      "apps/desktop/ui/App.css",
      repeatLines(MAX_PROD_FILE_LINES + 1, ".token { color: inherit; }"),
    );
    writeFixture(
      failRoot,
      "scripts/check-demo.mjs",
      repeatLines(MAX_PROD_FILE_LINES + 1, "export const step = 1;"),
    );
    writeFixture(
      failRoot,
      "core/adapters/pi/src/extension.js",
      repeatLines(MAX_PROD_FILE_LINES + 1, "const ext = 1;"),
    );
    const failResult = validateStructure(failRoot);
    expect(failResult.ok).toBe(false);
    expect(failResult.violations).toHaveLength(4);
    for (const violation of failResult.violations) {
      expect(violation).toContain("[max-file-lines]");
      expect(violation).toContain("801");
    }
  });

  test("enforces Rust test physical isolation: allows out-of-line mod declarations in mod.rs/lib.rs, rejects cfg(test) helpers, inline mod blocks, nested src/**/tests/, and *_tests.rs", () => {
    const passRoot = makeTempDir("pamu-struct-rust-isolation-pass-");
    writeFixture(
      passRoot,
      "core/runtime/src/lib.rs",
      [
        "#[cfg(test)]",
        "mod tests;",
        "#[cfg(test)]",
        "#[allow(dead_code)]",
        "mod contracts_export;",
        "",
        "// #[cfg(test)] fn commented_out() {}",
        "/* #[cfg(test)]\n   fn block_commented() {} */",
        'const RAW_EXAMPLE: &str = r#"#[cfg(test)] fn raw_string() {}"#;',
        '#[cfg(feature = "test-util")]',
        "pub fn feature_gated() {}",
        "pub fn prod_line() {}",
        "",
      ].join("\n"),
    );
    writeFixture(
      passRoot,
      "core/runtime/src/tests.rs",
      repeatLines(MAX_PROD_FILE_LINES + 50, "// unit test"),
    );
    writeFixture(
      passRoot,
      "core/runtime/tests/acceptance.rs",
      repeatLines(MAX_PROD_FILE_LINES + 50, "// integration test"),
    );
    const passResult = validateStructure(passRoot);
    expect(passResult.ok).toBe(true);
    expect(passResult.violations).toEqual([]);
    expect(
      countProductionLines("fn a() {}\n#[cfg(test)]\nmod tests {}\n"),
    ).toBe(3);

    const failRoot = makeTempDir("pamu-struct-rust-isolation-fail-");
    writeFixture(
      failRoot,
      "core/runtime/src/inline_multiline.rs",
      [
        "pub fn ok() {}",
        "",
        "#[cfg(test)]",
        "// comment between attr and mod",
        "#[allow(dead_code)]",
        "mod tests {",
        "    #[test]",
        "    fn sample() {}",
        "}",
        "",
      ].join("\n"),
    );
    writeFixture(
      failRoot,
      "apps/desktop/src-tauri/src/inline_oneline.rs",
      "pub fn ok() {}\n#[cfg(test)] mod inline_tests { fn sample() {} }\n",
    );
    writeFixture(
      failRoot,
      "core/runtime/src/runtime/tests/unit.rs",
      "#[test]\nfn nested() {}\n",
    );
    writeFixture(
      failRoot,
      "apps/desktop/src-tauri/src/commands/tests/unit.rs",
      "#[test]\nfn nested() {}\n",
    );
    writeFixture(
      failRoot,
      "core/runtime/src/workspace_files/watcher_tests.rs",
      "#[test]\nfn split() {}\n",
    );
    writeFixture(
      failRoot,
      "apps/desktop/src-tauri/src/updater/service_tests.rs",
      "#[test]\nfn split() {}\n",
    );
    writeFixture(
      failRoot,
      "core/runtime/src/helper_leak.rs",
      "#[cfg(test)]\npub(crate) fn test_helper() -> usize { 1 }\n",
    );
    writeFixture(
      failRoot,
      "core/runtime/src/platform_test_gate.rs",
      [
        "#[cfg(",
        "    any(windows, test)",
        ")]",
        "pub(crate) fn win_only() {}",
        "#[cfg_attr(test, allow(dead_code))]",
        "fn cfg_attr_leak() {}",
        "#[allow(dead_code)] #[cfg(test)] fn inline_attr_leak() {}",
        "pub fn runtime_branch() -> bool { cfg!(test) }",
        "",
      ].join("\n"),
    );
    writeFixture(
      failRoot,
      "core/runtime/src/inner_attr/lib.rs",
      "#![cfg(test)]\npub fn inner_gated() {}\n",
    );
    writeFixture(
      failRoot,
      "core/runtime/src/bare_test_attr.rs",
      "#[tokio::test]\nasync fn bare_prod_test() {}\n",
    );

    const failResult = validateStructure(failRoot);
    expect(failResult.ok).toBe(false);
    expect(failResult.violations).toHaveLength(14);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/bare_test_attr.rs:1"),
      ),
    ).toBe(true);
    for (const violation of failResult.violations) {
      expect(violation).toContain("[test-isolation]");
    }
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/helper_leak.rs:1"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/platform_test_gate.rs:1"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/platform_test_gate.rs:5"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/platform_test_gate.rs:7"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/platform_test_gate.rs:8"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/inner_attr/lib.rs:1"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/inline_multiline.rs:3"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("apps/desktop/src-tauri/src/inline_oneline.rs:2"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/runtime/tests"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("apps/desktop/src-tauri/src/commands/tests"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("core/runtime/src/workspace_files/watcher_tests.rs"),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some((v) =>
        v.includes("apps/desktop/src-tauri/src/updater/service_tests.rs"),
      ),
    ).toBe(true);
  });

  test("skips generated, third-party, and valid package-root test files/directories", () => {
    const root = makeTempDir("pamu-struct-exclusions-");
    const oversized = repeatLines(MAX_PROD_FILE_LINES + 100);
    writeFixture(root, "apps/desktop/ui/components/ui/button.tsx", oversized);
    writeFixture(root, "apps/desktop/test/demo.test.ts", oversized);
    writeFixture(root, "scripts/test/demo.test.ts", oversized);
    writeFixture(root, "packages/contracts/index.ts", oversized);
    writeFixture(root, "core/runtime/src/tests.rs", oversized);
    writeFixture(root, "core/runtime/tests/integration.rs", oversized);
    writeFixture(root, "core/adapters/acp/tests/fixtures/replay.ts", oversized);
    writeFixture(root, "core/target/debug/gen.rs", oversized);

    const result = validateStructure(root);
    expect(result.ok).toBe(true);
    expect(result.stats.scannedFiles).toBe(0);
  });

  test("rejects test files, testing helpers, and __tests__ dirs inside TS/JS production trees", () => {
    const root = makeTempDir("pamu-struct-ts-test-isolation-");
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/demo.test.ts",
      "export {};\n",
    );
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/demo.test.tsx",
      "export {};\n",
    );
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/demo.spec.ts",
      "export {};\n",
    );
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/demo.spec.tsx",
      "export {};\n",
    );
    writeFixture(root, "apps/desktop/ui/agent/testing.ts", "export {};\n");
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/__tests__/helper.ts",
      "export {};\n",
    );
    writeFixture(root, "scripts/check-foo.test.ts", "export {};\n");
    writeFixture(root, "scripts/release/testing.ts", "export {};\n");
    writeFixture(root, "packages/shared/foo.spec.ts", "export {};\n");

    const result = validateStructure(root);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(9);
    for (const violation of result.violations) {
      expect(violation).toContain("[test-isolation]");
    }
    expect(
      result.violations.some((v) =>
        v.includes("apps/desktop/ui/features/demo/demo.test.ts"),
      ),
    ).toBe(true);
    expect(
      result.violations.some((v) =>
        v.includes("apps/desktop/ui/agent/testing.ts"),
      ),
    ).toBe(true);
    expect(
      result.violations.some((v) =>
        v.includes("apps/desktop/ui/features/demo/__tests__"),
      ),
    ).toBe(true);
    expect(
      result.violations.some((v) => v.includes("scripts/check-foo.test.ts")),
    ).toBe(true);
    expect(
      result.violations.some((v) => v.includes("packages/shared/foo.spec.ts")),
    ).toBe(true);
  });

  test("passes at 15 direct production files per directory and fails at 16 with zero legacy caps", () => {
    const passRoot = makeTempDir("pamu-struct-dir-pass-");
    for (let i = 1; i <= MAX_DIR_PROD_FILES; i += 1) {
      writeFixture(
        passRoot,
        `apps/desktop/ui/features/demo/file${i}.ts`,
        "export const ok = true;\n",
      );
    }
    expect(validateStructure(passRoot).ok).toBe(true);

    const failRoot = makeTempDir("pamu-struct-dir-fail-");
    // Previously legacy-capped directories must now strictly obey the 15-file hard cap.
    for (let i = 1; i <= MAX_DIR_PROD_FILES + 1; i += 1) {
      writeFixture(
        failRoot,
        `apps/desktop/ui/features/shell/file${i}.ts`,
        "export const ok = true;\n",
      );
    }
    const failResult = validateStructure(failRoot);
    expect(failResult.ok).toBe(false);
    expect(failResult.violations).toHaveLength(1);
    expect(failResult.violations[0]).toContain("[max-dir-files]");
    expect(failResult.violations[0]).toContain("16");
    expect(failResult.violations[0]).toContain("hard cap of 15");
  });

  test("enforces strict unidirectional UI boundaries for ui/lib and ui/state with zero exceptions", () => {
    const libFailRoot = makeTempDir("pamu-struct-lib-fail-");
    writeFixture(
      libFailRoot,
      "apps/desktop/ui/lib/helper.ts",
      [
        'import { foo } from "@/features/foo";',
        'import i18n from "@/i18n";',
        'import { resolveLocale } from "../i18n/runtime";',
        "export const x = { foo, i18n, resolveLocale };",
        "",
      ].join("\n"),
    );
    writeFixture(
      libFailRoot,
      "apps/desktop/ui/lib/i18n.ts",
      [
        'import { fooLocale } from "@/features/foo/i18n";',
        'import { mdLocale } from "../components/markdown/i18n";',
        "export const all = { fooLocale, mdLocale };",
        "",
      ].join("\n"),
    );
    const libFail = validateStructure(libFailRoot);
    expect(libFail.ok).toBe(false);
    expect(libFail.violations).toHaveLength(5);
    expect(libFail.violations[0]).toContain("[unidirectional-dep]");
    expect(
      libFail.violations.some((v) => v.includes("@/features/foo/i18n")),
    ).toBe(true);
    expect(
      libFail.violations.some((v) => v.includes("../components/markdown/i18n")),
    ).toBe(true);
    expect(libFail.violations.some((v) => v.includes('"@/i18n"'))).toBe(true);
    expect(
      libFail.violations.some((v) => v.includes('"../i18n/runtime"')),
    ).toBe(true);

    const stateFailRoot = makeTempDir("pamu-struct-state-fail-");
    writeFixture(
      stateFailRoot,
      "apps/desktop/ui/state/store.ts",
      [
        'import { foo } from "@/features/foo";',
        'import { Button } from "../components/Button";',
        'import { applyLanguagePreference } from "@/i18n";',
        'import type { TranslationKey } from "../i18n";',
        "export const s = { foo, Button, applyLanguagePreference };",
        "export type K = TranslationKey;",
        "",
      ].join("\n"),
    );
    const stateFail = validateStructure(stateFailRoot);
    expect(stateFail.ok).toBe(false);
    expect(stateFail.violations).toHaveLength(4);
    expect(stateFail.violations[0]).toContain("[unidirectional-dep]");
    expect(stateFail.violations[0]).toContain("@/features/foo");
    expect(stateFail.violations[1]).toContain("../components/Button");
    expect(stateFail.violations[2]).toContain("@/i18n");
    expect(stateFail.violations[3]).toContain("../i18n");

    // Top-level `ui/i18n/` is allowed to aggregate feature and component locale dictionaries.
    const i18nTopLevelRoot = makeTempDir("pamu-struct-ui-i18n-pass-");
    writeFixture(
      i18nTopLevelRoot,
      "apps/desktop/ui/i18n/runtime.ts",
      [
        'import { fooLocale } from "@/features/foo/i18n";',
        'import { mdLocale } from "@/components/markdown/i18n";',
        "export const all = { fooLocale, mdLocale };",
        "",
      ].join("\n"),
    );
    expect(validateStructure(i18nTopLevelRoot).ok).toBe(true);
  });

  test("forbids runtime, adapter, testing, or desktop dependencies in core/provider-api/Cargo.toml", () => {
    const cleanManifest = [
      "[package]",
      'name = "pamu-provider-api"',
      "",
      "[dependencies]",
      'serde = "1"',
      'uuid = "1"',
      "",
    ].join("\n");
    expect(
      checkProviderApiManifest(cleanManifest, "core/provider-api/Cargo.toml"),
    ).toEqual([]);

    const root = makeTempDir("pamu-struct-provider-api-");
    writeFixture(
      root,
      "core/provider-api/Cargo.toml",
      [
        "[package]",
        'name = "pamu-provider-api"',
        "",
        "[dependencies]",
        'pamu-agent-runtime = { path = ".." }',
        'pamu-adapter-acp = { path = "../adapters/acp" }',
        'pamu-adapters = { path = "../adapters" }',
        'pamu = { path = "../../apps/desktop/src-tauri" }',
        "",
        "[dev-dependencies]",
        'pamu-runtime-testing = { path = "../runtime-testing" }',
        "",
      ].join("\n"),
    );
    const result = validateStructure(root);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(5);
    expect(result.violations[0]).toContain("pamu-agent-runtime");
    expect(result.violations[1]).toContain("pamu-adapter-acp");
    expect(result.violations[2]).toContain("pamu-adapters");
    expect(result.violations[3]).toContain("pamu");
    expect(result.violations[4]).toContain("pamu-runtime-testing");
  });

  test("enforces max 100-line cap on non-component TS/JS functions while exempting React components, hooks, and store factories", () => {
    const passRoot = makeTempDir("pamu-struct-fn-pass-");
    const exactBody = Array.from(
      { length: MAX_FN_LINES - 2 },
      (_, i) => `  const v${i} = ${i};`,
    ).join("\n");
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/demo/helpers.ts",
      `export function exactLimit(): void {\n${exactBody}\n}\n`,
    );
    const componentBody = Array.from(
      { length: MAX_FN_LINES + 20 },
      (_, i) => `  const v${i} = ${i};`,
    ).join("\n");
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/demo/DemoView.tsx",
      `export function DemoView() {\n${componentBody}\n  return null;\n}\n`,
    );
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/demo/demoStore.ts",
      `export function createDemoStore() {\n${componentBody}\n  return {};\n}\n`,
    );
    expect(validateStructure(passRoot).ok).toBe(true);

    const failRoot = makeTempDir("pamu-struct-fn-fail-");
    const overBody = Array.from(
      { length: MAX_FN_LINES - 1 },
      (_, i) => `  const v${i} = ${i};`,
    ).join("\n");
    writeFixture(
      failRoot,
      "apps/desktop/ui/features/demo/over.ts",
      `export function overLimit(): void {\n${overBody}\n}\n`,
    );
    const failResult = validateStructure(failRoot);
    expect(failResult.ok).toBe(false);
    expect(failResult.violations).toHaveLength(1);
    expect(failResult.violations[0]).toContain("[max-fn-lines]");
    expect(failResult.violations[0]).toContain("overLimit");
  });

  test("enforces assembly-only multi-file UI index barrels and bans test-only hook identifiers in production", () => {
    const root = makeTempDir("pamu-struct-assembly-hook-");
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/sibling.ts",
      "export const ok = true;\n",
    );
    const longIndexFn = Array.from(
      { length: MAX_UI_INDEX_FN_LINES },
      (_, i) => `  const x${i} = ${i};`,
    ).join("\n");
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/index.ts",
      [
        'export { ok } from "./sibling";',
        "export class BadClass {}",
        `export function tooBigInIndex() {\n${longIndexFn}\n}`,
        "",
      ].join("\n"),
    );
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/leaky.ts",
      "export function resetStateForTesting(): void {}\n",
    );

    const result = validateStructure(root);
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((v) => v.includes("[assembly-only-entry]")),
    ).toBe(true);
    expect(result.violations.some((v) => v.includes("tooBigInIndex"))).toBe(
      true,
    );
    expect(
      result.violations.some(
        (v) =>
          v.includes("[no-test-hook]") && v.includes("resetStateForTesting"),
      ),
    ).toBe(true);
  });

  test("enforces zero cross-domain sibling feature imports while allowing features/shell composition and intra-domain imports", () => {
    const passRoot = makeTempDir("pamu-struct-feature-boundary-pass-");
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/shell/Layout.tsx",
      [
        'import { ThreadView } from "@/features/threads";',
        'import { WorkspaceSidePane } from "@/features/workspace/pane";',
        "export const Layout = () => [ThreadView, WorkspaceSidePane];",
      ].join("\n"),
    );
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/threads/ThreadView.tsx",
      [
        'import { ComposerTray } from "@/features/threads/composer";',
        'import { useDraftStore } from "@/state";',
        "export const ThreadView = () => [ComposerTray, useDraftStore];",
      ].join("\n"),
    );
    const passResult = validateStructure(passRoot);
    expect(passResult.ok).toBe(true);
    expect(passResult.violations).toEqual([]);

    const failRoot = makeTempDir("pamu-struct-feature-boundary-fail-");
    writeFixture(
      failRoot,
      "apps/desktop/ui/features/threads/ThreadView.tsx",
      'import { gitStore } from "@/features/workspace/git";\nexport const x = gitStore;\n',
    );
    writeFixture(
      failRoot,
      "apps/desktop/ui/features/providers/detail/Panel.tsx",
      'import { settings } from "../../settings/SettingsView";\nexport const y = settings;\n',
    );
    writeFixture(
      failRoot,
      "apps/desktop/ui/features/usage/Stats.tsx",
      'import { Sidebar } from "@/features/shell";\nexport const z = Sidebar;\n',
    );
    const failResult = validateStructure(failRoot);
    expect(failResult.ok).toBe(false);
    expect(failResult.violations).toHaveLength(3);
    expect(
      failResult.violations.some(
        (v) =>
          v.includes("[feature-boundary]") &&
          v.includes('"threads"') &&
          v.includes('"workspace"'),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some(
        (v) =>
          v.includes("[feature-boundary]") &&
          v.includes('"providers"') &&
          v.includes('"settings"'),
      ),
    ).toBe(true);
    expect(
      failResult.violations.some(
        (v) =>
          v.includes("[feature-boundary]") &&
          v.includes('"usage"') &&
          v.includes('"shell"'),
      ),
    ).toBe(true);
  });

  test("extracts static, re-export, dynamic, and CommonJS imports via TypeScript AST while ignoring comments and strings", () => {
    const source = [
      '// import { fake1 } from "@/features/ignored";',
      "/* import { fake2 } from '@/features/ignored-block'; */",
      'const doc = `import { fake3 } from "@/features/ignored-template";`;',
      'export { Helper } from "@/features/workspace";',
      'const modPromise = import("@/features/terminal");',
      'const cjs = require("../providers/legacy");',
    ].join("\n");

    expect(extractTsImports(source)).toEqual([
      { specifier: "@/features/workspace", line: 4 },
      { specifier: "@/features/terminal", line: 5 },
      { specifier: "../providers/legacy", line: 6 },
    ]);
  });

  test("parses provider-api Cargo.toml via TOML including target subtables, renamed package aliases, and malformed manifests", () => {
    const targetAndAliasToml = [
      "[package]",
      'name = "pamu-provider-api"',
      "",
      "[dependencies]",
      'core_rt = { package = "pamu-agent-runtime", path = ".." }',
      "",
      "[target.'cfg(windows)'.dependencies]",
      'win_host = { package = "pamu", path = "../../apps/desktop/src-tauri" }',
      "",
    ].join("\n");
    const violations = checkProviderApiManifest(
      targetAndAliasToml,
      "core/provider-api/Cargo.toml",
    );
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("pamu-agent-runtime");
    expect(violations[1]).toContain("[target.cfg(windows).dependencies]");

    const invalidViolations = checkProviderApiManifest(
      "[package\nbroken =",
      "core/provider-api/Cargo.toml",
    );
    expect(invalidViolations).toHaveLength(1);
    expect(invalidViolations[0]).toContain("invalid Cargo.toml");
  });

  test("rejects oversized arrow and function expressions in multi-file UI index facades", () => {
    const root = makeTempDir("pamu-struct-index-arrow-");
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/sibling.ts",
      "export const sibling = 1;\n",
    );
    const arrowBody = Array.from(
      { length: MAX_UI_INDEX_FN_LINES },
      (_, i) => `  const v${i} = ${i};`,
    ).join("\n");
    writeFixture(
      root,
      "apps/desktop/ui/features/demo/index.ts",
      [
        'export { sibling } from "./sibling";',
        `export const tooBigArrow = () => {\n${arrowBody}\n};`,
        "",
      ].join("\n"),
    );

    const result = validateStructure(root);
    expect(result.ok).toBe(false);
    expect(
      result.violations.some(
        (v) => v.includes("[assembly-only-entry]") && v.includes("tooBigArrow"),
      ),
    ).toBe(true);
  });
});

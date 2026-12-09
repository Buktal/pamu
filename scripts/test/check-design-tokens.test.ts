/**
 * Unit tests for `scripts/check-design-tokens.mjs` verifying all five DESIGN.md rules,
 * AST-backed TS/JSX comment exemption (including JSX apostrophes and multiline block comments),
 * CSS comment handling, and App.css / components/ui/ exclusions.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { validateDesignTokens } from "../check-design-tokens.mjs";

const tempDirs: string[] = [];

// Creates an isolated temporary workspace root cleaned up after each test.
function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "pamu-design-test-"));
  tempDirs.push(dir);
  return dir;
}

// Writes a UTF-8 file relative to `root`, creating intermediate directories as needed.
function writeFile(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-design-tokens.mjs", () => {
  test("catches built-in text sizes, raw palette classes, ad-hoc opacity, raw colors, and duplicate CSS tokens", () => {
    const root = makeTempWorkspace();
    writeFile(
      root,
      "apps/desktop/ui/App.css",
      ":root {\n  --surface: oklch(0.2 0 0);\n}\n",
    );
    writeFile(
      root,
      "apps/desktop/ui/features/BadView.tsx",
      [
        "export function BadView() {",
        '  return <div className="text-sm bg-red-500 bg-white/10" style={{ color: "#ff00ff" }} />;',
        "}",
      ].join("\n"),
    );
    writeFile(
      root,
      "apps/desktop/ui/features/extra.css",
      ".card {\n  --custom-token: 1px;\n}\n",
    );

    const result = validateDesignTokens(root);
    expect(result.ok).toBe(false);
    expect(result.stats.scannedFiles).toBe(3);
    expect(result.violations).toEqual([
      "apps/desktop/ui/features/BadView.tsx:2 [text-ui-only] text-sm",
      "apps/desktop/ui/features/BadView.tsx:2 [semantic-token-only] bg-red-500",
      "apps/desktop/ui/features/BadView.tsx:2 [no-adhoc-opacity] bg-white/10",
      "apps/desktop/ui/features/BadView.tsx:2 [no-raw-color] #ff00ff",
      "apps/desktop/ui/features/extra.css:2 [single-token-source] --custom-token",
    ]);
  });

  test("ignores tokens inside TS/JSX comments while still flagging code after JSX apostrophes", () => {
    const root = makeTempWorkspace();
    writeFile(
      root,
      "apps/desktop/ui/features/CommentAndProse.tsx",
      [
        "// Avoid text-sm or #123456 in code",
        "/*",
        " * Multi-line comment mentioning bg-blue-500 and rgba(0, 0, 0, 0.5)",
        " */",
        "export function CommentAndProse() {",
        "  return (",
        "    <section>",
        "      {/* Avoid bg-black/50 or text-lg here */}",
        "      <p>User's workspace uses oklch semantic tokens</p>",
        '      <span className="text-base" />',
        "    </section>",
        "  );",
        "}",
      ].join("\n"),
    );

    const result = validateDesignTokens(root);
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      "apps/desktop/ui/features/CommentAndProse.tsx:10 [text-ui-only] text-base",
    ]);
  });

  test("exempts App.css, generated components/ui/, and commented-out CSS token declarations", () => {
    const root = makeTempWorkspace();
    writeFile(
      root,
      "apps/desktop/ui/App.css",
      ":root {\n  --background: oklch(0.99 0 0);\n}\n",
    );
    writeFile(
      root,
      "apps/desktop/ui/components/ui/button.tsx",
      'export const Button = () => <button className="text-sm bg-red-500" />;',
    );
    writeFile(
      root,
      "apps/desktop/ui/features/panel.css",
      [
        "/* Deprecated example:",
        " * --shadow-old: 0 1px 2px;",
        " */",
        '.panel::before { content: "/* keep */"; }',
      ].join("\n"),
    );
    writeFile(
      root,
      "apps/desktop/ui/features/CleanView.tsx",
      'export const CleanView = () => <div className="text-ui-body bg-surface text-foreground" />;',
    );

    const result = validateDesignTokens(root);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.stats.scannedFiles).toBe(3);
  });
});

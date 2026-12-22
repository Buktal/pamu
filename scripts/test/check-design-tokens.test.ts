/**
 * Unit tests for `scripts/check-design-tokens.mjs` verifying DESIGN.md rules:
 * controlled `text-{xs..3xl}` allowance with out-of-scale (`text-4xl..9xl`) / legacy `text-ui-*` rejection,
 * semantic token opacity allowance with raw palette / white / black rejection,
 * button press-shift (`active:translate-y-*`) rejection,
 * AST-backed TS/JSX comment exemption, CSS comment handling, and App.css / components/ui/ exclusions.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { validateDesignTokens } from "#scripts/check-design-tokens.mjs";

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
  test("catches out-of-scale/legacy text sizes, raw palette/white/black classes, raw colors, and duplicate CSS tokens", () => {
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
        '  return <div className="text-4xl text-5xl/tight text-ui-sm text-[13px] text-[15px]/6 bg-red-500 fill-blue-500 stroke-slate-400 from-zinc-900 bg-white/10 shadow-black/20 active:translate-y-px active:translate-y-0.5 active:-translate-y-0.5" style={{ color: "#ff00ff" }} />;',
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
      "apps/desktop/ui/features/BadView.tsx:2 [text-scale-only] text-4xl",
      "apps/desktop/ui/features/BadView.tsx:2 [text-scale-only] text-5xl/tight",
      "apps/desktop/ui/features/BadView.tsx:2 [text-scale-only] text-ui-sm",
      "apps/desktop/ui/features/BadView.tsx:2 [text-scale-only] text-[13px]",
      "apps/desktop/ui/features/BadView.tsx:2 [text-scale-only] text-[15px]/6",
      "apps/desktop/ui/features/BadView.tsx:2 [semantic-token-only] bg-red-500",
      "apps/desktop/ui/features/BadView.tsx:2 [semantic-token-only] fill-blue-500",
      "apps/desktop/ui/features/BadView.tsx:2 [semantic-token-only] stroke-slate-400",
      "apps/desktop/ui/features/BadView.tsx:2 [semantic-token-only] from-zinc-900",
      "apps/desktop/ui/features/BadView.tsx:2 [semantic-token-only] bg-white/10",
      "apps/desktop/ui/features/BadView.tsx:2 [semantic-token-only] shadow-black/20",
      "apps/desktop/ui/features/BadView.tsx:2 [no-press-shift] active:translate-y-px",
      "apps/desktop/ui/features/BadView.tsx:2 [no-press-shift] active:translate-y-0.5",
      "apps/desktop/ui/features/BadView.tsx:2 [no-press-shift] active:-translate-y-0.5",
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
        "// Avoid text-4xl or #123456 in code",
        "/*",
        " * Multi-line comment mentioning bg-blue-500 and rgba(0, 0, 0, 0.5)",
        " */",
        "export function CommentAndProse() {",
        "  return (",
        "    <section>",
        "      {/* Avoid bg-black/50 or text-ui-lg here */}",
        "      <p>User's workspace uses oklch semantic tokens</p>",
        '      <span className="text-4xl" />',
        "    </section>",
        "  );",
        "}",
      ].join("\n"),
    );

    const result = validateDesignTokens(root);
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      "apps/desktop/ui/features/CommentAndProse.tsx:10 [text-scale-only] text-4xl",
    ]);
  });

  test("allows controlled text-{xs..3xl}, semantic token opacity modifiers, App.css, and generated components/ui/", () => {
    const root = makeTempWorkspace();
    writeFile(
      root,
      "apps/desktop/ui/App.css",
      ":root {\n  --background: oklch(0.99 0 0);\n}\n",
    );
    writeFile(
      root,
      "apps/desktop/ui/components/ui/button.tsx",
      'export const Button = () => <button className="text-4xl bg-red-500" />;',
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
      'export const CleanView = () => <div className="text-xs text-sm text-base text-lg text-xl text-2xl text-3xl bg-surface bg-primary/10 border-border/50 text-foreground" />;',
    );

    const result = validateDesignTokens(root);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.stats.scannedFiles).toBe(3);
  });

  test("rejects raw <button> JSX tags in hand-written UI while ignoring comments, prose, and components/ui/", () => {
    const root = makeTempWorkspace();
    writeFile(
      root,
      "apps/desktop/ui/components/ui/button.tsx",
      'export const Button = () => <button type="button" />;',
    );
    writeFile(
      root,
      "apps/desktop/ui/features/ButtonAudit.tsx",
      [
        "// Never write <button> directly",
        "export function ButtonAudit() {",
        "  return (",
        "    <div>",
        '      {/* <button type="button">commented</button> */}',
        '      <span>{"<button>"}</span>',
        '      <button type="button">Raw</button>',
        '      <button type="button" />',
        "    </div>",
        "  );",
        "}",
      ].join("\n"),
    );

    const result = validateDesignTokens(root);
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      "apps/desktop/ui/features/ButtonAudit.tsx:7 [no-raw-button] <button>",
      "apps/desktop/ui/features/ButtonAudit.tsx:8 [no-raw-button] <button>",
    ]);
  });
});

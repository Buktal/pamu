/**
 * Failure-mode and smoke tests for automation linters (`scripts/lint-shell.ts` and
 * `scripts/lint-powershell.ps1`, including PowerShell 5.1 syntax compatibility).
 * Runs in `workspace:automation-lint-test` where `shellcheck` and `PSScriptAnalyzer` are installed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const tempDirs: string[] = [];

// Creates a temporary directory cleaned up after each test case.
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("automation linters", () => {
  test("scripts/lint-shell.ts passes against repository shell scripts", () => {
    const proc = Bun.spawnSync(["bun", "scripts/lint-shell.ts"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
  });

  test("scripts/lint-powershell.ps1 rejects PowerShell 7-only syntax under PSUseCompatibleSyntax", () => {
    const tmp = makeTempDir("pamu-pwsh-lint-");
    fs.writeFileSync(
      path.join(tmp, "bad.ps1"),
      "$value = $env:MISSING ?? 'fallback'\nWrite-Output $value\n",
      "utf8",
    );
    const proc = Bun.spawnSync(
      [
        "pwsh",
        "-NoProfile",
        "-File",
        "scripts/lint-powershell.ps1",
        "-TargetPath",
        tmp,
      ],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const combined =
      new TextDecoder().decode(proc.stdout) +
      new TextDecoder().decode(proc.stderr);
    expect(proc.exitCode).not.toBe(0);
    expect(combined).toContain("PSUseCompatibleSyntax");
  }, 15_000);
});

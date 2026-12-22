/**
 * CLI smoke and failure-mode tests for `scripts/ci-plan.ts`, `scripts/lint-shell.ts`,
 * and `scripts/lint-powershell.ps1` (including PowerShell 5.1 syntax compatibility).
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

describe("CLI automation scripts", () => {
  test("scripts/ci-plan.ts supports --fallback natively under Node and writes all GITHUB_OUTPUT keys", () => {
    const tmp = makeTempDir("pamu-ci-plan-");
    const outputFile = path.join(tmp, "github_output.txt");
    const proc = Bun.spawnSync(["node", "scripts/ci-plan.ts", "--fallback"], {
      cwd: REPO_ROOT,
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const written = fs.readFileSync(outputFile, "utf8");
    expect(written).toContain("base_sha=\n");
    expect(written).toContain("automation_lint=true\n");
    expect(written).toContain("docs=true\n");
    expect(written).toContain("frontend=true\n");
    expect(written).toContain("desktop_build=true\n");
    expect(written).toContain("rust_lint=true\n");
    expect(written).toContain("rust_test=true\n");
    expect(written).toContain("frontend_targets=");
  });

  test("scripts/ci-plan.ts parses piped JSON via Node and clears base_sha for unmapped diffs", () => {
    const tmp = makeTempDir("pamu-ci-plan-pipe-");
    const outputFile = path.join(tmp, "github_output.txt");
    const payload = JSON.stringify({ tasks: {} });
    const proc = Bun.spawnSync(["node", "scripts/ci-plan.ts"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        GITHUB_OUTPUT: outputFile,
        CHANGED_FILES: ".gitignore\n",
        RESOLVED_BASE_SHA: "abc123def456",
      },
      stdin: new TextEncoder().encode(payload),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const written = fs.readFileSync(outputFile, "utf8");
    expect(written).toContain("base_sha=\n");
    expect(written).toContain("frontend=true\n");
    expect(written).toContain("desktop_build=false\n");
    expect(written).toContain("rust_lint=false\n");
    expect(written).toContain("rust_test=false\n");
  });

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

/**
 * CLI smoke and failure-mode tests for `scripts/ci-plan.ts` executed natively under Node.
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
});

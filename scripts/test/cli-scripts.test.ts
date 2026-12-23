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

const SAMPLE_ALL_TASKS = {
  tasks: {
    workspace: {
      lint: { tags: ["ci-frontend", "ci-docs", "ci-docs-shared"] },
      typecheck: { tags: ["ci-frontend"] },
      "check-ipc-coverage": { tags: ["ci-frontend"] },
      "docs-test": { tags: ["ci-docs"] },
      actionlint: { tags: ["ci-automation"] },
      "cargo-deny": { tags: ["ci-rust-lint"] },
      "rust-clippy": { tags: ["ci-rust-lint", "ci-rust-platform"] },
      "rust-test": { tags: ["ci-rust-test", "ci-rust-platform"] },
    },
    desktop: {
      test: { tags: ["ci-frontend"] },
      build: { tags: ["ci-desktop-build"] },
    },
  },
};

describe("CLI automation scripts", () => {
  test("scripts/ci-plan.ts supports --fallback natively under Node and writes all GITHUB_OUTPUT keys", () => {
    const tmp = makeTempDir("pamu-ci-plan-");
    const allTasksFile = path.join(tmp, "all-tasks.json");
    const outputFile = path.join(tmp, "github_output.txt");
    fs.writeFileSync(allTasksFile, JSON.stringify(SAMPLE_ALL_TASKS), "utf8");
    const proc = Bun.spawnSync(
      ["node", "scripts/ci-plan.ts", "--fallback", "--all", allTasksFile],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, GITHUB_OUTPUT: outputFile },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(proc.exitCode).toBe(0);
    const written = fs.readFileSync(outputFile, "utf8");
    expect(written).toContain("automation_lint=true\n");
    expect(written).toContain("automation_targets=workspace:actionlint\n");
    expect(written).toContain("docs=true\n");
    expect(written).toContain("frontend=true\n");
    expect(written).toContain("desktop:test");
    expect(written).toContain("workspace:check-ipc-coverage");
    expect(written).toContain("desktop_build=true\n");
    expect(written).toContain("rust_lint=true\n");
    expect(written).toContain("rust_test=true\n");
    expect(written).toContain("rust_platform=true\n");
  });

  test("scripts/ci-plan.ts parses piped JSON via Node and fails safe with all frontend targets on unmapped diffs", () => {
    const tmp = makeTempDir("pamu-ci-plan-pipe-");
    const allTasksFile = path.join(tmp, "all-tasks.json");
    const outputFile = path.join(tmp, "github_output.txt");
    fs.writeFileSync(allTasksFile, JSON.stringify(SAMPLE_ALL_TASKS), "utf8");
    const payload = JSON.stringify({ tasks: {} });
    const proc = Bun.spawnSync(
      ["node", "scripts/ci-plan.ts", "--all", allTasksFile],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputFile,
          CHANGED_FILES: ".gitignore\n",
        },
        stdin: new TextEncoder().encode(payload),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(proc.exitCode).toBe(0);
    const written = fs.readFileSync(outputFile, "utf8");
    expect(written).toContain("frontend=true\n");
    expect(written).toContain("workspace:typecheck");
    expect(written).toContain("desktop_build=false\n");
    expect(written).toContain("rust_lint=false\n");
    expect(written).toContain("rust_test=false\n");
    expect(written).toContain("rust_platform=false\n");
  });
});

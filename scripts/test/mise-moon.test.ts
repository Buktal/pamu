/**
 * Regression invariants for `mise.toml` single-source tool version locks, `.moon/` workspace
 * orchestration, atomic single-command Moon tasks, CI plan routing, and live affected-task coverage.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { FRONTEND_CI_TARGETS, planCiJobs } from "#scripts/ci-plan.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Queries `moon query affected --downstream deep` with a synthetic list of changed POSIX paths.
async function queryMoonAffected(
  changedFiles: string[],
  extraEnv?: Record<string, string>,
): Promise<{
  projects: string[];
  tasks: string[];
}> {
  const proc = Bun.spawn(
    ["moon", "query", "affected", "--downstream", "deep"],
    {
      cwd: REPO_ROOT,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      stdin: new Response(`${changedFiles.join("\n")}\n`),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `moon query affected failed (exit ${exitCode}): ${stderr || stdout}`,
    );
  }
  const parsed = JSON.parse(stdout) as {
    projects?: Record<string, unknown>;
    tasks?: Record<string, unknown>;
  };
  return {
    projects: Object.keys(parsed.projects ?? {}).sort(),
    tasks: Object.keys(parsed.tasks ?? {}).sort(),
  };
}

describe("mise + moon toolchain lock and task orchestration invariants", () => {
  test("mise.toml and mise.lock pin all required tools and align with rust-toolchain.toml and ci.Dockerfile", () => {
    const miseToml = parseToml(
      readFileSync(join(REPO_ROOT, "mise.toml"), "utf8"),
    ) as { tools?: Record<string, unknown> };
    const tools = miseToml.tools ?? {};

    for (const requiredTool of [
      "bun",
      "node",
      "rust",
      "moon",
      "ast-grep",
      "cargo-nextest",
      "cargo-deny",
      "github:Boshen/cargo-shear",
      "git-cliff",
      "tauri-cli",
      "actionlint",
      "shellcheck",
      "zizmor",
    ]) {
      expect(
        tools[requiredTool],
        `Missing tool in mise.toml: ${requiredTool}`,
      ).toBeDefined();
    }
    expect(String(tools.node)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(existsSync(join(REPO_ROOT, "mise.lock"))).toBe(true);

    const rustToolchain = parseToml(
      readFileSync(join(REPO_ROOT, "rust-toolchain.toml"), "utf8"),
    ) as { toolchain?: { channel?: string } };
    const miseRust = tools.rust as string | { version?: string };
    const miseRustVersion =
      typeof miseRust === "string" ? miseRust : miseRust.version;
    expect(miseRustVersion).toBe(rustToolchain.toolchain?.channel);

    expect(
      existsSync(join(REPO_ROOT, ".github", "actions", "install-git-cliff")),
    ).toBe(false);

    const dockerfile = readFileSync(
      join(REPO_ROOT, "docker", "ci.Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain("FROM ubuntu:24.04@sha256:");
    expect(dockerfile).toContain(
      "COPY mise.toml mise.lock rust-toolchain.toml",
    );
    expect(dockerfile).toContain("MISE_LOCKED=1");
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).not.toMatch(/curl\s+[^|\r\n]+\|\s*(?:sh|bash)\b/);
    expect(dockerfile).not.toContain("ARG BUN_VERSION=");
    expect(dockerfile).not.toContain("ARG NEXTEST_VERSION=");
  });

  test("no moon.yml uses multi-line script blocks (prevents Windows fail-open) and legacy runner scripts remain removed", () => {
    for (const moonFile of [
      "moon.yml",
      "apps/desktop/moon.yml",
      "packages/claude-bridge/moon.yml",
    ]) {
      const parsed = Bun.YAML.parse(
        readFileSync(join(REPO_ROOT, moonFile), "utf8"),
      ) as { tasks?: Record<string, { script?: unknown }> };
      for (const [taskName, task] of Object.entries(parsed.tasks ?? {})) {
        expect(
          task.script,
          `${moonFile} task "${taskName}" must use atomic single-command tasks instead of script:`,
        ).toBeUndefined();
      }
    }

    for (const removed of [
      "scripts/check-ci.mjs",
      "scripts/check-changed.mjs",
      "scripts/check-fast.mjs",
      "scripts/typecheck.mjs",
      "scripts/test/check-ci.test.ts",
      "scripts/test/check-changed.test.ts",
      "scripts/check-contracts-symmetry.mjs",
      "scripts/contracts-symmetry/ipc.mjs",
      "scripts/test/check-contracts-symmetry.test.ts",
    ]) {
      expect(existsSync(join(REPO_ROOT, removed))).toBe(false);
    }

    const ciWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "ci.yml"),
      "utf8",
    );
    expect(ciWorkflow).not.toContain("dorny/paths-filter");
    expect(ciWorkflow).toContain("uses: ./.github/actions/setup-toolchain");
    expect(ciWorkflow).toContain("moon query affected --downstream deep");
    expect(ciWorkflow).toContain(
      'moon ci --downstream none --base "$BASE_SHA"',
    );
    expect(ciWorkflow).toContain("node scripts/ci-plan.ts");
    expect(ciWorkflow).toContain("needs.plan.outputs.frontend_targets");
    expect(FRONTEND_CI_TARGETS.length).toBeGreaterThan(0);
    expect(FRONTEND_CI_TARGETS).toContain("workspace:js-audit");

    const tauriConf = JSON.parse(
      readFileSync(
        join(REPO_ROOT, "apps", "desktop", "src-tauri", "tauri.conf.json"),
        "utf8",
      ),
    ) as {
      build?: {
        beforeDevCommand?: unknown;
        beforeBuildCommand?: unknown;
      };
    };
    expect(tauriConf.build?.beforeDevCommand).toBe("moon run desktop:dev");
    expect(tauriConf.build?.beforeBuildCommand).toBe("moon run desktop:build");

    const moonToolchains = Bun.YAML.parse(
      readFileSync(join(REPO_ROOT, ".moon", "toolchains.yml"), "utf8"),
    ) as {
      typescript?: {
        syncProjectReferences?: boolean;
        routeOutDirToCache?: boolean;
      };
    };
    expect(moonToolchains.typescript?.syncProjectReferences).toBe(true);
    expect(moonToolchains.typescript?.routeOutDirToCache).toBe(false);
  });

  test("moon affected tasks and CI plan route docs, unmapped files, desktop tests, workflows, and adapters accurately", async () => {
    const adapterFiles = [
      "core/adapters/codex/src/lib.rs",
      "core/adapters/acp/src/lib.rs",
      "core/adapters/claude/src/lib.rs",
      "core/adapters/opencode/src/lib.rs",
      "core/adapters/pi/src/lib.rs",
    ];
    const [
      adapterResults,
      bridgeAffected,
      docsAffected,
      designMdAffected,
      piExtAffected,
      unmappedAffected,
      testFileAffected,
      wfAffected,
      knipAffected,
      shellAffected,
      pwshAffected,
      publicAssetAffected,
      docsCiAffected,
      astRuleAffected,
      bunLockAffected,
    ] = await Promise.all([
      Promise.all(adapterFiles.map((file) => queryMoonAffected([file]))),
      queryMoonAffected(["packages/claude-bridge/src/index.ts"]),
      queryMoonAffected(["docs/README.md"]),
      queryMoonAffected(["DESIGN.md"]),
      queryMoonAffected(["core/adapters/pi/src/extension.js"]),
      queryMoonAffected([".gitignore"]),
      queryMoonAffected(["apps/desktop/test/foo.test.ts"]),
      queryMoonAffected([".github/workflows/ci.yml"]),
      queryMoonAffected(["knip.json"]),
      queryMoonAffected(["scripts/release/build-macos-release.sh"]),
      queryMoonAffected(["scripts/release/build-windows-release.ps1"]),
      queryMoonAffected(["apps/desktop/public/icon.png"], { CI: "true" }),
      queryMoonAffected(["docs/README.md"], { CI: "true" }),
      queryMoonAffected([
        ".config/ast-grep/rules/design/design-no-raw-palette-color.yml",
      ]),
      queryMoonAffected(["bun.lock"]),
    ]);

    for (const affected of adapterResults) {
      expect(affected.tasks).toContain("workspace:rust-fmt");
      expect(affected.tasks).toContain("workspace:rust-check-prod");
      expect(affected.tasks).toContain("workspace:rust-clippy");
      expect(affected.tasks).toContain("workspace:rust-test");
      expect(affected.tasks).toContain("workspace:scripts-test");
    }

    expect(bridgeAffected.tasks).toContain("claude-bridge:build");
    expect(bridgeAffected.tasks).toContain("claude-bridge:test");
    expect(bridgeAffected.tasks).toContain("workspace:rust-clippy");
    expect(bridgeAffected.tasks).toContain("workspace:rust-test");

    // 1. Pure docs change takes the fast `docs` job without triggering `frontend`, `ast-grep-scan`, or Rust jobs.
    expect(docsAffected.tasks).toContain("workspace:lint");
    expect(docsAffected.tasks).toContain("workspace:docs-test");
    expect(docsAffected.tasks).toContain("workspace:docs-links");
    expect(docsAffected.tasks).toContain("workspace:repo-invariants");
    expect(docsAffected.tasks).not.toContain("workspace:rust-test");
    expect(docsAffected.tasks).not.toContain("workspace:rust-clippy");
    expect(designMdAffected.tasks).not.toContain("workspace:ast-grep-scan");
    expect(piExtAffected.tasks).toContain("workspace:lint");
    expect(piExtAffected.tasks).toContain("workspace:ast-grep-scan");
    const docsPlan = planCiJobs(
      docsAffected.tasks,
      ["docs/README.md"],
      "deadbeef",
    );
    expect(docsPlan).toEqual({
      baseSha: "deadbeef",
      automationLint: false,
      docs: true,
      frontend: false,
      desktopBuild: false,
      rustLint: false,
      rustTest: false,
    });

    // 2. Unmapped file (`.gitignore`) triggers fail-safe `frontend=true` AND clears `baseSha` to prevent 0-task green pass.
    const unmappedPlan = planCiJobs(
      unmappedAffected.tasks,
      [".gitignore"],
      "deadbeef",
    );
    expect(unmappedPlan.frontend).toBe(true);
    expect(unmappedPlan.desktopBuild).toBe(false);
    expect(unmappedPlan.baseSha).toBe("");

    // 3. Desktop test edits affect `desktop:test`, `workspace:repo-invariants`, `workspace:typecheck` and route to `frontend`.
    expect(testFileAffected.tasks).toContain("desktop:test");
    expect(testFileAffected.tasks).toContain("workspace:repo-invariants");
    expect(testFileAffected.tasks).toContain("workspace:typecheck");
    const testPlan = planCiJobs(
      testFileAffected.tasks,
      ["apps/desktop/test/foo.test.ts"],
      "deadbeef",
    );
    expect(testPlan).toEqual({
      baseSha: "deadbeef",
      automationLint: false,
      docs: false,
      frontend: true,
      desktopBuild: false,
      rustLint: false,
      rustTest: false,
    });

    // 4. Workflow and script edits trigger `automation_lint=true` without triggering Rust jobs, and unrelated config edits do not trigger `automation-lint`.
    expect(wfAffected.tasks).toContain("workspace:actionlint");
    expect(wfAffected.tasks).toContain("workspace:zizmor");
    expect(wfAffected.tasks).toContain("workspace:automation-lint");
    expect(wfAffected.tasks).not.toContain("workspace:docs-test");
    const wfPlan = planCiJobs(
      wfAffected.tasks,
      [".github/workflows/ci.yml"],
      "deadbeef",
    );
    expect(wfPlan.automationLint).toBe(true);
    expect(wfPlan.rustLint).toBe(false);
    expect(wfPlan.rustTest).toBe(false);

    expect(knipAffected.tasks).not.toContain("workspace:automation-lint");
    expect(knipAffected.tasks).not.toContain("workspace:actionlint");

    // Shell and PowerShell script edits trigger `automation_lint=true` via `workspace:automation-lint`.
    expect(shellAffected.tasks).toContain("workspace:shellcheck");
    expect(shellAffected.tasks).toContain("workspace:automation-lint");
    const shellPlan = planCiJobs(
      shellAffected.tasks,
      ["scripts/release/build-macos-release.sh"],
      "deadbeef",
    );
    expect(shellPlan.automationLint).toBe(true);
    expect(shellPlan.rustLint).toBe(false);
    expect(shellPlan.rustTest).toBe(false);

    expect(pwshAffected.tasks).toContain("workspace:pwsh-lint");
    expect(pwshAffected.tasks).toContain("workspace:automation-lint");
    expect(pwshAffected.tasks).toContain("workspace:automation-lint-test");
    const pwshPlan = planCiJobs(
      pwshAffected.tasks,
      ["scripts/release/build-windows-release.ps1"],
      "deadbeef",
    );
    expect(pwshPlan.automationLint).toBe(true);
    expect(pwshPlan.rustLint).toBe(false);
    expect(pwshPlan.rustTest).toBe(false);

    // 5. Public asset edit triggers `desktop:build` even when `CI=true`, and docs edits keep `repo-invariants-docs` enabled in CI.
    expect(publicAssetAffected.tasks).toContain("desktop:build");
    expect(docsCiAffected.tasks).toContain("workspace:repo-invariants-docs");
    const publicPlan = planCiJobs(
      publicAssetAffected.tasks,
      ["apps/desktop/public/icon.png"],
      "deadbeef",
    );
    expect(publicPlan.frontend).toBe(true);
    expect(publicPlan.desktopBuild).toBe(true);
    expect(publicPlan.baseSha).toBe("deadbeef");

    // 6. AST rule edits invalidate both `ast-grep-test` and `ast-grep-scan`.
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep-test");
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep-scan");
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep");

    // 7. Lockfile edits trigger `workspace:js-audit` and route to the `frontend` CI job.
    expect(bunLockAffected.tasks).toContain("workspace:js-audit");
    const bunLockPlan = planCiJobs(
      bunLockAffected.tasks,
      ["bun.lock"],
      "deadbeef",
    );
    expect(bunLockPlan.frontend).toBe(true);
  }, 30_000);
});

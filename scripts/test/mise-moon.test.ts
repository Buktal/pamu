/**
 * Regression invariants for `mise.toml` single-source tool version locks, `.moon/` workspace
 * orchestration, atomic single-command Moon tasks, CI plan routing, and live affected-task coverage.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  type MoonTaskDescriptor,
  parseMoonTasksPayload,
  planCiJobs,
} from "#scripts/ci-plan.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Queries full task catalog with tags from `moon query tasks`.
async function queryAllMoonTasks(): Promise<MoonTaskDescriptor[]> {
  const proc = Bun.spawn(["moon", "query", "tasks"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `moon query tasks failed (exit ${exitCode}): ${stderr || stdout}`,
    );
  }
  return parseMoonTasksPayload(JSON.parse(stdout));
}

// Queries `moon query tasks --affected --downstream deep` with a synthetic list of changed POSIX paths.
async function queryMoonAffected(
  changedFiles: string[],
  extraEnv: Record<string, string | undefined> = { CI: "true" },
): Promise<{
  descriptors: MoonTaskDescriptor[];
  tasks: string[];
}> {
  const mergedEnv = { ...process.env };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) {
      delete mergedEnv[key];
    } else {
      mergedEnv[key] = value;
    }
  }
  const proc = Bun.spawn(
    ["moon", "query", "tasks", "--affected", "--downstream", "deep"],
    {
      cwd: REPO_ROOT,
      env: mergedEnv,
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
      `moon query tasks --affected failed (exit ${exitCode}): ${stderr || stdout}`,
    );
  }
  const descriptors = parseMoonTasksPayload(JSON.parse(stdout));
  return {
    descriptors,
    tasks: descriptors.map((d) => d.target),
  };
}

describe("mise + moon toolchain lock and task orchestration invariants", () => {
  test("mise.toml and mise.lock pin all required tools and keep Rust solely in rust-toolchain.toml", () => {
    const miseToml = parseToml(
      readFileSync(join(REPO_ROOT, "mise.toml"), "utf8"),
    ) as {
      settings?: { idiomatic_version_file_enable_tools?: string[] };
      tools?: Record<string, unknown>;
    };
    const tools = miseToml.tools ?? {};

    for (const requiredTool of [
      "bun",
      "node",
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
    expect(tools.rust).toBeUndefined();
    expect(miseToml.settings?.idiomatic_version_file_enable_tools).toContain(
      "rust",
    );
    expect(String(tools.node)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(existsSync(join(REPO_ROOT, "mise.lock"))).toBe(true);

    const rustToolchain = parseToml(
      readFileSync(join(REPO_ROOT, "rust-toolchain.toml"), "utf8"),
    ) as { toolchain?: { channel?: string; components?: string[] } };
    expect(rustToolchain.toolchain?.channel).toMatch(/^\d+\.\d+\.\d+$/);
    expect(rustToolchain.toolchain?.components).toContain("rustfmt");
    expect(rustToolchain.toolchain?.components).toContain("clippy");

    expect(
      existsSync(join(REPO_ROOT, ".github", "actions", "install-git-cliff")),
    ).toBe(false);
    expect(existsSync(join(REPO_ROOT, "scripts", "lint-shell.ts"))).toBe(false);

    const dockerfile = readFileSync(
      join(REPO_ROOT, "docker", "ci.Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain("FROM ubuntu:24.04@sha256:");
    expect(dockerfile).toContain("COPY --from=jdxcode/mise:");
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).not.toMatch(/curl\s+[^|\r\n]+\|\s*(?:sh|bash)\b/);
    expect(dockerfile).not.toContain("COPY mise.toml");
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
    expect(ciWorkflow).toContain(
      "moon query tasks --affected --downstream deep",
    );
    expect(ciWorkflow).not.toContain("--downstream none");
    expect(ciWorkflow).toContain("node scripts/ci-plan.ts");
    expect(ciWorkflow).toContain("needs.plan.outputs.frontend_targets");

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
      allTasks,
      adapterResults,
      bridgeAffected,
      docsAffected,
      designMdAffected,
      piExtAffected,
      unmappedAffected,
      testFileAffected,
      uiFileAffected,
      denyTomlAffected,
      wfAffected,
      knipAffected,
      shellAffected,
      pwshAffected,
      publicAssetAffected,
      docsCiAffected,
      astRuleAffected,
      bunLockAffected,
    ] = await Promise.all([
      queryAllMoonTasks(),
      Promise.all(adapterFiles.map((file) => queryMoonAffected([file]))),
      queryMoonAffected(["packages/claude-bridge/src/index.ts"]),
      queryMoonAffected(["docs/README.md"]),
      queryMoonAffected(["DESIGN.md"]),
      queryMoonAffected(["core/adapters/pi/src/extension.js"]),
      queryMoonAffected([".gitignore"]),
      queryMoonAffected(["apps/desktop/test/foo.test.ts"]),
      queryMoonAffected(["apps/desktop/ui/App.tsx"]),
      queryMoonAffected([".config/deny.toml"]),
      queryMoonAffected([".github/workflows/ci.yml"]),
      queryMoonAffected(["knip.json"]),
      queryMoonAffected(["scripts/release/build-macos-release.sh"]),
      queryMoonAffected(["scripts/release/build-windows-release.ps1"]),
      queryMoonAffected(["apps/desktop/public/icon.png"]),
      queryMoonAffected(["docs/README.md"], { CI: undefined }),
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

    // Claude bridge edits run bridge build/test, scripts-test, and rust-test without pointless Rust Clippy/Win/macOS runs.
    expect(bridgeAffected.tasks).toContain("claude-bridge:build");
    expect(bridgeAffected.tasks).toContain("claude-bridge:test");
    expect(bridgeAffected.tasks).toContain("workspace:scripts-test");
    expect(bridgeAffected.tasks).toContain("workspace:docs-test");
    expect(bridgeAffected.tasks).toContain("workspace:rust-test");
    expect(bridgeAffected.tasks).not.toContain("workspace:rust-clippy");
    const bridgePlan = planCiJobs(bridgeAffected.descriptors, allTasks, [
      "packages/claude-bridge/src/index.ts",
    ]);
    expect(bridgePlan.frontend).toBe(true);
    expect(bridgePlan.frontendTargets).toContain("workspace:scripts-test");
    expect(bridgePlan.rustLint).toBe(false);
    expect(bridgePlan.rustTest).toBe(true);

    // Editing .config/deny.toml runs only cargo-deny, not full Clippy or Win/macOS platform checks.
    const denyPlan = planCiJobs(denyTomlAffected.descriptors, allTasks, [
      ".config/deny.toml",
    ]);
    expect(denyPlan.rustLint).toBe(true);
    expect(denyPlan.rustLintTargets).toEqual(["workspace:cargo-deny"]);
    expect(denyPlan.rustPlatform).toBe(false);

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
    const docsPlan = planCiJobs(docsAffected.descriptors, allTasks, [
      "docs/README.md",
    ]);
    expect(docsPlan.docs).toBe(true);
    expect(docsPlan.docsTargets).toContain("workspace:docs-test");
    expect(docsPlan.docsTargets).toContain("workspace:docs-links");
    expect(docsPlan.docsTargets).toContain("workspace:repo-invariants-docs");
    expect(docsPlan.frontend).toBe(false);
    expect(docsPlan.rustLint).toBe(false);
    expect(docsPlan.rustTest).toBe(false);
    expect(docsPlan.rustPlatform).toBe(false);

    // 2. Unmapped file (`.gitignore`) triggers fail-safe `frontend=true` with all frontend targets.
    const unmappedPlan = planCiJobs(unmappedAffected.descriptors, allTasks, [
      ".gitignore",
    ]);
    expect(unmappedPlan.frontend).toBe(true);
    expect(unmappedPlan.frontendTargets).toContain("workspace:typecheck");
    expect(unmappedPlan.frontendTargets).toContain("workspace:js-audit");
    expect(unmappedPlan.desktopBuild).toBe(false);

    // 3. Desktop test and UI edits include `workspace:check-ipc-coverage` in exact `frontendTargets` (no downstream-none bypass).
    expect(testFileAffected.tasks).toContain("desktop:test");
    expect(testFileAffected.tasks).toContain("workspace:check-ipc-coverage");
    expect(testFileAffected.tasks).toContain("workspace:repo-invariants");
    expect(testFileAffected.tasks).toContain("workspace:typecheck");
    const testPlan = planCiJobs(testFileAffected.descriptors, allTasks, [
      "apps/desktop/test/foo.test.ts",
    ]);
    expect(testPlan.frontend).toBe(true);
    expect(testPlan.frontendTargets).toContain("desktop:test");
    expect(testPlan.frontendTargets).toContain("workspace:check-ipc-coverage");
    expect(testPlan.desktopBuild).toBe(false);
    expect(testPlan.rustLint).toBe(false);

    const uiPlan = planCiJobs(uiFileAffected.descriptors, allTasks, [
      "apps/desktop/ui/App.tsx",
    ]);
    expect(uiPlan.frontend).toBe(true);
    expect(uiPlan.frontendTargets).toContain("workspace:check-ipc-coverage");
    expect(uiPlan.frontendTargets).toContain("workspace:scripts-test");
    expect(uiPlan.desktopBuild).toBe(true);

    // 4. Workflow and script edits trigger `automation_lint=true` without triggering Rust jobs, and unrelated config edits do not trigger `automation-lint`.
    expect(wfAffected.tasks).toContain("workspace:actionlint");
    expect(wfAffected.tasks).toContain("workspace:zizmor");
    expect(wfAffected.tasks).toContain("workspace:automation-lint");
    const wfPlan = planCiJobs(wfAffected.descriptors, allTasks, [
      ".github/workflows/ci.yml",
    ]);
    expect(wfPlan.automationLint).toBe(true);
    expect(wfPlan.automationTargets).toContain("workspace:actionlint");
    expect(wfPlan.automationTargets).toContain("workspace:zizmor");
    expect(wfPlan.rustLint).toBe(false);
    expect(wfPlan.rustTest).toBe(false);

    expect(knipAffected.tasks).not.toContain("workspace:automation-lint");
    expect(knipAffected.tasks).not.toContain("workspace:actionlint");

    // Shell and PowerShell script edits trigger exact automation targets without Rust jobs.
    expect(shellAffected.tasks).toContain("workspace:shellcheck");
    expect(shellAffected.tasks).toContain("workspace:automation-lint");
    const shellPlan = planCiJobs(shellAffected.descriptors, allTasks, [
      "scripts/release/build-macos-release.sh",
    ]);
    expect(shellPlan.automationLint).toBe(true);
    expect(shellPlan.automationTargets).toContain("workspace:shellcheck");
    expect(shellPlan.rustLint).toBe(false);
    expect(shellPlan.rustTest).toBe(false);

    expect(pwshAffected.tasks).toContain("workspace:pwsh-lint");
    expect(pwshAffected.tasks).toContain("workspace:automation-lint");
    expect(pwshAffected.tasks).toContain("workspace:automation-lint-test");
    const pwshPlan = planCiJobs(pwshAffected.descriptors, allTasks, [
      "scripts/release/build-windows-release.ps1",
    ]);
    expect(pwshPlan.automationLint).toBe(true);
    expect(pwshPlan.automationTargets).toContain("workspace:pwsh-lint");
    expect(pwshPlan.rustLint).toBe(false);
    expect(pwshPlan.rustTest).toBe(false);

    // 5. Public asset edit triggers `desktop:build` in CI, while local (non-CI) affected queries skip CI-only fast-path duplicates.
    expect(publicAssetAffected.tasks).toContain("desktop:build");
    expect(docsCiAffected.tasks).not.toContain(
      "workspace:repo-invariants-docs",
    );
    expect(docsCiAffected.tasks).not.toContain("workspace:docs-test");
    expect(docsCiAffected.tasks).toContain("workspace:scripts-test");
    const publicPlan = planCiJobs(publicAssetAffected.descriptors, allTasks, [
      "apps/desktop/public/icon.png",
    ]);
    expect(publicPlan.desktopBuild).toBe(true);

    // 6. AST rule edits invalidate both `ast-grep-test` and `ast-grep-scan`.
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep-test");
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep-scan");
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep");

    // 7. Lockfile edits trigger `workspace:js-audit` and route to the `frontend` CI job.
    expect(bunLockAffected.tasks).toContain("workspace:js-audit");
    const bunLockPlan = planCiJobs(bunLockAffected.descriptors, allTasks, [
      "bun.lock",
    ]);
    expect(bunLockPlan.frontend).toBe(true);
    expect(bunLockPlan.frontendTargets).toContain("workspace:js-audit");
  }, 30_000);
});

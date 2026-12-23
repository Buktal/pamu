/**
 * Regression invariants for `.config/mise.toml` single-source tool version locks, `.moon/`
 * workspace orchestration, atomic single-command Moon tasks, and live affected-task CI routing.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  type MoonTaskDescriptor,
  parseMoonTasksPayload,
  planCiJobs,
} from "#scripts/ci-plan.ts";

import { REPO_ROOT, readRepoUtf8 } from "./support";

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
  test(".config/mise.toml and .config/mise.lock pin all required tools and keep Rust solely in rust-toolchain.toml", () => {
    const miseToml = parseToml(readRepoUtf8(".config", "mise.toml")) as {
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
      "gitleaks",
      "shellcheck",
      "zizmor",
    ]) {
      expect(
        tools[requiredTool],
        `Missing tool in .config/mise.toml: ${requiredTool}`,
      ).toBeDefined();
    }
    expect(tools.rust).toBeUndefined();
    expect(String(tools.node)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(existsSync(join(REPO_ROOT, ".config", "mise.lock"))).toBe(true);

    const rustToolchain = parseToml(readRepoUtf8("rust-toolchain.toml")) as {
      toolchain?: { channel?: string; components?: string[] };
    };
    expect(rustToolchain.toolchain?.channel).toMatch(/^\d+\.\d+\.\d+$/);
    expect(rustToolchain.toolchain?.components).toContain("rustfmt");
    expect(rustToolchain.toolchain?.components).toContain("clippy");

    const dockerfile = readRepoUtf8("docker", "ci.Dockerfile");
    expect(dockerfile).toContain("FROM ubuntu:24.04@sha256:");
    expect(dockerfile).toContain("COPY --from=jdxcode/mise:");
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).toMatch(/^USER\s+runner$/m);
    expect(dockerfile).not.toMatch(/curl\s+[^|\r\n]+\|\s*(?:sh|bash)\b/);
  });

  test("all moon.yml files use atomic single-command tasks and align with Tauri and CI planning", () => {
    for (const moonFile of [
      "moon.yml",
      "apps/desktop/moon.yml",
      "packages/claude-bridge/moon.yml",
    ]) {
      const parsed = Bun.YAML.parse(readRepoUtf8(...moonFile.split("/"))) as {
        tasks?: Record<
          string,
          { script?: unknown; options?: { runInCI?: unknown } }
        >;
      };
      for (const [taskName, task] of Object.entries(parsed.tasks ?? {})) {
        expect(
          task.script,
          `${moonFile} task "${taskName}" must use atomic single-command tasks instead of script:`,
        ).toBeUndefined();
      }
      if (moonFile === "moon.yml") {
        const stubsRunInCI =
          parsed.tasks?.["tauri-resource-stubs"]?.options?.runInCI;
        expect(stubsRunInCI).not.toBe("skip");
        expect(stubsRunInCI).not.toBe(false);
      }
    }

    const ciWorkflow = readRepoUtf8(".github", "workflows", "ci.yml");
    expect(ciWorkflow).toContain("uses: ./.github/actions/setup-toolchain");
    expect(ciWorkflow).toContain(
      "moon query tasks --affected --downstream deep",
    );
    expect(ciWorkflow).not.toContain("--downstream none");
    expect(ciWorkflow).toContain("node scripts/ci-plan.ts");

    const tauriConf = JSON.parse(
      readRepoUtf8("apps", "desktop", "src-tauri", "tauri.conf.json"),
    ) as {
      build?: { beforeDevCommand?: unknown; beforeBuildCommand?: unknown };
    };
    expect(tauriConf.build?.beforeDevCommand).toBe("moon run desktop:dev");
    expect(tauriConf.build?.beforeBuildCommand).toBe("moon run desktop:build");

    const moonToolchains = Bun.YAML.parse(
      readRepoUtf8(".moon", "toolchains.yml"),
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
      "core/adapters/claude/src/lib.rs",
      "core/adapters/acp/src/lib.rs",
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
      docsLocalAffected,
      astRuleAffected,
      bunLockAffected,
      contractsOnlyAffected,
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
      queryMoonAffected(["packages/contracts/bindings.ts"]),
    ]);

    for (const affected of adapterResults) {
      expect(affected.tasks).toContain("workspace:rust-fmt");
      expect(affected.tasks).toContain("workspace:rust-check-prod");
      expect(affected.tasks).toContain("workspace:rust-clippy");
      expect(affected.tasks).toContain("workspace:rust-test");
      expect(affected.tasks).toContain("workspace:scripts-test");
      const adapterPlan = planCiJobs(affected.descriptors, allTasks, [
        "core/adapters/claude/src/lib.rs",
      ]);
      expect(adapterPlan.rustTestTargets).toContain("workspace:rust-test");
      expect(adapterPlan.rustTestTargets).not.toContain(
        "workspace:contracts-check",
      );
    }

    expect(bridgeAffected.tasks).toContain("claude-bridge:build");
    expect(bridgeAffected.tasks).toContain("claude-bridge:test");
    expect(bridgeAffected.tasks).toContain("workspace:scripts-test");
    expect(bridgeAffected.tasks).toContain("workspace:rust-test");
    expect(bridgeAffected.tasks).not.toContain("workspace:rust-clippy");
    const bridgePlan = planCiJobs(bridgeAffected.descriptors, allTasks, [
      "packages/claude-bridge/src/index.ts",
    ]);
    expect(bridgePlan.frontend).toBe(true);
    expect(bridgePlan.frontendTargets).toContain("workspace:scripts-test");
    expect(bridgePlan.rustLint).toBe(false);
    expect(bridgePlan.rustTest).toBe(true);

    const denyPlan = planCiJobs(denyTomlAffected.descriptors, allTasks, [
      ".config/deny.toml",
    ]);
    expect(denyPlan.rustLint).toBe(true);
    expect(denyPlan.rustLintTargets).toEqual(["workspace:cargo-deny"]);
    expect(denyPlan.rustPlatform).toBe(false);

    expect(docsAffected.tasks).toContain("workspace:docs-test");
    expect(docsAffected.tasks).toContain("workspace:docs-links");
    expect(docsAffected.tasks).not.toContain("workspace:rust-test");
    expect(docsAffected.tasks).not.toContain("workspace:tauri-resource-stubs");
    expect(designMdAffected.tasks).not.toContain("workspace:ast-grep-scan");
    expect(piExtAffected.tasks).toContain("workspace:ast-grep-scan");
    const docsPlan = planCiJobs(docsAffected.descriptors, allTasks, [
      "docs/README.md",
    ]);
    expect(docsPlan.docs).toBe(true);
    expect(docsPlan.docsTargets).toContain("workspace:docs-test");
    expect(docsPlan.docsTargets).toContain("workspace:repo-invariants-docs");
    expect(docsPlan.frontend).toBe(false);
    expect(docsPlan.rustLint).toBe(false);

    const unmappedPlan = planCiJobs(unmappedAffected.descriptors, allTasks, [
      ".gitignore",
    ]);
    expect(unmappedPlan.frontend).toBe(true);
    expect(unmappedPlan.frontendTargets).toContain("workspace:typecheck");
    expect(unmappedPlan.frontendTargets).toContain("workspace:js-audit");
    expect(unmappedPlan.desktopBuild).toBe(false);

    const testPlan = planCiJobs(testFileAffected.descriptors, allTasks, [
      "apps/desktop/test/foo.test.ts",
    ]);
    expect(testPlan.frontend).toBe(true);
    expect(testPlan.frontendTargets).toContain("desktop:test");
    expect(testPlan.frontendTargets).toContain("workspace:check-ipc-coverage");
    expect(testPlan.desktopBuild).toBe(false);

    const uiPlan = planCiJobs(uiFileAffected.descriptors, allTasks, [
      "apps/desktop/ui/App.tsx",
    ]);
    expect(uiPlan.frontend).toBe(true);
    expect(uiPlan.frontendTargets).toContain("workspace:check-ipc-coverage");
    expect(uiPlan.desktopBuild).toBe(true);

    const wfPlan = planCiJobs(wfAffected.descriptors, allTasks, [
      ".github/workflows/ci.yml",
    ]);
    expect(wfPlan.automationLint).toBe(true);
    expect(wfPlan.automationTargets).toContain("workspace:actionlint");
    expect(wfPlan.automationTargets).toContain("workspace:zizmor");
    expect(wfPlan.rustLint).toBe(false);
    expect(knipAffected.tasks).not.toContain("workspace:automation-lint");

    const shellPlan = planCiJobs(shellAffected.descriptors, allTasks, [
      "scripts/release/build-macos-release.sh",
    ]);
    expect(shellPlan.automationLint).toBe(true);
    expect(shellPlan.automationTargets).toContain("workspace:shellcheck");
    expect(shellPlan.rustLint).toBe(false);

    const pwshPlan = planCiJobs(pwshAffected.descriptors, allTasks, [
      "scripts/release/build-windows-release.ps1",
    ]);
    expect(pwshPlan.automationLint).toBe(true);
    expect(pwshPlan.automationTargets).toContain("workspace:pwsh-lint");
    expect(pwshPlan.rustLint).toBe(false);

    expect(docsLocalAffected.tasks).not.toContain(
      "workspace:repo-invariants-docs",
    );
    expect(docsLocalAffected.tasks).not.toContain("workspace:docs-test");
    expect(docsLocalAffected.tasks).toContain("workspace:scripts-test");
    expect(
      planCiJobs(publicAssetAffected.descriptors, allTasks, [
        "apps/desktop/public/icon.png",
      ]).desktopBuild,
    ).toBe(true);

    expect(astRuleAffected.tasks).toContain("workspace:ast-grep-test");
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep-scan");

    const bunLockPlan = planCiJobs(bunLockAffected.descriptors, allTasks, [
      "bun.lock",
    ]);
    expect(bunLockPlan.frontend).toBe(true);
    expect(bunLockPlan.frontendTargets).toContain("workspace:js-audit");

    const contractsPlan = planCiJobs(
      contractsOnlyAffected.descriptors,
      allTasks,
      ["packages/contracts/bindings.ts"],
    );
    expect(contractsPlan.rustTest).toBe(true);
    expect(contractsPlan.rustTestTargets).toEqual(["workspace:rust-test"]);

    const contractsIsolatedPlan = planCiJobs(
      [{ target: "workspace:contracts-check", tags: ["ci-rust-test"] }],
      allTasks,
      ["packages/contracts/bindings.ts"],
    );
    expect(contractsIsolatedPlan.rustTest).toBe(true);
    expect(contractsIsolatedPlan.rustTestTargets).toEqual([
      "workspace:contracts-check",
    ]);
  }, 30_000);
});

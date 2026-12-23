/**
 * Structural and security invariants for GitHub Actions workflows, composite actions,
 * and platform Tauri bundle configurations. External Action SHA pinning is enforced
 * natively by `zizmor --offline .github` (`unpinned-uses`); `xtask` behavior lives in
 * `xtask/src/tests.rs`.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { REPO_ROOT, readRepoUtf8 } from "./support";

interface WorkflowStep {
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  "runs-on"?: string;
  permissions?: Record<string, string>;
  defaults?: { run?: { shell?: string } };
  container?: { image?: string; options?: string };
  strategy?: {
    matrix?: {
      include?: Array<{
        platform?: string;
        runner?: string;
        target?: string;
        ubuntu?: string;
        image?: string;
      }>;
    };
  };
  steps?: WorkflowStep[];
}

interface ParsedAction {
  runs?: { steps?: WorkflowStep[] };
}

interface ParsedWorkflow {
  name?: string;
  jobs?: Record<string, WorkflowJob>;
}

const MOON_COMMAND_RE = /(?:^|[\s;&|])moon(?:\s|$)/m;

function collectMoonUsingActions(actionDirs: string[]): Set<string> {
  const actionSteps = new Map<string, WorkflowStep[]>();
  const moonActions = new Set<string>();
  for (const name of actionDirs) {
    const parsed = Bun.YAML.parse(
      readRepoUtf8(".github", "actions", name, "action.yml"),
    ) as ParsedAction;
    const steps = parsed.runs?.steps ?? [];
    actionSteps.set(`./.github/actions/${name}`, steps);
    if (steps.some((step) => MOON_COMMAND_RE.test(step.run ?? ""))) {
      moonActions.add(`./.github/actions/${name}`);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [actionRef, steps] of actionSteps) {
      if (moonActions.has(actionRef)) {
        continue;
      }
      if (steps.some((step) => step.uses && moonActions.has(step.uses))) {
        moonActions.add(actionRef);
        changed = true;
      }
    }
  }
  return moonActions;
}

describe("workflows, packaging config, and supply-chain invariants", () => {
  test("scripts/ contains zero .mjs files and platform Tauri bundle configs match distribution targets", () => {
    const mjsFiles = [
      ...new Bun.Glob("scripts/**/*.mjs").scanSync({ cwd: REPO_ROOT }),
    ];
    expect(mjsFiles).toEqual([]);

    const linuxConf = JSON.parse(
      readRepoUtf8("apps", "desktop", "src-tauri", "tauri.linux.conf.json"),
    ) as { bundle: { targets: string[] } };
    expect(linuxConf.bundle.targets).toEqual(["deb", "appimage"]);

    const macosConf = JSON.parse(
      readRepoUtf8("apps", "desktop", "src-tauri", "tauri.macos.conf.json"),
    ) as { bundle: { targets: string[] } };
    expect(macosConf.bundle.targets).toEqual(["app", "dmg"]);

    const prebuiltConf = JSON.parse(
      readRepoUtf8("apps", "desktop", "src-tauri", "tauri.prebuilt.conf.json"),
    ) as { build?: { beforeBuildCommand?: string } };
    expect(prebuiltConf.build?.beforeBuildCommand).toBe("");
  });

  test("workflows and composite actions parse cleanly, reference existing local actions/scripts, and forbid cache-on-failure", () => {
    const localActionRe =
      /^\s*-?\s*uses:\s*(\.\/\.github\/actions\/[A-Za-z0-9._-]+)(?:\s+#.*)?$/;
    const scriptRefRe =
      /scripts\/(?:packaging|release)\/[A-Za-z0-9._/-]+\.(?:sh|ps1|ts)\b/g;

    const assertLocalRefsAndCachePolicy = (content: string) => {
      expect(content).not.toContain("cache-on-failure: true");
      for (const line of content.split(/\r?\n/)) {
        const localMatch = line.match(localActionRe);
        if (localMatch?.[1]) {
          const actionDir = join(REPO_ROOT, localMatch[1]);
          expect(
            existsSync(join(actionDir, "action.yml")) ||
              existsSync(join(actionDir, "action.yaml")),
          ).toBe(true);
        }
      }
      for (const match of content.matchAll(scriptRefRe)) {
        expect(existsSync(join(REPO_ROOT, match[0]))).toBe(true);
      }
    };

    for (const workflowName of [
      "ci.yml",
      "container-images.yml",
      "desktop-packages.yml",
      "release.yml",
    ]) {
      const content = readRepoUtf8(".github", "workflows", workflowName);
      const parsed = Bun.YAML.parse(content) as ParsedWorkflow;
      expect(typeof parsed.name).toBe("string");
      expect(Object.keys(parsed.jobs ?? {}).length).toBeGreaterThan(0);
      assertLocalRefsAndCachePolicy(content);

      for (const job of Object.values(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses?.startsWith("Swatinem/rust-cache@")) {
            expect(step.with?.["cache-on-failure"]).toBe(false);
            expect(step.with?.["cache-bin"]).toBe(false);
          }
        }
      }
    }

    const actionsRoot = join(REPO_ROOT, ".github", "actions");
    const actionDirs = readdirSync(actionsRoot, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory(),
    );
    expect(actionDirs.length).toBeGreaterThan(0);
    for (const dirEntry of actionDirs) {
      const actionPath = join(actionsRoot, dirEntry.name, "action.yml");
      expect(existsSync(actionPath)).toBe(true);
      assertLocalRefsAndCachePolicy(
        readRepoUtf8(".github", "actions", dirEntry.name, "action.yml"),
      );
    }

    const moonActions = collectMoonUsingActions(
      actionDirs.map((entry) => entry.name),
    );
    for (const workflowName of [
      "ci.yml",
      "container-images.yml",
      "desktop-packages.yml",
      "release.yml",
    ]) {
      const parsed = Bun.YAML.parse(
        readRepoUtf8(".github", "workflows", workflowName),
      ) as ParsedWorkflow;
      for (const [jobId, job] of Object.entries(parsed.jobs ?? {})) {
        const steps = job.steps ?? [];
        const usesMoon = steps.some(
          (step) =>
            MOON_COMMAND_RE.test(step.run ?? "") ||
            (step.uses !== undefined && moonActions.has(step.uses)),
        );
        if (!usesMoon) {
          continue;
        }
        const hasFullCheckout = steps.some(
          (step) =>
            step.uses?.startsWith("actions/checkout@") &&
            step.with?.["fetch-depth"] === 0,
        );
        expect(
          hasFullCheckout,
          `${workflowName} job "${jobId}" invokes moon and must use actions/checkout with fetch-depth: 0`,
        ).toBe(true);
      }
    }
  });

  test("release.yml isolates privileged signing jobs from caches and Bun/Node while emitting provenance attestations", () => {
    const releaseRaw = readRepoUtf8(".github", "workflows", "release.yml");
    expect(releaseRaw).not.toContain("actions/cache@");
    expect(releaseRaw).not.toContain("Swatinem/rust-cache@");
    expect(releaseRaw).toContain("actions/attest-build-provenance@");

    const parsed = Bun.YAML.parse(releaseRaw) as ParsedWorkflow;
    const jobs = parsed.jobs ?? {};
    expect(jobs.preflight?.permissions?.checks).toBe("read");
    expect(jobs.publish?.permissions?.["id-token"]).toBe("write");
    expect(jobs.publish?.permissions?.attestations).toBe("write");
    expect(
      jobs["build-frontend-assets"]?.steps?.some(
        (step) =>
          step.uses === "./.github/actions/build-frontend-assets" &&
          step.with?.["use-cache"] === "false",
      ),
    ).toBe(true);

    for (const jobId of [
      "preflight",
      "build-windows",
      "build-macos",
      "build-ubuntu",
      "publish",
    ]) {
      const job = jobs[jobId];
      expect(job, `Missing release.yml job ${jobId}`).toBeDefined();
      expect(
        job?.steps?.some((step) => step.run?.includes("bun install")),
      ).toBe(false);
      for (const step of job?.steps ?? []) {
        if (
          step.uses === "./.github/actions/setup-toolchain" &&
          step.with?.["mise-tools"]
        ) {
          expect(step.with?.["mise-cache"]).toBe("false");
        }
      }
    }

    expect(jobs["build-ubuntu"]?.defaults?.run?.shell).toBe("bash");
    expect(jobs["build-ubuntu"]?.container?.image).toMatch(
      /^ghcr\.io\/buktal\/pamu-ci:latest@sha256:[0-9a-f]{64}$/,
    );
    expect(jobs["build-ubuntu"]?.container?.options).toContain("--init");
    expect(jobs["build-macos"]?.["runs-on"]).toBe("macos-15");
    const releaseMacToolchain = jobs["build-macos"]?.steps?.find(
      (step) => step.uses === "./.github/actions/setup-toolchain",
    );
    expect(String(releaseMacToolchain?.with?.["rust-targets"] ?? "")).toContain(
      "aarch64-apple-darwin",
    );
    expect(String(releaseMacToolchain?.with?.["rust-targets"] ?? "")).toContain(
      "x86_64-apple-darwin",
    );
    const releaseMacRuns = (jobs["build-macos"]?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(releaseMacRuns).toContain("aarch64-apple-darwin");
    expect(releaseMacRuns).toContain("x86_64-apple-darwin");
  });

  test("ci.yml, desktop-packages.yml, and zizmor.yml uphold job isolation, digest pinning, and platform tests", () => {
    expect(readRepoUtf8(".github", "zizmor.yml")).not.toContain(
      "cache-poisoning",
    );

    const desktopPackages = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "desktop-packages.yml"),
    ) as ParsedWorkflow;
    const pkgJobs = desktopPackages.jobs ?? {};
    expect(
      pkgJobs["build-frontend-assets"]?.steps?.some(
        (step) =>
          step.uses === "./.github/actions/build-frontend-assets" &&
          step.with?.["use-cache"] === "true",
      ),
    ).toBe(true);
    for (const jobId of [
      "package-windows",
      "package-macos",
      "package-ubuntu",
    ]) {
      expect(
        pkgJobs[jobId],
        `Missing desktop-packages.yml job ${jobId}`,
      ).toBeDefined();
      expect(
        pkgJobs[jobId]?.steps?.some((step) =>
          step.run?.includes("bun install"),
        ),
      ).toBe(false);
      expect(
        pkgJobs[jobId]?.steps?.some(
          (step) => step.uses === "./.github/actions/package-desktop-app",
        ),
      ).toBe(true);
    }
    expect(pkgJobs["package-macos"]?.["runs-on"]).toBe("macos-15");
    const pkgMacToolchain = pkgJobs["package-macos"]?.steps?.find(
      (step) => step.uses === "./.github/actions/setup-toolchain",
    );
    expect(String(pkgMacToolchain?.with?.["rust-targets"] ?? "")).toContain(
      "aarch64-apple-darwin",
    );
    expect(String(pkgMacToolchain?.with?.["rust-targets"] ?? "")).toContain(
      "x86_64-apple-darwin",
    );
    const macPackageSteps = (pkgJobs["package-macos"]?.steps ?? []).filter(
      (step) => step.uses === "./.github/actions/package-desktop-app",
    );
    expect(macPackageSteps.map((step) => step.with?.target)).toEqual([
      "aarch64-apple-darwin",
      "x86_64-apple-darwin",
    ]);
    expect(macPackageSteps[1]?.with?.["download-assets"]).toBe("false");
    expect(String(macPackageSteps[1]?.with?.["xtask-bin"] ?? "")).toContain(
      "pkg-arm64.outputs.xtask-bin",
    );
    expect(pkgJobs["package-ubuntu"]?.container?.image).toMatch(
      /^ghcr\.io\/buktal\/pamu-ci:latest@sha256:[0-9a-f]{64}$/,
    );
    const packageAction = readRepoUtf8(
      ".github",
      "actions",
      "package-desktop-app",
      "action.yml",
    );
    expect(packageAction).toContain('cygpath -w "$xtask_bin"');
    expect(packageAction).not.toContain("--release --target");
    const smokeMatrix =
      pkgJobs["smoke-ubuntu"]?.strategy?.matrix?.include ?? [];
    expect(smokeMatrix.map((entry) => entry.ubuntu)).toEqual([
      "24.04",
      "26.04",
    ]);
    for (const entry of smokeMatrix) {
      expect(entry.image).toMatch(
        /^ghcr\.io\/buktal\/pamu-smoke:ubuntu-(?:24\.04|26\.04)@sha256:[0-9a-f]{64}$/,
      );
    }

    const ciRaw = readRepoUtf8(".github", "workflows", "ci.yml");
    expect(ciRaw).toContain("merge_group:");
    expect(ciRaw).not.toContain("HEAD~1");
    const ciJobs = (Bun.YAML.parse(ciRaw) as ParsedWorkflow).jobs ?? {};

    for (const jobId of ["docs", "frontend"]) {
      const job = ciJobs[jobId];
      expect(
        job?.steps?.some(
          (step) =>
            step.uses?.startsWith("dtolnay/rust-toolchain@") ||
            step.uses?.startsWith("Swatinem/rust-cache@") ||
            step.run?.includes("cargo build"),
        ),
      ).toBe(false);
      const toolchainStep = job?.steps?.find(
        (step) => step.uses === "./.github/actions/setup-toolchain",
      );
      expect(String(toolchainStep?.with?.["mise-tools"] ?? "")).not.toContain(
        "git-cliff",
      );
    }
    for (const jobId of ["rust-lint", "rust-test"]) {
      const job = ciJobs[jobId];
      expect(job?.defaults?.run?.shell).toBe("bash");
      expect(job?.container?.options).toContain("--init");
    }
    const platformToolchainStep = ciJobs["rust-platform-checks"]?.steps?.find(
      (step) => step.uses === "./.github/actions/setup-toolchain",
    );
    const platformMiseTools = String(
      platformToolchainStep?.with?.["mise-tools"] ?? "",
    );
    expect(platformMiseTools).toContain("node");
    expect(platformMiseTools).toContain("cargo-nextest");
    const platformTestsStep = ciJobs["rust-platform-checks"]?.steps?.find(
      (step) =>
        step.run?.includes("cargo nextest run --locked --workspace --lib"),
    );
    expect(platformTestsStep?.if).toBeUndefined();
    expect(platformTestsStep?.run).toContain("RUNNER_TEMP");
    for (const crateOrMod of [
      "package(pamu)",
      "ipc::tests::export_contracts",
      "package(pamu-platform)",
      "package(pamu-provider-api)",
      "package(pamu-adapter-support)",
      "package(pamu-adapter-acp)",
      "package(pamu-adapter-antigravity)",
      "package(pamu-adapter-opencode)",
      "package(pamu-adapter-pi)",
      "package(pamu-agent-runtime)",
      "terminal",
      "git",
      "pull_requests",
      "storage",
    ]) {
      expect(platformTestsStep?.run).toContain(crateOrMod);
    }
  });
});

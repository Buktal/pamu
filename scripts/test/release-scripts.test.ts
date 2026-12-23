/**
 * Security and architectural invariants for GitHub Actions workflows and Tauri bundle configs
 * that `actionlint` and `zizmor` do not check natively: release signing cache/Bun isolation,
 * cache-on-failure/cache-bin bans, single-runner dual-arch macOS builds, and bundle targets.
 */
import { describe, expect, test } from "bun:test";
import { REPO_ROOT, readRepoUtf8 } from "./support";

interface WorkflowStep {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  "runs-on"?: string;
  permissions?: Record<string, string>;
  container?: { image?: string; options?: string };
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  on?: {
    push?: unknown;
    workflow_call?: unknown;
    pull_request?: { types?: string[] };
  };
  jobs?: Record<string, WorkflowJob & { uses?: string; needs?: string[] }>;
}

describe("workflows, packaging config, and supply-chain invariants", () => {
  test("scripts/ has zero .mjs files and Tauri platform bundle configs match release targets", () => {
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

  test("all Swatinem/rust-cache usages disable cache-on-failure and cache-bin", () => {
    for (const workflowName of [
      "ci.yml",
      "container-images.yml",
      "desktop-packages.yml",
      "release.yml",
    ]) {
      const parsed = Bun.YAML.parse(
        readRepoUtf8(".github", "workflows", workflowName),
      ) as ParsedWorkflow;
      for (const job of Object.values(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses?.startsWith("Swatinem/rust-cache@")) {
            expect(step.with?.["cache-on-failure"]).toBe(false);
            expect(step.with?.["cache-bin"]).toBe(false);
          }
        }
      }
    }
  });

  test("release.yml isolates privileged signing jobs from caches and Bun while emitting provenance", () => {
    const releaseRaw = readRepoUtf8(".github", "workflows", "release.yml");
    expect(releaseRaw).not.toContain("actions/cache@");
    expect(releaseRaw).not.toContain("Swatinem/rust-cache@");
    expect(releaseRaw).toContain("actions/attest-build-provenance@");

    const jobs = (Bun.YAML.parse(releaseRaw) as ParsedWorkflow).jobs ?? {};
    expect(jobs.preflight?.permissions?.checks).toBe("read");
    expect(jobs.publish?.permissions?.["id-token"]).toBe("write");
    expect(jobs.publish?.permissions?.attestations).toBe("write");
    expect(jobs["build-macos"]?.["runs-on"]).toBe("macos-26");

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
  });

  test("desktop-packages.yml serializes main packaging after CI via workflow_call and builds both macOS arches on one runner", () => {
    expect(readRepoUtf8(".github", "zizmor.yml")).not.toContain(
      "cache-poisoning",
    );

    const parsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "desktop-packages.yml"),
    ) as ParsedWorkflow;
    expect(parsed.on?.push).toBeUndefined();
    expect("workflow_call" in (parsed.on ?? {})).toBe(true);
    expect(parsed.on?.pull_request?.types).toEqual(["labeled"]);

    const ciParsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "ci.yml"),
    ) as ParsedWorkflow;
    const mainPackagingJob = ciParsed.jobs?.["desktop-packages"];
    expect(mainPackagingJob?.uses).toBe(
      "./.github/workflows/desktop-packages.yml",
    );
    expect(mainPackagingJob?.needs).toContain("ci-gate");

    const jobs = parsed.jobs ?? {};
    expect(jobs["package-macos"]?.["runs-on"]).toBe("macos-26");
    const macTargets = (jobs["package-macos"]?.steps ?? [])
      .filter((step) => step.uses === "./.github/actions/package-desktop-app")
      .map((step) => step.with?.target);
    expect(macTargets).toEqual(["aarch64-apple-darwin", "x86_64-apple-darwin"]);
  });

  test("ci.yml keeps fast-checks Rust-free and uses single-command nextest on cross-platform checks", () => {
    const ciRaw = readRepoUtf8(".github", "workflows", "ci.yml");
    expect(ciRaw).toContain("merge_group:");
    const jobs = (Bun.YAML.parse(ciRaw) as ParsedWorkflow).jobs ?? {};

    expect(
      jobs["fast-checks"]?.steps?.some(
        (step) =>
          step.uses?.startsWith("Swatinem/rust-cache@") ||
          step.run?.includes("cargo "),
      ),
    ).toBe(false);

    const platformTests = jobs["rust-platform-checks"]?.steps?.find((step) =>
      step.run?.includes("cargo nextest run --locked --workspace --lib"),
    );
    expect(platformTests).toBeDefined();
    expect(platformTests?.run).toContain("RUNNER_TEMP");
    expect(platformTests?.run).toContain("ipc::tests::export_contracts");
  });
});

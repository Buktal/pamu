/**
 * Security and architectural invariants for GitHub Actions workflows that `actionlint` and
 * `zizmor` do not check natively: release signing cache/Bun isolation, cache-on-failure/cache-bin
 * bans, digest-pinned GHCR images, workflow_call gating, and Rust/Bun job separation.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, readRepoUtf8, useTempDirFactory } from "./support";

interface WorkflowInput {
  type?: string;
  required?: boolean;
  default?: unknown;
}

interface WorkflowStep {
  id?: string;
  if?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  "runs-on"?: string;
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  steps?: WorkflowStep[];
  uses?: string;
  needs?: string[];
}

interface ParsedWorkflow {
  name?: string;
  on?: {
    push?: unknown;
    workflow_call?: unknown;
    workflow_run?: {
      workflows?: string[];
      types?: string[];
      branches?: string[];
    };
    workflow_dispatch?: {
      inputs?: Record<string, WorkflowInput>;
    };
  };
  concurrency?: {
    group?: string;
    "cancel-in-progress"?: unknown;
  };
  permissions?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
}

const makeTempDir = useTempDirFactory("pamu-release-checks-");

interface FakeCheckRun {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  app?: { slug: string };
}

// Runs `scripts/release/verify-release-checks.sh` against a stub `gh` binary in an isolated PATH.
function runVerifyReleaseChecks(options: {
  env?: Record<string, string>;
  tagExists?: boolean;
  checkRuns?: FakeCheckRun[];
  pages?: FakeCheckRun[][];
}): { exitCode: number | null; stdout: string; stderr: string } {
  const binDir = makeTempDir();
  const payloadPath = join(binDir, "check-runs.jsonl");
  const rawPages = options.pages ?? [options.checkRuns ?? []];
  let nextId = 1;
  const serializedPages = rawPages.map((page) =>
    JSON.stringify({
      check_runs: page.map((run) => ({
        id: run.id ?? nextId++,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        app: run.app ?? { slug: "github-actions" },
      })),
    }),
  );
  writeFileSync(payloadPath, `${serializedPages.join("\n")}\n`);
  const ghPath = join(binDir, "gh");
  const tagExitCode = options.tagExists ? 0 : 1;
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "release" && "\${2:-}" == "view" ]]; then
  exit ${tagExitCode}
fi
if [[ "\${1:-}" == "api" ]]; then
  jq_expr=""
  slurp="false"
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "--jq" ]]; then
      jq_expr="$2"
      shift 2
      continue
    fi
    if [[ "$1" == "--slurp" ]]; then
      slurp="true"
      shift
      continue
    fi
    shift
  done
  if [[ "$slurp" == "true" && -n "$jq_expr" ]]; then
    echo "the \`--slurp\` option is not supported with \`--jq\` or \`--template\`" >&2
    exit 1
  fi
  if [[ "$slurp" == "true" ]]; then
    exec jq -s '.' "${payloadPath}"
  fi
  if [[ -n "$jq_expr" ]]; then
    exec jq -r "$jq_expr" "${payloadPath}"
  fi
  exec cat "${payloadPath}"
fi
echo "Unexpected gh invocation: $*" >&2
exit 2
`,
  );
  chmodSync(ghPath, 0o755);
  mkdirSync(join(binDir, "work"), { recursive: true });

  const proc = Bun.spawnSync(
    ["bash", join(REPO_ROOT, "scripts/release/verify-release-checks.sh")],
    {
      cwd: REPO_ROOT,
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        GITHUB_REPOSITORY: "Buktal/pamu",
        EVENT_NAME: "push",
        RELEASE_TAG: "v0.1.0",
        RELEASE_DRAFT: "false",
        COMMIT_SHA: "056c3be0deadbeef",
        SKIP_PACKAGING_GATE: "",
        ...options.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

const WORKFLOW_FILES = [
  "ci.yml",
  "container-images.yml",
  "desktop-packages.yml",
  "release.yml",
] as const;

describe("workflows and supply-chain security invariants", () => {
  test("all Swatinem/rust-cache usages disable cache-on-failure and cache-bin", () => {
    for (const workflowName of WORKFLOW_FILES) {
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

  test("all ghcr.io/buktal/pamu-* workflow image references are pinned by SHA-256 digest", () => {
    const imageRefPattern = /ghcr\.io\/buktal\/pamu-[a-z0-9-]+:[^\s"'`]+/gi;
    const pinnedPattern = /@sha256:[0-9a-f]{64}$/;
    const unpinned: string[] = [];
    for (const workflowName of WORKFLOW_FILES) {
      const raw = readRepoUtf8(".github", "workflows", workflowName);
      for (const match of raw.matchAll(imageRefPattern)) {
        if (!pinnedPattern.test(match[0])) {
          unpinned.push(`${workflowName}: ${match[0]}`);
        }
      }
    }
    expect(unpinned).toEqual([]);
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

    for (const [jobId, job] of Object.entries(jobs)) {
      if (jobId === "build-frontend-assets") {
        for (const step of job.steps ?? []) {
          if (step.uses === "./.github/actions/build-frontend-assets") {
            expect(step.with?.["use-cache"]).toBe("false");
          }
        }
        continue;
      }
      expect(job.steps?.some((step) => step.run?.includes("bun install"))).toBe(
        false,
      );
      for (const step of job.steps ?? []) {
        if (
          step.uses === "./.github/actions/setup-toolchain" &&
          step.with?.["mise-tools"]
        ) {
          expect(step.with?.["mise-cache"]).toBe("false");
        }
      }
    }
  });

  test("desktop-packages.yml decouples main packaging via workflow_run on CI push success and uses macos-15", () => {
    const zizmorConfig = readRepoUtf8(".github", "zizmor.yml");
    expect(zizmorConfig).not.toContain("cache-poisoning");
    expect(zizmorConfig).not.toContain("dangerous-triggers");

    const desktopRaw = readRepoUtf8(
      ".github",
      "workflows",
      "desktop-packages.yml",
    );
    const parsed = Bun.YAML.parse(desktopRaw) as ParsedWorkflow;
    expect(parsed.on?.push).toBeUndefined();
    expect("workflow_call" in (parsed.on ?? {})).toBe(false);
    expect(parsed.on?.workflow_run).toEqual({
      workflows: ["CI"],
      types: ["completed"],
      branches: ["main"],
    });
    expect(parsed.concurrency?.group).toContain(
      `desktop-packages-\${{ github.ref }}`,
    );

    for (const jobId of [
      "preflight",
      "build-frontend-assets",
      "seed-smoke-fixtures",
    ] as const) {
      const condition = parsed.jobs?.[jobId]?.if ?? "";
      expect(condition).toContain("github.event.workflow_run.event == 'push'");
      expect(condition).toContain(
        "github.event.workflow_run.conclusion == 'success'",
      );
    }

    const ciRaw = readRepoUtf8(".github", "workflows", "ci.yml");
    const ciParsed = Bun.YAML.parse(ciRaw) as ParsedWorkflow;
    expect(ciParsed.jobs?.["desktop-packages"]).toBeUndefined();
    expect(ciRaw).not.toContain("frontend-assets-");
    expect(ciParsed.concurrency?.group).toContain(
      `\${{ github.workflow }}-\${{ github.ref }}`,
    );

    const releaseRaw = readRepoUtf8(".github", "workflows", "release.yml");
    const releaseParsed = Bun.YAML.parse(releaseRaw) as ParsedWorkflow;
    expect(ciRaw).not.toContain("macos-26");
    expect(desktopRaw).not.toContain("macos-26");
    expect(releaseRaw).not.toContain("macos-26");
    expect(ciRaw).toContain('"runner":"macos-15"');
    expect(parsed.jobs?.["package-macos"]?.["runs-on"]).toBe("macos-15");
    expect(releaseParsed.jobs?.["build-macos"]?.["runs-on"]).toBe("macos-15");
  });

  test("ci.yml keeps fast-checks Rust-free and rust-ci Bun-free", () => {
    const ciParsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "ci.yml"),
    ) as ParsedWorkflow;
    const jobs = ciParsed.jobs ?? {};

    expect(
      jobs["fast-checks"]?.steps?.some(
        (step) =>
          step.uses?.startsWith("Swatinem/rust-cache@") ||
          step.run?.includes("cargo "),
      ),
    ).toBe(false);

    const rustCiSteps = jobs["rust-ci"]?.steps ?? [];
    expect(
      rustCiSteps.some(
        (step) =>
          step.run?.includes("bun install") ||
          step.uses?.startsWith("actions/cache@"),
      ),
    ).toBe(false);
    for (const step of rustCiSteps) {
      if (step.uses === "./.github/actions/setup-toolchain") {
        expect(String(step.with?.["mise-tools"] ?? "")).not.toContain("bun");
      }
    }
  });

  test("setup-toolchain enforces no-auto-install locked mise mode and ci.yml avoids overriding GITHUB_REF_NAME", () => {
    const setupToolchain = readRepoUtf8(
      ".github",
      "actions",
      "setup-toolchain",
      "action.yml",
    );
    expect(setupToolchain).toContain("MISE_AUTO_INSTALL=false");
    expect(setupToolchain).toContain("MISE_LOCKED=1");

    const ciRaw = readRepoUtf8(".github", "workflows", "ci.yml");
    expect(ciRaw).not.toMatch(/^\s*GITHUB_REF_NAME:/m);
  });

  test("container-images.yml emits Buildx provenance, SBOMs, and main-only GitHub attestations", () => {
    const parsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "container-images.yml"),
    ) as ParsedWorkflow;

    expect(parsed.permissions).toEqual({ contents: "read" });
    expect(parsed.jobs?.detect?.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });

    const mainGate =
      "github.event_name != 'pull_request' && github.ref == 'refs/heads/main'";
    const shaPinnedAttestPattern =
      /^actions\/attest-build-provenance@[0-9a-f]{40}$/;

    for (const jobId of ["build-and-push", "build-and-push-smoke"] as const) {
      const job = parsed.jobs?.[jobId];
      expect(job?.permissions).toEqual({
        contents: "read",
        packages: "write",
        "id-token": "write",
        attestations: "write",
      });

      const buildStep = job?.steps?.find((step) =>
        step.uses?.startsWith("docker/build-push-action@"),
      );
      expect(buildStep?.id).toBeTruthy();
      expect(buildStep?.with?.provenance).toBe("mode=max");
      expect(buildStep?.with?.sbom).toBe(true);

      const attestStep = job?.steps?.find((step) =>
        step.uses?.startsWith("actions/attest-build-provenance@"),
      );
      expect(attestStep?.uses).toMatch(shaPinnedAttestPattern);
      expect(attestStep?.if).toBe(mainGate);
      expect(attestStep?.with?.["subject-name"]).toBe(
        `\${{ steps.meta.outputs.image }}`,
      );
      expect(attestStep?.with?.["subject-digest"]).toBe(
        `\${{ steps.${buildStep?.id}.outputs.digest }}`,
      );
      expect(attestStep?.with?.["push-to-registry"]).toBe(true);
    }
  });

  test("release.yml preflight enforces four-platform Desktop packages check runs and draft-only override", () => {
    const releaseParsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "release.yml"),
    ) as ParsedWorkflow;
    const skipInput =
      releaseParsed.on?.workflow_dispatch?.inputs?.skip_packaging_gate;
    expect(skipInput?.type).toBe("boolean");
    expect(skipInput?.required).toBe(false);
    expect(skipInput?.default).toBe(false);

    const preflight = releaseParsed.jobs?.preflight;
    expect(preflight?.permissions).toEqual({
      contents: "read",
      checks: "read",
    });
    expect(preflight?.["timeout-minutes"]).toBeLessThanOrEqual(10);

    const checkStep = preflight?.steps?.find((step) =>
      step.run?.includes("scripts/release/verify-release-checks.sh"),
    );
    expect(checkStep).toBeDefined();
    expect(checkStep?.env?.EVENT_NAME).toBe(`\${{ github.event_name }}`);
    expect(checkStep?.env?.RELEASE_DRAFT).toBe(
      `\${{ steps.resolve.outputs.draft }}`,
    );
    expect(checkStep?.env?.SKIP_PACKAGING_GATE).toBe(
      `\${{ inputs.skip_packaging_gate }}`,
    );

    const desktopPackages = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "desktop-packages.yml"),
    ) as ParsedWorkflow;
    const scriptRaw = readRepoUtf8(
      "scripts",
      "release",
      "verify-release-checks.sh",
    );

    expect(desktopPackages.name).toBe("Desktop packages");
    expect(scriptRaw).toContain('"Desktop packages / "');

    for (const jobId of [
      "package-windows",
      "package-macos",
      "package-ubuntu",
      "smoke-ubuntu",
    ]) {
      const jobName = desktopPackages.jobs?.[jobId]?.name;
      expect(jobName).toBeTruthy();
      expect(scriptRaw).toContain(`"${jobName}"`);
    }
  });
});

describe.skipIf(process.platform === "win32")(
  "verify-release-checks.sh",
  () => {
    const PACKAGING_JOBS = [
      "Package windows-x64",
      "Package macos (arm64 + x64)",
      "Package ubuntu-x64",
      "Smoke Ubuntu (24.04 + 26.04)",
    ] as const;

    const passingCheck = (name: string): FakeCheckRun => ({
      name,
      status: "completed",
      conclusion: "success",
    });

    test("succeeds when CI Gate and all four checks pass from ci.yml reusable workflow", () => {
      const res = runVerifyReleaseChecks({
        checkRuns: [
          passingCheck("CI Gate"),
          ...PACKAGING_JOBS.map((name) =>
            passingCheck(`Desktop packages / ${name}`),
          ),
        ],
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain(
        "all four Desktop packages check runs passed",
      );
    });

    test("succeeds when CI Gate and all four checks pass from standalone desktop-packages.yml", () => {
      const res = runVerifyReleaseChecks({
        checkRuns: [
          passingCheck("CI Gate"),
          ...PACKAGING_JOBS.map((name) => passingCheck(name)),
        ],
      });
      expect(res.exitCode).toBe(0);
    });

    test("fails and reports each missing or non-passing packaging check name on stderr", () => {
      const res = runVerifyReleaseChecks({
        checkRuns: [
          passingCheck("CI Gate"),
          {
            name: "Desktop packages / Package windows-x64",
            status: "completed",
            conclusion: "failure",
          },
          passingCheck("Desktop packages / Package macos (arm64 + x64)"),
          passingCheck("Desktop packages / Package ubuntu-x64"),
          {
            name: "Desktop packages / Smoke Ubuntu (24.04 + 26.04)",
            status: "in_progress",
            conclusion: null,
          },
        ],
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("Package windows-x64");
      expect(res.stderr).toContain("Smoke Ubuntu (24.04 + 26.04)");
      expect(res.stderr).not.toContain("Package macos (arm64 + x64)");
      expect(res.stderr).not.toContain("Package ubuntu-x64");
    });

    test("allows workflow_dispatch with draft=true and skip_packaging_gate=true to bypass only packaging checks", () => {
      const allowed = runVerifyReleaseChecks({
        env: {
          EVENT_NAME: "workflow_dispatch",
          RELEASE_DRAFT: "true",
          SKIP_PACKAGING_GATE: "true",
        },
        checkRuns: [passingCheck("CI Gate")],
      });
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stderr).toContain("::warning::");

      const missingCiGate = runVerifyReleaseChecks({
        env: {
          EVENT_NAME: "workflow_dispatch",
          RELEASE_DRAFT: "true",
          SKIP_PACKAGING_GATE: "true",
        },
        checkRuns: [],
      });
      expect(missingCiGate.exitCode).toBe(1);
      expect(missingCiGate.stderr).toContain("CI Gate");
    });

    test("rejects skip_packaging_gate=true for non-draft workflow_dispatch and tag pushes", () => {
      const nonDraft = runVerifyReleaseChecks({
        env: {
          EVENT_NAME: "workflow_dispatch",
          RELEASE_DRAFT: "false",
          SKIP_PACKAGING_GATE: "true",
        },
        checkRuns: [
          passingCheck("CI Gate"),
          ...PACKAGING_JOBS.map((name) => passingCheck(name)),
        ],
      });
      expect(nonDraft.exitCode).toBe(1);
      expect(nonDraft.stderr).toContain("skip_packaging_gate=true");

      const tagPush = runVerifyReleaseChecks({
        env: {
          EVENT_NAME: "push",
          RELEASE_DRAFT: "false",
          SKIP_PACKAGING_GATE: "true",
        },
        checkRuns: [
          passingCheck("CI Gate"),
          ...PACKAGING_JOBS.map((name) => passingCheck(name)),
        ],
      });
      expect(tagPush.exitCode).toBe(1);
      expect(tagPush.stderr).toContain("skip_packaging_gate=true");
    });

    test("fails fast when release tag already exists", () => {
      const res = runVerifyReleaseChecks({
        tagExists: true,
        checkRuns: [
          passingCheck("CI Gate"),
          ...PACKAGING_JOBS.map((name) => passingCheck(name)),
        ],
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("already exists");
    });

    test("uses the latest rerun per check name and rejects non-github-actions checks", () => {
      const failedRerun = runVerifyReleaseChecks({
        checkRuns: [
          { ...passingCheck("CI Gate"), id: 1 },
          {
            id: 2,
            name: "CI Gate",
            status: "completed",
            conclusion: "failure",
          },
          ...PACKAGING_JOBS.map((name, idx) => ({
            ...passingCheck(name),
            id: 10 + idx,
          })),
        ],
      });
      expect(failedRerun.exitCode).toBe(1);
      expect(failedRerun.stderr).toContain("CI Gate");

      const passedRerun = runVerifyReleaseChecks({
        checkRuns: [
          {
            id: 1,
            name: "CI Gate",
            status: "completed",
            conclusion: "failure",
          },
          { ...passingCheck("CI Gate"), id: 2 },
          ...PACKAGING_JOBS.map((name, idx) => ({
            ...passingCheck(name),
            id: 10 + idx,
          })),
        ],
      });
      expect(passedRerun.exitCode).toBe(0);

      const spoofedApp = runVerifyReleaseChecks({
        checkRuns: [
          { ...passingCheck("CI Gate"), app: { slug: "third-party-app" } },
          ...PACKAGING_JOBS.map((name) => passingCheck(name)),
        ],
      });
      expect(spoofedApp.exitCode).toBe(1);
      expect(spoofedApp.stderr).toContain("CI Gate");
    });

    test("aggregates passing check runs across paginated gh api responses", () => {
      const res = runVerifyReleaseChecks({
        pages: [
          [passingCheck("CI Gate"), passingCheck(PACKAGING_JOBS[0])],
          [
            passingCheck(PACKAGING_JOBS[1]),
            passingCheck(PACKAGING_JOBS[2]),
            passingCheck(PACKAGING_JOBS[3]),
          ],
        ],
      });
      expect(res.exitCode).toBe(0);
    });

    test("round9: groups reusable and standalone packaging check names together so newer failure wins", () => {
      const staleReusablePass = runVerifyReleaseChecks({
        checkRuns: [
          { ...passingCheck("CI Gate"), id: 1 },
          {
            ...passingCheck("Desktop packages / Package windows-x64"),
            id: 2,
          },
          {
            id: 3,
            name: "Package windows-x64",
            status: "completed",
            conclusion: "failure",
          },
          ...PACKAGING_JOBS.slice(1).map((name, idx) => ({
            ...passingCheck(name),
            id: 10 + idx,
          })),
        ],
      });
      expect(staleReusablePass.exitCode).toBe(1);
      expect(staleReusablePass.stderr).toContain("Package windows-x64");

      const newerReusablePass = runVerifyReleaseChecks({
        checkRuns: [
          { ...passingCheck("CI Gate"), id: 1 },
          {
            id: 2,
            name: "Package windows-x64",
            status: "completed",
            conclusion: "failure",
          },
          {
            ...passingCheck("Desktop packages / Package windows-x64"),
            id: 3,
          },
          ...PACKAGING_JOBS.slice(1).map((name, idx) => ({
            ...passingCheck(name),
            id: 10 + idx,
          })),
        ],
      });
      expect(newerReusablePass.exitCode).toBe(0);
    });
  },
);

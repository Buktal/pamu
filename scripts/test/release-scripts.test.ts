/**
 * Security and architectural invariants for GitHub Actions workflows that `actionlint` and
 * `zizmor` do not check natively: release signing cache/Bun isolation, cache-on-failure/cache-bin
 * bans, digest-pinned GHCR images, workflow_call gating, and Rust/Bun job separation.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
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
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  steps?: WorkflowStep[];
  uses?: string;
  needs?: string[];
}

interface ParsedWorkflow {
  on?: {
    push?: unknown;
    workflow_call?: unknown;
    workflow_dispatch?: {
      inputs?: Record<string, WorkflowInput>;
    };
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

interface FakeArtifact {
  id?: number;
  name: string;
  expired: boolean;
}

// Runs `scripts/release/verify-release-checks.sh` against a stub `gh` binary in an isolated PATH.
function runVerifyReleaseChecks(options: {
  args?: string[];
  env?: Record<string, string | undefined>;
  tagExists?: boolean;
  failApi?: boolean;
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
  const failApi = options.failApi ? "true" : "false";
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "release" && "\${2:-}" == "view" ]]; then
  exit ${tagExitCode}
fi
if [[ "\${1:-}" == "api" ]]; then
  if [[ "${failApi}" == "true" ]]; then
    echo "gh: HTTP 500 Internal Server Error" >&2
    exit 1
  fi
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

  const baseEnv: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    GITHUB_REPOSITORY: "Buktal/pamu",
    EVENT_NAME: "push",
    RELEASE_TAG: "v0.1.0",
    RELEASE_DRAFT: "false",
    COMMIT_SHA: "056c3be0deadbeef",
    SKIP_PACKAGING_GATE: "",
  };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) {
      delete baseEnv[key];
    } else {
      baseEnv[key] = value;
    }
  }

  const proc = Bun.spawnSync(
    [
      "bash",
      join(REPO_ROOT, "scripts/release/verify-release-checks.sh"),
      ...(options.args ?? []),
    ],
    {
      cwd: REPO_ROOT,
      env: baseEnv,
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

// Runs `scripts/packaging/check-nightly-freshness.sh` against a stub `gh` binary.
function runNightlyFreshnessCheck(options: {
  commitSha?: string;
  artifacts?: Record<string, FakeArtifact[]>;
  artifactPages?: Record<string, FakeArtifact[][]>;
  checkRuns?: FakeCheckRun[];
  checkRunPages?: FakeCheckRun[][];
  failArtifactsApi?: boolean;
  failCheckRunsApi?: boolean;
}): {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  githubOutput: string;
} {
  const binDir = makeTempDir();
  const artifactsDir = join(binDir, "artifacts");
  mkdirSync(artifactsDir, { recursive: true });
  const commitSha = options.commitSha ?? "056c3be0deadbeef";
  const outputPath = join(binDir, "github-output.txt");
  writeFileSync(outputPath, "");

  let nextArtifactId = 1;
  const allArtifactPages: Record<string, FakeArtifact[][]> = {};
  for (const [name, items] of Object.entries(options.artifacts ?? {})) {
    allArtifactPages[name] = [items];
  }
  for (const [name, pages] of Object.entries(options.artifactPages ?? {})) {
    allArtifactPages[name] = pages;
  }
  for (const [name, pages] of Object.entries(allArtifactPages)) {
    const serialized = pages.map((page) =>
      JSON.stringify({
        total_count: page.length,
        artifacts: page.map((item) => ({
          id: item.id ?? nextArtifactId++,
          name: item.name,
          expired: item.expired,
        })),
      }),
    );
    writeFileSync(
      join(artifactsDir, `${name}.jsonl`),
      `${serialized.join("\n")}\n`,
    );
  }

  const checkRunsPath = join(binDir, "check-runs.jsonl");
  const rawCheckPages = options.checkRunPages ?? [options.checkRuns ?? []];
  let nextCheckId = 1;
  const serializedCheckPages = rawCheckPages.map((page) =>
    JSON.stringify({
      check_runs: page.map((run) => ({
        id: run.id ?? nextCheckId++,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        app: run.app ?? { slug: "github-actions" },
      })),
    }),
  );
  writeFileSync(checkRunsPath, `${serializedCheckPages.join("\n")}\n`);

  const ghPath = join(binDir, "gh");
  const failArtifactsApi = options.failArtifactsApi ? "true" : "false";
  const failCheckRunsApi = options.failCheckRunsApi ? "true" : "false";
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" != "api" ]]; then
  echo "Unexpected gh invocation: $*" >&2
  exit 2
fi
shift
slurp="false"
paginate="false"
endpoint=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --slurp)
      slurp="true"
      shift
      ;;
    --paginate)
      paginate="true"
      shift
      ;;
    --jq)
      echo "the \`--slurp\` option is not supported with \`--jq\`" >&2
      exit 1
      ;;
    *)
      endpoint="$1"
      shift
      ;;
  esac
done
if [[ "$slurp" != "true" || "$paginate" != "true" ]]; then
  echo "Expected --paginate --slurp for $endpoint" >&2
  exit 1
fi
if [[ "$endpoint" == *"/actions/artifacts?"* ]]; then
  if [[ "${failArtifactsApi}" == "true" ]]; then
    echo "gh: HTTP 503 Service Unavailable" >&2
    exit 1
  fi
  query="\${endpoint#*\\?}"
  artifact_name=""
  IFS='&' read -r -a pairs <<< "$query"
  for pair in "\${pairs[@]}"; do
    if [[ "$pair" == name=* ]]; then
      artifact_name="\${pair#name=}"
    fi
  done
  payload="${artifactsDir}/\${artifact_name}.jsonl"
  if [[ -f "$payload" ]]; then
    exec jq -s '.' "$payload"
  fi
  printf '[{"total_count":0,"artifacts":[]}]\n'
  exit 0
fi
if [[ "$endpoint" == *"/check-runs"* ]]; then
  if [[ "${failCheckRunsApi}" == "true" ]]; then
    echo "gh: HTTP 403 Forbidden" >&2
    exit 1
  fi
  exec jq -s '.' "${checkRunsPath}"
fi
echo "Unexpected gh api endpoint: $endpoint" >&2
exit 2
`,
  );
  chmodSync(ghPath, 0o755);

  const proc = Bun.spawnSync(
    ["bash", join(REPO_ROOT, "scripts/packaging/check-nightly-freshness.sh")],
    {
      cwd: REPO_ROOT,
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        GITHUB_REPOSITORY: "Buktal/pamu",
        COMMIT_SHA: commitSha,
        GITHUB_OUTPUT: outputPath,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
    githubOutput: existsSync(outputPath)
      ? readFileSync(outputPath, "utf8")
      : "",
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

  test("desktop-packages.yml gates main packaging behind CI Gate via workflow_call", () => {
    expect(readRepoUtf8(".github", "zizmor.yml")).not.toContain(
      "cache-poisoning",
    );

    const parsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "desktop-packages.yml"),
    ) as ParsedWorkflow;
    expect(parsed.on?.push).toBeUndefined();
    expect("workflow_call" in (parsed.on ?? {})).toBe(true);

    const ciParsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "ci.yml"),
    ) as ParsedWorkflow;
    const mainPackagingJob = ciParsed.jobs?.["desktop-packages"];
    expect(mainPackagingJob?.uses).toBe(
      "./.github/workflows/desktop-packages.yml",
    );
    expect(mainPackagingJob?.needs).toContain("ci-gate");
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
    const ciParsed = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "ci.yml"),
    ) as ParsedWorkflow;
    const scriptRaw = readRepoUtf8(
      "scripts",
      "release",
      "verify-release-checks.sh",
    );

    const reusableJobName = ciParsed.jobs?.["desktop-packages"]?.name;
    expect(reusableJobName).toBe("Desktop packages");
    expect(scriptRaw).toContain(`"${reusableJobName} / "`);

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

  test("desktop-packages.yml preflight grants checks: read and runs check-nightly-freshness.sh", () => {
    const desktopPackages = Bun.YAML.parse(
      readRepoUtf8(".github", "workflows", "desktop-packages.yml"),
    ) as ParsedWorkflow;
    const preflight = desktopPackages.jobs?.preflight;
    expect(preflight?.permissions).toEqual({
      contents: "read",
      actions: "read",
      checks: "read",
    });

    const steps = preflight?.steps ?? [];
    const checkoutIdx = steps.findIndex((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    const checkIdx = steps.findIndex((step) =>
      step.run?.includes("scripts/packaging/check-nightly-freshness.sh"),
    );
    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(checkIdx).toBeGreaterThan(checkoutIdx);
    expect(steps[checkoutIdx]?.with?.["persist-credentials"]).toBe(false);
    expect(steps[checkIdx]?.id).toBe("check");
    expect(steps[checkIdx]?.env?.GITHUB_REPOSITORY).toBe(
      `\${{ github.repository }}`,
    );
    expect(steps[checkIdx]?.env?.COMMIT_SHA).toBe(`\${{ github.sha }}`);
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

    test("--packaging-only requires only GITHUB_REPOSITORY and COMMIT_SHA and skips tag and CI Gate", () => {
      const passing = runVerifyReleaseChecks({
        args: ["--packaging-only"],
        tagExists: true,
        env: {
          EVENT_NAME: undefined,
          RELEASE_TAG: undefined,
          RELEASE_DRAFT: undefined,
          SKIP_PACKAGING_GATE: undefined,
        },
        checkRuns: PACKAGING_JOBS.map((name) =>
          passingCheck(`Desktop packages / ${name}`),
        ),
      });
      expect(passing.exitCode).toBe(0);
      expect(passing.stdout).toContain(
        "all four Desktop packages check runs passed",
      );

      const missingSmoke = runVerifyReleaseChecks({
        args: ["--packaging-only"],
        env: {
          EVENT_NAME: undefined,
          RELEASE_TAG: undefined,
          RELEASE_DRAFT: undefined,
          SKIP_PACKAGING_GATE: undefined,
        },
        checkRuns: PACKAGING_JOBS.slice(0, 3).map((name) => passingCheck(name)),
      });
      expect(missingSmoke.exitCode).toBe(1);
      expect(missingSmoke.stderr).toContain("Smoke Ubuntu (24.04 + 26.04)");
    });

    test("exits with code 2 when gh api fails so callers can distinguish API errors from missing checks", () => {
      const res = runVerifyReleaseChecks({
        args: ["--packaging-only"],
        failApi: true,
      });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("Failed to query GitHub Actions check runs");
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "check-nightly-freshness.sh",
  () => {
    const COMMIT_SHA = "056c3be0deadbeef";
    const ARTIFACT_NAMES = [
      `pamu-windows-x64-${COMMIT_SHA}`,
      `pamu-macos-arm64-${COMMIT_SHA}`,
      `pamu-macos-x64-${COMMIT_SHA}`,
      `pamu-ubuntu-x64-${COMMIT_SHA}`,
    ] as const;
    const PACKAGING_JOBS = [
      "Package windows-x64",
      "Package macos (arm64 + x64)",
      "Package ubuntu-x64",
      "Smoke Ubuntu (24.04 + 26.04)",
    ] as const;

    const activeArtifacts = (): Record<string, FakeArtifact[]> =>
      Object.fromEntries(
        ARTIFACT_NAMES.map((name) => [name, [{ name, expired: false }]]),
      );

    const passingCheck = (name: string, id?: number): FakeCheckRun => ({
      id,
      name,
      status: "completed",
      conclusion: "success",
    });

    test("writes should_run=false when all four active artifacts and all four packaging checks pass", () => {
      const res = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifacts: activeArtifacts(),
        checkRuns: PACKAGING_JOBS.map((name) =>
          passingCheck(`Desktop packages / ${name}`),
        ),
      });
      expect(res.exitCode).toBe(0);
      expect(res.githubOutput.trim()).toBe("should_run=false");
    });

    test("writes should_run=true when any platform artifact is expired or missing", () => {
      const expiredArtifacts = activeArtifacts();
      expiredArtifacts[ARTIFACT_NAMES[0]] = [
        { name: ARTIFACT_NAMES[0], expired: true },
      ];
      const expiredRes = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifacts: expiredArtifacts,
        checkRuns: PACKAGING_JOBS.map((name) => passingCheck(name)),
      });
      expect(expiredRes.exitCode).toBe(0);
      expect(expiredRes.githubOutput.trim()).toBe("should_run=true");

      const missingArtifacts = activeArtifacts();
      delete missingArtifacts[ARTIFACT_NAMES[3]];
      const missingRes = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifacts: missingArtifacts,
        checkRuns: PACKAGING_JOBS.map((name) => passingCheck(name)),
      });
      expect(missingRes.exitCode).toBe(0);
      expect(missingRes.githubOutput.trim()).toBe("should_run=true");
    });

    test("writes should_run=true when Smoke Ubuntu (24.04 + 26.04) is missing or failed despite active artifacts", () => {
      const missingSmoke = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifacts: activeArtifacts(),
        checkRuns: PACKAGING_JOBS.slice(0, 3).map((name) => passingCheck(name)),
      });
      expect(missingSmoke.exitCode).toBe(0);
      expect(missingSmoke.githubOutput.trim()).toBe("should_run=true");

      const failedSmoke = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifacts: activeArtifacts(),
        checkRuns: [
          ...PACKAGING_JOBS.slice(0, 3).map((name) => passingCheck(name)),
          {
            name: "Smoke Ubuntu (24.04 + 26.04)",
            status: "completed",
            conclusion: "failure",
          },
        ],
      });
      expect(failedSmoke.exitCode).toBe(0);
      expect(failedSmoke.githubOutput.trim()).toBe("should_run=true");
    });

    test("writes should_run=true when a newer rerun of a packaging check was cancelled", () => {
      const res = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifacts: activeArtifacts(),
        checkRuns: [
          passingCheck("Desktop packages / Package macos (arm64 + x64)", 1),
          {
            id: 2,
            name: "Package macos (arm64 + x64)",
            status: "completed",
            conclusion: "cancelled",
          },
          passingCheck("Package windows-x64", 3),
          passingCheck("Desktop packages / Package ubuntu-x64", 4),
          passingCheck("Desktop packages / Smoke Ubuntu (24.04 + 26.04)", 5),
        ],
      });
      expect(res.exitCode).toBe(0);
      expect(res.githubOutput.trim()).toBe("should_run=true");
    });

    test("aggregates active artifacts and passing checks across paginated gh api responses", () => {
      const artifactPages: Record<string, FakeArtifact[][]> =
        Object.fromEntries(
          ARTIFACT_NAMES.map((name) => [
            name,
            [[{ name, expired: true }], [{ name, expired: false }]],
          ]),
        );
      const res = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifactPages,
        checkRunPages: [
          [
            passingCheck(`Desktop packages / ${PACKAGING_JOBS[0]}`, 1),
            passingCheck(PACKAGING_JOBS[1], 2),
          ],
          [
            passingCheck(PACKAGING_JOBS[2], 3),
            passingCheck(`Desktop packages / ${PACKAGING_JOBS[3]}`, 4),
          ],
        ],
      });
      expect(res.exitCode).toBe(0);
      expect(res.githubOutput.trim()).toBe("should_run=false");
    });

    test("propagates unexpected gh api failures instead of emitting should_run=true", () => {
      const artifactApiFailure = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        failArtifactsApi: true,
      });
      expect(artifactApiFailure.exitCode).not.toBe(0);
      expect(artifactApiFailure.githubOutput.trim()).toBe("");

      const checkRunsApiFailure = runNightlyFreshnessCheck({
        commitSha: COMMIT_SHA,
        artifacts: activeArtifacts(),
        failCheckRunsApi: true,
      });
      expect(checkRunsApiFailure.exitCode).toBe(2);
      expect(checkRunsApiFailure.githubOutput.trim()).toBe("");
    });
  },
);

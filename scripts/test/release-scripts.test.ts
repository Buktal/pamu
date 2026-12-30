/**
 * Security and architectural invariants for GitHub Actions workflows that `actionlint` and
 * `zizmor` do not check natively: release signing cache/Bun isolation, cache-on-failure/cache-bin
 * bans, digest-pinned GHCR images, workflow_call gating, and Rust/Bun job separation.
 */
import { describe, expect, test } from "bun:test";
import { readRepoUtf8 } from "./support";

interface WorkflowStep {
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  permissions?: Record<string, string>;
  steps?: WorkflowStep[];
  uses?: string;
  needs?: string[];
}

interface ParsedWorkflow {
  on?: {
    push?: unknown;
    workflow_call?: unknown;
  };
  permissions?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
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
});

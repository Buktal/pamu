/**
 * Workflow, packaging configuration, shell/PowerShell compatibility, and release documentation
 * invariants. Unit tests for `xtask` release subcommands live in `xtask/src/tests.rs`.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

describe("workflows, packaging config, and release docs invariants", () => {
  test("scripts/ contains zero .mjs files and no legacy scripts/release/ci directory", () => {
    const mjsFiles = [
      ...new Bun.Glob("scripts/**/*.mjs").scanSync({ cwd: REPO_ROOT }),
    ];
    expect(mjsFiles).toEqual([]);
    expect(existsSync(join(REPO_ROOT, "scripts", "release", "ci"))).toBe(false);
  });

  test("Ubuntu config, deps script, and smoke script support dual .deb + .AppImage distribution", () => {
    const linuxConf = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "apps",
          "desktop",
          "src-tauri",
          "tauri.linux.conf.json",
        ),
        "utf8",
      ),
    ) as { bundle: { targets: string[] } };
    expect(linuxConf.bundle.targets).toEqual(["deb", "appimage"]);

    const depsScript = readFileSync(
      join(
        REPO_ROOT,
        "scripts",
        "packaging",
        "install-ubuntu-build-dependencies.sh",
      ),
      "utf8",
    );
    expect(depsScript).toContain("clang");
    expect(depsScript).toContain("mold");
    expect(depsScript).toContain("patchelf");
    expect(depsScript).toContain("xdg-utils");

    const smokeScript = readFileSync(
      join(REPO_ROOT, "scripts", "packaging", "smoke-ubuntu-package.sh"),
      "utf8",
    );
    expect(smokeScript).toContain(".AppImage");
    expect(smokeScript).toContain("7f454c46");
  });

  test("macOS config enables both .app and .dmg targets so Tauri emits updater tarballs and signatures", () => {
    const macosConf = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "apps",
          "desktop",
          "src-tauri",
          "tauri.macos.conf.json",
        ),
        "utf8",
      ),
    ) as { bundle: { targets: string[] } };
    expect(macosConf.bundle.targets).toEqual(["app", "dmg"]);
  });

  test("workflows and local composite actions pin all external Actions by commit SHA and reference existing scripts", () => {
    const pinnedActionPattern =
      /^\s*-?\s*uses:\s*([^@\s]+)@([0-9a-f]{40})(?:\s+#.*)?$/;
    const localActionPattern =
      /^\s*-?\s*uses:\s*(\.\/\.github\/actions\/[A-Za-z0-9._-]+)(?:\s+#.*)?$/;
    const scriptRefPattern =
      /scripts\/(?:packaging|release)\/[A-Za-z0-9._/-]+\.(?:sh|ps1|ts)\b/g;

    const assertUsesLineValid = (line: string) => {
      const localMatch = line.match(localActionPattern);
      if (localMatch?.[1]) {
        const actionDir = join(REPO_ROOT, localMatch[1]);
        expect(
          existsSync(join(actionDir, "action.yml")) ||
            existsSync(join(actionDir, "action.yaml")),
        ).toBe(true);
        return;
      }
      expect(pinnedActionPattern.test(line)).toBe(true);
    };

    for (const workflowName of [
      "ci.yml",
      "ci-image.yml",
      "desktop-packages.yml",
      "release.yml",
    ]) {
      const workflowPath = join(
        REPO_ROOT,
        ".github",
        "workflows",
        workflowName,
      );
      const content = readFileSync(workflowPath, "utf8");
      const parsed = Bun.YAML.parse(content) as {
        name?: string;
        jobs?: Record<
          string,
          { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }
        >;
      };
      expect(typeof parsed.name).toBe("string");
      expect(Object.keys(parsed.jobs ?? {}).length).toBeGreaterThan(0);

      const usesLines = content
        .split(/\r?\n/)
        .filter((line) => /^\s*-?\s*uses:\s*/.test(line));
      expect(usesLines.length).toBeGreaterThan(0);
      for (const line of usesLines) {
        assertUsesLineValid(line);
      }

      expect(content).not.toContain(".github/scripts/");
      expect(content).not.toContain("cache-on-failure: true");
      expect(content).not.toContain("scripts/release/ci/");
      for (const match of content.matchAll(scriptRefPattern)) {
        expect(existsSync(join(REPO_ROOT, match[0]))).toBe(true);
      }
      for (const job of Object.values(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses?.startsWith("Swatinem/rust-cache@")) {
            expect(step.with?.["cache-on-failure"]).toBe(false);
          }
        }
      }
    }

    const actionsRoot = join(REPO_ROOT, ".github", "actions");
    expect(existsSync(actionsRoot)).toBe(true);
    const actionDirs = readdirSync(actionsRoot, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory(),
    );
    expect(actionDirs.length).toBeGreaterThan(0);
    for (const dirEntry of actionDirs) {
      const actionPath = join(actionsRoot, dirEntry.name, "action.yml");
      expect(existsSync(actionPath)).toBe(true);
      const actionContent = readFileSync(actionPath, "utf8");
      expect(actionContent).not.toContain("cache-on-failure: true");
      const actionUsesLines = actionContent
        .split(/\r?\n/)
        .filter((line) => /^\s*-?\s*uses:\s*/.test(line));
      for (const line of actionUsesLines) {
        assertUsesLineValid(line);
      }
    }
  });

  test("release.yml delegates preflight/publish to xtask without Bun/Node and keeps OS scripts portable", () => {
    const releaseWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const preflightScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "preflight-release.sh"),
      "utf8",
    );
    const winReleaseScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "build-windows-release.ps1"),
      "utf8",
    );
    const macReleaseScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "build-macos-release.sh"),
      "utf8",
    );
    const ubuntuReleaseScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "build-ubuntu-release.sh"),
      "utf8",
    );
    const publishReleaseScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "publish-release.sh"),
      "utf8",
    );
    const ubuntuSmokeRunner = readFileSync(
      join(REPO_ROOT, "scripts", "packaging", "run-ubuntu-smoke-container.sh"),
      "utf8",
    );

    expect(releaseWorkflow).toContain("PAMU_ENABLE_WINDOWS_SIGN");
    expect(releaseWorkflow).toContain("PAMU_WINDOWS_PUBLISHER_CN");
    expect(releaseWorkflow).toContain("PAMU_ENABLE_MAC_SIGN");
    expect(releaseWorkflow).toContain("TAURI_SIGNING_PRIVATE_KEY");
    expect(releaseWorkflow).toContain("check-release-signing");
    expect(releaseWorkflow).toContain("actions/attest-build-provenance@");
    expect(releaseWorkflow).toContain("inputs.tag || github.ref_name");
    expect(releaseWorkflow).toContain('CARGO_INCREMENTAL: "0"');
    expect(releaseWorkflow).not.toContain(".mjs");
    expect(releaseWorkflow).not.toContain('--notes "Pamu ');
    expect(releaseWorkflow).not.toContain("actions/cache@");
    expect(releaseWorkflow).not.toContain("Swatinem/rust-cache@");
    expect(releaseWorkflow).not.toContain("macos-15-intel");
    expect(releaseWorkflow).not.toContain("tauri-apps/tauri-action");

    expect(winReleaseScript).toContain("Get-AuthenticodeSignature");
    expect(winReleaseScript).toContain("TimeStamperCertificate");
    expect(winReleaseScript).toContain("SignerCertificate.Subject");
    expect(winReleaseScript).toContain("artifact-signing-cli");
    expect(winReleaseScript).toContain(
      "Get-FileHash -LiteralPath $signingCliPath -Algorithm SHA256",
    );
    expect(winReleaseScript).not.toContain("trusted-signing-cli");
    expect(winReleaseScript).toContain("& cargo tauri @tauriArgs");
    expect(winReleaseScript).toContain("src-tauri/tauri.prebuilt.conf.json");
    expect(winReleaseScript).not.toContain("??");

    expect(macReleaseScript).toContain(
      "scripts/packaging/doctor-macos-release.sh",
    );
    expect(macReleaseScript).toContain("cargo tauri build");
    expect(macReleaseScript).toContain("--expected-arch");
    expect(macReleaseScript).toContain("--tarball");
    expect(macReleaseScript).toContain("src-tauri/tauri.prebuilt.conf.json");
    expect(ubuntuReleaseScript).toContain("cargo tauri build");
    expect(ubuntuReleaseScript).toContain("src-tauri/tauri.prebuilt.conf.json");

    const prebuiltConf = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "apps",
          "desktop",
          "src-tauri",
          "tauri.prebuilt.conf.json",
        ),
        "utf8",
      ),
    ) as { build?: { beforeBuildCommand?: string } };
    expect(prebuiltConf.build?.beforeBuildCommand).toBe("");
    expect(publishReleaseScript).toContain(
      '"$xtask_bin" build-update-manifest',
    );
    expect(publishReleaseScript).toContain(
      '"$xtask_bin" generate-release-notes',
    );
    expect(publishReleaseScript).toContain("--notes-file release-notes.md");
    expect(publishReleaseScript).not.toContain("node ");
    expect(preflightScript).toContain("/check-runs");
    expect(preflightScript).toContain("CI Gate");
    expect(preflightScript).toContain("success");
    expect(ubuntuSmokeRunner).toContain(
      "scripts/packaging/smoke-ubuntu-package.sh",
    );
    expect(ubuntuSmokeRunner).toContain("@sha256:");
    expect(ubuntuSmokeRunner).not.toContain("docker build");

    const parsedRelease = Bun.YAML.parse(releaseWorkflow) as {
      jobs: Record<
        string,
        {
          permissions?: Record<string, string>;
          defaults?: { run?: { shell?: string } };
          container?: { image?: string; options?: string };
          strategy?: {
            matrix?: {
              include?: Array<{
                platform?: string;
                runner?: string;
                target?: string;
              }>;
            };
          };
          steps?: Array<{
            uses?: string;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    expect(parsedRelease.jobs.preflight?.permissions?.checks).toBe("read");
    expect(parsedRelease.jobs["build-frontend-assets"]).toBeDefined();
    expect(
      parsedRelease.jobs["build-frontend-assets"]?.steps?.some(
        (step) =>
          step.uses === "./.github/actions/build-frontend-assets" &&
          step.with?.["use-cache"] === "false",
      ),
    ).toBe(true);
    const buildAssetsAction = Bun.YAML.parse(
      readFileSync(
        join(
          REPO_ROOT,
          ".github",
          "actions",
          "build-frontend-assets",
          "action.yml",
        ),
        "utf8",
      ),
    ) as {
      runs?: {
        steps?: Array<{
          uses?: string;
          run?: string;
          with?: Record<string, unknown>;
        }>;
      };
    };
    expect(
      buildAssetsAction.runs?.steps?.some(
        (step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          step.with?.["include-hidden-files"] === true,
      ),
    ).toBe(true);
    expect(
      buildAssetsAction.runs?.steps?.some((step) =>
        step.run?.includes("bun install --frozen-lockfile"),
      ),
    ).toBe(true);

    // All four release jobs stay free of bun install, actions/cache, and Swatinem/rust-cache.
    for (const jobId of ["preflight", "build", "build-ubuntu", "publish"]) {
      const job = parsedRelease.jobs[jobId];
      expect(
        job?.steps?.some((step) =>
          step.run?.includes("bun install --frozen-lockfile"),
        ),
      ).toBe(false);
      expect(
        job?.steps?.some((step) =>
          step.uses?.startsWith("Swatinem/rust-cache@"),
        ),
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
    expect(parsedRelease.jobs.publish?.permissions?.["id-token"]).toBe("write");
    expect(parsedRelease.jobs.publish?.permissions?.attestations).toBe("write");
    expect(
      parsedRelease.jobs.preflight?.steps?.some((step) =>
        step.run?.includes("xtask check-release-signing"),
      ),
    ).toBe(true);
    expect(
      parsedRelease.jobs.publish?.steps?.some((step) =>
        step.run?.includes("PAMU_XTASK_BIN="),
      ),
    ).toBe(true);

    const releaseUbuntu = parsedRelease.jobs["build-ubuntu"];
    expect(releaseUbuntu?.defaults?.run?.shell).toBe("bash");
    expect(releaseUbuntu?.container?.image).toMatch(
      /^ghcr\.io\/buktal\/pamu-ci:latest@sha256:[0-9a-f]{64}$/,
    );
    expect(releaseUbuntu?.container?.options).toContain("--init");
    const releaseMacX64 =
      parsedRelease.jobs.build?.strategy?.matrix?.include?.find(
        (entry) => entry.platform === "macos-x64",
      );
    expect(releaseMacX64?.runner).toBe("macos-15");
    expect(releaseMacX64?.target).toBe("x86_64-apple-darwin");
  });

  test("ci.yml keeps frontend and docs free of Rust/xtask/git-cliff and desktop-packages uses package-desktop-app", () => {
    const zizmorConfig = readFileSync(
      join(REPO_ROOT, ".github", "zizmor.yml"),
      "utf8",
    );
    expect(zizmorConfig).not.toContain("cache-poisoning");

    const desktopPackagesRaw = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "desktop-packages.yml"),
      "utf8",
    );
    expect(desktopPackagesRaw).not.toContain("macos-15-intel");
    expect(desktopPackagesRaw).not.toContain("collect-desktop-package.mjs");
    expect(desktopPackagesRaw).toContain(
      "./.github/actions/package-desktop-app",
    );
    expect(desktopPackagesRaw).toContain('CARGO_INCREMENTAL: "0"');
    expect(desktopPackagesRaw).not.toContain(
      '{"build":{"beforeBuildCommand":""}}',
    );
    const parsedDesktopPackages = Bun.YAML.parse(desktopPackagesRaw) as {
      jobs: Record<
        string,
        {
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
          steps?: Array<{
            uses?: string;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    expect(parsedDesktopPackages.jobs["build-frontend-assets"]).toBeDefined();
    expect(
      parsedDesktopPackages.jobs["build-frontend-assets"]?.steps?.some(
        (step) =>
          step.uses === "./.github/actions/build-frontend-assets" &&
          step.with?.["use-cache"] === "true",
      ),
    ).toBe(true);
    for (const jobId of ["package", "package-ubuntu"]) {
      expect(
        parsedDesktopPackages.jobs[jobId]?.steps?.some((step) =>
          step.run?.includes("bun install"),
        ),
      ).toBe(false);
    }
    const pkgMacX64 =
      parsedDesktopPackages.jobs.package?.strategy?.matrix?.include?.find(
        (entry) => entry.platform === "macos-x64",
      );
    expect(pkgMacX64?.runner).toBe("macos-15");
    expect(pkgMacX64?.target).toBe("x86_64-apple-darwin");
    const pkgUbuntu = parsedDesktopPackages.jobs["package-ubuntu"];
    expect(pkgUbuntu?.defaults?.run?.shell).toBe("bash");
    expect(pkgUbuntu?.container?.image).toMatch(
      /^ghcr\.io\/buktal\/pamu-ci:latest@sha256:[0-9a-f]{64}$/,
    );
    expect(pkgUbuntu?.container?.options).toContain("--init");
    expect(
      pkgUbuntu?.steps?.find((step) =>
        step.uses?.startsWith("Swatinem/rust-cache@"),
      )?.with?.["cache-bin"],
    ).toBe(false);
    const smokeUbuntuMatrix =
      parsedDesktopPackages.jobs["smoke-ubuntu"]?.strategy?.matrix?.include ??
      [];
    expect(smokeUbuntuMatrix.map((entry) => entry.ubuntu)).toEqual([
      "24.04",
      "26.04",
    ]);
    for (const entry of smokeUbuntuMatrix) {
      expect(entry.image).toMatch(
        /^ghcr\.io\/buktal\/pamu-smoke:ubuntu-(?:24\.04|26\.04)@sha256:[0-9a-f]{64}$/,
      );
    }

    const ciRaw = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "ci.yml"),
      "utf8",
    );
    expect(ciRaw).toContain("merge_group:");
    expect(ciRaw).toContain('CARGO_INCREMENTAL: "0"');
    expect(ciRaw).not.toContain("HEAD~1");
    const ciWorkflow = Bun.YAML.parse(ciRaw) as {
      jobs: Record<
        string,
        {
          outputs?: Record<string, string>;
          defaults?: { run?: { shell?: string } };
          container?: { image?: string; options?: string };
          steps?: Array<{
            id?: string;
            if?: string;
            uses?: string;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    expect(
      ciWorkflow.jobs.changes?.outputs?.rust_platform_tests,
    ).toBeUndefined();
    for (const jobId of ["docs", "frontend"]) {
      const job = ciWorkflow.jobs[jobId];
      expect(
        job?.steps?.some(
          (step) =>
            step.uses?.startsWith("dtolnay/rust-toolchain@") ||
            step.uses?.startsWith("Swatinem/rust-cache@") ||
            step.run?.includes("cargo build") ||
            step.run?.includes("PAMU_XTASK_BIN="),
        ),
      ).toBe(false);
      const toolchainStep = job?.steps?.find(
        (step) => step.uses === "./.github/actions/setup-toolchain",
      );
      expect(String(toolchainStep?.with?.["mise-tools"] ?? "")).not.toContain(
        "git-cliff",
      );
    }
    const rustLintToolchain = ciWorkflow.jobs["rust-lint"]?.steps?.find(
      (step) => step.uses === "./.github/actions/setup-toolchain",
    );
    expect(String(rustLintToolchain?.with?.["mise-tools"] ?? "")).not.toContain(
      "moon",
    );
    const rustTestToolchain = ciWorkflow.jobs["rust-test"]?.steps?.find(
      (step) => step.uses === "./.github/actions/setup-toolchain",
    );
    expect(String(rustTestToolchain?.with?.["mise-tools"] ?? "")).not.toContain(
      "moon",
    );
    expect(String(rustTestToolchain?.with?.["mise-tools"] ?? "")).toContain(
      "git-cliff",
    );
    for (const jobId of ["rust-lint", "rust-test"]) {
      const job = ciWorkflow.jobs[jobId];
      expect(job?.defaults?.run?.shell).toBe("bash");
      expect(job?.container?.options).toContain("--init");
      const rustCacheStep = job?.steps?.find((step) =>
        step.uses?.startsWith("Swatinem/rust-cache@"),
      );
      expect(rustCacheStep?.with?.["cache-bin"]).toBe(false);
    }
    const contractsStep = ciWorkflow.jobs["rust-test"]?.steps?.find(
      (step) => step.id === "contracts",
    );
    expect(contractsStep?.if).toContain("steps.nextest.outcome != 'skipped'");
    expect(contractsStep?.if).not.toContain(
      "steps.nextest.outcome == 'success'",
    );
    const platformTestsStep = ciWorkflow.jobs["rust-cross-clippy"]?.steps?.find(
      (step) => step.run?.includes("cargo test --locked --lib"),
    );
    expect(platformTestsStep?.if).toBeUndefined();
    expect(platformTestsStep?.run).toContain("pamu-platform");
    expect(platformTestsStep?.run).toContain("pamu-provider-api");
    expect(platformTestsStep?.run).toContain("pamu-adapter-support");
    expect(platformTestsStep?.run).toContain("pamu-agent-runtime");
    expect(platformTestsStep?.run).toContain("-p pamu");

    const ciDockerfile = readFileSync(
      join(REPO_ROOT, "docker", "ci.Dockerfile"),
      "utf8",
    );
    expect(ciDockerfile).toMatch(/^USER\s+runner$/m);
    expect(ciDockerfile).toContain(
      'SHELL ["/bin/bash", "-euo", "pipefail", "-c"]',
    );
  });

  test("doctor-macos-release.sh enforces architecture, codesign, spctl, and stapler validate", () => {
    const doctorPath = join(
      REPO_ROOT,
      "scripts",
      "packaging",
      "doctor-macos-release.sh",
    );
    const content = readFileSync(doctorPath, "utf8");
    expect(content).toContain("lipo -archs");
    expect(content).toContain("file -b");
    expect(content).toContain("--expected-arch");
    expect(content).toContain("--tarball");
    expect(content).toContain("codesign --verify --deep --strict");
    expect(content).toContain("spctl -a -vv -t exec");
    expect(content).toContain("xcrun stapler validate");
    expect(content).toContain("PAMU_ENABLE_MAC_SIGN");

    const smokeDockerfile = readFileSync(
      join(REPO_ROOT, "docker", "smoke.Dockerfile"),
      "utf8",
    );
    expect(smokeDockerfile).toContain("ARG UBUNTU_RELEASE=24.04");
    expect(smokeDockerfile).toContain("FROM ubuntu:24.04@sha256:");
    expect(smokeDockerfile).toContain("FROM ubuntu:26.04@sha256:");
    expect(smokeDockerfile).toContain("libwebkit2gtk-4.1-0");
    expect(smokeDockerfile).toContain("xdotool");
    expect(smokeDockerfile).toContain("xvfb");
  });

  test("release doc is indexed in docs/README.md with no broken relative links", () => {
    const readmePath = join(REPO_ROOT, "docs", "README.md");
    const docPath = join(
      REPO_ROOT,
      "docs",
      "release",
      "publishing-and-signing.md",
    );
    expect(existsSync(docPath)).toBe(true);

    const readme = readFileSync(readmePath, "utf8");
    expect(readme).toContain("(release/publishing-and-signing.md)");

    const doc = readFileSync(docPath, "utf8");
    const linkPattern = /\[[^\]]+\]\(([^)]+)\)/g;
    for (const match of doc.matchAll(linkPattern)) {
      const target = match[1]?.split("#")[0];
      if (!target || /^https?:\/\//.test(target)) {
        continue;
      }
      const resolved = resolve(dirname(docPath), target);
      expect(existsSync(resolved)).toBe(true);
    }
  });

  test("smoke fixture generation and manifest verification live in xtask without Node helpers", () => {
    expect(
      existsSync(join(REPO_ROOT, "scripts", "release", "seed-smoke-db.mjs")),
    ).toBe(false);

    const desktopPackagesWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "desktop-packages.yml"),
      "utf8",
    );
    expect(desktopPackagesWorkflow).toContain("seed-smoke-db");
    expect(desktopPackagesWorkflow).not.toContain("seed-smoke-db.mjs");

    const macSmoke = readFileSync(
      join(REPO_ROOT, "scripts", "packaging", "smoke-macos-package.sh"),
      "utf8",
    );
    expect(macSmoke).toContain("--package xtask -- seed-smoke-db");
    expect(macSmoke).not.toContain("seed-smoke-db.mjs");
    expect(macSmoke).not.toContain("node -p");
    expect(macSmoke).toContain("plutil -extract product raw build.json");
    expect(macSmoke).toContain("plutil -extract identifier raw build.json");
    expect(macSmoke).toContain("plutil -extract version raw build.json");

    const winSmoke = readFileSync(
      join(REPO_ROOT, "scripts", "packaging", "smoke-windows-package.ps1"),
      "utf8",
    );
    expect(winSmoke).toContain("--package xtask -- seed-smoke-db");
    expect(winSmoke).not.toContain("seed-smoke-db.mjs");

    const manifestBuilderRs = readFileSync(
      join(REPO_ROOT, "xtask", "src", "update_manifest.rs"),
      "utf8",
    );
    expect(manifestBuilderRs).toContain(
      "verify_sig::verify_artifact_signature",
    );
    expect(manifestBuilderRs).not.toContain("sig_bytes.len() == 74");
  });
});

/**
 * Regression invariants for `mise.toml` single-source tool version locks, `.moon/` workspace
 * orchestration, removal of legacy hand-written scheduling scripts and `dorny/paths-filter`,
 * and live Moon affected-task coverage across adapters, configs, contracts, and docs.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Queries `moon query affected --downstream deep` with a synthetic list of changed POSIX paths.
function queryMoonAffected(changedFiles: string[]): {
  projects: string[];
  tasks: string[];
} {
  const result = spawnSync(
    "moon",
    ["query", "affected", "--downstream", "deep"],
    {
      cwd: REPO_ROOT,
      input: `${changedFiles.join("\n")}\n`,
      encoding: "utf8",
    },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `moon query affected failed (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  const parsed = JSON.parse(result.stdout) as {
    projects?: Record<string, unknown>;
    tasks?: Record<string, unknown>;
  };
  return {
    projects: Object.keys(parsed.projects ?? {}).sort(),
    tasks: Object.keys(parsed.tasks ?? {}).sort(),
  };
}

describe("mise + moon toolchain lock and task orchestration invariants", () => {
  test("mise.toml pins all required tools and aligns with rust-toolchain.toml, ci.Dockerfile, and install-git-cliff action", () => {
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
      "actionlint",
      "zizmor",
    ]) {
      expect(
        tools[requiredTool],
        `Missing tool in mise.toml: ${requiredTool}`,
      ).toBeDefined();
    }

    const rustToolchain = parseToml(
      readFileSync(join(REPO_ROOT, "rust-toolchain.toml"), "utf8"),
    ) as { toolchain?: { channel?: string } };
    const miseRust = tools.rust as string | { version?: string };
    const miseRustVersion =
      typeof miseRust === "string" ? miseRust : miseRust.version;
    expect(miseRustVersion).toBe(rustToolchain.toolchain?.channel);

    const installGitCliff = readFileSync(
      join(REPO_ROOT, ".github", "actions", "install-git-cliff", "action.yml"),
      "utf8",
    );
    const gitCliffMatch = installGitCliff.match(/GIT_CLIFF_VERSION="([^"]+)"/);
    expect(gitCliffMatch?.[1]).toBe(String(tools["git-cliff"]));

    const dockerfile = readFileSync(
      join(REPO_ROOT, "docker", "ci.Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain("COPY mise.toml /tmp/mise.toml");
    expect(dockerfile).not.toContain("ARG BUN_VERSION=");
    expect(dockerfile).not.toContain("ARG NEXTEST_VERSION=");
  });

  test("legacy scheduling scripts, dorny/paths-filter, routeOutDirToCache, and tauri.conf.json cwd ../../.. are removed", () => {
    for (const removed of [
      "scripts/check-ci.mjs",
      "scripts/check-changed.mjs",
      "scripts/check-fast.mjs",
      "scripts/typecheck.mjs",
      "scripts/test/check-ci.test.ts",
      "scripts/test/check-changed.test.ts",
    ]) {
      expect(existsSync(join(REPO_ROOT, removed))).toBe(false);
    }

    const ciWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "ci.yml"),
      "utf8",
    );
    expect(ciWorkflow).not.toContain("dorny/paths-filter");
    expect(ciWorkflow).toContain("jdx/mise-action@");
    expect(ciWorkflow).toContain("moon query affected --downstream deep");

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

  test("moon affected tasks cover every adapter crate, claude-bridge, root configs, contracts, and docs without gaps", () => {
    for (const adapterFile of [
      "core/adapters/codex/src/lib.rs",
      "core/adapters/acp/src/lib.rs",
      "core/adapters/claude/src/lib.rs",
      "core/adapters/opencode/src/lib.rs",
      "core/adapters/pi/src/lib.rs",
    ]) {
      const affected = queryMoonAffected([adapterFile]);
      expect(affected.tasks).toContain("workspace:rust-fmt");
      expect(affected.tasks).toContain("workspace:rust-clippy");
      expect(affected.tasks).toContain("workspace:rust-test");
      expect(affected.tasks).toContain("scripts:test");
    }

    const bridgeAffected = queryMoonAffected([
      "packages/claude-bridge/src/index.ts",
    ]);
    expect(bridgeAffected.tasks).toContain("claude-bridge:build");
    expect(bridgeAffected.tasks).toContain("claude-bridge:test");
    expect(bridgeAffected.tasks).toContain("workspace:rust-clippy");
    expect(bridgeAffected.tasks).toContain("workspace:rust-test");

    // Root and CI config edits must never slip past Moon affected detection.
    const moonCfg = queryMoonAffected(["moon.yml"]);
    expect(moonCfg.tasks).toContain("workspace:lint");
    expect(moonCfg.tasks).toContain("workspace:workflow-lint");
    expect(moonCfg.tasks).toContain("workspace:rust-clippy");
    expect(moonCfg.tasks).toContain("scripts:test");

    const dockerfileAffected = queryMoonAffected(["docker/ci.Dockerfile"]);
    expect(dockerfileAffected.tasks).toContain("workspace:workflow-lint");
    expect(dockerfileAffected.tasks).toContain("workspace:rust-clippy");
    expect(dockerfileAffected.tasks).toContain("workspace:rust-test");
    expect(dockerfileAffected.tasks).toContain("scripts:test");

    for (const repoCfg of [
      "lefthook.yml",
      "commitlint.config.mjs",
      "apps/desktop/components.json",
    ]) {
      const affected = queryMoonAffected([repoCfg]);
      expect(affected.tasks).toContain("workspace:lint");
      expect(affected.tasks).toContain("scripts:test");
    }

    // Docs and reference-sync inputs must invalidate both `docs-test` and `scripts:test`.
    for (const docsInput of [
      "packages/contracts/constants.ts",
      "scripts/test/markdown-ast.ts",
    ]) {
      const affected = queryMoonAffected([docsInput]);
      expect(affected.tasks).toContain("workspace:docs-test");
      expect(affected.tasks).toContain("scripts:test");
    }

    const docsAffected = queryMoonAffected(["docs/README.md"]);
    expect(docsAffected.tasks).toContain("workspace:lint");
    expect(docsAffected.tasks).toContain("workspace:docs-test");
    expect(docsAffected.tasks).toContain("scripts:test");
    expect(docsAffected.tasks).not.toContain("workspace:rust-test");
    expect(docsAffected.tasks).not.toContain("workspace:rust-clippy");

    const astRuleAffected = queryMoonAffected([
      "rules/design/no-raw-palette-color.yml",
    ]);
    expect(astRuleAffected.tasks).toContain("workspace:ast-grep");
    expect(astRuleAffected.tasks).toContain("workspace:lint");
  }, 30_000);
});

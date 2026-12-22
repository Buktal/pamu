/**
 * Regression invariants for `mise.toml` single-source tool version locks, `.moon/` workspace
 * orchestration, removal of legacy hand-written scheduling scripts and `dorny/paths-filter`,
 * and live Moon affected-graph propagation from any adapter crate to `pamu-adapters` and `pamu`.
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
  test("mise.toml pins all required tools and aligns Rust channel with rust-toolchain.toml", () => {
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

    const dockerfile = readFileSync(
      join(REPO_ROOT, "docker", "ci.Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain("COPY mise.toml /tmp/mise.toml");
    expect(dockerfile).not.toContain("ARG BUN_VERSION=");
    expect(dockerfile).not.toContain("ARG NEXTEST_VERSION=");
  });

  test("legacy scheduling scripts, dorny/paths-filter, and tauri.conf.json cwd ../../.. are completely removed", () => {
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
    expect(moonToolchains.typescript?.routeOutDirToCache).toBe(true);
  });

  test("moon affected graph propagates any adapter crate or claude-bridge edit to pamu-adapters and pamu while keeping docs edits Rust-free", () => {
    for (const adapterFile of [
      "core/adapters/codex/src/lib.rs",
      "core/adapters/acp/src/lib.rs",
      "core/adapters/claude/src/lib.rs",
      "core/adapters/opencode/src/lib.rs",
      "core/adapters/pi/src/lib.rs",
    ]) {
      const affected = queryMoonAffected([adapterFile]);
      expect(affected.projects).toContain("pamu-adapters");
      expect(affected.projects).toContain("pamu");
      expect(affected.tasks).toContain("workspace:rust-clippy");
      expect(affected.tasks).toContain("workspace:rust-test");
    }

    const bridgeAffected = queryMoonAffected([
      "packages/claude-bridge/src/index.ts",
    ]);
    expect(bridgeAffected.projects).toContain("claude-bridge");
    expect(bridgeAffected.projects).toContain("pamu-adapter-claude");
    expect(bridgeAffected.projects).toContain("pamu-adapters");
    expect(bridgeAffected.projects).toContain("pamu");
    expect(bridgeAffected.tasks).toContain("claude-bridge:build");
    expect(bridgeAffected.tasks).toContain("workspace:rust-test");

    const docsAffected = queryMoonAffected(["docs/README.md"]);
    expect(docsAffected.tasks).toContain("workspace:lint");
    expect(docsAffected.tasks).toContain("workspace:docs-test");
    expect(docsAffected.tasks).not.toContain("workspace:rust-test");
    expect(docsAffected.tasks).not.toContain("workspace:rust-clippy");
    expect(docsAffected.tasks).not.toContain("scripts:test");
  });
});

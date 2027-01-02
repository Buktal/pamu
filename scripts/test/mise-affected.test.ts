/**
 * Integration tests verifying native `mise run --affected --affected-json --tag affected`
 * path routing against the real `.config/mise.toml` rules inside isolated temporary Git repos.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT, useTempDirFactory, writeFixture } from "./support";

const makeTempRoot = useTempDirFactory("pamu-mise-affected-");

// Seeds a temporary Git repo containing the real `.config/mise.toml` and baseline files.
function createGitFixture(): string {
  const root = makeTempRoot();
  const miseToml = fs.readFileSync(
    path.join(REPO_ROOT, ".config", "mise.toml"),
    "utf8",
  );
  writeFixture(root, ".config/mise.toml", miseToml);
  writeFixture(root, ".config/cliff.toml", "# cliff\n");
  writeFixture(root, ".config/deny.toml", "# deny\n");
  writeFixture(root, "docs/README.md", "# docs\n");
  writeFixture(root, "apps/desktop/ui/main.ts", "export {};\n");
  const runGit = (args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`,
      );
    }
  };
  runGit(["init", "-q"]);
  runGit(["config", "user.email", "test@example.com"]);
  runGit(["config", "user.name", "Test"]);
  runGit(["add", "-A"]);
  runGit(["commit", "-qm", "init"]);
  return root;
}

function parseAffectedTaskNames(raw: string): Set<string> {
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("tasks" in parsed) ||
    !Array.isArray(parsed.tasks)
  ) {
    throw new Error(`Unexpected mise --affected-json payload: ${raw}`);
  }
  const names = new Set<string>();
  for (const item of parsed.tasks) {
    if (typeof item === "object" && item !== null && "name" in item) {
      if (typeof item.name === "string") names.add(item.name);
    }
  }
  return names;
}

// Builds an isolated subprocess environment so outer CI runner variables (e.g. `GITHUB_SHA`) never override fixture repos.
function buildIsolatedFixtureEnv(root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key === "CI" ||
      key.startsWith("GITHUB_") ||
      key.startsWith("GIT_") ||
      key.startsWith("MISE_AFFECTED_")
    ) {
      continue;
    }
    env[key] = value;
  }
  env.MISE_TRUSTED_CONFIG_PATHS = root;
  return env;
}

// Queries `mise run --affected --affected-json --tag affected` for the fixture repo.
function queryAffected(root: string, extraArgs: string[] = []): Set<string> {
  const proc = Bun.spawnSync(
    [
      "mise",
      "run",
      "--affected",
      "--affected-json",
      "--affected-base",
      "HEAD",
      "--tag",
      "affected",
      ...extraArgs,
    ],
    {
      cwd: root,
      env: buildIsolatedFixtureEnv(root),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `mise --affected failed (exit ${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  return parseAffectedTaskNames(new TextDecoder().decode(proc.stdout));
}

describe("native mise --affected routing", () => {
  test("selects rust-all and test:scripts for .config/cliff.toml without test:docs", () => {
    const root = createGitFixture();
    writeFixture(root, ".config/cliff.toml", "# changed\n");
    const tasks = queryAffected(root);
    expect(tasks.has("rust-all")).toBe(true);
    expect(tasks.has("test:scripts")).toBe(true);
    expect(tasks.has("test:docs")).toBe(false);
    expect(tasks.has("test:desktop")).toBe(false);
    expect(tasks.has("biome-cycles")).toBe(false);
  }, 45_000);

  test("selects rust-all and cargo-deny for .config/deny.toml without frontend tasks", () => {
    const root = createGitFixture();
    writeFixture(root, ".config/deny.toml", "# changed\n");
    const tasks = queryAffected(root);
    expect(tasks.has("rust-all")).toBe(true);
    expect(tasks.has("cargo-deny")).toBe(true);
    expect(tasks.has("test:desktop")).toBe(false);
    expect(tasks.has("knip")).toBe(false);
    expect(tasks.has("typecheck")).toBe(false);
    expect(tasks.has("biome-cycles")).toBe(false);
  }, 45_000);

  test("selects docs tasks only for docs/README.md edits", () => {
    const root = createGitFixture();
    writeFixture(root, "docs/README.md", "# updated docs\n");
    const tasks = queryAffected(root);
    expect(tasks.has("docs-links")).toBe(true);
    expect(tasks.has("test:docs")).toBe(true);
    expect(tasks.has("lint")).toBe(true);
    expect(tasks.has("secrets-scan")).toBe(true);
    expect(tasks.has("repo-invariants")).toBe(true);
    expect(tasks.has("rust-all")).toBe(false);
    expect(tasks.has("test:scripts")).toBe(false);
    expect(tasks.has("test:desktop")).toBe(false);
  }, 45_000);

  test("includes uncommitted edits in default --affected mode and excludes them in --affected-committed", () => {
    const root = createGitFixture();
    writeFixture(root, "apps/desktop/ui/main.ts", "export const v = 2;\n");
    const working = queryAffected(root);
    expect(working.has("test:desktop")).toBe(true);
    expect(working.has("typecheck")).toBe(true);
    const committed = queryAffected(root, ["--affected-committed"]);
    expect(committed.size).toBe(0);
  }, 45_000);

  test("selects ci:rust-platform when editing files under core/runtime/tests/", () => {
    const root = createGitFixture();
    writeFixture(
      root,
      "core/runtime/tests/integration/storage_backup_and_recovery.rs",
      "// updated integration test\n",
    );
    const tasks = queryAffected(root, ["--tag", "ci-route"]);
    expect(tasks.has("ci:rust-platform")).toBe(true);
  }, 45_000);
});

interface CiWorkflowStep {
  id?: string;
  run?: string;
}

interface CiWorkflow {
  jobs?: Record<string, { steps?: CiWorkflowStep[] }>;
}

// Extracts the bash script for the `plan` step from `.github/workflows/ci.yml`.
function loadCiPlanScript(): string {
  const raw = fs.readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "ci.yml"),
    "utf8",
  );
  const parsed = Bun.YAML.parse(raw) as CiWorkflow;
  const planStep = parsed.jobs?.changes?.steps?.find(
    (step) => step.id === "plan",
  );
  if (!planStep?.run) {
    throw new Error("Missing steps.plan.run in .github/workflows/ci.yml");
  }
  return planStep.run;
}

// Runs git inside a temporary fixture repo and returns trimmed stdout.
function runGitIn(root: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

// Executes the real `ci.yml` routing step against a fixture repo and parses `$GITHUB_OUTPUT`.
function runCiPlan(
  root: string,
  options: {
    baseSha: string;
    eventName: "pull_request" | "push";
    prHasRunMacos?: boolean;
  },
): Record<string, string> {
  const outputFile = path.join(root, ".github-output");
  fs.writeFileSync(outputFile, "", "utf8");
  const env = buildIsolatedFixtureEnv(root);
  env.GITHUB_OUTPUT = outputFile;
  env.EVENT_NAME = options.eventName;
  env.TARGET_REF =
    options.eventName === "push" ? "refs/heads/main" : "refs/pull/1/merge";
  env.BASE_SHA = options.baseSha;
  env.PR_HAS_RUN_MACOS = options.prHasRunMacos ? "true" : "false";

  const proc = Bun.spawnSync(["bash", "-c", loadCiPlanScript()], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `ci.yml plan step failed (exit ${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  const outputs: Record<string, string> = {};
  for (const line of fs.readFileSync(outputFile, "utf8").split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) outputs[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return outputs;
}

// Extracts platform names from the JSON `platform_matrix` CI output.
function parseMatrixPlatforms(outputs: Record<string, string>): string[] {
  const parsed = JSON.parse(outputs.platform_matrix ?? "[]") as Array<{
    platform: string;
  }>;
  return parsed.map((entry) => entry.platform);
}

test("ci.yml plan script defines macOS target_os Rust diff auto-routing", () => {
  const script = loadCiPlanScript();
  expect(script).toContain("has_macos_rust_diff()");
  expect(script).toContain('target_os[[:space:]]*=[[:space:]]*"macos"');
  expect(script).toContain("Auto-enabled macos-arm64 CI");
});

describe.skipIf(process.platform === "win32")(
  "ci.yml macOS cfg diff auto-routing",
  () => {
    test("auto-enables macos-arm64 on pull_request when changed Rust files contain target_os = macos", () => {
      const cases: Array<{
        relPath: string;
        initial: string;
        updated: string;
      }> = [
        {
          relPath: "core/runtime/src/git/watcher.rs",
          initial: '#[cfg(target_os = "macos")]\nfn strip() {}\n',
          updated: '#[cfg(target_os = "macos")]\nfn strip() { let _ = 1; }\n',
        },
        {
          relPath: "core/runtime/src/worktrees/creation.rs",
          initial: '#[cfg(target_os = "macos")]\nfn clone_dir() {}\n',
          updated:
            '#[cfg(target_os = "macos")]\nfn clone_dir() {}\nfn helper() {}\n',
        },
        {
          relPath: "core/runtime/src/host_contracts/shell.rs",
          initial: 'fn shell() { let _ = cfg!(target_os = "macos"); }\n',
          updated: 'fn shell() { let _ = cfg!(target_os = "macos"); }\n// ok\n',
        },
        {
          relPath: "core/runtime/src/marketplace/validate.rs",
          initial:
            '#[cfg(all(\n    target_os = "macos",\n    target_arch = "aarch64",\n))]\nfn arch() {}\n',
          updated:
            '#[cfg(all(\n    target_os = "macos",\n    target_arch = "aarch64",\n))]\nfn arch() { let _ = 2; }\n',
        },
        {
          relPath: "apps/desktop/src-tauri/src/lifecycle/window/macos_menu.rs",
          initial: '#[cfg(target_os = "macos")]\nfn menu() {}\n',
          updated: '#[cfg(target_os = "macos")]\nfn menu() { let _ = 3; }\n',
        },
      ];

      for (const tc of cases) {
        const root = createGitFixture();
        writeFixture(root, tc.relPath, tc.initial);
        runGitIn(root, ["add", "-A"]);
        runGitIn(root, ["commit", "-qm", "seed"]);
        const baseSha = runGitIn(root, ["rev-parse", "HEAD"]);

        writeFixture(root, tc.relPath, tc.updated);
        runGitIn(root, ["add", "-A"]);
        runGitIn(root, ["commit", "-qm", "edit"]);

        const outputs = runCiPlan(root, { baseSha, eventName: "pull_request" });
        expect(outputs.rust_platform).toBe("true");
        expect(parseMatrixPlatforms(outputs)).toContain("macos-arm64");
      }
    }, 60_000);

    test("auto-enables macos-arm64 when a pull_request removes target_os = macos lines", () => {
      const root = createGitFixture();
      writeFixture(
        root,
        "core/runtime/src/host_contracts/shell.rs",
        '#[cfg(target_os = "macos")]\nfn mac_only() {}\n',
      );
      runGitIn(root, ["add", "-A"]);
      runGitIn(root, ["commit", "-qm", "seed"]);
      const baseSha = runGitIn(root, ["rev-parse", "HEAD"]);

      writeFixture(
        root,
        "core/runtime/src/host_contracts/shell.rs",
        "fn cross_platform() {}\n",
      );
      runGitIn(root, ["add", "-A"]);
      runGitIn(root, ["commit", "-qm", "remove macos cfg"]);

      const outputs = runCiPlan(root, { baseSha, eventName: "pull_request" });
      expect(outputs.rust_platform).toBe("true");
      expect(parseMatrixPlatforms(outputs)).toEqual(["macos-arm64"]);
    }, 45_000);

    test("skips macos-arm64 for non-macOS Rust PRs unless run-macos label or push event applies", () => {
      const root = createGitFixture();
      writeFixture(root, "core/runtime/src/git/plain.rs", "fn a() {}\n");
      runGitIn(root, ["add", "-A"]);
      runGitIn(root, ["commit", "-qm", "seed"]);
      const baseSha = runGitIn(root, ["rev-parse", "HEAD"]);

      writeFixture(
        root,
        "core/runtime/src/git/plain.rs",
        "fn a() { let _ = 1; }\n",
      );
      runGitIn(root, ["add", "-A"]);
      runGitIn(root, ["commit", "-qm", "edit plain"]);

      const prNoLabel = runCiPlan(root, { baseSha, eventName: "pull_request" });
      expect(prNoLabel.rust_platform).toBe("true");
      expect(parseMatrixPlatforms(prNoLabel)).toEqual(["windows-x64"]);

      const prLabeled = runCiPlan(root, {
        baseSha,
        eventName: "pull_request",
        prHasRunMacos: true,
      });
      expect(parseMatrixPlatforms(prLabeled)).toEqual([
        "windows-x64",
        "macos-arm64",
      ]);

      const mainPush = runCiPlan(root, { baseSha, eventName: "push" });
      expect(parseMatrixPlatforms(mainPush)).toEqual([
        "windows-x64",
        "macos-arm64",
      ]);
    }, 45_000);
  },
);

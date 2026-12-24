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
});

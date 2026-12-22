/**
 * Single-source release notes generator wrapping `git-cliff` and `.config/cliff.toml`.
 * Resolves the previous release tag while unconditionally excluding tags on `HEAD`
 * so both tagged releases and unreleased drafts on pre-release commits compute the exact range.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const DEFAULT_CLIFF_CONFIG = path.join(REPO_ROOT, ".config", "cliff.toml");

// Escapes regex metacharacters for `git-cliff --tag-pattern`.
function escapeRegex(value) {
  return value.replace(/[[\](){}.+*?^$|\\]/g, "\\$&");
}

// Runs a Git command inside `repoDir` and returns trimmed stdout.
function runGit(repoDir, args) {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

// Resolves the latest merged `v[0-9]*` tag pointing at an ancestor commit strictly before `HEAD`.
function resolvePreviousTag(repoDir) {
  const headCommit = runGit(repoDir, ["rev-parse", "HEAD"]);
  const mergedTags = runGit(repoDir, [
    "-c",
    "versionsort.suffix=-",
    "tag",
    "--merged",
    "HEAD",
    "--list",
    "v[0-9]*",
    "--sort=-v:refname",
  ])
    .split(/\r?\n/)
    .filter(Boolean);

  return (
    mergedTags.find(
      (candidate) =>
        runGit(repoDir, ["rev-parse", `${candidate}^{commit}`]) !== headCommit,
    ) ?? ""
  );
}

// Generates Markdown release notes for `tag` in `repoDir`, optionally writing them to `outputPath`.
export function generateReleaseNotes({
  repoDir = REPO_ROOT,
  tag,
  configPath = DEFAULT_CLIFF_CONFIG,
  outputPath = null,
}) {
  if (!tag?.trim()) {
    throw new Error("Missing required --tag value for release notes");
  }

  const prevTag = resolvePreviousTag(repoDir);
  const tagExists =
    spawnSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], {
      cwd: repoDir,
      stdio: "ignore",
    }).status === 0;

  const cliffArgs = ["--config", configPath, "--repository", repoDir];
  if (tagExists) {
    const tagPattern = prevTag
      ? `^(${escapeRegex(prevTag)}|${escapeRegex(tag)})$`
      : `^${escapeRegex(tag)}$`;
    cliffArgs.push("--tag-pattern", tagPattern, "--latest");
  } else {
    const tagPattern = prevTag ? `^${escapeRegex(prevTag)}$` : "^$";
    cliffArgs.push("--tag-pattern", tagPattern, "--unreleased", "--tag", tag);
  }

  const result = spawnSync("git-cliff", cliffArgs, {
    cwd: repoDir,
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `git-cliff failed (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }

  if (outputPath) {
    writeFileSync(outputPath, result.stdout, "utf8");
  }
  return result.stdout;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      tag: { type: "string" },
      output: { type: "string" },
      repo: { type: "string" },
      config: { type: "string" },
    },
  });
  const markdown = generateReleaseNotes({
    tag: values.tag,
    outputPath: values.output ?? null,
    repoDir: values.repo ?? REPO_ROOT,
    configPath: values.config ?? DEFAULT_CLIFF_CONFIG,
  });
  if (!values.output) {
    process.stdout.write(markdown);
  }
}

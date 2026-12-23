// Runs affected verification tasks via `mise run` based on Git diff paths (local pre-push hook).
import { execFileSync } from "node:child_process";

const DOCS_ONLY_RE = /^(?:docs\/.*\.md|[^/]+\.md|\.config\/cliff\.toml)$/;
const AUTOMATION_RE = /^(?:\.github\/|scripts\/.*\.(?:sh|ps1)$)/;
const RUST_RE =
  /^(?:Cargo\.toml|Cargo\.lock|rust-toolchain\.toml|\.cargo\/|clippy\.toml|\.config\/(?:deny|nextest)\.toml|core\/|apps\/desktop\/src-tauri\/|xtask\/)/;
const CONTRACTS_RE = /^packages\/contracts\//;
const BRIDGE_RE = /^packages\/claude-bridge\//;

function readChangedFiles(): string[] | null {
  for (const args of [
    ["diff", "--name-only", "@{u}..HEAD"],
    ["diff", "--name-only", "origin/main...HEAD"],
  ]) {
    try {
      const out = execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      // Try next diff base when no upstream tracking branch is configured.
    }
  }
  return null;
}

function runMiseTasks(tasks: readonly string[]): void {
  const args = tasks.flatMap((task, idx) =>
    idx === 0 ? [task] : [":::", task],
  );
  const proc = Bun.spawnSync(["mise", "run", ...args], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (proc.exitCode !== 0) {
    process.exit(proc.exitCode || 1);
  }
}

const changed = readChangedFiles();
if (changed === null) {
  runMiseTasks(["check:all"]);
  process.exit(0);
}
if (changed.length === 0) {
  console.log("No committed changes to verify.");
  process.exit(0);
}

if (changed.every((file) => DOCS_ONLY_RE.test(file))) {
  runMiseTasks([
    "lint",
    "docs-links",
    "secrets-scan",
    "repo-invariants-docs",
    "test:docs",
  ]);
  process.exit(0);
}

const tasks = new Set<string>([
  "check:fast",
  "docs-links",
  "depcruise",
  "knip",
  "typecheck",
  "test:desktop",
  "test:claude-bridge",
  "test:scripts",
]);

if (changed.some((file) => AUTOMATION_RE.test(file))) {
  tasks.add("automation-lint");
}
if (changed.some((file) => RUST_RE.test(file) || BRIDGE_RE.test(file))) {
  tasks.add("rust-all");
} else if (changed.some((file) => CONTRACTS_RE.test(file))) {
  tasks.add("contracts-check");
}

runMiseTasks([...tasks]);

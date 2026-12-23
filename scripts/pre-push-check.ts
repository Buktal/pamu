// Runs affected verification tasks via `mise run` based on Git diff paths (local pre-push hook).
// Path rules mirror `.github/workflows/ci.yml` so pure Rust changes skip frontend test suites.
import { execFileSync } from "node:child_process";

const DOCS_ONLY_RE = /^(?:docs\/.*\.md|[^/]+\.md|\.config\/cliff\.toml)$/;
const AUTOMATION_RE =
  /^(?:\.github\/|scripts\/.*\.(?:sh|ps1)$|\.config\/mise\.(?:toml|lock)$)/;
const FRONTEND_RE =
  /^(?:apps\/desktop\/(?:ui|test|public)\/|apps\/desktop\/(?:index\.html|bunfig\.toml|components\.json|package\.json|tsconfig.*\.json|vite\.config\.ts)$|packages\/|scripts\/|core\/adapters\/pi\/src\/extension\.js$|package\.json$|bun\.lock$|biome\.json$|tsconfig.*\.json$|knip\.json$|sgconfig\.yml$|\.gitleaks\.toml$|\.config\/|\.github\/)/;
const RUST_RE =
  /^(?:Cargo\.toml$|Cargo\.lock$|rust-toolchain\.toml$|\.cargo\/|clippy\.toml$|\.config\/(?:deny|nextest|cliff|mise)\.toml$|\.config\/mise\.lock$|core\/|apps\/desktop\/src-tauri\/|xtask\/|docker\/ci\.Dockerfile$)/;
const CONTRACTS_RE = /^packages\/contracts\//;
const BRIDGE_RE = /^packages\/claude-bridge\/(?:src\/|package\.json$)/;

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
  runMiseTasks(["check:docs"]);
  process.exit(0);
}

const tasks = new Set<string>();
const touchesFrontend = changed.some((file) => FRONTEND_RE.test(file));
const touchesRust = changed.some(
  (file) => RUST_RE.test(file) || BRIDGE_RE.test(file),
);

if (touchesFrontend) {
  tasks.add("check:frontend");
} else {
  tasks.add("check:repo-static");
}

if (changed.some((file) => AUTOMATION_RE.test(file))) {
  tasks.add("automation-lint");
}
if (touchesRust) {
  tasks.add("rust-all");
} else if (changed.some((file) => CONTRACTS_RE.test(file))) {
  tasks.add("contracts-check");
}

if (tasks.size === 0) {
  tasks.add("check:frontend");
}

runMiseTasks([...tasks]);

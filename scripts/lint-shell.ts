/**
 * Cross-platform ShellCheck runner for all shell scripts under `scripts/`.
 * Uses `Bun.Glob` so Windows and POSIX runners expand paths identically without hand-rolled recursion.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const files = [...new Bun.Glob("scripts/**/*.sh").scanSync({ cwd: REPO_ROOT })]
  .map((file) => file.replaceAll("\\", "/"))
  .sort();

if (files.length === 0) {
  console.error("No .sh files found under scripts/.");
  process.exit(1);
}

const result = spawnSync("shellcheck", files, {
  cwd: REPO_ROOT,
  stdio: "inherit",
});
if (result.error) {
  console.error(`Failed to run shellcheck: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);

/**
 * Cross-platform ShellCheck runner for all shell scripts under `scripts/`.
 * Expands paths in Node so Windows and POSIX runners invoke `shellcheck` identically.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");

// Recursively collects `.sh` files under a directory in deterministic POSIX order.
function collectShellScripts(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectShellScripts(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".sh")) {
      out.push(relative(REPO_ROOT, fullPath).replaceAll("\\", "/"));
    }
  }
  return out.sort();
}

const files = collectShellScripts(join(REPO_ROOT, "scripts"));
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

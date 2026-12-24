/**
 * Builds the standalone Claude adapter bridge bundle (`packages/claude-bridge/dist/claude-bridge.mjs`)
 * and stages a copy into `apps/desktop/.stage/providers/claude-bridge.mjs` for Tauri packaging.
 * Incremental freshness skipping is owned by `mise` (`sources`/`outputs` in `.config/mise.toml`).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const BRIDGE_REL_DIR = path.join("packages", "claude-bridge");
const BUNDLE_REL_PATH = path.join("dist", "claude-bridge.mjs");
const STAGED_BUNDLE_REL_PATH = path.join(
  "apps",
  "desktop",
  ".stage",
  "providers",
  "claude-bridge.mjs",
);

// Copies the compiled bridge bundle into `apps/desktop/.stage/providers/claude-bridge.mjs`.
export function stageBridgeBundle(
  bridgeDir: string,
  repoRoot: string = path.resolve(bridgeDir, "..", ".."),
): string {
  const sourcePath = path.join(bridgeDir, BUNDLE_REL_PATH);
  if (!fs.existsSync(sourcePath) || fs.statSync(sourcePath).size === 0) {
    throw new Error(`Missing or empty Claude bridge bundle: ${sourcePath}`);
  }
  const stagedPath = path.join(repoRoot, STAGED_BUNDLE_REL_PATH);
  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  fs.copyFileSync(sourcePath, stagedPath);
  return stagedPath;
}

// Runs `bun run build` inside `bridgeDir`, exiting non-zero on failure.
function buildBridgeBundle(bridgeDir: string): void {
  const result = process.versions.bun
    ? spawnSync(process.execPath, ["run", "build"], {
        cwd: bridgeDir,
        stdio: "inherit",
      })
    : spawnSync("bun", ["run", "build"], {
        cwd: bridgeDir,
        stdio: "inherit",
        shell: process.platform === "win32",
      });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  const bridgeDir = path.join(DEFAULT_REPO_ROOT, BRIDGE_REL_DIR);
  buildBridgeBundle(bridgeDir);
  stageBridgeBundle(bridgeDir, DEFAULT_REPO_ROOT);
}

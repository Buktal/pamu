/**
 * Builds the standalone Claude adapter bridge bundle (`packages/claude-bridge/dist/claude-bridge.mjs`)
 * and stages a copy into `apps/desktop/.stage/providers/claude-bridge.mjs` for Tauri packaging.
 * Skips rebuilding when a non-empty bundle is strictly newer than all bridge, workspace, and
 * `@pamu/contracts` inputs (unless `--force` or `CI` is set).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { resolveCommand } from "./check-ci.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const BRIDGE_REL_DIR = path.join("packages", "claude-bridge");
const CONTRACTS_REL_DIR = path.join("packages", "contracts");
const BUNDLE_REL_PATH = path.join("dist", "claude-bridge.mjs");
const STAGED_BUNDLE_REL_PATH = path.join(
  "apps",
  "desktop",
  ".stage",
  "providers",
  "claude-bridge.mjs",
);

// Returns the newest modification timestamp (ms) across a file or directory tree.
function newestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let maxMs = stat.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === ".cache"
    ) {
      continue;
    }
    maxMs = Math.max(maxMs, newestMtimeMs(path.join(targetPath, entry.name)));
  }
  return maxMs;
}

// Returns whether the compiled bridge bundle is non-empty and strictly newer than all bridge & contract inputs.
export function isBridgeBundleFresh(
  bridgeDir,
  repoRoot = path.resolve(bridgeDir, "..", ".."),
) {
  const bundlePath = path.join(bridgeDir, BUNDLE_REL_PATH);
  if (!fs.existsSync(bundlePath)) return false;
  const bundleStat = fs.statSync(bundlePath);
  if (!bundleStat.isFile() || bundleStat.size === 0) return false;
  const bundleMtime = bundleStat.mtimeMs;

  const inputPaths = [
    path.join(bridgeDir, "package.json"),
    path.join(bridgeDir, "tsconfig.json"),
    path.join(bridgeDir, "src"),
    path.join(repoRoot, "bun.lock"),
    path.join(repoRoot, "packages", "tsconfig", "base.json"),
    path.join(repoRoot, CONTRACTS_REL_DIR),
  ];
  for (const inputPath of inputPaths) {
    if (newestMtimeMs(inputPath) >= bundleMtime) {
      return false;
    }
  }
  return true;
}

// Copies the compiled bridge bundle into `apps/desktop/.stage/providers/claude-bridge.mjs`.
export function stageBridgeBundle(
  bridgeDir,
  repoRoot = path.resolve(bridgeDir, "..", ".."),
) {
  const sourcePath = path.join(bridgeDir, BUNDLE_REL_PATH);
  if (!fs.existsSync(sourcePath) || fs.statSync(sourcePath).size === 0) {
    throw new Error(`Missing or empty Claude bridge bundle: ${sourcePath}`);
  }
  const stagedPath = path.join(repoRoot, STAGED_BUNDLE_REL_PATH);
  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  fs.copyFileSync(sourcePath, stagedPath);
  return stagedPath;
}

// Runs a Bun command synchronously inside `bridgeDir`, exiting non-zero on failure.
function runBunInBridge(bridgeDir, args) {
  const { executable, spawnArgs } = resolveCommand("bun", args);
  const result = spawnSync(executable, spawnArgs, {
    cwd: bridgeDir,
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

// Builds the standalone bridge bundle when stale and ensures the Tauri staging copy is in sync.
function runCli() {
  const force =
    process.argv.includes("--force") ||
    process.env.CI === "true" ||
    process.env.CI === "1";
  const bridgeDir = path.join(DEFAULT_REPO_ROOT, BRIDGE_REL_DIR);
  if (force || !isBridgeBundleFresh(bridgeDir, DEFAULT_REPO_ROOT)) {
    runBunInBridge(bridgeDir, ["run", "build"]);
  } else {
    console.log("Claude bridge bundle is up to date.");
  }
  stageBridgeBundle(bridgeDir, DEFAULT_REPO_ROOT);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  try {
    runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

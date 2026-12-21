/**
 * Builds the standalone Claude adapter bridge bundle (`core/adapters/claude/bridge/dist/claude-bridge.mjs`).
 * Skips redundant `bun install` runs locally when `node_modules` already matches dependency manifests,
 * and skips rebuilding when a non-empty bundle is strictly newer than all bridge and `@pamu/contracts` inputs
 * (unless `--force` or `CI` is set).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { resolveCommand } from "./check-ci.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const BRIDGE_REL_DIR = path.join("core", "adapters", "claude", "bridge");
const CONTRACTS_REL_DIR = path.join("packages", "contracts");
const INSTALL_STAMP_FILE = ".pamu-install.sha256";
const BUNDLE_REL_PATH = path.join("dist", "claude-bridge.mjs");

// Computes a deterministic hash of bridge dependency manifests (failing closed if required files are missing).
export function computeBridgeManifestHash(bridgeDir) {
  const hash = createHash("sha256");
  for (const rel of ["package.json", "bun.lock"]) {
    const full = path.join(bridgeDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing required Claude bridge manifest: ${full}`);
    }
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(full));
  }
  const bunfigPath = path.join(bridgeDir, "bunfig.toml");
  if (fs.existsSync(bunfigPath)) {
    hash.update("bunfig.toml\0");
    hash.update(fs.readFileSync(bunfigPath));
  }
  return hash.digest("hex");
}

// Returns the newest modification timestamp (ms) across a file or directory tree.
function newestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let maxMs = stat.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    maxMs = Math.max(maxMs, newestMtimeMs(path.join(targetPath, entry.name)));
  }
  return maxMs;
}

// Returns whether the compiled bridge bundle is non-empty and strictly newer than all bridge & contract inputs.
export function isBridgeBundleFresh(
  bridgeDir,
  repoRoot = path.resolve(bridgeDir, "..", "..", "..", ".."),
) {
  const bundlePath = path.join(bridgeDir, BUNDLE_REL_PATH);
  if (!fs.existsSync(bundlePath)) return false;
  const bundleStat = fs.statSync(bundlePath);
  if (!bundleStat.isFile() || bundleStat.size === 0) return false;
  const bundleMtime = bundleStat.mtimeMs;

  const inputPaths = [
    path.join(bridgeDir, "package.json"),
    path.join(bridgeDir, "bun.lock"),
    path.join(bridgeDir, "bunfig.toml"),
    path.join(bridgeDir, "tsconfig.json"),
    path.join(bridgeDir, "src"),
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

// Returns whether `node_modules` was installed from the current bridge manifests.
export function isBridgeInstallCurrent(bridgeDir) {
  const nodeModulesDir = path.join(bridgeDir, "node_modules");
  const stampPath = path.join(nodeModulesDir, INSTALL_STAMP_FILE);
  return (
    fs.existsSync(stampPath) &&
    fs.readFileSync(stampPath, "utf8").trim() ===
      computeBridgeManifestHash(bridgeDir)
  );
}

// Installs bridge dependencies when stale (or `force`); returns whether the install was already current.
// The bridge is a standalone package (optional native SDK binaries and install scripts are omitted),
// so every consumer of its sources, including the workspace type-check, must call this first.
export function ensureBridgeDependencies({
  force = false,
  bridgeDir = path.join(DEFAULT_REPO_ROOT, BRIDGE_REL_DIR),
} = {}) {
  const installCurrent = !force && isBridgeInstallCurrent(bridgeDir);
  if (!installCurrent) {
    runBunInBridge(bridgeDir, [
      "install",
      "--frozen-lockfile",
      "--omit=optional",
      "--ignore-scripts",
    ]);
    const nodeModulesDir = path.join(bridgeDir, "node_modules");
    fs.mkdirSync(nodeModulesDir, { recursive: true });
    fs.writeFileSync(
      path.join(nodeModulesDir, INSTALL_STAMP_FILE),
      `${computeBridgeManifestHash(bridgeDir)}\n`,
      "utf8",
    );
  }
  return installCurrent;
}

// Ensures bridge dependencies are installed and builds the standalone bridge bundle when needed.
function runCli() {
  const force =
    process.argv.includes("--force") ||
    process.env.CI === "true" ||
    process.env.CI === "1";
  const bridgeDir = path.join(DEFAULT_REPO_ROOT, BRIDGE_REL_DIR);
  const installCurrent = ensureBridgeDependencies({ force, bridgeDir });
  if (installCurrent && isBridgeBundleFresh(bridgeDir, DEFAULT_REPO_ROOT)) {
    console.log("Claude bridge bundle is up to date.");
    return;
  }

  runBunInBridge(bridgeDir, ["run", "build"]);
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

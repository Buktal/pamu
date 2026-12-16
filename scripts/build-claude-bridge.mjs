/**
 * Builds the standalone Claude adapter bridge bundle (`core/adapters/claude/bridge/dist/claude-bridge.mjs`).
 * Skips redundant `bun install` runs locally when `node_modules` already matches `package.json` + `bun.lock`,
 * and skips rebuilding when the bundle is already newer than all inputs (unless `--force` or `CI` is set).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { resolveCommand } from "./check-ci.mjs";

const BRIDGE_REL_DIR = path.join("core", "adapters", "claude", "bridge");
const INSTALL_STAMP_FILE = ".pamu-install.sha256";
const BUNDLE_REL_PATH = path.join("dist", "claude-bridge.mjs");

// Computes a deterministic hash of bridge dependency manifests to detect when `bun install` is required.
export function computeBridgeManifestHash(bridgeDir) {
  const hash = createHash("sha256");
  for (const rel of ["package.json", "bun.lock"]) {
    const full = path.join(bridgeDir, rel);
    if (fs.existsSync(full)) {
      hash.update(rel);
      hash.update("\0");
      hash.update(fs.readFileSync(full));
    }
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

// Returns whether the compiled bridge bundle is already newer than all bridge inputs.
export function isBridgeBundleFresh(bridgeDir) {
  const bundlePath = path.join(bridgeDir, BUNDLE_REL_PATH);
  if (!fs.existsSync(bundlePath)) return false;
  const bundleMtime = fs.statSync(bundlePath).mtimeMs;
  const inputs = ["package.json", "bun.lock", "tsconfig.json", "src"];
  for (const rel of inputs) {
    if (newestMtimeMs(path.join(bridgeDir, rel)) > bundleMtime) {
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

// Ensures bridge dependencies are installed and builds the standalone bridge bundle when needed.
function runCli() {
  const force =
    process.argv.includes("--force") ||
    process.env.CI === "true" ||
    process.env.CI === "1";
  const bridgeDir = path.resolve(process.cwd(), BRIDGE_REL_DIR);
  const nodeModulesDir = path.join(bridgeDir, "node_modules");
  const stampPath = path.join(nodeModulesDir, INSTALL_STAMP_FILE);
  const manifestHash = computeBridgeManifestHash(bridgeDir);

  const installCurrent =
    !force &&
    fs.existsSync(nodeModulesDir) &&
    fs.existsSync(stampPath) &&
    fs.readFileSync(stampPath, "utf8").trim() === manifestHash;

  if (!installCurrent) {
    runBunInBridge(bridgeDir, [
      "install",
      "--frozen-lockfile",
      "--omit=optional",
      "--ignore-scripts",
    ]);
    fs.mkdirSync(nodeModulesDir, { recursive: true });
    fs.writeFileSync(stampPath, `${manifestHash}\n`, "utf8");
  }

  if (installCurrent && isBridgeBundleFresh(bridgeDir)) {
    console.log("Claude bridge bundle is up to date.");
    return;
  }

  runBunInBridge(bridgeDir, ["run", "build"]);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}

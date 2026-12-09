/**
 * Runs all fast sub-second static gates (Biome lint/format, DESIGN.md tokens, and architecture/structure rules)
 * in parallel for tight-loop development self-checks before running the full `check:ci` suite.
 */
import { spawn } from "node:child_process";
import process from "node:process";

const IS_WINDOWS = process.platform === "win32";

const FAST_CHECKS = [
  {
    name: "Check formatting and lint",
    command: "bunx",
    args: ["--no-install", "biome", "ci", "--error-on-warnings"],
  },
  {
    name: "Check design system tokens",
    command: "bun",
    args: ["run", "check:design"],
  },
  {
    name: "Check architecture and structure rules",
    command: "bun",
    args: ["run", "check:structure"],
  },
];

// Spawns one static gate asynchronously, buffering its output so parallel runs report cleanly without interleaving.
function runCheckAsync(check) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    const isBunShim =
      IS_WINDOWS && (check.command === "bun" || check.command === "bunx");
    const executable = isBunShim
      ? (process.env.ComSpec ?? "cmd.exe")
      : check.command;
    const spawnArgs = isBunShim
      ? ["/d", "/s", "/c", `${check.command}.cmd`, ...check.args]
      : check.args;

    const child = spawn(executable, spawnArgs, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (error) => {
      resolve({
        name: check.name,
        ok: false,
        elapsedSec: ((Date.now() - startMs) / 1000).toFixed(2),
        output: `Failed to launch ${executable}: ${error.message}\n`,
      });
    });
    child.on("close", (code) => {
      resolve({
        name: check.name,
        ok: code === 0,
        elapsedSec: ((Date.now() - startMs) / 1000).toFixed(2),
        output: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

// Executes all fast static gates concurrently and exits non-zero if any gate fails.
async function main() {
  const suiteStartMs = Date.now();
  const results = await Promise.all(FAST_CHECKS.map(runCheckAsync));
  let failed = false;

  for (const result of results) {
    if (result.ok) {
      console.log(`Passed ${result.name} (${result.elapsedSec}s)`);
    } else {
      failed = true;
      console.error(`\nFailed ${result.name} (${result.elapsedSec}s):`);
      if (result.output.trim().length > 0) {
        process.stderr.write(result.output);
      }
    }
  }

  const totalSec = ((Date.now() - suiteStartMs) / 1000).toFixed(2);
  if (failed) {
    console.error(`\nFast static checks failed in ${totalSec}s.`);
    process.exit(1);
  }
  console.log(
    `\nAll ${FAST_CHECKS.length} fast checks passed in ${totalSec}s.`,
  );
}

await main();

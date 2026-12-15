/**
 * Runs all fast sub-second static gates (Biome lint/format, DESIGN.md tokens, architecture/structure
 * rules, and bidirectional IPC/contract symmetry) in parallel for tight-loop development self-checks
 * before running the full `check:ci` suite.
 */
import process from "node:process";

import { runStepAsync, STAGE1_STATIC_STEPS } from "./check-ci.mjs";

const FAST_CHECKS = STAGE1_STATIC_STEPS.slice(0, 4);

// Executes all fast static gates concurrently and exits non-zero if any gate fails.
async function main() {
  const suiteStartMs = Date.now();
  const results = await Promise.all(
    FAST_CHECKS.map((step) => runStepAsync(step, { bufferOutput: true })),
  );
  let failed = false;

  for (const result of results) {
    if (result.ok) {
      console.log(`Passed ${result.step.name} (${result.elapsedSec}s)`);
    } else {
      failed = true;
      console.error(`\nFailed ${result.step.name} (${result.elapsedSec}s):`);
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

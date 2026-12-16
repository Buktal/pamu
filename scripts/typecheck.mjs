/**
 * Runs all three workspace TypeScript type-check projects (app + Vite config via `tsc -b`,
 * desktop tests, and scripts/tests) in parallel, buffering per-project output so every
 * TypeScript error across the entire workspace is surfaced in a single pass.
 */
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { runStepAsync, STAGE3_TYPECHECK_STEPS } from "./check-ci.mjs";

// Runs all configured TypeScript type-check projects concurrently and exits non-zero if any fails.
async function runCli() {
  const startMs = Date.now();
  const results = await Promise.all(
    STAGE3_TYPECHECK_STEPS.map((step) =>
      runStepAsync(step, { bufferOutput: true }),
    ),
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

  const totalSec = ((Date.now() - startMs) / 1000).toFixed(2);
  if (failed) {
    console.error(`\nType-checks failed in ${totalSec}s.`);
    process.exit(1);
  }
  console.log(
    `\nAll ${STAGE3_TYPECHECK_STEPS.length} TypeScript checks passed in ${totalSec}s.`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  await runCli();
}

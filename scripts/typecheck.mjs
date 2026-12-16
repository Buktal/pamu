/**
 * Runs all three workspace TypeScript type-check projects (app + Vite config via `tsc -b`,
 * desktop tests, and scripts/tests) in parallel, buffering per-project output so every
 * TypeScript error across the entire workspace is surfaced in a single pass.
 */
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { runParallelStepsCli, STAGE3_TYPECHECK_STEPS } from "./check-ci.mjs";

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  await runParallelStepsCli(STAGE3_TYPECHECK_STEPS, {
    label: "TypeScript checks",
  });
}
